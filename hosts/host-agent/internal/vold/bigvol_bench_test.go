//go:build linux

package vold

import (
	"bufio"
	"context"
	"math/rand/v2"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// What a mount, a commit and a cold open cost as the volume's LOGICAL size
// grows, with the data written held fixed: the costs that should follow the
// change and not the size. The image is sparse (a fresh epoch over an empty
// base), the stores are in memory, the index is a stand-in (volimg measures
// the index), so what is left is the daemon's own per-size work: the base
// map, the epoch files, the map segments and base.bin.
//
//	PT_BIGVOL=1 PT_BIGVOL_SIZES=100G,1T,10T,40T go test -run '^TestBigVolVold$' -v ./internal/vold
func TestBigVolVold(t *testing.T) {
	if os.Getenv("PT_BIGVOL") != "1" {
		t.Skip("PT_BIGVOL is not set")
	}
	sizes := os.Getenv("PT_BIGVOL_SIZES")
	if sizes == "" {
		sizes = "100G,1T"
	}
	for _, s := range strings.Split(sizes, ",") {
		size := parseBigSize(t, s)
		t.Run(s, func(t *testing.T) { bigVolVold(t, size) })
	}
}

func parseBigSize(t *testing.T, s string) int64 {
	mult := map[byte]int64{'G': 1 << 30, 'T': 1 << 40}
	n, err := strconv.ParseInt(s[:len(s)-1], 10, 64)
	if err != nil || mult[s[len(s)-1]] == 0 {
		t.Fatalf("bad size %q", s)
	}
	return n * mult[s[len(s)-1]]
}

// procStatus reads a field of /proc/self/status in MiB.
func procStatus(field string) int64 {
	f, err := os.Open("/proc/self/status")
	if err != nil {
		return -1
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if strings.HasPrefix(sc.Text(), field+":") {
			v, _ := strconv.ParseInt(strings.Fields(sc.Text())[1], 10, 64)
			return v >> 10
		}
	}
	return -1
}

// resetPeak starts a new peak RSS window (VmHWM).
func resetPeak() {
	runtime.GC()
	debug.FreeOSMemory()
	_ = os.WriteFile("/proc/self/clear_refs", []byte("5"), 0)
}

func diskUsed(path string) (apparent, used int64) {
	st, err := os.Stat(path)
	if err != nil {
		return -1, -1
	}
	if sys, ok := st.Sys().(*syscall.Stat_t); ok {
		used = sys.Blocks * 512
	}
	return st.Size(), used
}

func metaBytes(o *memObjects) (n int, bytes int64) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, b := range o.m {
		n++
		bytes += int64(len(b))
	}
	return
}

func bigVolVold(t *testing.T, size int64) {
	ctx := context.Background()
	rng := rand.New(rand.NewPCG(1, uint64(size)))
	resetPeak()
	t0 := time.Now()
	m, _, objs := newFastMount(t, size, false)
	open := time.Since(t0)
	ls := m.ls.Load()
	_, bp := epochPaths(m.dir, ls.active.id)
	bmApp, bmUsed := diskUsed(bp)
	t.Logf("open: %v, rss %d MiB (peak %d), base map %d MiB, epoch bitmap %d MiB (%d MiB on disk)",
		open, procStatus("VmRSS"), procStatus("VmHWM"), ls.base.heldBytes()>>20, bmApp>>20, bmUsed>>20)

	nb := size / BlockSize
	buf := make([]byte, 4096)
	commit := func(name string, writes []int64) {
		for _, off := range writes {
			for i := range buf {
				buf[i] = byte(rng.Uint32())
			}
			if err := m.writeAt(ctx, buf, off); err != nil {
				t.Fatal(err)
			}
		}
		n0, b0 := metaBytes(objs)
		resetPeak()
		var ms0 runtime.MemStats
		runtime.ReadMemStats(&ms0)
		t1 := time.Now()
		e := takeEpoch(t, m)
		res, err := m.commitEpoch(ctx, e)
		if err != nil {
			t.Fatal(err)
		}
		took := time.Since(t1)
		t2 := time.Now()
		m.baseWG.Wait()
		baseTook := time.Since(t2)
		var ms1 runtime.MemStats
		runtime.ReadMemStats(&ms1)
		n1, b1 := metaBytes(objs)
		baseApp, _ := diskUsed(filepath.Join(m.dir, "base.bin"))
		t.Logf("commit %s (%d writes): %v (+ base.bin %v, %d MiB), outcome %s, new metadata objects %d (%d KiB), alloc %d MiB, peak rss %d MiB",
			name, len(writes), took, baseTook, baseApp>>20, res.Outcome, n1-n0, (b1-b0)>>10, (ms1.TotalAlloc-ms0.TotalAlloc)>>20, procStatus("VmHWM"))
	}
	// One file changed: a 4 KiB write near the start.
	commit("1 file", []int64{4096 * 3})
	// 10k files changed, spread over the whole image (a tree written all over
	// a large filesystem: ext4 spreads directories across block groups).
	spread := make([]int64, 10000)
	for i := range spread {
		spread[i] = rng.Int64N(nb)*BlockSize + int64(rng.IntN(256))*4096
	}
	commit("10k files spread", spread)
	// 10k files changed in one 4 GiB region.
	local := make([]int64, 10000)
	for i := range local {
		local[i] = rng.Int64N(min(nb, SegmentBlocks))*BlockSize + int64(rng.IntN(256))*4096
	}
	commit("10k files local", local)

	// A cold open of the head on another host: image.json and every map
	// segment, before the first block can be read.
	head := m.snapshotState().BaseRef
	_ = head
	other := newTestMount(t, BlockSize)
	other.d.cfg.CP, other.d.cfg.Objects = m.d.cfg.CP, objs
	for _, sub := range []string{"images", "maps"} {
		_ = os.MkdirAll(filepath.Join(other.d.cfg.DataDir, sub), 0o700)
	}
	resetPeak()
	t3 := time.Now()
	img, desc, err := other.d.loadImage(ctx, "org", "vol_fast", head)
	if err != nil {
		t.Fatal(err)
	}
	segs := 0
	for _, s := range desc.Segments {
		if s != nil {
			segs++
		}
	}
	t.Logf("cold open: %v, %d of %d segments fetched (%d KiB), image.json %d B, map in memory %d MiB, peak rss %d MiB",
		time.Since(t3), segs, len(desc.Segments), segs*(12+32*SegmentBlocks)>>10, len(desc.Canonical()), img.heldBytes()>>20, procStatus("VmHWM"))
	resetPeak()
	t4 := time.Now()
	_ = img.Clone()
	t.Logf("clone of the map: %v", time.Since(t4))
}
