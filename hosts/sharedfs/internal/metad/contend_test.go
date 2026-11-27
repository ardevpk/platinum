package metad

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func TestCoolRowContend(t *testing.T) {
	base := time.Second
	now := int64(100 * time.Second)
	r, in := coolRow{}.afterRecall(base, true, now)
	if in || r.strikes != 1 || r.until != now+int64(base) {
		t.Fatalf("first recall: %+v %v", r, in)
	}
	// re-granted when the hold-down ended, recalled again at once
	now += int64(base + 100*time.Millisecond)
	r, in = r.afterRecall(base, true, now)
	if !in || r.cont != now || r.level != 1 || r.sole(base) != base {
		t.Fatalf("second recall: %+v %v", r, in)
	}
	// another recall of the same grant never strikes
	if r2, in := (coolRow{until: now, strikes: 1}).afterRecall(base, false, now+1); in || r2.strikes != 1 {
		t.Fatalf("same grant: %+v %v", r2, in)
	}
	// left the mode, re-contended at once: one recall, twice the window
	now += int64(5 * base)
	r = r.afterExit(now)
	r, in = r.afterRecall(base, true, now+int64(base/2))
	if !in || r.level != 2 || r.sole(base) != 2*base {
		t.Fatalf("re-entry: %+v %v", r, in)
	}
	// left alone a long while: forgiven
	r = r.afterExit(now)
	r, in = r.afterRecall(base, true, now+int64(20*base))
	if in || r.strikes != 1 || r.level != 0 {
		t.Fatalf("decay: %+v %v", r, in)
	}
	// an older metad's 8-byte row reads as a hold-down only
	if c := decCool(leBytes(now)); c.until != now || c.cont != 0 {
		t.Fatalf("old row: %+v", c)
	}
}

// contendEnv: A and B, a dir, and a helper that makes A lease it and B
// recall it with a create.
func contendEnv(t *testing.T, cool time.Duration) (*tenv, *tc, *tc, uint64, func(name string)) {
	e := newEnv(t, func(c *Config) { c.LeaseTTL, c.Cool = 1500*time.Millisecond, cool })
	a := e.dial("v", "A", false, "")
	b := e.dial("v", "B", false, "")
	d := a.ok(mkdir(root, "work")).Inode.Ino
	recall := func(name string) {
		t.Helper()
		gen := a.mustLease(d)
		flushed := make(chan *wire2.RespL, 1)
		fakeHolder(t, a, d, gen, nil, flushed)
		if r := b.do(create(d, name)); r.Errno != 0 {
			t.Fatalf("B create: %d %s", r.Errno, r.Detail)
		}
		<-flushed
	}
	return e, a, b, d, recall
}

