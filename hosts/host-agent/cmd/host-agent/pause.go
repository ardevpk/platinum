package main

// Pause/resume — the stop/start lifecycle that preserves identity (IP,
// MAC, vsockCID, internal state) across a power cycle.
//
// pauseAndSave: snapshot the running CH to <jailDir>/stop-snap/, kill
// the CH process, free TAP + IP. The rootfs file stays on disk. The
// sandbox row stays in the DB; only state moves to 'stopped'.
//
// loadAndResume: re-reserve the IP slot, recreate the TAP with the
// same name + MAC, restart virtiofsd at the same socket path, then
// CH --restore from stop-snap. Same IP comes back, same vsock CID,
// same memory state. From the guest's perspective: like a host reboot
// where it kept its disk + identity.
//
// Critical sequence in loadAndResume:
//   1. Reserve IP (was released on pause)
//   2. Recreate TAP — same name + MAC so snapshot's net config matches
//   3. Unlink stale api.sock + vsock.sock (kernel doesn't auto-unlink
//      on process death; new bind() fails EADDRINUSE → CH silent exit
//      → failed-start)
//   4. Restart virtiofsd at same socket — snapshot config has its path
//      baked in; without this CH dies at restore with vhost-user error
//   5. CH --restore → resume → wait for guest ready

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"sync"
	"time"
)

// snapUploadLocks: per-sandbox mutex serializing pauseAndSave +
// its spawned S3-upload goroutine. Rapid /stop+/resume cycles
// previously raced: pause N's async uploader was still reading
// stop-snap/memory-ranges when pause N+1's `os.RemoveAll(snapDir)`
// rmkdir'd the dir. The uploader saw half-written bytes; the new
// snap was corrupted. With this mutex held from pause N's first
// fs op through its uploader's completion, pause N+1 blocks at
// its mu.Lock() until pause N's upload finishes (or fails). The
// cost is rapid-cycle latency proportional to upload time — but
// no data corruption, no orphan uploads.
//
// Mutex ownership is transferred: pauseAndSave acquires, then
// hands the unlock to the upload goroutine via defer. Production
// hibernation cycles (minutes-to-hours between stops) never
// contend on this mutex.
var snapUploadLocks sync.Map // sandboxID -> *sync.Mutex

func getSnapUploadLock(sandboxID string) *sync.Mutex {
	mu, _ := snapUploadLocks.LoadOrStore(sandboxID, &sync.Mutex{})
	return mu.(*sync.Mutex)
}

type stopSnapMeta struct {
	IP     string `json:"ip"`
	Mac    string `json:"mac"`
	Tap    string `json:"tap"`
	Rootfs string `json:"rootfs"`
	// Cpu + RamMb persisted at pause time so loadAndResume can recreate
	// the per-VM cgroup scope with the right caps. Older meta.json files
	// without these fields fall back to no-per-VM-cgroup launch.
	Cpu   int `json:"cpu,omitempty"`
	RamMb int `json:"ram_mb,omitempty"`
	// DiskOnly: no memory image was saved — resume must cold-boot the kept
	// rootfs instead of CH-restoring. Set for restore_clone-origin VMs
	// (warm forks): CH v52 cannot reliably RE-snapshot a UFFD-ondemand-
	// restored VM — the resulting stop-snap either hangs on restore
	// ("guest not ready post-resume") or resumes with corrupted memory
	// (files written before the stop missing). Verified live 2026-06-10,
	// 3/3 fork resnaps broken, cold-boot VMs' resnaps fine. Disk-only
	// trades process state (opencode restarts, ~2.5s boot) for data
	// correctness until the CH-side resnap fix ships.
	DiskOnly bool `json:"disk_only,omitempty"`
}

// chRemoteCtx runs `ch-remote --api-socket <apiSock> <args...>` bounded by
// timeout. ch-remote talks to CH over its API socket and CombinedOutput()
// blocks until the process exits, so a wedged VMM makes it hang forever — which
// would hang the calling lifecycle handler (the class of bug that stranded a
// sandbox 'stopping' ~11h; see pauseAndSave). The context kill guarantees the
// handler always returns; a DeadlineExceeded is surfaced as a distinct
// "(VMM wedged)" error so callers can fail fast instead of falling through.
func chRemoteCtx(apiSock string, timeout time.Duration, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "ch-remote",
		append([]string{"--api-socket", apiSock}, args...)...).CombinedOutput()
	if ctx.Err() == context.DeadlineExceeded {
		return out, fmt.Errorf("ch-remote %s timed out after %s (VMM wedged)", strings.Join(args, " "), timeout)
	}
	return out, err
}

