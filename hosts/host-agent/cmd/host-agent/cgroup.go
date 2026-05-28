package main

// Per-VM cgroup isolation via systemd-run --scope inside dnah-vms.slice.
// Before this code shipped, every CH process lived in the host-agent's
// own cgroup (/system.slice/platinum-host-agent.service): a memory OOM
// in one VM could kill the host-agent or any sibling VM, and there
// was no CPU/IO weight per sandbox.
//
// Now each CH spawn becomes a transient .scope under dnah-vms.slice,
// carrying:
//   CPUWeight = max(cpu * 100, 100)             proportional fair share
//   MemoryMax = ram_mb * 2 + 256 MiB           hard OOM ceiling (UFFD page-cache slack)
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
	"time"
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
// MemoryMax = ram_mb * 2 + 256 MiB (hard cap), CPUWeight = max(cpu*100, 100)
// (proportional fair share), CPUQuota = cpu*100% (noisy-neighbor cap),
// IOWeight = 100 (default), TasksMax = 1024.
//
// cpu / ramMb may be 0 — paths that don't carry the spec (recovery, older
// snapshots) get the slice-level controls only.
func launchCH(sandboxID string, cpu, ramMb int, chArgs []string) *exec.Cmd {
	if !useSystemdRun {
		return exec.Command(chBinary, chArgs...)
	}
	weight := cpu * 100
	if weight < 100 { weight = 100 }
	// CPUQuota=N% caps a VM at N/100 cores. Without it a single CH process
	// can grab every physical core on the host — observed 178% CPU on a
	// 4-vCPU kortix sandbox under burst, starving 16 peers on the same
	// 12-core host (real CPU pinned at 100% while CPU-sold sat at 25%).
	// Cap at exactly the requested vCPUs so the noisy neighbor blast radius
	// is bounded by what the customer paid for.
	cpuQuotaPct := cpu * 100
	if cpuQuotaPct < 100 { cpuQuotaPct = 100 }
	// systemd deactivates scopes a couple seconds AFTER the underlying
	// process exits, and `systemctl stop` returns when the job is queued,
	// not when the unit name is freed. The previous design used a fixed
	// `dnah-vm-<sbxId>` unit name — every stop+start round-trip within
	// the deactivation lag hit "Unit was already loaded or has a fragment
	// file" and CH died immediately on launch (observed on every 8 GiB
	// kortix stop+start in e2e flow 16).
	//
	// Fix: append a per-launch nanosecond suffix to the unit name. Slice
	// stays `dnah-vms.slice` so `systemctl list-units --slice=dnah-vms.slice`
	// still enumerates every VM, and ch.log carries the chosen name in the
	// systemd-run banner for forensics. Names are unique per process so
	// systemd never tries to reuse one in its deactivation window.
	unitName := fmt.Sprintf("dnah-vm-%s-%d", sandboxID, time.Now().UnixNano())
	// systemd-run requires --property=KEY=VAL (the -p form needs an
	// ARG-SEPARATED-BY-SPACE which exec.Command can't express). Using the
	// long form avoids the "Unknown assignment: =CPUWeight=400" error
	// systemd-run was throwing when called with -p=KEY=VAL.
	wrap := []string{
		"--scope", "--quiet", "--collect",
		"--unit=" + unitName,
		"--slice=dnah-vms.slice",
		fmt.Sprintf("--property=CPUWeight=%d", weight),
		fmt.Sprintf("--property=CPUQuota=%d%%", cpuQuotaPct),
		"--property=IOWeight=100",
		"--property=TasksMax=1024",
	}
	if ramMb > 0 {
		// Slack absorbs CH's RSS (~30-50 MiB), page tables (~0.2% of RAM),
		// kernel slab + struct-page overhead, snapshot-write buffers, AND
		// — when UFFD ondemand restore is in use — the source memory-ranges
		// file's page cache. The UFFD handler reads from the snapshot file
		// to fault pages in; those reads populate the page cache and
		// charge it to the VM's memcg. Peak overlap during prefault: ~8
		// GiB shmem-rss (guest RAM) + ~8 GiB page cache for the source
		// file = ~2× guest RAM. The kernel WILL evict the page cache to
		// stay within memcg limit, but file pages under active read
		// resist eviction and the cgroup OOM-kills CH first
		// (observed 2026-05-28 on kortix-8GB with patched CH).
		//
		// Formula: MemoryMax = ramMb × 2 + 256 MiB. Cgroup limits are
		// caps, not reservations — non-UFFD VMs never reach the upper
		// half, so this costs zero RAM at steady state. Covers UFFD's
		// transient page-cache, copy-mode's snapshot-writeback spike,
		// AND any future memory-restore-mode that doubles file I/O.
		slack := 256
		wrap = append(wrap,
			fmt.Sprintf("--property=MemoryHigh=%dM", ramMb*2+slack-64),
			fmt.Sprintf("--property=MemoryMax=%dM", ramMb*2+slack),
		)
	}
	args := append([]string{}, wrap...)
	args = append(args, "--", chBinary)
	args = append(args, chArgs...)
	return exec.Command("systemd-run", args...)
}
