//go:build linux

package vold

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// TestSizeScale measures what a mount costs the host at one image size
// (VOLD_SIZESCALE_GIB): time and memory to open it, bitmap disk per epoch
// after 0, 1, 1000 and 100000 scattered 4 KiB writes, an epoch switch, the
// dirty scan of a small commit, and the commit's copy of the image map.
// Run one size per process so the RSS figures are the size's own.
func TestSizeScale(t *testing.T) {
	gib, _ := strconv.ParseInt(os.Getenv("VOLD_SIZESCALE_GIB"), 10, 64)
	if gib <= 0 {
		t.Skip("set VOLD_SIZESCALE_GIB")
	}
	size := gib << 30
	ctx := context.Background()
	rss := func() int64 {
		runtime.GC()
		f, _ := os.Open("/proc/self/status")
		defer f.Close()
		s := bufio.NewScanner(f)
		for s.Scan() {
			if strings.HasPrefix(s.Text(), "VmRSS:") {
				v, _ := strconv.ParseInt(strings.Fields(s.Text())[1], 10, 64)
				return v << 10
			}
		}
		return 0
	}
	bmDisk := func(dir string) (n int64) {
		ms, _ := filepath.Glob(filepath.Join(dir, "*.bitmap"))
		for _, p := range ms {
			var st unix.Stat_t
			if unix.Stat(p, &st) == nil {
				n += st.Blocks * 512
			}
		}
		return n
	}
	out := []string{fmt.Sprintf("gib=%d", gib)}
	add := func(k string, v any) { out = append(out, fmt.Sprintf("%s=%v", k, v)) }
	mib := func(n int64) string { return fmt.Sprintf("%.2fMiB", float64(n)/(1<<20)) }

	r0 := rss()
	t0 := time.Now()
	m := newTestMount(t, size)
	add("open", time.Since(t0).Round(time.Microsecond))
	add("open_rss", mib(rss()-r0))
	add("bm_open", mib(bmDisk(m.dir)))

	rnd := rand.New(rand.NewSource(7))
	nUnits := size / UnitSize
	p := bytes.Repeat([]byte{0xa5}, UnitSize)
	written := 0
	var wdur time.Duration
	for _, upto := range []int{1, 1000, 100000} {
		w0 := time.Now()
		for ; written < upto; written++ {
			if err := m.writeAt(ctx, p, rnd.Int63n(nUnits)*UnitSize); err != nil {
				t.Fatal(err)
			}
		}
		wdur += time.Since(w0)
		add(fmt.Sprintf("bm_w%d", upto), mib(bmDisk(m.dir)))
	}
	add("write_avg", (wdur / time.Duration(written)).Round(time.Nanosecond))
	add("rss_100k", mib(rss()-r0))

	t0 = time.Now()
	if _, err := m.switchEpoch(false); err != nil {
		t.Fatal(err)
	}
	add("switch", time.Since(t0).Round(time.Microsecond))
	big := m.ls.Load().frozen[0]
	t0 = time.Now()
	nd := len(big.bm.dirtyBlocks())
	add("scan_100k", time.Since(t0).Round(time.Microsecond))
	add("dirty_100k", nd)

	// A small commit: one write in the next epoch.
	if err := m.writeAt(ctx, p, (nUnits/2)*UnitSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.switchEpoch(false); err != nil {
		t.Fatal(err)
	}
	small := m.ls.Load().frozen[0]
	t0 = time.Now()
	for i := 0; i < 10; i++ {
		small.bm.dirtyBlocks()
	}
	add("scan_small", (time.Since(t0) / 10).Round(time.Microsecond))
	add("bm_all3", mib(bmDisk(m.dir)))

	r1 := rss()
	t0 = time.Now()
	c := m.ls.Load().base.Clone()
	add("map_clone", time.Since(t0).Round(time.Microsecond))
	add("map_clone_rss", mib(rss()-r1))
	runtime.KeepAlive(c)
	t.Log("SIZESCALE " + strings.Join(out, " "))
	fmt.Println("SIZESCALE " + strings.Join(out, " "))
}

func benchBitmap(b *testing.B, nBlocks int64, next func(i int, n int64) int64) {
	bm, err := openBitmap(filepath.Join(b.TempDir(), "bm"), nBlocks)
	if err != nil {
		b.Fatal(err)
	}
	defer bm.close()
	n := bm.nUnits
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		u := next(i, n)
		bm.setWritten(u, u+1)
		bm.state(u)
	}
}