func pauseAndSave(sandboxID string) error {
	vmsMu.Lock(); v, ok := vms[sandboxID]; vmsMu.Unlock()
	if !ok {
		// vms map lost the entry across a host-agent restart and recoverRunningVMs
		// missed it. Try to recover-on-demand from disk: if the sandbox dir + a live
		// api.sock are present, reconstruct the vmEntry from CH info and proceed.
		recovered, err := recoverOneFromDisk(sandboxID)
		if err != nil { return fmt.Errorf("sandbox %s not running on this host: %w", sandboxID, err) }
		v = recovered
	}

	// Serialize with any in-flight S3 upload for this sandbox before we
	// touch the snap dir. Without this, rapid /stop+/resume cycles race:
	// the previous pause's async uploader is still reading
	// stop-snap/memory-ranges when this pause's os.RemoveAll wipes it.
	// Release happens in the upload goroutine's defer below (or in the
	// !s3-configured branch at end of pauseAndSave).
	mu := getSnapUploadLock(sandboxID)
	mu.Lock()
	holdsMu := true
	defer func() { if holdsMu { mu.Unlock() } }()

	// Warm forks (restore_clone-origin, detectable by the clone's snap/ dir)
	// get DISK-ONLY stop semantics: CH v52 can't reliably re-snapshot a
	// UFFD-ondemand-restored VM (see stopSnapMeta.DiskOnly). Flush the guest
	// fs, keep the rootfs, skip the memory snapshot entirely; /start cold-
	// boots the kept disk.
	if _, ferr := os.Stat(filepath.Join(v.jailDir, "snap")); ferr == nil {
		_, _ = guestExec(sandboxID, []string{"sh", "-c", "sync"}, 10*time.Second)
		snapDir := filepath.Join(v.jailDir, "stop-snap")
		if err := os.RemoveAll(snapDir); err != nil { return err }
		if err := os.MkdirAll(snapDir, 0755); err != nil { return err }
		meta := stopSnapMeta{IP: v.ip, Mac: v.mac, Tap: v.tapName, Rootfs: filepath.Join(v.jailDir, "rootfs.ext4"), Cpu: v.cpu, RamMb: v.ramMb, DiskOnly: true}
		mb, _ := json.Marshal(meta)
		if err := os.WriteFile(filepath.Join(snapDir, "stop-meta.json"), mb, 0644); err != nil { return err }
		stopVMKeepDisk(sandboxID)
		log.Printf("[host-agent] sandbox %s stopped DISK-ONLY (warm-fork origin; memory snap skipped, resume = cold boot of kept rootfs)", sandboxID)
		return nil
	}

	// Wait for UFFD prefault to drain before invoking ch-remote pause.
	// Calling pause on a CH whose handler thread is still actively
	// faulting pages crashes the VMM (observed: CH process dies in
	// ~1 s, the resulting sandbox is unresumable). The patched CH
	// (v52.0 + upstream 6ef9b586158e) logs "UFFD handler: prefault
	// done in …" once the bg loop has fully materialized memory and
	// the handler can be torn down safely.
	//
	// 8 GiB takes ~60-120 s of prefault at typical S3 disk-read
	// rates; pt-base 768 MiB is ~3-8 s. 240 s is a generous ceiling
	// (covers up to 16 GiB) — if we hit it, the underlying CH is
	// likely stuck for other reasons and we proceed anyway, knowing
	// the snapshot may end up broken (which is no worse than today).
	waitForUFFDPrefault(v.jailDir, 240*time.Second)

	snapDir := filepath.Join(v.jailDir, "stop-snap")
	if err := os.RemoveAll(snapDir); err != nil { return err }
	if err := os.MkdirAll(snapDir, 0755); err != nil { return err }

	t := time.Now()
	// ch-remote talks to CH over its API socket; CombinedOutput() blocks until
	// the process exits, so a wedged guest/VMM (e.g. the UFFD resume-freeze —
	// CH alive but unresponsive) makes pause/snapshot hang FOREVER. That hangs
	// this command handler: it never sends a stateUpdate, the row strands
	// 'stopping' indefinitely while the stuck-cmd reaper marks the command
	// failed, and the VM leaks capacity (observed: a wedged guest stuck
	// 'stopping' ~11h, holding cpu/ram). Bound every ch-remote call so the
	// handler always returns within a known ceiling.
	chRemote := func(timeout time.Duration, args ...string) ([]byte, error) {
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()
		out, err := exec.CommandContext(ctx, "ch-remote",
			append([]string{"--api-socket", v.apiSock}, args...)...).CombinedOutput()
		if ctx.Err() == context.DeadlineExceeded {
			return out, fmt.Errorf("ch-remote %s timed out after %s (VMM wedged)", strings.Join(args, " "), timeout)
		}
		return out, err
	}

	if out, err := chRemote(30*time.Second, "pause"); err != nil {
		// Can't pause → the VMM is wedged; a graceful snapshot is impossible and
		// the VM is unusable. Force it down (bounded SIGTERM→SIGKILL via
		// killCHAndWait) so the host frees the slot and the row converges to
		// 'stopped' instead of stranding 'stopping'. Disk is preserved (keepDisk)
		// so the sandbox isn't destroyed — the missing stop-snap just means a
		// later /start fails cleanly rather than the VM leaking forever.
		log.Printf("[host-agent] sandbox %s: pause failed (%v: %s); force-tearing down wedged VM (disk kept)", sandboxID, err, out)
		stopVMKeepDisk(sandboxID)
		return nil
	}
	if out, err := chRemote(180*time.Second, "snapshot", "file://"+snapDir); err != nil {
		// Snapshot failed but pause succeeded — try to resume (bounded) so the
		// row returns to 'running' and the user can retry. If resume ALSO fails
		// the VM is wedged in a paused state: force it down rather than strand it.
		if _, rerr := chRemote(30*time.Second, "resume"); rerr != nil {
			log.Printf("[host-agent] sandbox %s: snapshot AND resume failed; force-tearing down (disk kept): snap=%v resume=%v", sandboxID, err, rerr)
			stopVMKeepDisk(sandboxID)
			return nil
		}
		return fmt.Errorf("snapshot: %w: %s", err, out)
	}

	meta := stopSnapMeta{IP: v.ip, Mac: v.mac, Tap: v.tapName, Rootfs: filepath.Join(v.jailDir, "rootfs.ext4"), Cpu: v.cpu, RamMb: v.ramMb}
	mb, _ := json.Marshal(meta)
	if err := os.WriteFile(filepath.Join(snapDir, "stop-meta.json"), mb, 0644); err != nil { return err }

	// Capture jailDir before stopVMKeepDisk clears the vmEntry — we need it
	// for the async S3 upload below.
	jailDirSnap := v.jailDir

	// Tear down the CH process and TAP. The rootfs file stays where it is so
	// loadAndResume can find it. The IP slot is freed; we'll re-reserve it on start.
	stopVMKeepDisk(sandboxID)
	log.Printf("[host-agent] sandbox %s paused+saved in %dms (snap=%s)", sandboxID, time.Since(t).Milliseconds(), snapDir)

	// Best-effort: ship rootfs + stop-snap to S3 via CAS so any host can
	// cross-host /resume without rsync. Strictly async — the /stop API
	// must not wait on S3 (multi-second for 8 GiB at the host's S3 link
	// speed; user expects /stop ≈ 1 s).
	//
	// If upload fails, the local stop-snap stays canonical: same-host
	// /resume works, and cross-host /resume falls back to the existing
	// rsync path via the absence of snap_refs in the DB. Refs only land
	// in the DB on full upload success.
	//
	// Feature-gated. Set PT_STOP_SNAP_S3=0 (or unset and ship no S3 env
	// at all) to opt out per-host while the feature rolls out.
	if s3Client != nil && os.Getenv("PT_STOP_SNAP_S3") != "0" {
		holdsMu = false // transfer ownership of mu to the upload goroutine
		go func() {
			defer mu.Unlock()
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
			defer cancel()
			refs, err := uploadVMDirToS3(ctx, sandboxID, jailDirSnap)
			if err != nil {
				log.Printf("[host-agent] sandbox %s snap→S3 failed (cross-host /resume will rsync): %v", sandboxID, err)
				return
			}
			// Only persist refs once BOTH the rootfs + memory manifests
			// landed (HasRootfs && HasMemory). Anything partial would
			// trick the migration path into thinking the sandbox can be
			// fully resumed from S3 when it actually can't.
			if !refs.HasRootfs() || !refs.HasMemory() {
				log.Printf("[host-agent] sandbox %s snap→S3 partial (rootfs=%v mem=%v), not persisting refs",
					sandboxID, refs.HasRootfs(), refs.HasMemory())
				return
			}
			if perr := postSnapRefs(sandboxID, refs); perr != nil {
				log.Printf("[host-agent] sandbox %s snap→S3 uploaded OK but CP POST failed: %v", sandboxID, perr)
			}
		}()
	}
	return nil
}

