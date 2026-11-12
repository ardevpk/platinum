package vold

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"sync/atomic"
)

// ImageMap is a loaded image: one sha per 1 MiB block (zero = hole) plus the
// descriptor fields that carry forward into the next commit.
//
// Callers go through its methods, never its blocks:
//   - Block and Peek look a block up (Block may fail, Peek never does I/O and
//     says when it cannot answer);
//   - Present walks the present blocks of a range in block order, and Changed
//     the blocks that differ from another map;
//   - Set writes one block of a map not shared yet (a commit's new map, made
//     by Clone), and Describe encodes the map for its commit.
//
// A map that has been shared (published to readers, or cloned) is never
// written again, so readers take no lock.
type ImageMap struct {
	SizeBytes int64
	FS        ImageFS
	blocks    []Sha
	segShas   []*string // the segment shas the blocks came from
	// hint: the recipe bundle hint generation (+1) the store last had this
	// map's blocks named under (Daemon.hintBase); 0 is never.
	hint atomic.Uint64
}

// NBlocks is the number of 1 MiB blocks.
func (m *ImageMap) NBlocks() int64 { return int64(len(m.blocks)) }

func nSegments(nb int64) int { return int((nb + SegmentBlocks - 1) / SegmentBlocks) }

// Block returns block blk's sha (zero: a hole, or past the end). An error is
// the map failing to read the block's entry.
func (m *ImageMap) Block(_ context.Context, blk int64) (Sha, error) {
	if blk < 0 || blk >= m.NBlocks() {
		return Sha{}, nil
	}
	return m.blocks[blk], nil
}

// Peek is Block without I/O: ok is false when the map cannot answer without
// reading (a hole, or past the end, is known: zero).
func (m *ImageMap) Peek(blk int64) (sha Sha, ok bool) {
	if blk < 0 || blk >= m.NBlocks() {
		return Sha{}, true
	}
	return m.blocks[blk], true
}

// hintAt is Peek as the store's bundle hints ask for blocks: a block Peek
// cannot answer is named as a hole (a hint, never a read).
func (m *ImageMap) hintAt(i int) [32]byte {
	s, _ := m.Peek(int64(i))
	return s
}

// peekRange is blocks [from, to) by Peek (a readahead window).
func (m *ImageMap) peekRange(from, to int64) []Sha {
	out := make([]Sha, max(to-from, 0))
	m.PresentLoaded(from, to, func(blk int64, sha Sha) bool {
		out[blk-from] = sha
		return true
	})
	return out
}

// Set sets block blk to sha on a map that is not shared yet. The segment's
// sha is forgotten: the next Describe encodes it again.
func (m *ImageMap) Set(_ context.Context, blk int64, sha Sha) error {
	if blk < 0 || blk >= m.NBlocks() {
		return fmt.Errorf("block %d outside the image of %d blocks", blk, m.NBlocks())
	}
	m.blocks[blk] = sha
	if si := blk / SegmentBlocks; si < int64(len(m.segShas)) {
		m.segShas[si] = nil
	}
	return nil
}

// Clone copies the map (copy-on-write base for a commit).
func (m *ImageMap) Clone() *ImageMap {
	c := &ImageMap{SizeBytes: m.SizeBytes, FS: m.FS, blocks: make([]Sha, len(m.blocks)), segShas: make([]*string, len(m.segShas))}
	copy(c.blocks, m.blocks)
	copy(c.segShas, m.segShas)
	return c
}

// growTo extends the map to size bytes (rounded up to whole blocks) with
// holes, and reports whether it grew. Only the last segment of the old size
// can change (when the old size ended inside it): its sha is forgotten so
// the next Describe encodes it again at its new length. Never shrinks.
func (m *ImageMap) growTo(size int64) bool {
	nb := (size + BlockSize - 1) / BlockSize
	old := m.NBlocks()
	if nb <= old {
		return false
	}
	m.blocks = append(m.blocks, make([]Sha, nb-old)...)
	m.SizeBytes = nb * BlockSize
	if old%SegmentBlocks != 0 {
		if last := int(old / SegmentBlocks); last < len(m.segShas) {
			m.segShas[last] = nil
		}
	}
	for len(m.segShas) < nSegments(nb) {
		m.segShas = append(m.segShas, nil)
	}
	return true
}

// EmptyImage is an all-hole image of size bytes.
func EmptyImage(size int64) *ImageMap {
	nb := (size + BlockSize - 1) / BlockSize
	return &ImageMap{SizeBytes: nb * BlockSize, FS: ImageFS{Type: "ext4", BlockSize: 4096}, blocks: make([]Sha, nb), segShas: make([]*string, nSegments(nb))}
}

