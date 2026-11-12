//go:build linux

package vold

import (
	"path/filepath"
	"runtime"
	"testing"

	"golang.org/x/sys/unix"
)

// base.bin of a 1 TiB map with blocks in two of its 256 segments is written
// and read back a segment at a time: neither holds the whole 32 MiB of it,
// and its hole segments stay holes in the file. Its bytes are the flat
// map's (TestImageMapMatchesFlat).
func TestBaseBinStreamedWithHoleSegments(t *testing.T) {
	dir := t.TempDir()
	size := int64(256*SegmentBlocks) * BlockSize
	m := EmptyImage(size)
	m.setT(5, shaOf(1))
	m.setT(100*SegmentBlocks+7, shaOf(2))
	m.describeT(nil)
	alloc := func(f func()) uint64 {
		var a, b runtime.MemStats
		runtime.GC()
		runtime.ReadMemStats(&a)
		f()
		runtime.ReadMemStats(&b)
		return b.TotalAlloc - a.TotalAlloc
	}
	var err error
	if a := alloc(func() { err = writeBase(dir, m, "", false) }); err != nil || a > 4<<20 {
		t.Fatalf("writing base.bin of a 1 TiB map allocated %.1f MiB (%v), want under 4", float64(a)/(1<<20), err)
	}
	var st unix.Stat_t
	if err := unix.Stat(filepath.Join(dir, "base.bin"), &st); err != nil {
		t.Fatal(err)
	}
	if want := 8 + 32*m.NBlocks(); st.Size != want {
		t.Fatalf("base.bin is %d bytes, want %d", st.Size, want)
	}
	if used := st.Blocks * 512; used > 16<<20 {
		t.Fatalf("base.bin allocates %.1f MiB of its %.1f MiB: its hole segments were written", float64(used)/(1<<20), float64(st.Size)/(1<<20))
	}
	// What the write reports (vold logs it): the two segments, their bytes
	// and the header, and one segment's buffer held.
	ws, err := writeBaseBin(filepath.Join(t.TempDir(), "base.bin"), m, false)
	if err != nil || ws.segs != 2 || ws.bytes != 8+2*32*SegmentBlocks || ws.held != 8+32*SegmentBlocks {
		t.Fatalf("base.bin write %+v (%v), want 2 segments, %d bytes, %d held", ws, err, 8+2*32*SegmentBlocks, 8+32*SegmentBlocks)
	}
	d := &Daemon{cfg: Config{DataDir: dir}}
	var back *ImageMap
	if a := alloc(func() { back, err = d.loadBase(dir, mountState{}) }); err != nil || a > 4<<20 {
		t.Fatalf("reading base.bin of a 1 TiB map allocated %.1f MiB (%v), want under 4", float64(a)/(1<<20), err)
	}
	var got []int64
	if err := back.Present(t.Context(), 0, back.NBlocks(), func(blk int64, s Sha) bool {
		if s != m.blockT(blk) {
			t.Fatalf("block %d read back as %x", blk, s[:4])
		}
		got = append(got, blk)
		return true
	}); err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || back.NBlocks() != m.NBlocks() {
		t.Fatalf("read back %d blocks %v of %d, want blocks 5 and %d", back.NBlocks(), got, m.NBlocks(), 100*SegmentBlocks+7)
	}
}
