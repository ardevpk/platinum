package main

// Reapers + emergency-kill primitives. Three concerns in this file:
//
//   1. sweepOrphanCH — finds Cloud Hypervisor processes whose sandboxID
//      isn't in our vms[] map and SIGKILLs them. Runs at startup +
//      every 60 s. Catches CHs that survived a host-agent crash or a
//      DB-side delete that didn't propagate.
//
//   2. sweepOrphanTaps — finds dnah-{tap,clo,fork}-* tuntap devices that no live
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
		// Map socket back to sandboxID: /var/platinum/data/vms/<sandboxID>/api.sock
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

	// Inverse direction: a TRACKED VM whose jailDir vanished (manual rm, disk
	// cleanup gone wrong) is unmanageable — its vsock/api sockets are gone, the
	// 30s keepalive ensurer dials ENOENT forever, and no other reaper frees the
	// CH (it's tracked, so the orphan sweep above skips it). Reap it like a
	// stale VM: kill CH, drop the entry, tear down the TAP.
	vmsMu.Lock()
	tracked := make(map[string]string, len(vms))
	for id, v := range vms { tracked[id] = v.jailDir }
	vmsMu.Unlock()
	for id, dir := range tracked {
		if dir == "" { continue }
		if _, err := os.Stat(dir); os.IsNotExist(err) {
			log.Printf("[host-agent] sweepOrphanCH: jailDir %s vanished for tracked %s → reaping", dir, id)
			reapStaleVM(id)
		}
	}
}

// sweepOrphanTaps deletes dnah-{tap,clo,fork}-* tuntap devices that no live process has open.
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
		// Match only our per-VM TAPs (dnah-tap-/clo-/fork-), never the bridge
		// (pt-br0). The old "aec-" prefix here was a rename leftover that
		// matched NOTHING — so this sweep silently deleted zero orphans and
		// TAPs leaked unbounded (observed 47 orphans on one host).
		if !strings.HasPrefix(name, "dnah-tap-") &&
			!strings.HasPrefix(name, "dnah-clo-") &&
			!strings.HasPrefix(name, "dnah-fork-") {
			continue
		}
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

// sweepUnusedTemplateRootfs deletes /var/platinum/data/templates/<name>/rootfs.ext4
// files for templates that:
//   1. have no live VMs referencing them (no overlay in vms/<sbx>/ was
//      reflinked from this rootfs in the last hour — approximated via the
//      template dir's atime),
//   2. have a chunked manifest in S3 (so we can re-materialize on demand),
//   3. haven't been used in PT_TEMPLATE_EVICT_AFTER_HOURS hours (default 72).
//
// The cas-chunks dir is left alone — those are content-addressed and tiny
// per-chunk, so the dedup savings far outweigh the storage cost of keeping
// them warm. We only evict the reassembled rootfs.ext4 (256 MB - 8 GB per
// template), which can be rebuilt from local chunks in ~100 ms (zero-S3-
// fetch path) or from S3 in a couple seconds.
//
// Called from a 5-min ticker in main.go. Stays well below the live-spawn
// path's hot loops — no impact on tail latency for spawns.
func sweepUnusedTemplateRootfs() {
	evictAfterH, err := strconv.Atoi(os.Getenv("PT_TEMPLATE_EVICT_AFTER_HOURS"))
	if err != nil || evictAfterH <= 0 { evictAfterH = 72 }
	cutoff := time.Now().Add(-time.Duration(evictAfterH) * time.Hour)
	templatesDir := filepath.Join(dataRoot, "templates")
	entries, err := os.ReadDir(templatesDir)
	if err != nil { return }

	// Skip dirs that are referenced by any live VM rootfs.ext4 — check the
	// per-VM overlay dirs and read their reflink-source via the
	// filesystem's xfs_io / FIEMAP. Cheap approximation: any template
	// whose rootfs was touched in the last hour is "in use".
	recentCutoff := time.Now().Add(-1 * time.Hour)
	evicted := 0
	for _, e := range entries {
		if !e.IsDir() { continue }
		name := e.Name()
		if name == "_kernel" { continue }       // never evict the kernel dir
		rootfsPath := filepath.Join(templatesDir, name, "rootfs.ext4")
		fi, err := os.Stat(rootfsPath)
		if err != nil { continue }
		// Has it been used recently? mtime/atime works as a coarse proxy —
		// XFS reflink-copy bumps the SOURCE's atime when we read for the
		// reflink. If atime is unsupported by the mount (noatime), use
		// mtime as fallback.
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok { continue }
		lastTouchedNs := st.Atim.Nano()
		if lastTouchedNs == 0 { lastTouchedNs = fi.ModTime().UnixNano() }
		lastTouched := time.Unix(0, lastTouchedNs)
		if lastTouched.After(recentCutoff) { continue }  // touched in last hour, skip
		if lastTouched.After(cutoff) { continue }        // within retention window, skip
		// Final guard: don't evict if no S3 manifest sidecar exists (we
		// won't be able to re-materialize). The sidecar is written by the
		// CAS materializer after a successful download; its presence is a
		// proxy for "this template lives in S3".
		if _, sErr := os.Stat(rootfsPath + ".manifest-etag"); sErr != nil { continue }
		if err := os.Remove(rootfsPath); err != nil {
			log.Printf("[template-evict] %s: remove failed: %v", name, err)
			continue
		}
		_ = os.Remove(rootfsPath + ".manifest-etag")
		evicted++
		log.Printf("[template-evict] %s last-touched=%s (>%dh) → rootfs.ext4 removed (chunks kept for re-materialize)",
			name, lastTouched.Format(time.RFC3339), evictAfterH)
	}
	if evicted > 0 {
		log.Printf("[template-evict] freed %d template rootfs file(s)", evicted)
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
