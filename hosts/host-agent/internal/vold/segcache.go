package vold

import (
	"runtime"
	"sync"
	"weak"
)

// segCache finds a loaded map segment by its sha while any map still holds
// it. Segments are immutable and named by their content, so every image of a
// volume shares the segments it did not change: a commit's image, loaded
// again by its chunk write behind the ack or its index job, takes the open
// map's segments instead of reading and decoding every one from the local
// map cache (at 1 TiB 34 MiB a load, 256 files, for one changed block). It
// holds them weakly: it never keeps a segment no map holds.
type segCache struct {
	mu sync.Mutex
	m  map[string]segCacheEntry
}

type segCacheEntry struct {
	seg weak.Pointer[segment]
	n   int // the segment's blocks: an image of fewer is refused, as a decode is
}

// get is the segment named sha of at most want blocks, or nil.
func (c *segCache) get(sha string, want int) *segment {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.m[sha]
	if !ok || e.n > want {
		return nil
	}
	return e.seg.Value()
}

// put names a loaded segment of n blocks by its sha.
func (c *segCache) put(sha string, n int, s *segment) {
	if s == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.m == nil {
		c.m = map[string]segCacheEntry{}
	}
	if e, ok := c.m[sha]; ok && e.seg.Value() != nil {
		return
	}
	c.m[sha] = segCacheEntry{seg: weak.Make(s), n: n}
	runtime.AddCleanup(s, c.drop, sha)
}

// drop forgets sha once no map holds its segment.
func (c *segCache) drop(sha string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e, ok := c.m[sha]; ok && e.seg.Value() == nil {
		delete(c.m, sha)
	}
}

// adopt names the loaded segments of m by the shas its descriptor gave them
// (a commit's map after Describe, a map opened from its image).
func (c *segCache) adopt(m *ImageMap) {
	nb := m.NBlocks()
	for si, sl := range m.slots {
		if sl == nil || si >= len(m.segShas) || m.segShas[si] == nil {
			continue
		}
		if s := sl.seg.Load(); s != nil {
			c.put(*m.segShas[si], int(min(nb-int64(si)*SegmentBlocks, SegmentBlocks)), s)
		}
	}
}

// size is the number of segments named (a test's view).
func (c *segCache) size() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.m)
}
