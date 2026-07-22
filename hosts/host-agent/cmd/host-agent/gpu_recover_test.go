package main

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// gpuTestEnv points dataRoot at a temp dir and resets every GPU global,
// restoring all of them afterwards. Never t.Parallel(): the globals are shared
// and CI runs -race.
func gpuTestEnv(t *testing.T, pool []string) string {
	t.Helper()
	oldRoot, oldPool := dataRoot, gpuPool
	oldInUse, oldConflicts, oldAssign := gpuInUse, gpuConflicts, vmGpuAssignments
	root := t.TempDir()
	dataRoot = root
	gpuPool = pool
	gpuInUse = map[string]string{}
	gpuConflicts = map[string][]string{}
	vmGpuAssignments = map[string][]string{}
	if err := os.MkdirAll(filepath.Join(root, "vms"), 0o755); err != nil {
		t.Fatalf("mkdir vms: %v", err)
	}
	t.Cleanup(func() {
		dataRoot, gpuPool = oldRoot, oldPool
		gpuInUse, gpuConflicts, vmGpuAssignments = oldInUse, oldConflicts, oldAssign
	})
	return root
}

func mkJail(t *testing.T, sandboxID string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dataRoot, "vms", sandboxID), 0o755); err != nil {
		t.Fatalf("mkdir jail %s: %v", sandboxID, err)
	}
}

func TestGPUMarkerRoundTrip(t *testing.T) {
	gpuTestEnv(t, nil)
	mkJail(t, "sbx_a")

	if got := readGPUMarker("sbx_a"); got != nil {
		t.Fatalf("missing marker should read nil, got %v", got)
	}
	want := []string{"0000:01:00.0", "0000:02:00.0"}
	writeGPUMarker("sbx_a", want)
	got := readGPUMarker("sbx_a")
	if len(got) != 2 || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("round trip: got %v want %v", got, want)
	}

	// Empty content, malformed JSON and a non-BDF entry all read as nil.
	p := gpuMarkerPath("sbx_a")
	for _, body := range []string{"", "not json", `["nope"]`, `[]`, `{"a":1}`} {
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		if got := readGPUMarker("sbx_a"); got != nil {
			t.Fatalf("body %q should read nil, got %v", body, got)
		}
	}
	// A mixed array keeps only the BDF-shaped entries.
	if err := os.WriteFile(p, []byte(`["nope","0000:03:00.0"]`), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := readGPUMarker("sbx_a"); len(got) != 1 || got[0] != "0000:03:00.0" {
		t.Fatalf("mixed array: got %v", got)
	}

	clearGPUMarker("sbx_a")
	if _, err := os.Stat(p); !os.IsNotExist(err) {
		t.Fatalf("marker should be gone, stat err=%v", err)
	}
	// Traversal-shaped ids are refused rather than escaping <dataRoot>/vms.
	writeGPUMarker("../evil", []string{"0000:01:00.0"})
	if readGPUMarker("../evil") != nil {
		t.Fatal("unsafe sandbox id should never round trip")
	}
}

func TestRecoverGPUReservationsAdopts(t *testing.T) {
	pool := []string{"0000:01:00.0", "0000:02:00.0"}
	gpuTestEnv(t, pool)
	mkJail(t, "sbx_a")
	mkJail(t, "sbx_b")
	writeGPUMarker("sbx_a", []string{pool[0]})
	writeGPUMarker("sbx_b", []string{pool[1]})

	recoverGPUReservations()

	if got := claimGPUs("sbx_c", 1); got != nil {
		t.Fatalf("pool is exhausted by recovered reservations, claim returned %v", got)
	}
	if gpuInUse[pool[0]] != "sbx_a" || gpuInUse[pool[1]] != "sbx_b" {
		t.Fatalf("owners wrong: %v", gpuInUse)
	}
}

func TestRecoverGPUReservationsPartialPool(t *testing.T) {
	pool := []string{"0000:01:00.0", "0000:02:00.0", "0000:03:00.0"}
	gpuTestEnv(t, pool)
	mkJail(t, "sbx_a")
	writeGPUMarker("sbx_a", []string{pool[0]})

	recoverGPUReservations()

	got := claimGPUs("sbx_c", 1)
	if len(got) != 1 || got[0] != pool[1] {
		t.Fatalf("claim should skip the held BDF and return %s, got %v", pool[1], got)
	}
}

func TestAdoptGPUsIdempotent(t *testing.T) {
	pool := []string{"0000:01:00.0", "0000:02:00.0"}
	gpuTestEnv(t, pool)

	adoptGPUs("sbx_a", []string{pool[0]})
	adoptGPUs("sbx_a", []string{pool[0]})

	if gpuInUse[pool[0]] != "sbx_a" {
		t.Fatalf("owner = %q", gpuInUse[pool[0]])
	}
	if len(gpuConflicts) != 0 {
		t.Fatalf("same-owner re-adopt must not conflict: %v", gpuConflicts)
	}
	if len(vmGpuAssignments["sbx_a"]) != 1 {
		t.Fatalf("assignments = %v", vmGpuAssignments["sbx_a"])
	}
	got := claimGPUs("sbx_c", 1)
	if len(got) != 1 || got[0] != pool[1] {
		t.Fatalf("claim should get the other BDF, got %v", got)
	}
}

