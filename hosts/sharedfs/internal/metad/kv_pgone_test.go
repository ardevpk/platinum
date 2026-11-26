package metad

import (
	"bytes"
	"encoding/binary"
	"sync/atomic"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func needOneCall(t *testing.T) {
	t.Helper()
	if !pgGroup {
		t.Skip("group mode")
	}
	if !pgOneCall.Load() {
		t.Fatal("sfs_group_check missing: the one-call path is off")
	}
}

// once runs f the first time the hook fires.
func once(f func()) func() {
	var done atomic.Bool
	return func() {
		if done.CompareAndSwap(false, true) {
			f()
		}
	}
}

// A group commits in one batch under the lock: no group-start round trip
// of its own, one commit batch per group.
func TestPgOneCallOneTrip(t *testing.T) {
	a, _, k := pgWatchPair(t)
	needOneCall(t)
	ok0, st0, c0 := pgTrips.oneOK.Load(), pgTrips.start.Load(), pgTrips.commit.Load()
	for i := 0; i < 20; i++ {
		if _, _, _, err := a.Update(func(tx Tx) (any, error) {
			tx.Get(k.inode(uint64(i)))
			tx.Set(k.inode(uint64(i)), []byte{byte(i)})
			tx.Add(k.stat("files"), 1)
			return nil, nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	if d := pgTrips.oneOK.Load() - ok0; d < 20 {
		t.Fatalf("one-call groups %d, want 20", d)
	}
	if d := pgTrips.start.Load() - st0; d != 0 {
		t.Fatalf("group-start round trips %d, want 0", d)
	}
	if d := pgTrips.commit.Load() - c0; d != 20 {
		t.Fatalf("commit batches %d, want 20", d)
	}
}

// Another metad commits to the volume between a group's pre-run and its
// lock. When what the group read is unchanged (heads moved, rows did not),
// the check passes in the same batch, for every kind of read; when a read
// changed, the fn runs again under the lock and answers on the new state.
func TestPgOneCallCheck(t *testing.T) {
	a, b, k := pgWatchPair(t)
	needOneCall(t)
	t.Cleanup(func() { testOneCallBeforeSend = nil })
	key, cnt, dir := k.inode(1), k.stat("files"), k.dirPrefix(7)
	if _, _, _, err := b.Update(func(tx Tx) (any, error) {
		tx.Set(key, []byte("v1"))
		tx.Set(cnt, leBytes(5))
		tx.Add(cnt, 2)
		tx.Set(k.dent(7, "a"), []byte("A"))
		tx.Set(k.dent(7, "b"), []byte("B"))
		return nil, nil
	}); err != nil {
		t.Fatal(err)
	}
	lo, hi := prefixRange(dir)
	// fn: reads a key, a delta counter, a counter on > 0, a dir range
	// (whole and limited, both ways); writes what it read
	fn := func(tx Tx) (any, error) {
		v := must(tx.Get(key))
		c := leInt(must(tx.SnapGet(cnt)))
		pos := snapPositive(tx, cnt)
		rows, _ := tx.GetRange(lo, hi, 0).Get()
		first, _ := tx.GetRange(lo, hi, 1).Get()
		last, _ := tx.GetRangeRev(lo, hi, 1).Get()
		out := []byte{}
		out = append(append(out, v...), byte(c), byte(pos), byte(len(rows)), first[0].Value[0], last[0].Value[0])
		tx.Set(k.inode(2), out)
		return out, nil
	}
	other := func(f func(tx Tx)) func() {
		return once(func() {
			if _, _, _, err := b.Update(func(tx Tx) (any, error) { f(tx); return nil, nil }); err != nil {
				t.Error(err)
			}
		})
	}
	run := func(name string, f func(tx Tx), want string, stale bool) {
		t.Helper()
		testOneCallBeforeSend = other(f)
		ok0, st0 := pgTrips.oneOK.Load(), pgTrips.oneStale.Load()
		r, _, _, err := a.Update(fn)
		if err != nil {
			t.Fatal(name, err)
		}
		if got := string(r.([]byte)); got != want {
			t.Fatalf("%s: answer %q want %q", name, got, want)
		}
		got, _ := a.Read(func(tx Tx) (any, error) { return must(tx.Get(k.inode(2))), nil })
		if string(got.([]byte)) != want {
			t.Fatalf("%s: stored %q want %q", name, got, want)
		}
		if gotStale := pgTrips.oneStale.Load() > st0; gotStale != stale {
			t.Fatalf("%s: fell back %v want %v (ok +%d)", name, gotStale, stale, pgTrips.oneOK.Load()-ok0)
		}
	}
	// heads moved, nothing read changed: kept
	run("unrelated", func(tx Tx) { tx.Set(k.inode(99), []byte("x")) }, "v1\x07\x01\x02AB", false)
	run("other delta", func(tx Tx) { tx.Add(k.stat("bytes"), 3) }, "v1\x07\x01\x02AB", false)
	// a read changed: run again on the state under the lock
	run("key", func(tx Tx) { tx.Set(key, []byte("v2")) }, "v2\x07\x01\x02AB", true)
	run("delta", func(tx Tx) { tx.Add(cnt, 1) }, "v2\x08\x01\x02AB", true)
	run("range", func(tx Tx) { tx.Set(k.dent(7, "c"), []byte("C")) }, "v2\x08\x01\x03AC", true)
	run("range row", func(tx Tx) { tx.Set(k.dent(7, "a"), []byte("Z")) }, "v2\x08\x01\x03ZC", true)
}

// The stamp chosen under the lock differs from the pre-run's (another
// metad's group with a later stamp committed first): the stamped writes
// get the real stamp in the same batch, and the answer carries it.
func TestPgOneCallMovedStamp(t *testing.T) {
	a, b, k := pgWatchPair(t)
	needOneCall(t)
	t.Cleanup(func() { testOneCallBeforeSend = nil })
	var otherStamp []byte
	testOneCallBeforeSend = once(func() {
		_, st, _, err := b.Update(func(tx Tx) (any, error) {
			tx.SetVersionstampedValue(k.inode(50), make([]byte, stampLen), 0)
			return nil, nil
		})
		if err != nil {
			t.Error(err)
		}
		otherStamp = st
	})
	m0 := pgTrips.oneMovedS.Load()
	logKey := cat(k.logPrefix(0), make([]byte, stampLen))
	_, st, _, err := a.Update(func(tx Tx) (any, error) {
		tx.SetVersionstampedValue(k.inode(51), cat(make([]byte, stampLen), []byte("rec")), 0)
		tx.SetVersionstampedKey(logKey, len(logKey)-stampLen, []byte("ev"))
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if pgTrips.oneMovedS.Load() == m0 {
		t.Fatal("the stamp did not move: the test did not test it")
	}
	if bytes.Compare(st, otherStamp) <= 0 {
		t.Fatalf("stamp %x not above the other group's %x", st, otherStamp)
	}
	r, _ := a.Read(func(tx Tx) (any, error) {
		v := must(tx.Get(k.inode(51)))
		lo, hi := prefixRange(k.logPrefix(0))
		rows, _ := tx.GetRange(lo, hi, 0).Get()
		return [2]any{v, rows}, nil
	})
	got := r.([2]any)
	if v := got[0].([]byte); !bytes.Equal(v, cat(st, []byte("rec"))) {
		t.Fatalf("stamped value %x want %x+rec", v, st)
	}
	rows := got[1].([]KVPair)
	if len(rows) != 1 || !bytes.HasSuffix(rows[0].Key, st) {
		t.Fatalf("stamped key %x want suffix %x", rows, st)
	}
	if binary.BigEndian.Uint16(st[8:]) != 0 {
		t.Fatalf("batch order %x", st)
	}
}

// The one-call batch commits but its answer is lost: the client's retry
// gets the stored result, and no event twice (TestIdempotentRetryAfterUnknownCommit
// through the Postgres group commit).
func TestPgOneCallUnknownCommit(t *testing.T) {
	e := newEnv(t, nil)
	if _, ok := e.kv.(*pgKV); !ok {
		t.Skip("needs SFS_PG")
	}
	needOneCall(t)
	t.Cleanup(func() { testOneCallUnknown = nil })
	sub := e.dial("v", "S", true, "")
	c := e.dial("v", "A", false, "")
	var lose atomic.Int32
	testOneCallUnknown = func() bool { return lose.Add(-1) == 0 }
	ok0 := pgTrips.oneOK.Load()
	lose.Store(1)
	r := c.do(create(root, "once"))
	if r.Errno != 0 || r.Stamp == "" {
		t.Fatalf("retried create returned %+v (want the stored success, not EEXIST)", r)
	}
	lose.Store(1)
	r2 := c.do(wire2.Req{Op: wire2.ORename, Parent: root, Name: "once", Parent2: root, Name2: "twice"})
	if r2.Errno != 0 {
		t.Fatalf("retried rename %+v", r2)
	}
	if pgTrips.oneOK.Load()-ok0 < 4 {
		t.Fatalf("one-call groups %d: the retries did not go through it", pgTrips.oneOK.Load()-ok0)
	}
	sub.event(wire2.EvCreate)
	sub.event(wire2.EvRename)
	c.ok(create(root, "marker"))
	if ev := sub.event(""); ev.Kind != wire2.EvCreate || ev.Name != "marker" {
		t.Fatalf("duplicate event from a retry: %+v", ev)
	}
}
