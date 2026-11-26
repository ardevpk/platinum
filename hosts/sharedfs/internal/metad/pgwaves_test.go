package metad

import (
	"fmt"
	"os"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// TestPgWaves (measurement, SFS_PG_WAVES=1): many clients on one volume,
// each with a leased dir three levels down sending batches (create +
// publish, rename, setattr) and unleased creates and getattrs in a shared
// dir, every store round trip 1 ms. Logs the pre-run waves per group and
// the key kinds each wave read.
func TestPgWaves(t *testing.T) {
	if os.Getenv("SFS_PG") == "" || os.Getenv("SFS_PG_WAVES") == "" {
		t.Skip("needs SFS_PG and SFS_PG_WAVES=1")
	}
	e := newEnv(t, nil)
	a := e.dial("v", "A", false, "")
	top := a.ok(mkdir(root, "top")).Inode.Ino
	mid := a.ok(mkdir(top, "mid")).Inode.Ino
	shared := a.ok(mkdir(mid, "shared")).Inode.Ino
	const nc, rounds = 32, 10
	cs := make([]*tc, nc)
	dirs := make([]uint64, nc)
	for i := range cs {
		cs[i] = e.dial("v", fmt.Sprintf("C%d", i), false, "")
		dirs[i] = a.ok(mkdir(mid, fmt.Sprintf("d%d", i))).Inode.Ino
	}
	pgTestTripDelay = time.Millisecond
	t.Cleanup(func() { pgTestTripDelay = 0 })
	h0 := pgWavesOut()
	tags0 := pgWaveTagsOut()
	trips0 := pgTrips.pre.Load()
	t0 := time.Now()
	var wg sync.WaitGroup
	var nops int64
	var mu sync.Mutex
	for i, c := range cs {
		wg.Add(1)
		go func(i int, c *tc) {
			defer wg.Done()
			d := dirs[i]
			gen := c.mustLease(d)
			for r := 0; r < rounds; r++ {
				f := c.ok(wire2.Req{Op: wire2.OAllocInos}).First
				var ops []wire2.Req
				for j := 0; j < 4; j++ {
					cr := create(d, fmt.Sprintf("f%d-%d", r, j))
					cr.NewIno = f + uint64(j)
					ops = append(ops, cr, wire2.Req{Op: wire2.OPublish, Ino: f + uint64(j), Size: 2, Data: []byte("hi")})
				}
				ops = append(ops, wire2.Req{Op: wire2.ORename, Parent: d, Name: fmt.Sprintf("f%d-0", r), Parent2: d, Name2: fmt.Sprintf("g%d", r)},
					wire2.Req{Op: wire2.OSetattr, Ino: f + 1, Set: wire2.SetSize, Size: 1})
				if br := c.batch(d, gen, ops...); br.Errno != 0 {
					t.Errorf("batch: %+v", br.Resp)
					return
				}
				x := c.ok(create(shared, fmt.Sprintf("s%d-%d", i, r))).Inode.Ino
				c.ok(wire2.Req{Op: wire2.OGetattr, Ino: x})
				mu.Lock()
				nops += int64(len(ops)) + 2
				mu.Unlock()
			}
		}(i, c)
	}
	wg.Wait()
	el := time.Since(t0)
	h := pgWavesOut()
	var groups, waves int64
	line := ""
	for i := range h {
		d := h[i] - h0[i]
		groups += d
		waves += d * int64(i)
		line += fmt.Sprintf(" %d:%d", i, d)
	}
	t.Logf("%d ops in %v (%.0f ops/s); groups %d, pre-run trips %d (%.1f per group); waves per group histogram%s",
		nops, el.Round(time.Millisecond), float64(nops)/el.Seconds(), groups, pgTrips.pre.Load()-trips0, float64(waves)/float64(max(groups, 1)), line)
	tags := pgWaveTagsOut()
	var ks []string
	for k, v := range tags {
		if v-tags0[k] > 0 {
			ks = append(ks, k)
		}
	}
	sort.Strings(ks)
	for _, k := range ks {
		t.Logf("  %s %d", k, tags[k]-tags0[k])
	}
}
