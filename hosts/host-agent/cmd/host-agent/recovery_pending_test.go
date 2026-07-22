package main

import (
	"sync"
	"testing"
	"time"
)

// NOTE: this package does not build on darwin (syscall.Stat_t.Atim), so these
// run in CI / on a Linux box. The decision logic they exercise indirectly has
// its own darwin-clean tests in internal/recovery.

func clearPending() {
	pendingMu.Lock()
	pendingVMs = map[string]*pendingVM{}
	pendingMu.Unlock()
}

func TestPendingLifecycle(t *testing.T) {
	clearPending()
	defer clearPending()

	if isPendingRecovery("sbx_a") {
		t.Fatal("empty registry reports a member")
	}
	if got := dropPending("sbx_a"); got != nil {
		t.Fatal("dropPending on an absent id must return nil")
	}

	addPending("sbx_a", &pendingVM{apiSock: "/vms/sbx_a/api.sock", ip: "10.42.1.2", ipOct: (1 << 8) | 2})
	if !isPendingRecovery("sbx_a") {
		t.Fatal("added id not reported as pending")
	}
	if ids := pendingIDs(); len(ids) != 1 || ids[0] != "sbx_a" {
		t.Fatalf("pendingIDs = %v, want [sbx_a]", ids)
	}

	// Idempotent: a second add must not reset the entry.
	first := pendingCopy("sbx_a").firstSeen
	time.Sleep(2 * time.Millisecond)
	addPending("sbx_a", &pendingVM{apiSock: "/other"})
	again := pendingCopy("sbx_a")
	if !again.firstSeen.Equal(first) || again.apiSock != "/vms/sbx_a/api.sock" {
		t.Fatalf("re-add clobbered the entry: %+v", again)
	}

	if n := bumpPendingAttempts("sbx_a"); n != 1 {
		t.Fatalf("bumpPendingAttempts = %d, want 1", n)
	}
	if n := bumpPendingAttempts("sbx_a"); n != 2 {
		t.Fatalf("bumpPendingAttempts = %d, want 2", n)
	}
	if n := bumpPendingAttempts("sbx_missing"); n != 0 {
		t.Fatalf("bump on an absent id = %d, want 0", n)
	}

	// pendingCopy must be a copy: mutating it cannot touch the registry.
	c := pendingCopy("sbx_a")
	c.attempts = 999
	if pendingCopy("sbx_a").attempts != 2 {
		t.Fatal("pendingCopy handed out a live pointer")
	}

	got := dropPending("sbx_a")
	if got == nil || got.ipOct != (1<<8)|2 {
		t.Fatalf("dropPending returned %+v", got)
	}
	if dropPending("sbx_a") != nil {
		t.Fatal("second dropPending must return nil")
	}
	if isPendingRecovery("sbx_a") || len(pendingIDs()) != 0 {
		t.Fatal("registry not empty after drop")
	}
}

func TestPendingConcurrentAddDrop(t *testing.T) {
	clearPending()
	defer clearPending()

	var wg sync.WaitGroup
	for i := 0; i < 32; i++ {
		id := "sbx_" + string(rune('a'+i%8))
		wg.Add(3)
		go func() { defer wg.Done(); addPending(id, &pendingVM{apiSock: "/s"}) }()
		go func() { defer wg.Done(); _ = pendingIDs() }()
		go func() { defer wg.Done(); _ = dropPending(id) }()
	}
	wg.Wait()
	// Drain whatever survived the race; the point is -race cleanliness.
	for _, id := range pendingIDs() {
		dropPending(id)
	}
	if len(pendingIDs()) != 0 {
		t.Fatal("registry not drained")
	}
}

func TestIsCHArgv0(t *testing.T) {
	if !isCHArgv0(chBinary) {
		t.Error("the hypervisor binary must count as proof of life")
	}
	if !isCHArgv0("/opt/bin/cloud-hypervisor") {
		t.Error("an alternately-installed hypervisor must count")
	}
	// The launcher wraps CH in systemd-run, whose own cmdline carries both the
	// binary path and the api.sock. It must not be mistaken for the VM.
	if isCHArgv0("/usr/bin/systemd-run") {
		t.Error("systemd-run must not count as proof of life")
	}
	if isCHArgv0("") {
		t.Error("empty argv0 must not count")
	}
}
