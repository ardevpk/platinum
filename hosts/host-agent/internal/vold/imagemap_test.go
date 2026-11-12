//go:build linux

package vold

import (
	"bytes"
	"context"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"testing"
)

// flatMap is the map as vold held it before it had methods: one sha per block
// and the segment shas, with its Describe and base.bin. The map must agree
// with it on every lookup, every descriptor and every base.bin.
type flatMap struct {
	size    int64
	blocks  []Sha
	segShas []*string
}

func newFlat(size int64) *flatMap {
	nb := size / BlockSize
	return &flatMap{size: size, blocks: make([]Sha, nb), segShas: make([]*string, nSegments(nb))}
}

func (f *flatMap) clone() *flatMap {
	return &flatMap{size: f.size, blocks: append([]Sha(nil), f.blocks...), segShas: append([]*string(nil), f.segShas...)}
}

func (f *flatMap) growTo(size int64) {
	nb, old := size/BlockSize, int64(len(f.blocks))
	if nb <= old {
		return
	}
	f.blocks = append(f.blocks, make([]Sha, nb-old)...)
	f.size = nb * BlockSize
	if old%SegmentBlocks != 0 {
		if last := int(old / SegmentBlocks); last < len(f.segShas) {
			f.segShas[last] = nil
		}
	}
	for len(f.segShas) < nSegments(nb) {
		f.segShas = append(f.segShas, nil)
	}
}

// describe is the flat map's Describe as it was.
func (f *flatMap) describe(dirtySegs map[int]bool) (*ImageDesc, map[int][]byte) {
	nb := int64(len(f.blocks))
	nseg := nSegments(nb)
	d := &ImageDesc{V: 1, BlockSize: BlockSize, SizeBytes: f.size, SegmentBlocks: SegmentBlocks, Segments: make([]*string, nseg), FS: ImageFS{Type: "ext4", BlockSize: 4096}}
	bodies := map[int][]byte{}
	for s := 0; s < nseg; s++ {
		lo := int64(s) * SegmentBlocks
		hi := min(lo+SegmentBlocks, nb)
		nonZero := false
		for _, b := range f.blocks[lo:hi] {
			if !b.IsZero() {
				nonZero = true
				d.NonZeroBlocks++
			}
		}
		if !dirtySegs[s] && s < len(f.segShas) && (f.segShas[s] != nil || !nonZero) {
			d.Segments[s] = f.segShas[s]
			continue
		}
		if !nonZero {
			continue
		}
		body := EncodeSegment(f.blocks[lo:hi])
		h := sum(body).String()
		d.Segments[s] = &h
		bodies[s] = body
	}
	return d, bodies
}

func (f *flatMap) marshal() []byte {
	b := make([]byte, 8+32*len(f.blocks))
	b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7] = byte(f.size), byte(f.size>>8), byte(f.size>>16), byte(f.size>>24), byte(f.size>>32), byte(f.size>>40), byte(f.size>>48), byte(f.size>>56)
	for i, s := range f.blocks {
		copy(b[8+32*i:], s[:])
	}
	return b
}

func shaOf(i int) Sha {
	var s Sha
	copy(s[:], fmt.Sprintf("s%030d", i))
	return s
}

func checkSame(t *testing.T, what string, m *ImageMap, f *flatMap) {
	t.Helper()
	if m.NBlocks() != int64(len(f.blocks)) || m.SizeBytes != f.size {
		t.Fatalf("%s: %d blocks / %d bytes, want %d / %d", what, m.NBlocks(), m.SizeBytes, len(f.blocks), f.size)
	}
	for b, want := range f.blocks {
		if got := m.blockT(int64(b)); got != want {
			t.Fatalf("%s: block %d = %x, want %x", what, b, got[:4], want[:4])
		}
	}
	var n int
	if err := m.Present(context.Background(), 0, m.NBlocks(), func(blk int64, s Sha) bool {
		if f.blocks[blk] != s || s.IsZero() {
			t.Fatalf("%s: present %d = %x, want %x", what, blk, s[:4], f.blocks[blk][:4])
		}
		n++
		return true
	}); err != nil {
		t.Fatal(err)
	}
	want := 0
	for _, s := range f.blocks {
		if !s.IsZero() {
			want++
		}
	}
	if n != want {
		t.Fatalf("%s: %d present blocks, want %d", what, n, want)
	}
}

