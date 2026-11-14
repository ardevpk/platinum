//go:build linux

package vold

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

// A hole in the mapped bitmap is a SIGBUS waiting for a full disk: the page
// fault that fills it has to allocate, and vold died that way (losing the
// written bits of fsynced data). Nothing may be stored into a hole: the
// header and summary are allocated once the file is open, and a page of the
// bitsets before a unit in it is set.
func TestOpenBitmapStoresIntoNoHole(t *testing.T) {
	allocated := func(path string) int64 {
		// st_blocks, not SEEK_HOLE: preallocated (unwritten) extents read as
		// zeros and SEEK_HOLE reports them as holes, but they are allocated.
		var st unix.Stat_t
		if err := unix.Stat(path, &st); err != nil {
			t.Fatal(err)
		}
		return st.Blocks * 512
	}
	for _, fresh := range []bool{true, false} {
		path := filepath.Join(t.TempDir(), "epoch.bm")
		const nBlocks = 2048
		_, wOff, zOff, total := bitmapLayout(nBlocks)
		if !fresh { // a sparse file from a vold that predates the preallocation
			f, err := os.Create(path)
			if err != nil {
				t.Fatal(err)
			}
			f.Write(append(bitmapMagic[:], make([]byte, 4)...))
			var n [8]byte
			n[0], n[1] = nBlocks&0xff, nBlocks>>8
			f.WriteAt(n[:], 8)
			f.Truncate(total)
			f.Close()
		}
		b, err := openBitmap(path, nBlocks)
		if err != nil {
			t.Fatalf("fresh=%v: open: %v", fresh, err)
		}
		head := allocated(path)
		if head < bitmapHeader {
			t.Fatalf("fresh=%v: %d of the %d bytes of the header allocated", fresh, head, bitmapHeader)
		}
		if head >= total {
			t.Fatalf("fresh=%v: all %d bytes allocated up front", fresh, total)
		}
		// Units in two pages of bits far apart: both pages of both bitsets.
		far := (zOff - wOff) / 8 * 64 // units the written bitset holds
		if err := b.setWritten(5, 9); err != nil {
			t.Fatal(err)
		}
		if err := b.setZero(far-3, far-1); err != nil {
			t.Fatal(err)
		}
		// The summary's page and the bitsets' four, each allocated before a
		// store into it (the file system may have allocated some with the
		// header already).
		if got := allocated(path); got < max(head, wOff+4096)+2*4096 {
			t.Fatalf("fresh=%v: %d bytes allocated after setting units in two pages, %d before", fresh, got, head)
		}
		if b.spages[0]&1 == 0 || b.pages[0]&1 == 0 {
			t.Fatalf("fresh=%v: summary page %b, bitset pages %b", fresh, b.spages[0], b.pages[0])
		}
		if b.state(6) != unitWritten || b.state(far-2) != unitZero || b.state(100) != unitNone {
			t.Fatalf("fresh=%v: states %d %d %d", fresh, b.state(6), b.state(far-2), b.state(100))
		}
		b.close()
	}
}

// The bitmap of a 40 TiB image costs the pages its writes set, not 2.6 GB
// (nor its whole 40 MiB summary).
func TestBitmapOfALargeImageIsSparse(t *testing.T) {
	path := filepath.Join(t.TempDir(), "epoch.bm")
	const nBlocks = 40 << 20
	_, wOff, _, total := bitmapLayout(nBlocks)
	b, err := openBitmap(path, nBlocks)
	if err != nil {
		t.Fatal(err)
	}
	defer b.close()
	for i := int64(0); i < 100; i++ { // 100 writes spread over the image
		u := i * (nBlocks / 100) * unitsPerBlock
		if err := b.setWritten(u, u+16); err != nil {
			t.Fatal(err)
		}
	}
	var st unix.Stat_t
	if err := unix.Stat(path, &st); err != nil {
		t.Fatal(err)
	}
	t.Logf("40 TiB bitmap: %d bytes in the file, %d allocated (summary %d)", total, st.Blocks*512, wOff)
	// Three pages a write (two of bits, one of summary), each allocated in
	// the file system's own unit: XFS takes 16 KiB and more at a time.
	if st.Blocks*512 > 100*3*16384+1<<20 {
		t.Fatalf("%d bytes allocated for 100 writes", st.Blocks*512)
	}
	if got := len(b.dirtyBlocks()); got != 100 {
		t.Fatalf("%d dirty blocks, want 100", got)
	}
}
