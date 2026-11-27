package metad

import (
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func openReq(ino uint64) wire2.Req { return wire2.Req{Op: wire2.OGetattr, Ino: ino, CTO: true} }

// holderKind: how a fake holder answers the first request it receives.
type holderKind int

const (
	flushes     holderKind = iota // this build: flush, OFlushed, keep the lease
	releases                      // an older build: flush + release on any recall
	ignoresAll                    // dead: never answers anything
	ignoresFlsh                   // alive (renewing) but never answers a flush; releases on a recall
)

// cfHolder: A holds d with pending (acknowledged, unflushed) ops and answers
// per kind; got receives every request it saw.
func cfHolder(t *testing.T, a *tc, d, gen uint64, pending []wire2.Req, kind holderKind, got chan<- wire2.Recall, stop <-chan struct{}) {
	if kind == ignoresFlsh {
		go func() { // keep renewing: alive, only the flush is wedged
			for {
				select {
				case <-stop:
					return
				case <-time.After(200 * time.Millisecond):
					a.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}})
				}
			}
		}()
	}
	go func() {
		flushed := false
		for {
			var rc wire2.Recall
			select {
			case rc = <-a.rcall:
			case <-stop:
				return
			}
			got <- rc
			if rc.Ino != d || rc.Gen != gen {
				t.Errorf("request %+v, want dir %d gen %d", rc, d, gen)
			}
			switch {
			case kind == ignoresAll, kind == ignoresFlsh && rc.Flush:
				continue
			case kind == flushes && rc.Flush:
				if !flushed {
					if r := a.batch(d, gen, pending...); r.Errno != 0 {
						t.Errorf("flush batch: %d %s", r.Errno, r.Detail)
					}
					flushed = true
				}
				if r := a.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OFlushed, Ino: d}, Gen: gen, FlushSeq: rc.Seq}); r.Errno != 0 {
					t.Errorf("flushed: %d %s", r.Errno, r.Detail)
				}
			default: // a recall, or an older holder: flush and release
				if !flushed {
					a.batch(d, gen, pending...)
					flushed = true
				}
				a.unlease(d, gen)
			}
		}
	}()
}

// cfSetup: A has dir d with a committed file f (body "v0") and leases d,
// then closes f with body "v1" under the lease (acknowledged, not sent).
func cfSetup(t *testing.T, kind holderKind) (e *tenv, a, b *tc, d, f, gen uint64, got chan wire2.Recall) {
	e = newEnv(t, func(c *Config) { c.LeaseTTL, c.Cool = 1500*time.Millisecond, 3*time.Second })
	a = e.dial("v", "A", false, "")
	b = e.dial("v", "B", false, "")
	d = a.ok(mkdir(root, "w")).Inode.Ino
	cr := create(d, "f")
	f = a.ok(cr).Inode.Ino
	a.ok(wire2.Req{Op: wire2.OPublish, Ino: f, Size: 2, Data: []byte("v0")})
	gen = a.mustLease(d)
	got = make(chan wire2.Recall, 16)
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	cfHolder(t, a, d, gen, []wire2.Req{{Op: wire2.OPublish, Ino: f, Size: 2, Data: []byte("v1")}}, kind, got, stop)
	return
}

func wantBody(t *testing.T, r *wire2.Resp, body string) {
	t.Helper()
	if r.Errno != 0 || r.Inode == nil || string(r.Inode.Inline) != body {
		t.Fatalf("open: errno %d inode %+v, want body %q", r.Errno, r.Inode, body)
	}
}

// TestOpenFlushKeepsLease: an open of a file in another client's lease
// sees that client's acknowledged close, and the holder keeps its lease: no
// recall, no hold-down; its next batch commits under the same grant.
func TestOpenFlushKeepsLease(t *testing.T) {
	e, a, b, d, f, gen, got := cfSetup(t, flushes)
	t0 := time.Now()
	wantBody(t, b.do(openReq(f)), "v1")
	if rc := <-got; !rc.Flush || rc.Seq != 1 {
		t.Fatalf("holder got %+v, want a flush request", rc)
	}
	if d := time.Since(t0); d > time.Second {
		t.Fatalf("open waited %v for a flush", d)
	}
	if n := e.s.stats.recalls.Load(); n != 0 {
		t.Fatalf("%d recalls", n)
	}
	// still A's: same grant, its batches commit, a renew is not refused
	if r := a.lease(d); r.Errno != 0 || r.Gen != gen {
		t.Fatalf("A's lease after the flush: %+v", r)
	}
	if r := a.batch(d, gen, wire2.Req{Op: wire2.OPublish, Ino: f, Size: 2, Data: []byte("v2")}); r.Errno != 0 {
		t.Fatalf("A's batch after the flush: %d %s", r.Errno, r.Detail)
	}
	// a second open asks again (a new request: A may have acked more since)
	wantBody(t, b.do(openReq(f)), "v2")
	if rc := <-got; !rc.Flush || rc.Seq != 2 {
		t.Fatalf("second request %+v", rc)
	}
	// B's write still recalls, as before
	flushedCh := make(chan struct{})
	go func() { b.ok(create(d, "byb")); close(flushedCh) }()
	select {
	case rc := <-got:
		if rc.Flush {
			t.Fatalf("a write sent a flush request: %+v", rc)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no recall for B's write")
	}
	<-flushedCh
}

// TestOpenFlushOldHolderReleases: a holder that does not know flush
// requests releases (flushing first), and the open sees its close.
func TestOpenFlushOldHolderReleases(t *testing.T) {
	e, _, b, d, f, _, got := cfSetup(t, releases)
	wantBody(t, b.do(openReq(f)), "v1")
	<-got
	if l := decLease(leaseRow(t, e, d)); l != nil {
		t.Fatalf("lease still held after the release: %+v", l)
	}
}

// TestOpenFlushHolderDead: a holder that never answers (died with acked
// ops queued) holds the open only until its lease expires; the open then
// reads the committed state through the expired lease.
func TestOpenFlushHolderDead(t *testing.T) {
	_, _, b, _, f, _, got := cfSetup(t, ignoresAll)
	t0 := time.Now()
	wantBody(t, b.do(openReq(f)), "v0")
	if d := time.Since(t0); d > 4*time.Second {
		t.Fatalf("open took %v", d)
	}
	<-got
}

// TestOpenFlushWedgedEscalates: a live holder (renewing) whose flush never
// answers gets a recall after the wait, and the open completes with its
// close once it releases.
func TestOpenFlushWedgedEscalates(t *testing.T) {
	e, _, b, _, f, _, got := cfSetup(t, ignoresFlsh)
	wantBody(t, b.do(openReq(f)), "v1")
	if rc := <-got; !rc.Flush {
		t.Fatalf("first request %+v, want a flush", rc)
	}
	if rc := <-got; rc.Flush {
		t.Fatalf("second request %+v, want a recall", rc)
	}
	if e.s.stats.recalls.Load() != 1 {
		t.Fatalf("recalls %d", e.s.stats.recalls.Load())
	}
}

func leaseRow(t *testing.T, e *tenv, d uint64) []byte {
	t.Helper()
	e.s.mu.Lock()
	vol := e.s.vols["v"]
	e.s.mu.Unlock()
	r, err := e.s.kv.Read(func(tx Tx) (any, error) { return must(tx.Get(vol.k.lease(d))), nil })
	if err != nil {
		t.Fatal(err)
	}
	return r.([]byte)
}
