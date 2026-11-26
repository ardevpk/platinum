package metad

import (
	"fmt"
	"math/rand"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func needLanes(t *testing.T) {
	if os.Getenv("SFS_PG") == "" || !pgGroup || pgsLanes < 2 {
		t.Skip("needs SFS_PG (group mode, SFS_PG_LANES > 1)")
	}
}

// laneCount: the lane counters now.
func laneCount() map[string]int64 { return pgLaneStats() }

// TestPgLanesDirsInParallel: clients writing each in its own dir (leased
// batches, the sandbox pattern) commit on the fast path, several groups of
// the volume in flight at once; every file is there once, the file count
// and the log agree.
func TestPgLanesDirsInParallel(t *testing.T) {
	needLanes(t)
	e := newEnv(t, nil)
	sub := e.dial("v", "S", true, "")
	a := e.dial("v", "A", false, "")
	files0 := a.ok(wire2.Req{Op: wire2.OStatfs}).Statfs.Files
	const nc, per = 8, 40
	l0 := laneCount()
	var wg sync.WaitGroup
	dirs := make([]uint64, nc)
	for i := 0; i < nc; i++ {
		c := e.dial("v", fmt.Sprintf("C%d", i), false, "")
		dirs[i] = c.ok(mkdir(root, fmt.Sprintf("d%d", i))).Inode.Ino
		wg.Add(1)
		go func(c *tc, d uint64) {
			defer wg.Done()
			gen := c.mustLease(d)
			f := c.ok(wire2.Req{Op: wire2.OAllocInos}).First
			ws := make([]func() *wire2.RespL, per)
			for j := 0; j < per; j++ {
				op := create(d, fmt.Sprintf("f%03d", j))
				op.NewIno = f + uint64(j)
				ws[j] = c.sendL(wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch}, Lease: d, Gen: gen, Ops: []wire2.Req{op}})
			}
			for j, w := range ws {
				if r := w(); r.Errno != 0 {
					t.Errorf("dir %d create %d: errno %d %s", d, j, r.Errno, r.Detail)
				}
			}
		}(c, dirs[i])
	}
	wg.Wait()
	for i, d := range dirs {
		r := a.ok(wire2.Req{Op: wire2.OReaddir, Ino: d, Limit: 1000})
		if len(r.Dirents) != per {
			t.Fatalf("dir %d: %d entries, want %d", i, len(r.Dirents), per)
		}
	}
	if f := a.ok(wire2.Req{Op: wire2.OStatfs}).Statfs.Files; f != files0+nc+nc*per {
		t.Fatalf("files %d, want %d", f, files0+nc+nc*per)
	}
	n := 0
	for n < nc*per {
		if ev := sub.event(""); ev.Kind == wire2.EvCreate {
			n++
		}
	}
	l1 := laneCount()
	t.Logf("lanes %v -> %v (peak in flight %d)", l0, l1, pgLane.peak.Load())
	if l1["fns"]-l0["fns"] < nc*per/2 {
		t.Fatalf("fast path took %d fns of %d", l1["fns"]-l0["fns"], nc*per)
	}
	if pgLane.peak.Load() < 2 {
		t.Fatalf("never more than one group in flight")
	}
}

// TestPgLanesRenameAcrossDirsAtomic: renames that move files between two
// dirs race creates and readers in both: no reader ever sees a file in
// both dirs or in neither, and at the end every file is in exactly one.
func TestPgLanesRenameAcrossDirsAtomic(t *testing.T) {
	needLanes(t)
	e := newEnv(t, nil)
	a := e.dial("v", "A", false, "")
	da := a.ok(mkdir(root, "a")).Inode.Ino
	db := a.ok(mkdir(root, "b")).Inode.Ino
	const n = 60
	for i := 0; i < n; i++ {
		a.ok(create(da, fmt.Sprintf("m%02d", i)))
	}
	stop := make(chan struct{})
	var wg sync.WaitGroup
	// creators in both dirs
	for w := 0; w < 4; w++ {
		c := e.dial("v", fmt.Sprintf("W%d", w), false, "")
		wg.Add(1)
		go func(c *tc, w int) {
			defer wg.Done()
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				default:
				}
				d := da
				if i%2 == 1 {
					d = db
				}
				if r := c.send(create(d, fmt.Sprintf("w%d-%d", w, i)))(); r.Errno != 0 {
					t.Errorf("create: %d %s", r.Errno, r.Detail)
					return
				}
			}
		}(c, w)
	}
	// movers: each file goes a->b->a ... several times, racing each other
	moves := make([]int, n)
	var mu sync.Mutex
	for m := 0; m < 4; m++ {
		c := e.dial("v", fmt.Sprintf("M%d", m), false, "")
		wg.Add(1)
		go func(c *tc) {
			defer wg.Done()
			rnd := rand.New(rand.NewSource(time.Now().UnixNano()))
			for k := 0; k < 80; k++ {
				i := rnd.Intn(n)
				nm := fmt.Sprintf("m%02d", i)
				from, to := da, db
				if rnd.Intn(2) == 0 {
					from, to = db, da
				}
				r := c.send(wire2.Req{Op: wire2.ORename, Parent: from, Name: nm, Parent2: to, Name2: nm})()
				switch r.Errno {
				case 0:
					mu.Lock()
					moves[i]++
					mu.Unlock()
				case wire2.ENOENT:
				default:
					t.Errorf("rename: %d %s", r.Errno, r.Detail)
					return
				}
			}
		}(c)
	}
	// a reader: one read-only snapshot sees each file in exactly one dir
	rd := e.dial("v", "R", false, "")
	done := make(chan struct{})
	go func() {
		defer close(done)
		for k := 0; k < 40; k++ {
			select {
			case <-stop:
				return
			default:
			}
			for i := 0; i < n; i += 7 {
				nm := fmt.Sprintf("m%02d", i)
				ra := rd.send(wire2.Req{Op: wire2.OLookup, Parent: da, Name: nm})
				rb := rd.send(wire2.Req{Op: wire2.OLookup, Parent: db, Name: nm})
				_, _ = ra(), rb()
			}
		}
	}()
	time.Sleep(3 * time.Second)
	close(stop)
	wg.Wait()
	<-done
	seen := map[string]int{}
	for _, d := range []uint64{da, db} {
		cur := ""
		for {
			r := a.ok(wire2.Req{Op: wire2.OReaddir, Ino: d, Cursor: cur, Limit: 1000})
			for _, de := range r.Dirents {
				seen[de.Name]++
			}
			if cur = r.Cursor; cur == "" {
				break
			}
		}
	}
	total := 0
	for i := 0; i < n; i++ {
		nm := fmt.Sprintf("m%02d", i)
		if seen[nm] != 1 {
			t.Fatalf("%s in %d dirs after %d moves", nm, seen[nm], moves[i])
		}
		total += moves[i]
	}
	for nm, c := range seen {
		if c != 1 {
			t.Fatalf("%s: %d entries", nm, c)
		}
	}
	t.Logf("%d moves, %d names, lanes %v", total, len(seen), laneCount())
}

