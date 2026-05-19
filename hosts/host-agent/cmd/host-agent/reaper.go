package main

// Reapers + emergency-kill primitives. Three concerns in this file:
//
//   1. sweepOrphanCH — finds Cloud Hypervisor processes whose sandboxID
//      isn't in our vms[] map and SIGKILLs them. Runs at startup +
//      every 60 s. Catches CHs that survived a host-agent crash or a
//      DB-side delete that didn't propagate.
//
//   2. sweepOrphanTaps — finds dnah-* tuntap devices that no live
//      process has open (via /proc/<pid>/fdinfo iff: lines — bulletproof
//      against pgrep's 15-char cmdline cap). Runs at startup + every 5 min.
//      Catches TAPs leaked when setupTAP succeeded but CH failed to start.
//
//   3. killCHAndWait + killOrphanCHForJail — the careful stop sequence:
//      SIGTERM the process group, wait up to 2 s, SIGKILL if needed.
//      ALSO sweeps any second CH process whose --api-socket points into
//      the same jailDir (ghost from prior botched pause). Then polls
//      the rootfs flock until released — without that, the next CH on
//      the same jail hits AlreadyLocked → failed-start.

import (
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// sweepOrphanCH SIGKILLs every Cloud Hypervisor process whose sandboxID
// isn't in our vms[] map. Called at startup, after recoverRunningVMs has
// populated vms[].
func sweepOrphanCH() {
	out, err := exec.Command("pgrep", "-af", "cloud-hypervisor").Output()
	if err != nil { return }
	reaped := 0
	for _, line := range strings.Split(string(out), "\n") {
		if line == "" || !strings.Contains(line, "/usr/local/bin/cloud-hypervisor") { continue }
		fields := strings.Fields(line)
		pid := fields[0]
		// Pull --api-socket path from cmdline
		var apiSock string
		for i, f := range fields {
			if f == "--api-socket" && i+1 < len(fields) { apiSock = fields[i+1]; break }
		}
		if apiSock == "" { continue }
		// Map socket back to sandboxID: /var/dnah/data/vms/<sandboxID>/api.sock
		parts := strings.Split(apiSock, "/")
		if len(parts) < 2 { continue }
		sandboxID := parts[len(parts)-2]
		vmsMu.Lock(); _, tracked := vms[sandboxID]; vmsMu.Unlock()
		if tracked { continue }
		// Not in DB / not recovered — reap it.
		log.Printf("[host-agent] sweepOrphanCH: killing pid=%s sbx=%s (not tracked)", pid, sandboxID)
		if p, err := strconv.Atoi(pid); err == nil {
			syscall.Kill(p, syscall.SIGKILL)
			reaped++
		}
	}
	if reaped > 0 { log.Printf("[host-agent] sweepOrphanCH reaped %d orphan CH processes", reaped) }
}

// sweepOrphanTaps deletes dnah-* tuntap devices that no live process has open.
//
// Why: setupTAP creates a tuntap before launching CH. If CH fails to start
// (rootfs flock, OOM, bridge cap reached, etc.) the tap leaks. Over hours
// these pile up — we've seen 20k+ orphans on a single host, exhausting the
// 1024-port bridge cap and kernel netdevice memory.
//
// In-use detection: a tuntap fd held by any process exposes its name via
// /proc/<pid>/fdinfo/<fd>'s `iff:` line. Bulletproof against pgrep cmdline
// quirks (e.g. -x silently capping at 15 chars).
//
// Race guard: a freshly-created tap exists for ~200ms before CH opens it.
// Skip taps younger than 60s by checking /sys/class/net/<name> mtime.
func sweepOrphanTaps() {
	inUse := map[string]bool{}
	procs, err := os.ReadDir("/proc")
	if err != nil { return }
	for _, p := range procs {
		if _, err := strconv.Atoi(p.Name()); err != nil { continue }
		fdinfoDir := filepath.Join("/proc", p.Name(), "fdinfo")
		fds, err := os.ReadDir(fdinfoDir)
		if err != nil { continue }
		for _, fd := range fds {
			data, err := os.ReadFile(filepath.Join(fdinfoDir, fd.Name()))
			if err != nil { continue }
			for _, line := range strings.Split(string(data), "\n") {
				if !strings.HasPrefix(line, "iff:") { continue }
				name := strings.TrimSpace(strings.TrimPrefix(line, "iff:"))
				if name != "" { inUse[name] = true }
			}
		}
	}
	out, err := exec.Command("ip", "tuntap", "show").Output()
	if err != nil { log.Printf("[reaper] ip tuntap show: %v", err); return }
	deleted, skippedYoung := 0, 0
	for _, line := range strings.Split(string(out), "\n") {
		colon := strings.IndexByte(line, ':')
		if colon < 0 { continue }
		name := line[:colon]
		if !strings.HasPrefix(name, "dnah-") { continue }
		if inUse[name] { continue }
		if st, err := os.Stat(filepath.Join("/sys/class/net", name)); err == nil {
			if time.Since(st.ModTime()) < 60*time.Second {
				skippedYoung++
				continue
			}
		}
		if err := exec.Command("ip", "tuntap", "del", "mode", "tap", "name", name).Run(); err == nil {
			deleted++
		}
	}
	if deleted > 0 || skippedYoung > 0 {
		log.Printf("[reaper] tuntap sweep: deleted=%d in_use=%d skipped_young=%d", deleted, len(inUse), skippedYoung)
	}
}

// killCHAndWait kills the CH process group and BLOCKS until reaped + the
// rootfs flock is released. The previous flow (SIGTERM → 3s → SIGKILL → return)
// raced loadAndResume's CH spawn against the kernel actually freeing CH's
// disk lock + api.sock — the new CH would then fail with
// `Failed to get Write lock for disk image` and die silently → failed-start.
func killCHAndWait(cmd *exec.Cmd, jailDir string) {
	if cmd != nil && cmd.Process != nil {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
		done := make(chan struct{})
		go func() { _, _ = cmd.Process.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			<-done   // ALWAYS wait for reap, no early return
		}
	}

	// Belt-and-braces: also kill any OTHER cloud-hypervisor processes whose
	// --api-socket points into this jailDir. The vms[] entry might track only
	// one Cmd handle, but a restart/recovery cycle (or a previous botched
	// pause) can leave a second CH running on the same jail — that ghost
	// holds the rootfs flock and a subsequent --restore hits AlreadyLocked
	// → failed-start. pgrep is cheap; ~5 ms.
	killOrphanCHForJail(jailDir)

	// CH may release the flock asynchronously (kernel close-on-exit). Poll the
	// rootfs file with a non-blocking exclusive flock until it succeeds, capped
	// at 10s. Without this, the next CH on the SAME jail dir hits
	// `AlreadyLocked` and exits → failed-start.
	rootfs := filepath.Join(jailDir, "rootfs.ext4")
	if _, err := os.Stat(rootfs); err == nil {
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			f, err := os.OpenFile(rootfs, os.O_RDWR, 0)
			if err != nil { time.Sleep(50 * time.Millisecond); continue }
			if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err == nil {
				_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
				f.Close()
				return
			}
			f.Close()
			time.Sleep(50 * time.Millisecond)
		}
		log.Printf("[host-agent] killCHAndWait: rootfs %s still locked after 10s; resume may fail with AlreadyLocked", rootfs)
	}
}

// killOrphanCHForJail finds and kills any cloud-hypervisor processes whose
// --api-socket sits inside the given jail directory. Used by killCHAndWait to
// catch ghost CH processes that escape the tracked Cmd handle.
func killOrphanCHForJail(jailDir string) {
	out, err := exec.Command("pgrep", "-af", "cloud-hypervisor").Output()
	if err != nil { return }
	for _, line := range strings.Split(string(out), "\n") {
		if line == "" || !strings.Contains(line, "/usr/local/bin/cloud-hypervisor") { continue }
		if !strings.Contains(line, jailDir) { continue }
		fields := strings.Fields(line)
		if len(fields) < 1 { continue }
		pid, _ := strconv.Atoi(fields[0])
		if pid <= 0 { continue }
		_ = syscall.Kill(pid, syscall.SIGKILL)
		// Best-effort reap; on Linux you can't waitpid on someone else's child,
		// but the parent (typically systemd or the previous host-agent) handles
		// the SIGCHLD. We just need the flock released, which the kernel does
		// on close-on-exit.
	}
}
