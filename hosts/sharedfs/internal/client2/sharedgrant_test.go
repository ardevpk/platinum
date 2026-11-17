package client2

import (
	"sync"
	"syscall"
	"testing"
)

// A mutation that chose shared mode (no lease covered its dir) while a
// grant of that dir is in progress: the lease becomes active before the
// mutation is sent. The leased cache must then know the mutation's result:
// an O_EXCL create of the same name under the lease fails EEXIST (the
// swarm's ref lock: otherwise two sandboxes of one host both hold the lock
// and both update the ref from the same base).
func TestSharedOpRacingLeaseGrant(t *testing.T) {
	a, _, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "refs")
	var once sync.Once
	testBeforeShared = func(c *Client, dirs []uint64) {
		if c != a {
			return
		}
		once.Do(func() {
			a.requestLease(d, "busy")
			waitLease(t, a, d)
		})
	}
	defer func() { testBeforeShared = nil }()
	f, _, e := a.Create(d, "r.lock", 0o644, true, false)
	if e != 0 {
		t.Fatalf("first lock: %v", e)
	}
	f.Close()
	if l := a.leaseFor(d); l == nil || !l.usableNow() {
		t.Fatal("the lease is not active after the racing create")
	}
	if _, _, e := a.Create(d, "r.lock", 0o644, true, false); e != syscall.EEXIST {
		t.Fatalf("second O_EXCL create of the lock under the lease: errno %v, want EEXIST (the lease's cache missed the shared create)", e)
	}
}