func loadAndResume(sandboxID string) (string, error) {
	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	snapDir := filepath.Join(jailDir, "stop-snap")
	mb, err := os.ReadFile(filepath.Join(snapDir, "stop-meta.json"))
	if err != nil { return "", fmt.Errorf("read stop-meta: %w", err) }
	var meta stopSnapMeta
	if err := json.Unmarshal(mb, &meta); err != nil { return "", err }

	// Disk-only stop (warm-fork origin — see stopSnapMeta.DiskOnly): there is
	// no memory image; cold-boot the kept rootfs. startVM reflink-clones its
	// rootfsPath into jailDir/rootfs.ext4, so move the kept disk aside first
	// (instant CoW; restored on failure so a retry is possible).
	if meta.DiskOnly {
		src := filepath.Join(jailDir, "rootfs-resume-src.ext4")
		live := filepath.Join(jailDir, "rootfs.ext4")
		if _, err := os.Stat(live); err == nil {
			if err := os.Rename(live, src); err != nil { return "", fmt.Errorf("disk-only resume: stage rootfs: %w", err) }
		} else if _, serr := os.Stat(src); serr != nil {
			return "", fmt.Errorf("disk-only resume: rootfs missing at %s", live)
		} // else: prior attempt already staged src — reuse it
		kernel := filepath.Join(dataRoot, "templates", "_kernel", "vmlinux")
		cid := uint32(3 + rand.Int31n(1<<30))
		ip, err := startVM(sandboxID, meta.Cpu, meta.RamMb, 0, 0, kernel, src, cid, nil)
		if err != nil {
			_ = os.Rename(src, live) // restore the disk for a retry
			return "", fmt.Errorf("disk-only resume boot: %w", err)
		}
		if !waitForGuestReady(sandboxID, guestReadyTimeout()) {
			stopVMKeepDisk(sandboxID)
			return "", fmt.Errorf("guest not ready post-resume (disk-only boot)")
		}
		_ = os.Remove(src)
		log.Printf("[host-agent] sandbox %s resumed DISK-ONLY (cold boot of kept rootfs, ip=%s)", sandboxID, ip)
		return ip, nil
	}

	t := time.Now()
	// Per-step breadcrumb: each step logs elapsed-from-t0 so the next
	// failure points at the exact stuck phase (TAP / vfsd / CH start /
	// api.sock-ready / resume / guest-ready) without strace.
	step := func(name string) { log.Printf("[host-agent] resume %s step=%s elapsed=%dms", sandboxID, name, time.Since(t).Milliseconds()) }

	// Reserve the IP slot (it was released on stop). Keep the index so the
	// error paths below can release it — otherwise a failed resume leaks the
	// slot until host-agent restart (slow pool drain over many failures).
	var hi, lo int
	ipIdx := -1
	if n, _ := fmt.Sscanf(meta.IP, "10.42.%d.%d", &hi, &lo); n == 2 {
		ipIdx = (hi << 8) | lo
		ipMu.Lock(); usedIPs[ipIdx] = true; ipMu.Unlock()
	}
	// Recreate TAP with the same name+MAC so the snapshot's net config matches.
	teardownTAP(meta.Tap) // best-effort cleanup of any zombie
	if err := setupTAP(meta.Tap, meta.Mac); err != nil {
		if ipIdx >= 0 { releaseIP(ipIdx) }
		return "", fmt.Errorf("setupTAP %s: %w", meta.Tap, err)
	}
	step("tap-ready")

	apiSock := filepath.Join(jailDir, "api.sock")
	// Unlink stale unix sockets left behind by the previous CH process.
	// pauseAndSave SIGTERM/SIGKILLs CH but the kernel does NOT auto-unlink the
	// bound file path on process death, so the new CH's bind() fails with
	// EADDRINUSE and exits silently → "CH died unexpectedly" → failed-start.
	// This was causing every snapshot/restore round-trip on the /stop+/start
	// path to flip the sandbox to failed-start.
	_ = os.Remove(apiSock)
	_ = os.Remove(filepath.Join(jailDir, "vsock.sock"))

	// Restart virtiofsd at a fresh per-restart socket path (see share.go for
	// why we don't reuse the old path). Then rewrite stop-snap/config.json's
	// fs[*].socket to point CH at the new path — otherwise --restore would
	// connect to the prior path and hit SocketConnect(NotFound).
	vfsdCmd, vfsdSock, vfsdErr := startVirtiofsd(sandboxID, jailDir)
	if vfsdErr != nil {
		log.Printf("[host-agent] resume %s: virtiofsd restart failed (proceeding): %v", sandboxID, vfsdErr)
	} else {
		if err := rewriteSnapFsSocket(filepath.Join(snapDir, "config.json"), vfsdSock); err != nil {
			log.Printf("[host-agent] resume %s: rewrite snap fs socket: %v", sandboxID, err)
		}
	}
	step("vfsd-ready")

	// Restore mode = UFFD ONDEMAND on patched CH (v52.0 + upstream
	// cherry-pick 6ef9b586158e). Userfaultfd lazy-loads guest memory:
	// CH spawns a handler thread that drains source-file pages in the
	// background while the VM CPUs run, so the resume returns as soon
	// as CH parses the snapshot header instead of waiting for the full
	// memcpy. Measured: kortix-8GB resume falls from ~9 s (copy) to
	// ~700-900 ms (UFFD).
	//
	// The "long-running UFFD VM dies at 200 s" failure we attributed
	// to UFFD memory corruption in the previous investigation was in
	// fact the reconciler-reaper bug (reconciler.ts:307). On hosts
	// where CP→host:18048 is unreachable (waw-3 had no vsock-proxy
	// drop-in / mTLS cert, every ping timed out), the reaper unconditionally
	// flipped every idle sandbox to failed-start at t+3-4 min.
	// Fix landed 2026-05-28 in invmAgent.ts / reconciler.ts: tri-state
	// pingInvm distinguishes 'guest-dead' from 'host-unreachable' and
	// the reaper now only counts 'guest-dead' toward the 3-miss reap
	// threshold. With that fix, healthy UFFD-restored VMs survive
	// indefinitely.
	args := []string{
		"--api-socket", apiSock,
		"--restore", "source_url=file://" + snapDir + ",resume=true,memory_restore_mode=ondemand",
		"--seccomp", "true",
	}
	cmd := launchCH(sandboxID, meta.Cpu, meta.RamMb, args)
	chLog := openLogShared(jailDir, "ch.log"); cmd.Stdout, cmd.Stderr = chLog, chLog
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		killVirtiofsd(vfsdCmd)
		teardownTAP(meta.Tap)
		if ipIdx >= 0 { releaseIP(ipIdx) }
		return "", fmt.Errorf("ch start: %w", err)
	}
	step("ch-spawned")
	// Track immediately so sweepOrphanCH doesn't reap us during the
	// api.sock-wait + resume window.
	vmsMu.Lock()
	vms[sandboxID] = &vmEntry{cmd: cmd, virtiofsdCmd: vfsdCmd, jailDir: jailDir, apiSock: apiSock, tapName: meta.Tap, ip: meta.IP, mac: meta.Mac, cpu: meta.Cpu, ramMb: meta.RamMb}
	vmsMu.Unlock()
	go watchCHExit(sandboxID, cmd)
	// CH v52 binds api.sock several hundred ms before the HTTP server is
	// ready to handle requests. A simple file-existence poll lets ch-remote
	// connect into a half-initialized server and the client returns
	// HttpApiClient(MissingProtocol). Poll with ping until 2xx, capped at 10 s.
	{
		deadline := time.Now().Add(10 * time.Second)
		for {
			if _, perr := chRemoteCtx(apiSock, 3*time.Second, "ping"); perr == nil { break }
			if time.Now().After(deadline) { stopVMKeepDisk(sandboxID); return "", fmt.Errorf("ch api.sock never reached pingable state") }
			time.Sleep(20 * time.Millisecond)
		}
	}
	step("api-pingable")
	if out, err := chRemoteCtx(apiSock, 30*time.Second, "resume"); err != nil {
		// A timeout means the VMM is wedged — fail fast (kill the half-resumed VM)
		// instead of falling through to a 30s waitForGuestReady that can't succeed
		// and would strand 'resuming'. A non-timeout "already running / not paused"
		// is benign (idempotent resume) and stays a warning.
		if strings.Contains(err.Error(), "VMM wedged") {
			stopVMKeepDisk(sandboxID)
			return "", fmt.Errorf("resume: %w", err)
		}
		if !strings.Contains(string(out), "VM is not Paused") && !strings.Contains(string(out), "Running") {
			log.Printf("[host-agent] resume warn: %s", out)
		}
	}
	step("ch-resumed")
	if !waitForGuestReady(sandboxID, 30*time.Second) {
		// Kill the half-resumed VM. Otherwise CH keeps running headless —
		// faulting in the full RAM image + running guest services, burning
		// ~1.5 cores with nobody managing it: it's tracked in vms[] so
		// sweepOrphanCH won't reap it, and watchCHExit never fires (CH never
		// exits). On a busy host this starves the next resume, which then also
		// times out and leaks another VM — a death spiral that saturates the
		// host (observed: 5+ failed-start kortix VMs at 150% CPU each, load 23
		// on a 12-core box). Keep the stop-snap on disk so /start can retry.
		stopVMKeepDisk(sandboxID)
		return "", fmt.Errorf("guest not ready post-resume")
	}
	log.Printf("[host-agent] sandbox %s resumed from stop-snap in %dms (ip=%s)", sandboxID, time.Since(t).Milliseconds(), meta.IP)
	return meta.IP, nil
}