// The write path's bitmap update (setWritten and the state check) on a 1 TiB
// image: sequential units, random units, and random units on an epoch
// already holding them (no first touch).
func BenchmarkBitmapSetSeq(b *testing.B) {
	benchBitmap(b, (1<<40)/BlockSize, func(i int, n int64) int64 { return int64(i) % n })
}

func BenchmarkBitmapSetRand(b *testing.B) {
	r := rand.New(rand.NewSource(1))
	benchBitmap(b, (1<<40)/BlockSize, func(i int, n int64) int64 { return r.Int63n(n) })
}

func BenchmarkBitmapState(b *testing.B) {
	bm, err := openBitmap(filepath.Join(b.TempDir(), "bm"), (1<<40)/BlockSize)
	if err != nil {
		b.Fatal(err)
	}
	defer bm.close()
	r := rand.New(rand.NewSource(1))
	us := make([]int64, 1<<16)
	for i := range us {
		us[i] = r.Int63n(bm.nUnits)
		bm.setWritten(us[i], us[i]+1)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		bm.state(us[i&(len(us)-1)])
	}
}

// A first write into a new 64 MiB region of a 64 TiB image each time (the
// leaf layout allocates a page there).
func BenchmarkBitmapFirstTouch(b *testing.B) {
	nBlocks := int64(64<<40) / BlockSize
	benchBitmap(b, nBlocks, func(i int, n int64) int64 { return (int64(i) * 64 * unitsPerBlock) % n })
}