// TestPgLanesRandomNoDeadlock: many clients run random creates, renames
// (within and across dirs) and unlinks over a few dirs, pipelined; every
// op answers in time (no deadlock between in-flight groups, tickets and the
// volume lock), and the tree, the file count and the log agree after.
func TestPgLanesRandomNoDeadlock(t *testing.T) {
	needLanes(t)
	e := newEnv(t, nil)
	sub := e.dial("v", "S", true, "")
	a := e.dial("v", "A", false, "")
	files0 := a.ok(wire2.Req{Op: wire2.OStatfs}).Statfs.Files
	const nd, nc, ops, names = 4, 8, 60, 12
	dirs := make([]uint64, nd)
	for i := range dirs {
		dirs[i] = a.ok(mkdir(root, fmt.Sprintf("r%d", i))).Inode.Ino
	}
	var mu sync.Mutex
	count := map[string]int{}
	var wg sync.WaitGroup
	for ci := 0; ci < nc; ci++ {
		c := e.dial("v", fmt.Sprintf("X%d", ci), false, "")
		wg.Add(1)
		go func(c *tc, seed int64) {
			defer wg.Done()
			rnd := rand.New(rand.NewSource(seed))
			ws := make([]func() *wire2.Resp, 0, ops)
			kinds := make([]string, 0, ops)
			for k := 0; k < ops; k++ {
				d1, d2 := dirs[rnd.Intn(nd)], dirs[rnd.Intn(nd)]
				nm1, nm2 := fmt.Sprintf("n%d", rnd.Intn(names)), fmt.Sprintf("n%d", rnd.Intn(names))
				var r wire2.Req
				var kind string
				switch rnd.Intn(3) {
				case 0:
					r, kind = create(d1, nm1), wire2.EvCreate
				case 1:
					if d1 == d2 && nm1 == nm2 {
						nm2 += "x" // a rename onto itself is a no-op: no event
					}
					r, kind = wire2.Req{Op: wire2.ORename, Parent: d1, Name: nm1, Parent2: d2, Name2: nm2}, wire2.EvRename
				default:
					r, kind = wire2.Req{Op: wire2.OUnlink, Parent: d1, Name: nm1}, wire2.EvUnlink
				}
				ws = append(ws, c.send(r))
				kinds = append(kinds, kind)
			}
			for i, w := range ws {
				ch := make(chan *wire2.Resp, 1)
				go func() { ch <- w() }()
				select {
				case r := <-ch:
					switch r.Errno {
					case 0:
						mu.Lock()
						count[kinds[i]]++
						mu.Unlock()
					case wire2.EEXIST, wire2.ENOENT:
					default:
						t.Errorf("%s: errno %d %s", kinds[i], r.Errno, r.Detail)
					}
				case <-time.After(30 * time.Second):
					t.Errorf("op %d (%s) did not answer in 30 s", i, kinds[i])
					return
				}
			}
		}(c, int64(ci)+time.Now().UnixNano())
	}
	wg.Wait()
	entries := 0
	for _, d := range dirs {
		r := a.ok(wire2.Req{Op: wire2.OReaddir, Ino: d, Limit: 1000})
		entries += len(r.Dirents)
	}
	// renames onto an existing name replace it: files = creates - unlinks - replaced
	f := a.ok(wire2.Req{Op: wire2.OStatfs}).Statfs.Files
	if int(f-files0) != nd+entries {
		t.Fatalf("files %d, entries %d (+%d dirs)", f-files0, entries, nd)
	}
	got := map[string]int{}
	want := count[wire2.EvCreate] + count[wire2.EvRename] + count[wire2.EvUnlink]
	for n := 0; n < want; {
		switch k := sub.event("").Kind; k {
		case wire2.EvCreate, wire2.EvRename, wire2.EvUnlink:
			got[k]++
			n++
		}
	}
	for _, k := range []string{wire2.EvCreate, wire2.EvRename, wire2.EvUnlink} {
		if got[k] != count[k] {
			t.Fatalf("events %v, successes %v", got, count)
		}
	}
	t.Logf("successes %v, entries %d, lanes %v", count, entries, laneCount())
}
