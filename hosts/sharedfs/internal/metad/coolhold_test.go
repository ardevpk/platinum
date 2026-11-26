package metad

import (
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func TestCoolNextStrikes(t *testing.T) {
	base := time.Second
	at := func(b []byte) (time.Duration, int64) { return time.Duration(leInt(b)), leInt(b[8:]) }
	now := int64(100 * time.Second)
	r := coolNext(nil, base, true, now)
	if u, s := at(r); u != time.Duration(now)+base || s != 1 {
		t.Fatalf("first: %v %d", u, s)
	}
	// re-contended right after the hold-down ended: twice as long
	now += int64(base + 100*time.Millisecond)
	r = coolNext(r, base, true, now)
	if u, s := at(r); u != time.Duration(now)+2*base || s != 2 {
		t.Fatalf("second: %v %d", u, s)
	}
	// another recall of the same grant: no strike
	r = coolNext(r, base, false, now+1)
	if _, s := at(r); s != 2 {
		t.Fatalf("same grant: strikes %d", s)
	}
	now += int64(2*base + 100*time.Millisecond)
	r = coolNext(r, base, true, now)
	now += int64(4*base + 100*time.Millisecond)
	r = coolNext(r, base, true, now)
	if u, s := at(r); s != coolMaxStrikes || u != time.Duration(now)+4*base {
		t.Fatalf("capped: %v %d", u, s)
	}
	// left alone longer than a hold-down: back to the base
	now += int64(20 * base)
	r = coolNext(r, base, true, now)
	if u, s := at(r); s != 1 || u != time.Duration(now)+base {
		t.Fatalf("decayed: %v %d", u, s)
	}
	// an 8-byte row of an older metad reads as one strike
	r = coolNext(leBytes(now+int64(base)), base, true, now+int64(base))
	if _, s := at(r); s != 2 {
		t.Fatalf("old row: strikes %d", s)
	}
}

// TestRecallHoldDownGrows: a dir re-leased right after its hold-down and
// recalled again is held down twice as long; a grant still waits only the
// hold-down, never a lease TTL.
func TestRecallHoldDownGrows(t *testing.T) {
	const cool = 600 * time.Millisecond
	e := newEnv(t, func(c *Config) { c.LeaseTTL, c.Cool = 1500*time.Millisecond, cool })
	a := e.dial("v", "A", false, "")
	b := e.dial("v", "B", false, "")
	d := a.ok(mkdir(root, "work")).Inode.Ino
	recall := func(name string) time.Time {
		t.Helper()
		gen := a.mustLease(d)
		flushed := make(chan *wire2.RespL, 1)
		fakeHolder(t, a, d, gen, nil, flushed)
		if r := b.do(create(d, name)); r.Errno != 0 {
			t.Fatalf("B create: %d %s", r.Errno, r.Detail)
		}
		<-flushed
		return time.Now()
	}
	t1 := recall("x1")
	if r := a.lease(d); r.Errno != wire2.EBUSY {
		t.Fatalf("re-grant during the hold-down: %+v", r)
	}
	time.Sleep(time.Until(t1.Add(cool + 50*time.Millisecond)))
	t2 := recall("x2") // re-leased at once, contended at once
	time.Sleep(time.Until(t2.Add(cool + 100*time.Millisecond)))
	if r := a.lease(d); r.Errno != wire2.EBUSY {
		t.Fatalf("second hold-down ended after one base: %+v", r)
	}
	time.Sleep(time.Until(t2.Add(2*cool + 100*time.Millisecond)))
	if r := a.lease(d); r.Errno != 0 {
		t.Fatalf("grant after the doubled hold-down: %d %s", r.Errno, r.Detail)
	}
}