// The whole write path of a 4 KiB write on a 1 TiB mount.
func BenchmarkMountWrite4K(b *testing.B) {
	for _, mode := range []string{"seq", "rand"} {
		b.Run(mode, func(b *testing.B) {
			m := newTestMount(b, 1<<40)
			p := bytes.Repeat([]byte{1}, UnitSize)
			r := rand.New(rand.NewSource(1))
			n := int64(1<<40) / UnitSize
			ctx := context.Background()
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				u := int64(i) % n
				if mode == "rand" {
					u = r.Int63n(n)
				}
				if err := m.writeAt(ctx, p, u*UnitSize); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

// mapScaleFill fills an image of nb blocks for TestMapScale:
//
//	empty  every segment a hole
//	1pct   1% of the blocks present, spread over 5% of the segments
//	ext4   two blocks in every segment (what a fresh mkfs.ext4 leaves:
//	       ~537 blocks over all 256 segments of 1 TiB)
func mapScaleFill(nb int64, fill string) map[int64]Sha {
	out := map[int64]Sha{}
	nseg := (nb + SegmentBlocks - 1) / SegmentBlocks
	put := func(blk int64) {
		var s Sha
		copy(s[:], fmt.Sprintf("blk%020d", blk))
		s[31] = 1
		out[blk] = s
	}
	switch fill {
	case "1pct":
		segs := max(nseg/20, 1)
		per := max(nb/100/segs, 1)
		r := rand.New(rand.NewSource(1))
		for i := int64(0); i < segs; i++ {
			si := i * nseg / segs
			lo := si * SegmentBlocks
			n := min(nb-lo, SegmentBlocks)
			for _, j := range r.Perm(int(n))[:min(per, n)] {
				put(lo + int64(j))
			}
		}
	case "ext4":
		for si := int64(0); si < nseg; si++ {
			put(si * SegmentBlocks)
			if b := si*SegmentBlocks + SegmentBlocks/2; b < nb {
				put(b)
			}
		}
	}
	return out
}

// writeMapScaleImage stores the image's segments and image.json in d's local
// caches (where loadImage reads them) and returns its commit.
func writeMapScaleImage(t testing.TB, d *Daemon, nb int64, blocks map[int64]Sha) CommitRef {
	nseg := int((nb + SegmentBlocks - 1) / SegmentBlocks)
	bySeg := map[int][]int64{}
	for b := range blocks {
		bySeg[int(b/SegmentBlocks)] = append(bySeg[int(b/SegmentBlocks)], b)
	}
	desc := &ImageDesc{V: 1, BlockSize: BlockSize, SizeBytes: nb * BlockSize, SegmentBlocks: SegmentBlocks, Segments: make([]*string, nseg), FS: ImageFS{Type: "ext4", BlockSize: 4096}, NonZeroBlocks: int64(len(blocks))}
	for si, bs := range bySeg {
		lo := int64(si) * SegmentBlocks
		shas := make([]Sha, min(nb-lo, SegmentBlocks))
		for _, b := range bs {
			shas[b-lo] = blocks[b]
		}
		body := EncodeSegment(shas)
		h := sum(body).String()
		desc.Segments[si] = &h
		if err := os.WriteFile(filepath.Join(d.cfg.DataDir, "maps", h), body, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	raw := desc.Canonical()
	sha := sum(raw).String()
	if err := os.WriteFile(filepath.Join(d.cfg.DataDir, "images", sha), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return CommitRef{CommitID: "vc_scale", ImageSha: sha, SizeBytes: nb * BlockSize}
}

type memSnap struct {
	heap, total uint64
	rss         int64
}

func snapMem() memSnap {
	runtime.GC()
	debug.FreeOSMemory()
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	s := memSnap{heap: ms.HeapAlloc, total: ms.TotalAlloc}
	if b, err := os.ReadFile("/proc/self/status"); err == nil {
		for _, l := range strings.Split(string(b), "\n") {
			if strings.HasPrefix(l, "VmRSS:") {
				v, _ := strconv.ParseInt(strings.Fields(l)[1], 10, 64)
				s.rss = v << 10
			}
		}
	}
	return s
}

// TestMapScale measures what the in-memory image map costs at one image
// size (VOLD_MAPSCALE_GIB) and fill (VOLD_MAPSCALE_FILL: empty, 1pct,
// ext4): open (loadImage from the local caches, then base.bin as Daemon.create
// writes it), recovery (loadBase from base.bin), a commit's map work for 1,
// 100 and 10000 dirty blocks (clone, set, describe; then its base.bin
// write), prewarm's allocation (empty images: no block to fetch), and the
// cost of one lookup and one update. Run one configuration per process.
func TestMapScale(t *testing.T) {
	gib, _ := strconv.ParseInt(os.Getenv("VOLD_MAPSCALE_GIB"), 10, 64)
	if gib <= 0 {
		t.Skip("set VOLD_MAPSCALE_GIB")
	}
	fill := os.Getenv("VOLD_MAPSCALE_FILL")
	if fill == "" {
		fill = "empty"
	}
	nb := gib << 30 / BlockSize
	ctx := context.Background()
	dir := t.TempDir()
	d := &Daemon{cfg: Config{Store: &memStore{m: map[string][]byte{}}, DataDir: dir}, mounts: map[string]*Mount{}, raSem: make(chan struct{}, 8), l2: newL2Tier(ctx, nil), s3Queue: make(chan fastAckPut, 8)}
	l1, err := NewL1(filepath.Join(dir, "l1"), 0)
	if err != nil {
		t.Fatal(err)
	}
	d.l1 = l1
	d.ctx, d.cancel = context.WithCancel(ctx)
	defer d.cancel()
	for _, sub := range []string{"images", "maps", "m"} {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	blocks := mapScaleFill(nb, fill)
	ref := writeMapScaleImage(t, d, nb, blocks)
	present := make([]int64, 0, len(blocks))
	for b := range blocks {
		present = append(present, b)
	}
	out := []string{"MAPSCALE", fmt.Sprintf("gib=%d", gib), "fill=" + fill, fmt.Sprintf("present=%d", len(blocks))}
	add := func(k string, v any) { out = append(out, fmt.Sprintf("%s=%v", k, v)) }
	mib := func(n int64) string { return fmt.Sprintf("%.2fMiB", float64(n)/(1<<20)) }
	ms := func(d time.Duration) string { return fmt.Sprintf("%.3fms", float64(d.Nanoseconds())/1e6) }
	defer func() { fmt.Println(strings.Join(out, " ")) }()

	// Open: the map from its segments, then base.bin.
	s0 := snapMem()
	t0 := time.Now()
	img, _, err := d.loadImage(ctx, "org", "vol", ref)
	if err != nil {
		t.Fatal(err)
	}
	add("open_load", ms(time.Since(t0)))
	s1 := snapMem()
	add("open_heap", mib(int64(s1.heap)-int64(s0.heap)))
	add("open_rss", mib(s1.rss-s0.rss))
	add("open_alloc", mib(int64(s1.total-s0.total)))
	mdir := filepath.Join(dir, "m")
	t0 = time.Now()
	if err := writeBase(mdir, img, ref.ImageSha, false); err != nil {
		t.Fatal(err)
	}
	add("open_basebin", ms(time.Since(t0)))
	var st unix.Stat_t
	if unix.Stat(filepath.Join(mdir, "base.bin"), &st) == nil {
		add("basebin_size", mib(st.Size))
		add("basebin_disk", mib(st.Blocks*512))
	}
	s2 := snapMem()
	add("open_basebin_alloc", mib(int64(s2.total-s1.total)))
	img = nil

	// Recovery: the map from base.bin.
	s0 = snapMem()
	t0 = time.Now()
	base, err := d.loadBase(mdir, mountState{BaseRef: ref, OrgID: "org", VolumeID: "vol"})
	if err != nil {
		t.Fatal(err)
	}
	add("recover", ms(time.Since(t0)))
	s1 = snapMem()
	add("recover_heap", mib(int64(s1.heap)-int64(s0.heap)))
	add("recover_alloc", mib(int64(s1.total-s0.total)))

	// A commit's map work: clone, set k blocks, describe; then base.bin.
	r := rand.New(rand.NewSource(2))
	for _, k := range []int{1, 100, 10000} {
		targets := make([]int64, k)
		for i := range targets {
			if len(present) > 0 && i%2 == 0 {
				targets[i] = present[r.Intn(len(present))]
			} else {
				targets[i] = r.Int63n(nb)
			}
		}
		s0 = snapMem()
		t0 = time.Now()
		next := base.Clone()
		tClone := time.Since(t0)
		dirty := map[int]bool{}
		for i, b := range targets {
			var s Sha
			copy(s[:], fmt.Sprintf("new%020d", i))
			s[31] = 2
			next.setT(b, s)
			dirty[int(b/SegmentBlocks)] = true
		}
		desc, _ := next.describeT(dirty)
		tMap := time.Since(t0)
		s1 = snapMem()
		t0 = time.Now()
		if err := writeBase(mdir, next, sum(desc.Canonical()).String(), false); err != nil {
			t.Fatal(err)
		}
		tBin := time.Since(t0)
		s2 = snapMem()
		add(fmt.Sprintf("c%d_clone", k), ms(tClone))
		add(fmt.Sprintf("c%d_map", k), ms(tMap))
		add(fmt.Sprintf("c%d_map_alloc", k), mib(int64(s1.total-s0.total)))
		add(fmt.Sprintf("c%d_map_heap", k), mib(int64(s1.heap)-int64(s0.heap)))
		add(fmt.Sprintf("c%d_basebin", k), ms(tBin))
		add(fmt.Sprintf("c%d_basebin_alloc", k), mib(int64(s2.total-s1.total)))
		runtime.KeepAlive(next)
	}

	// Prewarm's own allocation: on an empty image there is no block to
	// fetch, so what it allocates is what it allocates per image size.
	if fill == "empty" {
		s0 = snapMem()
		t0 = time.Now()
		if _, err := d.Prewarm(ctx, PrewarmReq{OrgID: "org", VolumeID: "vol", Commit: ref}); err != nil {
			t.Fatal(err)
		}
		add("prewarm", ms(time.Since(t0)))
		s1 = snapMem()
		add("prewarm_alloc", mib(int64(s1.total-s0.total)))
	}

	// One lookup (the read path asks the base for the block's sha) and one
	// update (a commit setting a block of its new map).
	const n = 1 << 20
	seq := make([]int64, n)
	rnd := make([]int64, n)
	for i := range seq {
		seq[i] = int64(i) % nb
		rnd[i] = r.Int63n(nb)
	}
	if len(present) > 0 {
		for i := 0; i < n; i += 2 {
			rnd[i] = present[r.Intn(len(present))]
		}
	}
	var sink Sha
	for _, c := range []struct {
		name string
		blks []int64
	}{{"seq", seq}, {"rand", rnd}} {
		t0 = time.Now()
		for _, b := range c.blks {
			s := base.blockT(b)
			sink[0] ^= s[0]
		}
		add("lookup_"+c.name, fmt.Sprintf("%.1fns", float64(time.Since(t0).Nanoseconds())/n))
		blks := c.blks
		add("lookup_"+c.name+"_allocs", testing.AllocsPerRun(1000, func() { s := base.blockT(blks[r.Intn(n)]); sink[1] ^= s[1] }))
		next := base.Clone()
		var s Sha
		s[0] = 7
		t0 = time.Now()
		for _, b := range c.blks {
			next.setT(b, s)
		}
		add("set_"+c.name, fmt.Sprintf("%.1fns", float64(time.Since(t0).Nanoseconds())/n))
		t0 = time.Now()
		for _, b := range c.blks {
			next.setT(b, s)
		}
		add("set_"+c.name+"_again", fmt.Sprintf("%.1fns", float64(time.Since(t0).Nanoseconds())/n))
	}
	runtime.KeepAlive(sink)
	runtime.KeepAlive(base)
}