// Present calls fn for each non-zero block in [from, to), ascending, until fn
// returns false. An error is the map failing to read an entry.
func (m *ImageMap) Present(_ context.Context, from, to int64, fn func(blk int64, sha Sha) bool) error {
	m.PresentLoaded(from, to, fn)
	return nil
}

// PresentLoaded is Present without I/O: it reports false when a part of the
// map it would have to read stopped it.
func (m *ImageMap) PresentLoaded(from, to int64, fn func(blk int64, sha Sha) bool) bool {
	for b := max(from, 0); b < min(to, m.NBlocks()); b++ {
		if s := m.blocks[b]; !s.IsZero() && !fn(b, s) {
			break
		}
	}
	return true
}

// Changed calls fn for each block whose sha differs between m and old
// (blocks past old's end compare with holes), ascending, until fn returns
// an error.
func (m *ImageMap) Changed(_ context.Context, old *ImageMap, fn func(blk int64, cur, was Sha) error) error {
	for b, s := range m.blocks {
		var was Sha
		if b < len(old.blocks) {
			was = old.blocks[b]
		}
		if s != was {
			if err := fn(int64(b), s, was); err != nil {
				return err
			}
		}
	}
	return nil
}

// Describe rebuilds the descriptor for m, re-encoding only the segments in
// dirtySegs (and any whose sha is not known locally: the ones Set wrote). It
// returns the segment bodies to upload keyed by segment index.
func (m *ImageMap) Describe(_ context.Context, dirtySegs map[int]bool) (*ImageDesc, map[int][]byte, error) {
	nb := m.NBlocks()
	nseg := nSegments(nb)
	d := &ImageDesc{V: 1, BlockSize: BlockSize, SizeBytes: m.SizeBytes, SegmentBlocks: SegmentBlocks, Segments: make([]*string, nseg), FS: m.FS}
	if d.FS.Type == "" {
		d.FS = ImageFS{Type: "ext4", BlockSize: 4096}
	}
	bodies := map[int][]byte{}
	for s := 0; s < nseg; s++ {
		lo := int64(s) * SegmentBlocks
		hi := min(lo+SegmentBlocks, nb)
		nonZero := false
		for _, b := range m.blocks[lo:hi] {
			if !b.IsZero() {
				nonZero = true
				d.NonZeroBlocks++
			}
		}
		if !dirtySegs[s] && s < len(m.segShas) && (m.segShas[s] != nil || !nonZero) {
			d.Segments[s] = m.segShas[s]
			continue
		}
		if !nonZero {
			d.Segments[s] = nil
			continue
		}
		body := EncodeSegment(m.blocks[lo:hi])
		h := sum(body).String()
		d.Segments[s] = &h
		bodies[s] = body
	}
	return d, bodies, nil
}

// adoptSegments records the segment shas a descriptor names, so the next
// Describe can reuse the untouched ones.
func (m *ImageMap) adoptSegments(d *ImageDesc) {
	m.segShas = append(m.segShas[:0], d.Segments...)
}

// marshal and unmarshalImageMap are the local base.bin format: the raw sha
// array, preceded by the image size.
func (m *ImageMap) marshal() []byte {
	b := make([]byte, 8+32*len(m.blocks))
	binary.LittleEndian.PutUint64(b, uint64(m.SizeBytes))
	for i, s := range m.blocks {
		copy(b[8+32*i:], s[:])
	}
	return b
}

func unmarshalImageMap(b []byte, d *ImageDesc) (*ImageMap, error) {
	if len(b) < 8 {
		return nil, errors.New("base.bin: short")
	}
	size := int64(binary.LittleEndian.Uint64(b))
	nb := size / BlockSize
	if size <= 0 || size%BlockSize != 0 || int64(len(b)) != 8+32*nb {
		return nil, fmt.Errorf("base.bin: size %d len %d", size, len(b))
	}
	m := &ImageMap{SizeBytes: size, blocks: make([]Sha, nb)}
	for i := range m.blocks {
		copy(m.blocks[i][:], b[8+32*i:])
	}
	if d != nil {
		m.FS = d.FS
	}
	// The descriptor's segment shas describe this map only at its size: a
	// root disk's base.bin is grown past the image it was opened from
	// (Daemon.create), and reusing that image's last, shorter segment would
	// name the wrong blocks.
	if d != nil && d.SizeBytes == size {
		m.adoptSegments(d)
	} else {
		m.segShas = make([]*string, nSegments(nb))
	}
	return m, nil
}