// waitForUFFDPrefault polls jailDir/ch.log until the patched CH's
// "UFFD handler: prefault done in" line shows up — meaning the
// background page-fault drain finished and the handler thread has
// exited. Safe to call on any /resume path; cold-booted VMs never
// wrote that marker so we just hit the timeout (and proceed).
//
// Cheap: one os.ReadFile of a small log per 200 ms, capped at the
// caller's deadline. The log only grows on CH events so reads are
// usually <2 KiB. Returns silently — caller proceeds either way;
// missing prefault-done after timeout is treated as "either not a
// UFFD restore" OR "CH is stuck" and we let downstream surface the
// failure.
func waitForUFFDPrefault(jailDir string, timeout time.Duration) {
	chLog := filepath.Join(jailDir, "ch.log")
	deadline := time.Now().Add(timeout)
	tStart := time.Now()
	for {
		if data, err := os.ReadFile(chLog); err == nil {
			if strings.Contains(string(data), "UFFD handler: prefault done") {
				log.Printf("[host-agent] UFFD prefault drained in %dms (jail=%s)", time.Since(tStart).Milliseconds(), jailDir)
				return
			}
			// Also exit early if there's no UFFD handler line at all
			// AND the file is large enough that one should have been
			// logged by now (>2 s in). Cold-boot CH never logs UFFD.
			if !strings.Contains(string(data), "UFFD handler") && time.Since(tStart) > 2*time.Second {
				return
			}
		}
		if time.Now().After(deadline) {
			log.Printf("[host-agent] UFFD prefault wait timeout after %s (jail=%s) — proceeding anyway", timeout, jailDir)
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
}
