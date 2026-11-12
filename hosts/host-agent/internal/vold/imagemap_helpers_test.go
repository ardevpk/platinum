package vold

import (
	"context"
	"encoding/binary"
)

// Test helpers over ImageMap: they panic where the production methods
// return an error (a test map is always loaded).

func (m *ImageMap) blockT(blk int64) Sha {
	s, err := m.Block(context.Background(), blk)
	if err != nil {
		panic(err)
	}
	return s
}

func (m *ImageMap) setT(blk int64, sha Sha) {
	if err := m.Set(context.Background(), blk, sha); err != nil {
		panic(err)
	}
}

// blocksT is every block's sha, as the flat map held them.
func (m *ImageMap) blocksT() []Sha {
	out := make([]Sha, m.NBlocks())
	if err := m.Present(context.Background(), 0, m.NBlocks(), func(blk int64, s Sha) bool {
		out[blk] = s
		return true
	}); err != nil {
		panic(err)
	}
	return out
}

// setBlocksT sets blocks from..from+len(shas).
func (m *ImageMap) setBlocksT(from int64, shas []Sha) {
	for i, s := range shas {
		m.setT(from+int64(i), s)
	}
}

func (m *ImageMap) describeT(dirty map[int]bool) (*ImageDesc, map[int][]byte) {
	d, b, err := m.Describe(context.Background(), dirty)
	if err != nil {
		panic(err)
	}
	return d, b
}

// marshalT is base.bin's bytes in one buffer.
func (m *ImageMap) marshalT() []byte {
	b := make([]byte, 8+32*m.NBlocks())
	binary.LittleEndian.PutUint64(b, uint64(m.SizeBytes))
	for i, s := range m.blocksT() {
		copy(b[8+32*i:], s[:])
	}
	return b
}

// imageOfT is a map of exactly these blocks.
func imageOfT(shas []Sha) *ImageMap {
	m := EmptyImage(int64(len(shas)) * BlockSize)
	m.setBlocksT(0, shas)
	m.seal()
	return m
}