func TestAdoptGPUsConflictQuarantines(t *testing.T) {
	pool := []string{"0000:01:00.0"}
	gpuTestEnv(t, pool)

	adoptGPUs("sbx_a", []string{pool[0]})
	adoptGPUs("sbx_b", []string{pool[0]})

	if gpuInUse[pool[0]] != "sbx_a" {
		t.Fatalf("incumbent must not be stolen, owner = %q", gpuInUse[pool[0]])
	}
	if len(gpuConflicts[pool[0]]) == 0 {
		t.Fatal("conflict not recorded")
	}
	if len(vmGpuAssignments["sbx_b"]) != 0 {
		t.Fatalf("conflicting claimant must get no assignment, got %v", vmGpuAssignments["sbx_b"])
	}
	// Even once the incumbent releases, the device stays quarantined.
	gpuPoolMu.Lock()
	delete(gpuInUse, pool[0])
	gpuPoolMu.Unlock()
	if got := claimGPUs("sbx_c", 1); got != nil {
		t.Fatalf("quarantined BDF must never be offered, got %v", got)
	}
}

func TestClaimGPUsRecordsOwner(t *testing.T) {
	pool := []string{"0000:01:00.0"}
	gpuTestEnv(t, pool)

	got := claimGPUs("sbx_a", 1)
	if len(got) != 1 {
		t.Fatalf("claim = %v", got)
	}
	if gpuInUse[got[0]] != "sbx_a" {
		t.Fatalf("owner = %q, want the sandbox id", gpuInUse[got[0]])
	}
}

func TestPausedBoxKeepsMarker(t *testing.T) {
	pool := []string{"0000:01:00.0"}
	gpuTestEnv(t, pool)
	mkJail(t, "sbx_a")
	writeGPUMarker("sbx_a", []string{pool[0]})

	// A pause keeps the jail dir and the marker: teardownVM's keepDisk branch
	// returns before any GPU release. Nothing clears it here.
	if _, err := os.Stat(gpuMarkerPath("sbx_a")); err != nil {
		t.Fatalf("marker must survive a pause: %v", err)
	}

	recoverGPUReservations()
	if gpuInUse[pool[0]] != "sbx_a" {
		t.Fatalf("paused box lost its reservation: %v", gpuInUse)
	}
	if got := claimGPUs("sbx_c", 1); got != nil {
		t.Fatalf("BDF held by a paused box must not be re-offered, got %v", got)
	}
}

func TestReapReleasesAdoptedGPU(t *testing.T) {
	pool := []string{"0000:01:00.0"}
	gpuTestEnv(t, pool)
	mkJail(t, "sbx_a")
	writeGPUMarker("sbx_a", []string{pool[0]})
	recoverGPUReservations()

	// The reap sequence from reapStaleVM, minus the rebind (it writes to /sys).
	vmGpuAssignmentsMu.Lock()
	bdfs, had := vmGpuAssignments["sbx_a"]
	if had {
		delete(vmGpuAssignments, "sbx_a")
	}
	vmGpuAssignmentsMu.Unlock()
	if !had {
		t.Fatal("adopted VM has no assignment to release")
	}
	gpuPoolMu.Lock()
	for _, bdf := range bdfs {
		delete(gpuInUse, bdf)
	}
	gpuPoolMu.Unlock()
	clearGPUMarker("sbx_a")

	if _, err := os.Stat(gpuMarkerPath("sbx_a")); !os.IsNotExist(err) {
		t.Fatalf("marker should be gone after a reap, stat err=%v", err)
	}
	got := claimGPUs("sbx_c", 1)
	if len(got) != 1 || got[0] != pool[0] {
		t.Fatalf("released BDF should be claimable again, got %v", got)
	}
}

// TestAdoptGPUsLockOrder hammers adoptGPUs against the teardown pattern
// (vmGpuAssignmentsMu held while releaseGPUs takes gpuPoolMu). go test -race
// does not detect deadlocks, so an inverted lock order is only caught here.
func TestAdoptGPUsLockOrder(t *testing.T) {
	pool := []string{"0000:01:00.0", "0000:02:00.0", "0000:03:00.0"}
	gpuTestEnv(t, pool)

	deadline := time.Now().Add(200 * time.Millisecond)
	var wg sync.WaitGroup
	wg.Add(2)
	// Adopter.
	go func() {
		defer wg.Done()
		for time.Now().Before(deadline) {
			for i, bdf := range pool {
				adoptGPUs(sandboxIDForIndex(i), []string{bdf})
			}
		}
	}()
	// Releaser, in teardownVM's order: vmGpuAssignmentsMu held while the
	// gpuPoolMu work (releaseGPUs) runs inside it.
	go func() {
		defer wg.Done()
		for time.Now().Before(deadline) {
			for i := range pool {
				id := sandboxIDForIndex(i)
				vmGpuAssignmentsMu.Lock()
				if bdfs, ok := vmGpuAssignments[id]; ok {
					gpuPoolMu.Lock()
					for _, b := range bdfs {
						delete(gpuInUse, b)
					}
					gpuPoolMu.Unlock()
					delete(vmGpuAssignments, id)
				}
				vmGpuAssignmentsMu.Unlock()
			}
		}
	}()

	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("adoptGPUs deadlocked against the teardown lock order")
	}
}

func sandboxIDForIndex(i int) string {
	return "sbx_lock_" + string(rune('a'+i))
}
