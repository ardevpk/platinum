package metad

import (
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A renew asked for its lock report (ReqL.LockReport) lists every lock
// entry it extended, one per (inode, lock space, owner); an entry that
// expired before it is not listed. A renew that does not ask (a client that
// predates the report) gets the answer it always got.
func TestRenewReportsRenewedLocks(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.LeaseTTL = time.Second })
	a := e.dial("lv", "A", false, "")
	f := a.ok(create(root, "f")).Inode.Ino
	g := a.ok(create(root, "g")).Inode.Ino
	report := func() *wire2.RespL {
		t.Helper()
		r := a.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}, LockReport: true})
		if r.Errno != 0 {
			t.Fatalf("renew: errno %d %s", r.Errno, r.Detail)
		}
		return r
	}
	if r := report(); !r.LockRep || len(r.Locks) != 0 || r.LockTTL != int64(time.Second) {
		t.Fatalf("report with no locks: %+v", r)
	}
	gr := a.doL(lockReq(f, wire2.LockFlock, "w", 0, 0, 1, false))
	if gr.Errno != 0 || gr.LockTTL != int64(time.Second) || gr.LockWait < 0 {
		t.Fatalf("grant: %+v", gr)
	}
	for _, q := range []wire2.ReqL{
		lockReq(f, wire2.LockPosix, "w", 0, 10, 2, false),
		lockReq(f, wire2.LockPosix, "r", 20, 10, 2, false), // a second entry of the same owner: listed once
		lockReq(g, wire2.LockOFD, "w", 0, 0, 3, false),
	} {
		if r := a.doL(q); r.Errno != 0 {
			t.Fatalf("lock: errno %d %s", r.Errno, r.Detail)
		}
	}
	want := map[wire2.LockRef]bool{
		{Ino: f, Kind: wire2.LockFlock, Owner: 1}: true,
		{Ino: f, Kind: wire2.LockPosix, Owner: 2}: true,
		{Ino: g, Kind: wire2.LockOFD, Owner: 3}:   true,
	}
	r := report()
	if !r.LockRep || len(r.Locks) != len(want) {
		t.Fatalf("report: %+v, want %v", r, want)
	}
	for _, l := range r.Locks {
		if !want[l] {
			t.Fatalf("report lists %+v, want %v", l, want)
		}
	}
	// a renew that does not ask: no report
	if r := a.renew(); r.Errno != 0 || r.LockRep || r.Locks != nil || r.LockTTL != 0 {
		t.Fatalf("renew without LockReport: %+v", r)
	}
	// released and expired entries are not listed
	a.doL(unlockReq(g, wire2.LockOFD, 0, 0, 3))
	if r := report(); len(r.Locks) != 2 {
		t.Fatalf("report after an unlock: %+v", r.Locks)
	}
	time.Sleep(1500 * time.Millisecond) // no renew: every entry expires
	if r := report(); !r.LockRep || len(r.Locks) != 0 {
		t.Fatalf("report after the entries expired: %+v", r.Locks)
	}
	b := e.dial("lv", "B", false, "")
	if r := b.doL(lockReq(f, wire2.LockFlock, "w", 0, 0, 9, false)); r.Errno != 0 {
		t.Fatalf("another client's lock of the expired flock: errno %d", r.Errno)
	}
}