// TestContendedAfterRepeatedRecalls: a dir re-leased right after its
// hold-down and recalled again by another writer is contended: no more
// grants while both write it, both write it in shared mode, no more recalls.
func TestContendedAfterRepeatedRecalls(t *testing.T) {
	const cool = 400 * time.Millisecond
	e, a, b, d, recall := contendEnv(t, cool)
	recall("x1")
	time.Sleep(cool + 50*time.Millisecond)
	recall("x2") // ping-pong: contended now
	if n := e.s.stats.contEnter.Load(); n != 1 {
		t.Fatalf("contended entries %d", n)
	}
	recalls := e.s.stats.recalls.Load()
	// both keep writing, alternately, for several hold-downs and windows
	until := time.Now().Add(4 * cool)
	for i := 0; time.Now().Before(until); i++ {
		w := a
		if i%2 == 1 {
			w = b
		}
		w.ok(create(d, fmt.Sprintf("s%d", i)))
		if r := w.lease(d); r.Errno != wire2.EBUSY {
			t.Fatalf("grant on a contended dir: %+v", r)
		} else if i > 0 && time.Since(until.Add(-4*cool)) > cool && !strings.Contains(r.Detail, "contended") {
			t.Fatalf("refusal after the hold-down is not the contended one: %s", r.Detail)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if n := e.s.stats.recalls.Load(); n != recalls {
		t.Fatalf("%d recalls while contended", n-recalls)
	}
	if e.s.stats.contExit.Load() != 0 {
		t.Fatal("left the contended mode while two clients wrote it")
	}
}

// TestContendedSoleWriterBackToExclusive: once one client has been the only
// writer for the window, its grant ends the mode; a recall right after puts
// the dir back at once, with a longer window.
func TestContendedSoleWriterBackToExclusive(t *testing.T) {
	const cool = 400 * time.Millisecond
	e, a, b, d, recall := contendEnv(t, cool)
	recall("x1")
	time.Sleep(cool + 50*time.Millisecond)
	recall("x2")
	// only A writes now; B stopped with its recall
	deadline := time.Now().Add(10 * cool)
	var granted uint64
	for i := 0; time.Now().Before(deadline); i++ {
		a.ok(create(d, fmt.Sprintf("a%d", i)))
		if r := a.lease(d); r.Errno == 0 {
			granted = r.Gen
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if granted == 0 {
		t.Fatal("sole writer never got the lease back")
	}
	if e.s.stats.contExit.Load() != 1 {
		t.Fatalf("exits %d", e.s.stats.contExit.Load())
	}
	// B writes again at once: one recall, contended again
	flushed := make(chan *wire2.RespL, 1)
	fakeHolder(t, a, d, granted, nil, flushed)
	b.ok(create(d, "back"))
	<-flushed
	if n := e.s.stats.contEnter.Load(); n != 2 {
		t.Fatalf("re-entry: contended entries %d", n)
	}
	t0 := time.Now()
	time.Sleep(cool + 50*time.Millisecond) // past the hold-down
	// the window is now 2x: a sole writer for 1x still waits
	for i := 0; time.Since(t0) < 2*cool-100*time.Millisecond; i++ {
		a.ok(create(d, fmt.Sprintf("b%d", i)))
		if r := a.lease(d); r.Errno != wire2.EBUSY {
			t.Fatalf("grant inside the doubled window: %+v", r)
		}
		time.Sleep(25 * time.Millisecond)
	}
	for i := 0; ; i++ {
		a.ok(create(d, fmt.Sprintf("c%d", i)))
		if r := a.lease(d); r.Errno == 0 {
			break
		}
		if time.Since(t0) > 6*cool {
			t.Fatal("sole writer not granted after the doubled window")
		}
		time.Sleep(25 * time.Millisecond)
	}
}

// TestContendedOtherWriterKeepsShared: a grant request from one writer is
// refused while another still writes the dir, after any window.
func TestContendedOtherWriterKeepsShared(t *testing.T) {
	const cool = 300 * time.Millisecond
	e, a, b, d, recall := contendEnv(t, cool)
	recall("x1")
	time.Sleep(cool + 50*time.Millisecond)
	recall("x2")
	// leases exist elsewhere (the normal case), so writes walk their fences
	c := e.dial("v", "C", false, "")
	c.mustLease(c.ok(mkdir(root, "celse")).Inode.Ino)
	// B writes in a subdir (still inside the contended dir's subtree)
	sub := b.ok(mkdir(d, "bsub")).Inode.Ino
	end := time.Now().Add(4 * cool)
	for i := 0; time.Now().Before(end); i++ {
		b.ok(create(sub, fmt.Sprintf("b%d", i)))
		if r := a.lease(d); r.Errno != wire2.EBUSY {
			t.Fatalf("A granted while B writes below: %+v", r)
		}
		time.Sleep(25 * time.Millisecond)
	}
	// a lease on B's own subdir is fine: nobody else writes there
	if r := b.lease(sub); r.Errno != 0 {
		t.Fatalf("lease on an uncontended subdir: %d %s", r.Errno, r.Detail)
	}
	_ = e
}

// TestContendedForgetsIdle: a tracked dir no two clients wrote for 8 x Cool
// is forgotten (the volume's writes stop noting walks); one two clients
// still write is kept.
func TestContendedForgetsIdle(t *testing.T) {
	base := time.Second
	var s contended
	now := int64(1000 * time.Second)
	s.enter(1, now, now, base, "A", "B")
	s.enter(2, now, now, base, "A", "B")
	for i := 1; i <= 10; i++ {
		now += int64(base)
		s.note(1, "A", now) // one writer only
		s.note(2, "A", now)
		s.note(2, "B", now) // two writers
	}
	if _, ok := s.m[1]; ok {
		t.Fatal("dir with one writer for 10 x Cool still tracked")
	}
	if _, ok := s.m[2]; !ok || s.n.Load() != 1 {
		t.Fatalf("dir two clients write was dropped (n %d)", s.n.Load())
	}
}