// A long random run of sets, clones, grows, describes and base.bin round
// trips, against the flat map: every lookup, descriptor, segment body and
// base.bin byte is the same, every older map keeps what it held (copy on
// write), and Changed lists exactly the blocks that differ.
func TestImageMapMatchesFlat(t *testing.T) {
	r := rand.New(rand.NewSource(42))
	size := int64(3*SegmentBlocks+777) * BlockSize
	m, f := EmptyImage(size), newFlat(size)
	type version struct {
		m *ImageMap
		f *flatMap
	}
	var olds []version
	dir := t.TempDir()
	next := 0
	hot := r.Intn(4) // a segment most writes go to
	for op := 0; op < 20000; op++ {
		nb := m.NBlocks()
		switch k := r.Intn(100); {
		case k < 70: // set
			var blk int64
			if r.Intn(4) > 0 {
				blk = min(int64(hot)*SegmentBlocks+r.Int63n(SegmentBlocks), nb-1)
			} else {
				blk = r.Int63n(nb)
			}
			var s Sha
			if r.Intn(5) > 0 {
				next++
				s = shaOf(next % 3000) // repeats: the same sha at many blocks
			}
			m.setT(blk, s)
			f.blocks[blk] = s
			f.segShas[blk/SegmentBlocks] = nil
		case k < 78: // a commit: describe, adopt, clone
			dirty := map[int]bool{}
			if r.Intn(2) == 0 {
				dirty[r.Intn(nSegments(nb))] = true
			}
			got, gb := m.describeT(dirty)
			want, wb := f.describe(dirty)
			if !bytes.Equal(got.Canonical(), want.Canonical()) {
				t.Fatalf("op %d: descriptor\n got %s\nwant %s", op, got.Canonical(), want.Canonical())
			}
			for s, b := range wb {
				if !bytes.Equal(gb[s], b) {
					t.Fatalf("op %d: segment %d body differs", op, s)
				}
			}
			for s := range gb {
				if _, ok := wb[s]; !ok {
					// Re-encoded where the flat map reused the sha: the same
					// bytes, or the descriptors above would differ.
					if want.Segments[s] == nil || sum(gb[s]).String() != *want.Segments[s] {
						t.Fatalf("op %d: segment %d encoded unasked", op, s)
					}
				}
			}
			m.adoptSegments(got)
			f.segShas = append(f.segShas[:0], want.Segments...)
			olds = append(olds, version{m, f})
			m, f = m.Clone(), f.clone()
			if len(olds) > 8 {
				olds = olds[1:]
			}
			hot = r.Intn(nSegments(nb))
		case k < 80: // grow (a root disk)
			if nb < 6*SegmentBlocks {
				ns := (nb + r.Int63n(SegmentBlocks)) * BlockSize
				m.growTo(ns)
				f.growTo(ns)
			}
		case k < 82: // base.bin round trip
			if err := writeBase(dir, m, "", false); err != nil {
				t.Fatal(err)
			}
			raw, err := os.ReadFile(filepath.Join(dir, "base.bin"))
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(raw, f.marshal()) {
				t.Fatalf("op %d: base.bin differs from the flat map's", op)
			}
			back, err := unmarshalImageMap(raw, nil)
			if err != nil {
				t.Fatal(err)
			}
			checkSame(t, fmt.Sprintf("op %d base.bin", op), back, f)
		case k < 85: // Changed against the last commit's map
			if len(olds) == 0 {
				break
			}
			o := olds[len(olds)-1]
			want := map[int64]bool{}
			for b := range f.blocks {
				var was Sha
				if b < len(o.f.blocks) {
					was = o.f.blocks[b]
				}
				if f.blocks[b] != was {
					want[int64(b)] = true
				}
			}
			got := map[int64]bool{}
			if err := m.Changed(context.Background(), o.m, func(blk int64, cur, was Sha) error {
				if cur != f.blocks[blk] {
					t.Fatalf("op %d: Changed cur of %d wrong", op, blk)
				}
				got[blk] = true
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			if len(got) != len(want) {
				t.Fatalf("op %d: Changed listed %d blocks, want %d", op, len(got), len(want))
			}
		default: // reads
			for i := 0; i < 50; i++ {
				blk := r.Int63n(nb)
				if got := m.blockT(blk); got != f.blocks[blk] {
					t.Fatalf("op %d: block %d differs", op, blk)
				}
			}
		}
		if op%1000 == 0 {
			checkSame(t, fmt.Sprintf("op %d", op), m, f)
			for i, o := range olds {
				checkSame(t, fmt.Sprintf("op %d old %d", op, i), o.m, o.f)
			}
		}
	}
	checkSame(t, "end", m, f)
	for i, o := range olds {
		checkSame(t, fmt.Sprintf("end old %d", i), o.m, o.f)
	}
}
