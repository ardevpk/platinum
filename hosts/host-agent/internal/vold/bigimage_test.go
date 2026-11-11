//go:build linux

package vold

import (
	"bytes"
	"context"
	"io/fs"
	"path/filepath"
	"syscall"
	"testing"
)

// A mount of the 1024 GiB size class, the largest: the overlay and its bitmaps are sparse
// files sized to the image, so a write at either end costs what it wrote,
// and both ends commit and read back.
func TestMountOfTheLargestSizeClass(t *testing.T) {
	const size = int64(1024) << 30
	m := newTestMount(t, size)
	ctx := context.Background()
	if n := int64(len(m.ls.Load().base.Blocks)); n != size/BlockSize {
		t.Fatalf("base has %d blocks, want %d", n, size/BlockSize)
	}
	head := bytes.Repeat([]byte("head"), UnitSize/4)
	tail := bytes.Repeat([]byte("tail"), UnitSize/4)
	if err := m.writeAt(ctx, head, 4096); err != nil {
		t.Fatal(err)
	}
	if err := m.writeAt(ctx, tail, size-int64(len(tail))); err != nil {
		t.Fatal(err)
	}
	var allocated int64
	if err := filepath.WalkDir(m.dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		var st syscall.Stat_t
		if err := syscall.Stat(p, &st); err != nil {
			return err
		}
		allocated += st.Blocks * 512
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if allocated > 64<<20 {
		t.Fatalf("two unit writes allocated %d bytes on the host", allocated)
	}
	if _, err := m.switchEpoch(false); err != nil {
		t.Fatal(err)
	}
	commitOldest(t, m)
	base := m.ls.Load().base
	if base.Blocks[0].IsZero() || base.Blocks[size/BlockSize-1].IsZero() {
		t.Fatal("the commit lost a block at an end of the image")
	}
	for _, c := range []struct {
		off  int64
		want []byte
	}{{4096, head}, {size - int64(len(tail)), tail}} {
		got := make([]byte, len(c.want))
		if err := m.readAt(ctx, got, c.off); err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, c.want) {
			t.Fatalf("read at %d differs after the commit", c.off)
		}
	}
}
