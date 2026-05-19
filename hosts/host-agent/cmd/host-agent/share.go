package main

// virtio-fs per-sandbox daemon. Spawned before CH starts; CH attaches it
// via `--fs tag=dnah-share,socket=<jailDir>/virtiofs.sock`. The guest
// mounts it at /mnt/dnah-share via dnah-init.
//
// We use --sandbox=none (no chroot/mount-ns) because the share dir is
// already locked down at file-mode level (chmod 0o775, owned by the
// host-agent user). --xattr + --posix-acl give us git-friendly POSIX
// semantics. --cache=auto trades a bit of host RAM for read throughput.

import (
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
)

func startVirtiofsd(sandboxID, jailDir string) (*exec.Cmd, string, error) {
	shareDir := filepath.Join(jailDir, "share")
	if err := os.MkdirAll(shareDir, 0o775); err != nil { return nil, "", err }
	sockPath := filepath.Join(jailDir, "virtiofs.sock")
	_ = os.Remove(sockPath)
	cmd := exec.Command("/usr/local/bin/virtiofsd",
		"--socket-path", sockPath,
		"--shared-dir", shareDir,
		"--sandbox", "none",
		"--cache", "auto",
		"--xattr",
		"--posix-acl",
	)
	lg := openLogShared(jailDir, "virtiofsd.log")
	cmd.Stdout, cmd.Stderr = lg, lg
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, "", fmt.Errorf("virtiofsd start: %w", err)
	}
	// Wait up to 2 s for the socket to appear (virtiofsd is fast — usually
	// <50 ms — but a cold-cache musl binary on a loaded host can be slower).
	for tries := 0; tries < 100; tries++ {
		if _, err := os.Stat(sockPath); err == nil {
			_ = os.Chmod(sockPath, 0o660)
			log.Printf("[host-agent] %s virtiofsd ready (pid=%d, share=%s)", sandboxID, cmd.Process.Pid, shareDir)
			return cmd, sockPath, nil
		}
		time.Sleep(20 * time.Millisecond)
	}
	_ = cmd.Process.Kill()
	return nil, "", fmt.Errorf("virtiofsd socket never appeared at %s", sockPath)
}

// killVirtiofsd terminates the per-sandbox virtio-fs daemon. SIGTERM the
// process group first (covers any helper threads), wait up to 500 ms,
// SIGKILL if still alive. Idempotent + no-op on nil.
func killVirtiofsd(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil { return }
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
	done := make(chan struct{})
	go func() { _, _ = cmd.Process.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(500 * time.Millisecond):
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		<-done
	}
}
