package main

// Per-VM cgroup isolation via systemd-run --scope inside dnah-vms.slice.
// Before this code shipped, every CH process lived in the host-agent's
// own cgroup (/system.slice/daytonah-host-agent.service): a memory OOM
// in one VM could kill the host-agent or any sibling VM, and there
// was no CPU/IO weight per sandbox.
//
// Now each CH spawn becomes a transient .scope under dnah-vms.slice,
// carrying:
//   CPUWeight = max(cpu * 100, 100)   proportional fair share
//   MemoryMax = ram_mb + 128 MiB      hard OOM ceiling, scoped to one VM
//   MemoryHigh = ram_mb + 64 MiB      kernel throttles before OOM
//   IOWeight  = 100                    disk fair share
//   TasksMax  = 1024                   vmexit-storm guard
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
		// 128 MiB slack for virtiofsd + CH overhead. Tuned for kortix-computer
		// (8 GiB guest): seeing ~30-50 MiB CH RSS + ~50 MiB virtiofsd RSS in
		// practice. 128 leaves comfortable margin without making the cap
		// useless. Bump if false-OOMs show up.
		wrap = append(wrap,
			fmt.Sprintf("--property=MemoryHigh=%dM", ramMb+64),
			fmt.Sprintf("--property=MemoryMax=%dM", ramMb+128),
		)
	}
	args := append([]string{}, wrap...)
	args = append(args, "--", chBinary)
	args = append(args, chArgs...)
	return exec.Command("systemd-run", args...)
}
