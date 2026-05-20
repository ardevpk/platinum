package main

// Per-VM cgroup isolation via systemd-run --scope inside dnah-vms.slice.
// Before this code shipped, every CH process lived in the host-agent's
// own cgroup (/system.slice/daytonah-host-agent.service): a memory OOM
// in one VM could kill the host-agent or any sibling VM, and there
// was no CPU/IO weight per sandbox.
//
// Now each CH spawn becomes a transient .scope under dnah-vms.slice,
// carrying:
//   CPUWeight = max(cpu * 100, 100)             proportional fair share
//   MemoryMax = ram_mb + max(256, ram_mb/16)    hard OOM ceiling
//   MemoryHigh = MemoryMax - 64 MiB             kernel throttles before OOM
//   IOWeight  = 100                              disk fair share
//   TasksMax  = 1024                             vmexit-storm guard
//
// Fallback path: if systemd-run isn't on PATH (dev box) or the slice
// unit isn't loaded yet, launchCH falls back to direct exec.Command
// and we lose isolation. initLaunchMode logs ENABLED/DISABLED at startup
// so operators can tell which mode they're in.
//
// See research/noisy-neighbors-and-overcommit.md for the full rationale.

import (
	"fmt"
	"log"
	"os/exec"
	"strings"
)

var useSystemdRun bool

func initLaunchMode() {
	if _, err := exec.LookPath("systemd-run"); err != nil {
		log.Printf("[host-agent] systemd-run not in PATH; per-VM cgroup isolation DISABLED")
		return
	}
	out, err := exec.Command("systemctl", "show", "dnah-vms.slice", "--property=LoadState").Output()
	if err != nil || !strings.Contains(string(out), "LoadState=loaded") {
		log.Printf("[host-agent] dnah-vms.slice not loaded; per-VM cgroup isolation DISABLED " +
			"(install infra/systemd/dnah-vms.slice and `systemctl daemon-reload` to enable)")
		return
	}
	useSystemdRun = true
	log.Printf("[host-agent] per-VM cgroup isolation ENABLED (dnah-vms.slice loaded)")
}

// launchCH spawns Cloud Hypervisor for a sandbox. When useSystemdRun is true,
// CH is placed in a per-VM transient .scope inside dnah-vms.slice with
// MemoryMax = ram_mb + 128 MiB (hard cap), CPUWeight = max(cpu*100, 100)
// (proportional fair share), IOWeight = 100 (default), TasksMax = 1024.
//
// cpu / ramMb may be 0 — paths that don't carry the spec (recovery, older
// snapshots) get the slice-level controls only.
func launchCH(sandboxID string, cpu, ramMb int, chArgs []string) *exec.Cmd {
	if !useSystemdRun {
		return exec.Command(chBinary, chArgs...)
	}
	weight := cpu * 100
	if weight < 100 { weight = 100 }
	// systemd deactivates scopes a couple seconds after the underlying
	// process exits. If the next launch reuses the same --unit name in
	// that window, systemd-run aborts with "Unit … was already loaded or
	// has a fragment file" and CH dies immediately (observed: a stop+start
	// round-trip within 2 s hit this every time on 8 GiB VMs).
	// reset-failed + clearing the unit before launch is the documented
	// fix — it's a no-op if the scope is already gone, and it short-
	// circuits the deactivation lag if it's still tracked.
	unitName := "dnah-vm-" + sandboxID + ".scope"
	_ = exec.Command("systemctl", "reset-failed", unitName).Run()
	_ = exec.Command("systemctl", "stop", unitName).Run()
	// systemd-run requires --property=KEY=VAL (the -p form needs an
	// ARG-SEPARATED-BY-SPACE which exec.Command can't express). Using the
	// long form avoids the "Unknown assignment: =CPUWeight=400" error
	// systemd-run was throwing when called with -p=KEY=VAL.
	wrap := []string{
		"--scope", "--quiet", "--collect",
		"--unit=dnah-vm-" + sandboxID,
		"--slice=dnah-vms.slice",
		fmt.Sprintf("--property=CPUWeight=%d", weight),
		"--property=IOWeight=100",
		"--property=TasksMax=1024",
	}
	if ramMb > 0 {
		// Slack absorbs CH's RSS (~30-50 MiB), page tables (~0.2% of RAM),
		// kernel slab + struct-page overhead, AND writeback buffers during
		// a snapshot — the snapshot path dirties its destination file as
		// fast as the disk can absorb it, and that writeback is charged to
		// the VM's scope. The previous flat 128 MiB was steady-state-safe
		// but snapshot-fatal for 8 GiB VMs (9 OOM-kills/day observed on
		// h2 → MissingProtocol errors from ch-remote when CH was reaped
		// mid-snapshot). Formula: max(256, ram_mb/16) → 8 GiB VM gets
		// 512 MiB slack (6% of guest RAM), small VMs get a 256 MiB floor.
		// virtiofsd runs in a separate process tree and isn't counted here.
		slack := ramMb / 16
		if slack < 256 { slack = 256 }
		wrap = append(wrap,
			fmt.Sprintf("--property=MemoryHigh=%dM", ramMb+slack-64),
			fmt.Sprintf("--property=MemoryMax=%dM", ramMb+slack),
		)
	}
	args := append([]string{}, wrap...)
	args = append(args, "--", chBinary)
	args = append(args, chArgs...)
	return exec.Command("systemd-run", args...)
}
