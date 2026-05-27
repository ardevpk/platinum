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
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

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

	snapDir := filepath.Join(v.jailDir, "stop-snap")
	if err := os.RemoveAll(snapDir); err != nil { return err }
	if err := os.MkdirAll(snapDir, 0755); err != nil { return err }

	t := time.Now()
	if out, err := exec.Command("ch-remote", "--api-socket", v.apiSock, "pause").CombinedOutput(); err != nil {
		return fmt.Errorf("pause: %w: %s", err, out)
	}
	if out, err := exec.Command("ch-remote", "--api-socket", v.apiSock, "snapshot", "file://"+snapDir).CombinedOutput(); err != nil {
		// best-effort resume; caller's row will stay 'running' since we returned error
		_ = exec.Command("ch-remote", "--api-socket", v.apiSock, "resume").Run()
		return fmt.Errorf("snapshot: %w: %s", err, out)
	}

	meta := stopSnapMeta{IP: v.ip, Mac: v.mac, Tap: v.tapName, Rootfs: filepath.Join(v.jailDir, "rootfs.ext4"), Cpu: v.cpu, RamMb: v.ramMb}
	mb, _ := json.Marshal(meta)
	if err := os.WriteFile(filepath.Join(snapDir, "stop-meta.json"), mb, 0644); err != nil { return err }

	// Tear down the CH process and TAP. The rootfs file stays where it is so
	// loadAndResume can find it. The IP slot is freed; we'll re-reserve it on start.
	stopVMKeepDisk(sandboxID)
	log.Printf("[host-agent] sandbox %s paused+saved in %dms (snap=%s)", sandboxID, time.Since(t).Milliseconds(), snapDir)
	return nil
}

func loadAndResume(sandboxID string) (string, error) {
	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	snapDir := filepath.Join(jailDir, "stop-snap")
	mb, err := os.ReadFile(filepath.Join(snapDir, "stop-meta.json"))
	if err != nil { return "", fmt.Errorf("read stop-meta: %w", err) }
	var meta stopSnapMeta
	if err := json.Unmarshal(mb, &meta); err != nil { return "", err }

	t := time.Now()
	// Reserve the IP slot (it was released on stop).
	var hi, lo int
	if n, _ := fmt.Sscanf(meta.IP, "10.42.%d.%d", &hi, &lo); n == 2 {
		ipMu.Lock(); usedIPs[(hi<<8)|lo] = true; ipMu.Unlock()
	}
	// Recreate TAP with the same name+MAC so the snapshot's net config matches.
	teardownTAP(meta.Tap) // best-effort cleanup of any zombie
	if err := setupTAP(meta.Tap, meta.Mac); err != nil {
		return "", fmt.Errorf("setupTAP %s: %w", meta.Tap, err)
	}

	apiSock := filepath.Join(jailDir, "api.sock")
	// Unlink stale unix sockets left behind by the previous CH process.
	// pauseAndSave SIGTERM/SIGKILLs CH but the kernel does NOT auto-unlink the
	// bound file path on process death, so the new CH's bind() fails with
	// EADDRINUSE and exits silently → "CH died unexpectedly" → failed-start.
	// This was causing every snapshot/restore round-trip on the /stop+/start
	// path to flip the sandbox to failed-start.
	_ = os.Remove(apiSock)
	_ = os.Remove(filepath.Join(jailDir, "vsock.sock"))

	// Restart virtiofsd at the SAME socket path before CH --restore. The CH
	// snapshot config references --fs socket=<jailDir>/virtiofs.sock; that
	// socket was unlinked when pauseAndSave killed the prior virtiofsd. If we
	// don't bring it back, CH starts then dies immediately with "VM could not
	// resume" because the vhost-user device can't connect. The share dir itself
	// is preserved across pause (stopVMKeepDisk doesn't remove jailDir/share).
	vfsdCmd, _, vfsdErr := startVirtiofsd(sandboxID, jailDir)
	if vfsdErr != nil {
		// Don't fail the whole resume — if the original sandbox was spawned by
		// an older host-agent it might not have a share dir and the snapshot
		// config might not include --fs at all. Let CH try; if it depended on
		// virtiofsd it'll die and we'll surface the failed-start cleanly.
		log.Printf("[host-agent] resume %s: virtiofsd restart failed (proceeding): %v", sandboxID, vfsdErr)
	}

	// CH v52 + memory_restore_mode=ondemand: userfaultfd-backed lazy restore.
	// The memory file is mmap'd, pages fault in on demand from a CH-internal
	// handler thread that also background-prefaults. resume=true skips the
	// separate ch-remote resume call (which on v51 was the 13 s blocker for
	// 8 GiB sandboxes; v51 eagerly read the whole memory file before
	// responding). With ondemand, --restore returns within ~100 ms regardless
	// of RAM size.
	args := []string{
		"--api-socket", apiSock,
		"--restore", "source_url=file://" + snapDir + ",memory_restore_mode=ondemand,resume=true",
		"--seccomp", "true",
	}
	cmd := launchCH(sandboxID, meta.Cpu, meta.RamMb, args)
	chLog := openLogShared(jailDir, "ch.log"); cmd.Stdout, cmd.Stderr = chLog, chLog
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		killVirtiofsd(vfsdCmd)
		teardownTAP(meta.Tap)
		return "", fmt.Errorf("ch start: %w", err)
	}
	// Track immediately so sweepOrphanCH doesn't reap us during the api.sock
	// wait window below.
	vmsMu.Lock()
	vms[sandboxID] = &vmEntry{cmd: cmd, virtiofsdCmd: vfsdCmd, jailDir: jailDir, apiSock: apiSock, tapName: meta.Tap, ip: meta.IP, mac: meta.Mac, cpu: meta.Cpu, ramMb: meta.RamMb}
	vmsMu.Unlock()
	go watchCHExit(sandboxID, cmd)
	// Wait for api.sock — v52 ondemand restore is fast but not instantaneous.
	for i := 0; i < 200; i++ {
		if _, err := os.Stat(apiSock); err == nil { break }
		time.Sleep(2 * time.Millisecond)
	}
	if !waitForGuestReady(sandboxID, 30*time.Second) {
		return "", fmt.Errorf("guest not ready post-resume")
	}
	log.Printf("[uffd-restore] %s resumed from stop-snap in %dms ram=%dM ip=%s mode=ondemand", sandboxID, time.Since(t).Milliseconds(), meta.RamMb, meta.IP)
	return meta.IP, nil
}
