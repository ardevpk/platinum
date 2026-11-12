//go:build linux

package vold

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"runtime/pprof"
	"strconv"
	"testing"
	"time"
)

// TestCommitAllocScale measures what one commit of a single whole block
// allocates in vold on a format 2 mount (fast ack, the chunk write behind
// it) whose base has an ext4 layout's blocks: two in every 4 GiB segment.
// VOLD_COMMITALLOC_GIB sets the image size; VOLD_COMMITALLOC_PROF a
// directory for allocation profiles taken before and after the measured
// commits. Only the APIs the image map had before its methods are used, so
// the same file measures a build without them.
func TestCommitAllocScale(t *testing.T) {
	gib, _ := strconv.ParseInt(os.Getenv("VOLD_COMMITALLOC_GIB"), 10, 64)
	if gib <= 0 {
		t.Skip("set VOLD_COMMITALLOC_GIB")
	}
	size := gib << 30
	nb := size / BlockSize
	ctx := context.Background()
	r := newBehindRig(t, size)
	m := r.m
	d := m.d
	for _, sub := range []string{"images", "maps"} {
		if err := os.MkdirAll(filepath.Join(d.cfg.DataDir, sub), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	// The base image: two blocks per segment, its segments and image.json in
	// the local caches as an open leaves them.
	nseg := int((nb + SegmentBlocks - 1) / SegmentBlocks)
	desc := &ImageDesc{V: 1, BlockSize: BlockSize, SizeBytes: size, SegmentBlocks: SegmentBlocks, Segments: make([]*string, nseg), FS: ImageFS{Type: "ext4", BlockSize: 4096}}
	for si := 0; si < nseg; si++ {
		lo := int64(si) * SegmentBlocks
		shas := make([]Sha, min(nb-lo, SegmentBlocks))
		for _, j := range []int{0, SegmentBlocks / 2} {
			if j < len(shas) {
				shas[j] = sum([]byte(fmt.Sprintf("base block %d", lo+int64(j))))
				desc.NonZeroBlocks++
			}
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
	ref := CommitRef{CommitID: "vc_base", ImageSha: sha, SizeBytes: size}
	img, _, err := d.loadImage(ctx, m.org(), m.st.VolumeID, ref)
	if err != nil {
		t.Fatal(err)
	}
	m.st.BaseRef, m.st.BaseCommitID = ref, ref.CommitID
	ls := m.ls.Load()
	m.ls.Store(&layerSet{active: ls.active, base: img})

	commit := func(i int) {
		p := make([]byte, BlockSize)
		copy(p, fmt.Sprintf("commit %d", i))
		if err := m.writeAt(ctx, p, (int64(i)*7919%nb)*BlockSize); err != nil {
			t.Fatal(err)
		}
		e := takeEpoch(t, m)
		if _, err := m.commitEpoch(ctx, e); err != nil {
			t.Fatal(err)
		}
		r.waitIdle(t)
	}
	alloc := func() (uint64, uint64) {
		var ms runtime.MemStats
		runtime.GC()
		runtime.ReadMemStats(&ms)
		return ms.TotalAlloc, ms.HeapAlloc
	}
	prof := os.Getenv("VOLD_COMMITALLOC_PROF")
	dump := func(name string) {
		if prof == "" {
			return
		}
		f, err := os.Create(filepath.Join(prof, name))
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		runtime.GC()
		if err := pprof.Lookup("allocs").WriteTo(f, 0); err != nil {
			t.Fatal(err)
		}
	}
	commit(0) // warm: the first commit opens the loops and caches
	dump("allocs-before.pb.gz")
	const n = 3
	a0, h0 := alloc()
	t0 := time.Now()
	for i := 1; i <= n; i++ {
		commit(i)
	}
	el := time.Since(t0)
	a1, h1 := alloc()
	dump("allocs-after.pb.gz")
	line := fmt.Sprintf("COMMITALLOC gib=%d commits=%d alloc_per_commit=%.2fMiB live_growth=%.2fMiB time_per_commit=%s",
		gib, n, float64(a1-a0)/n/(1<<20), (float64(h1)-float64(h0))/(1<<20), (el / n).Round(time.Millisecond))
	t.Log(line)
	fmt.Println(line)
}
