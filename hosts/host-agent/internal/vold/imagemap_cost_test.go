//go:build linux

package vold

import (
	"runtime"
	"testing"
)

// What a map costs follows what its image holds, not its size: a 1 TiB map
// with two blocks in each of its 256 segments (what mkfs.ext4 leaves), and a
// commit's copy of it that writes 100 blocks, hold under 8 MiB of heap
// together; one sha per block of the image is 32 MiB for each of them.
func TestImageMapCostFollowsData(t *testing.T) {
	var a, b runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&a)
	m := EmptyImage(1 << 40)
	for si := int64(0); si < 256; si++ {
		m.setT(si*SegmentBlocks, shaOf(int(si)))
		m.setT(si*SegmentBlocks+SegmentBlocks/2, shaOf(int(si)+1000))
	}
	m.describeT(nil)
	next := m.Clone()
	for i := int64(0); i < 100; i++ {
		next.setT(i*97, shaOf(int(i)+5000))
	}
	next.describeT(nil)
	runtime.GC()
	runtime.ReadMemStats(&b)
	held := int64(b.HeapAlloc) - int64(a.HeapAlloc)
	if next.blockT(97) != shaOf(5001) || !m.blockT(97).IsZero() || m.blockT(SegmentBlocks/2) != shaOf(1000) {
		t.Fatal("the maps lost blocks")
	}
	runtime.KeepAlive(m)
	runtime.KeepAlive(next)
	if held > 8<<20 {
		t.Fatalf("a 1 TiB map and a commit's copy of it hold %.1f MiB, want under 8 (a flat map is 32 MiB each)", float64(held)/(1<<20))
	}
}
