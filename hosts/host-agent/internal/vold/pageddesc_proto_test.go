//go:build linux

package vold

import (
	"bytes"
	"encoding/binary"
	"math/rand/v2"
	"os"
	"sort"
	"strings"
	"testing"
	"time"
)

// A PROTOTYPE of a paged image descriptor, NOT a format: nothing reads or
// writes it outside this test, and adopting it needs the owner's approval.
// It answers one question: what does a commit publish, in bytes and time, if
// image.json is paged and the map segments are finer, at 1,000 and 10,000 TiB.
//
// The format today: image.json lists every 4 GiB segment ("null" or its sha:
// 5 or 67 bytes, 1.25 KiB a TiB of size at least), and a segment is 4096 shas
// whole (128 KiB) however few blocks it holds. Here:
//
//   - a segment maps one leaf, 256 blocks (256 MiB): 8 KiB, stored only if the
//     leaf holds a block;
//   - a page lists the segments of 4096 leaves (1 TiB) that are stored, as
//     (u16 index, sha) pairs: 34 bytes a stored segment;
//   - the root lists the pages that are stored, as (u64 index, sha) pairs,
//     plus the size, fs and counts.
//
// A commit re-encodes the segments of the leaves it changed, the pages over
// them and the root: what it changed, plus 40 bytes a TiB that holds data
// (the root), not a byte per TiB of size.

const (
	pdPageSegs = leafPageLeaves // segments (leaves) a page lists
)

type pagedState struct {
	segs  map[int64]map[uint16]Sha // page -> leaf in page -> segment sha
	pages map[int64]Sha            // page -> page sha
	root  Sha
}

type pagedOut struct {
	objects int
	bytes   int64
	root    int
}

func pdEncodeSeg(l *mapLeaf) []byte { return EncodeSegment(l.s[:]) }

func pdEncodePage(segs map[uint16]Sha) []byte {
	keys := make([]int, 0, len(segs))
	for k := range segs {
		keys = append(keys, int(k))
	}
	sort.Ints(keys)
	b := make([]byte, 8, 8+34*len(keys))
	copy(b, "PTVP")
	binary.LittleEndian.PutUint32(b[4:], uint32(len(keys)))
	for _, k := range keys {
		s := segs[uint16(k)]
		b = binary.LittleEndian.AppendUint16(b, uint16(k))
		b = append(b, s[:]...)
	}
	return b
}

func pdEncodeRoot(m *ImageMap, pages map[int64]Sha) []byte {
	keys := make([]int64, 0, len(pages))
	for k := range pages {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })
	var b bytes.Buffer
	b.WriteString("PTVR")
	var hdr [32]byte
	binary.LittleEndian.PutUint64(hdr[0:], uint64(m.SizeBytes))
	binary.LittleEndian.PutUint64(hdr[8:], uint64(m.nonZero))
	binary.LittleEndian.PutUint32(hdr[16:], leafBlocks)
	binary.LittleEndian.PutUint32(hdr[20:], pdPageSegs)
	binary.LittleEndian.PutUint64(hdr[24:], uint64(len(keys)))
	b.Write(hdr[:])
	b.WriteString(m.FS.Type)
	for _, k := range keys {
		var e [8]byte
		binary.LittleEndian.PutUint64(e[:], uint64(k))
		b.Write(e[:])
		s := pages[k]
		b.Write(s[:])
	}
	return b.Bytes()
}

// pdDescribe brings st from the map it described to m, re-encoding the
// leaves in dirtyLeaves (all held leaves when st is fresh), and reports what
// it would upload. put receives each object.
func pdDescribe(m *ImageMap, st *pagedState, dirtyLeaves map[int64]bool, put func([]byte)) pagedOut {
	var out pagedOut
	emit := func(b []byte) Sha {
		out.objects++
		out.bytes += int64(len(b))
		put(b)
		return sum(b)
	}
	touched := map[int64]bool{}
	fresh := st.segs == nil
	if fresh {
		st.segs, st.pages = map[int64]map[uint16]Sha{}, map[int64]Sha{}
		m.leaves.each(func(li int64, _ *mapLeaf) bool {
			dirtyLeaves[li] = true
			return true
		})
	}
	for li := range dirtyLeaves {
		pi, k := li/pdPageSegs, uint16(li%pdPageSegs)
		touched[pi] = true
		l := m.leaves.get(li)
		if l == nil {
			delete(st.segs[pi], k)
			continue
		}
		if st.segs[pi] == nil {
			st.segs[pi] = map[uint16]Sha{}
		}
		st.segs[pi][k] = emit(pdEncodeSeg(l))
	}
	for pi := range touched {
		if len(st.segs[pi]) == 0 {
			delete(st.segs, pi)
			delete(st.pages, pi)
			continue
		}
		st.pages[pi] = emit(pdEncodePage(st.segs[pi]))
	}
	r := pdEncodeRoot(m, st.pages)
	out.root = len(r)
	st.root = emit(r)
	return out
}

// pdDecode reads a root back (with its pages) into the block shas it names,
// checking it against m: the prototype's round trip.
func pdCheck(t *testing.T, m *ImageMap, st *pagedState, objs map[Sha][]byte) {
	t.Helper()
	r := objs[st.root]
	n := int(binary.LittleEndian.Uint64(r[4+24:]))
	at := 4 + 32 + len(m.FS.Type)
	got := int64(0)
	for i := 0; i < n; i++ {
		pi := int64(binary.LittleEndian.Uint64(r[at:]))
		var ps Sha
		copy(ps[:], r[at+8:])
		at += 40
		p := objs[ps]
		cnt := int(binary.LittleEndian.Uint32(p[4:]))
		for j := 0; j < cnt; j++ {
			k := int64(binary.LittleEndian.Uint16(p[8+34*j:]))
			var ss Sha
			copy(ss[:], p[8+34*j+2:])
			shas, err := DecodeSegment(objs[ss])
			if err != nil {
				t.Fatal(err)
			}
			li := pi*pdPageSegs + k
			for b, s := range shas {
				if s != m.At(li*leafBlocks+int64(b)) {
					t.Fatalf("block %d: paged root names %x, map has %x", li*leafBlocks+int64(b), s[:4], m.At(li*leafBlocks+int64(b)))
				}
				if !s.IsZero() {
					got++
				}
			}
		}
	}
	if got != m.NonZero() {
		t.Fatalf("paged root names %d blocks, map holds %d", got, m.NonZero())
	}
}

// TestBigVolPagedDesc: the map of a volume of the given size, with the
// metadata of its empty ext4 (PT_BIGVOL_META: "plain", a block every 2 GiB
// as mke2fs's default geometry leaves it; "bigalloc", 300 blocks at the
// start) and 10 GiB of files spread over it, committed with one file changed
// and with 10k files changed across it: the descriptor today (image.json and
// 4 GiB segments, Describe) against the paged prototype.
//
//	PT_BIGVOL=1 PT_BIGVOL_SIZES=1000T,10000T go test -run '^TestBigVolPagedDesc$' -v ./internal/vold
func TestBigVolPagedDesc(t *testing.T) {
	if os.Getenv("PT_BIGVOL") != "1" {
		t.Skip("PT_BIGVOL is not set")
	}
	sizes := os.Getenv("PT_BIGVOL_SIZES")
	if sizes == "" {
		sizes = "1000T"
	}
	meta := os.Getenv("PT_BIGVOL_META")
	if meta == "" {
		meta = "bigalloc"
	}
	for _, s := range strings.Split(sizes, ",") {
		size := parseBigSize(t, s)
		t.Run(s, func(t *testing.T) { bigVolPagedDesc(t, size, meta) })
	}
}

func bigVolPagedDesc(t *testing.T, size int64, meta string) {
	rng := rand.New(rand.NewPCG(5, uint64(size)))
	nb := size / BlockSize
	m := EmptyImage(size)
	sha := func() Sha {
		var s Sha
		for i := range s {
			s[i] = byte(rng.Uint32())
		}
		return s
	}
	if meta == "plain" {
		for b := int64(0); b < nb; b += 2048 {
			m.Set(b, sha())
		}
	} else {
		for b := int64(0); b < 300; b++ {
			m.Set(b, sha())
		}
	}
	for i := 0; i < 10240; i++ { // 10 GiB of 1 MiB files, spread
		m.Set(rng.Int64N(nb), sha())
	}
	t.Logf("%d TiB (%s metadata + 10 GiB spread): %d blocks, %d of %d leaves held", size>>40, meta, m.NonZero(), heldLeaves(m), m.leaves.len())

	objs := map[Sha][]byte{}
	put := func(b []byte) { objs[sum(b)] = b }
	var st pagedState
	t0 := time.Now()
	o := pdDescribe(m, &st, map[int64]bool{}, put)
	t.Logf("paged, first describe: %v, %d objects, %d MiB (root %d KiB)", time.Since(t0), o.objects, o.bytes>>20, o.root>>10)
	pdCheck(t, m, &st, objs)
	t0 = time.Now()
	d, bodies := m.Describe(nil)
	var sb int64
	for _, b := range bodies {
		sb += int64(len(b))
	}
	m.adoptSegments(d)
	t.Logf("today, first describe: %v, image.json %d KiB + %d segments (%d MiB)", time.Since(t0), len(d.Canonical())>>10, len(bodies), sb>>20)

	commit := func(name string, writes []int64) {
		next := m.Clone()
		dirtyLeaves := map[int64]bool{}
		dirtySegs := map[int]bool{}
		for _, b := range writes {
			next.Set(b, sha())
			dirtyLeaves[b/leafBlocks] = true
			dirtySegs[int(b/SegmentBlocks)] = true
		}
		t1 := time.Now()
		d, bodies := next.Describe(dirtySegs)
		raw := d.Canonical()
		_ = sum(raw)
		took := time.Since(t1)
		var sb int64
		for _, b := range bodies {
			sb += int64(len(b))
			_ = sum(b)
		}
		next.adoptSegments(d)
		t.Logf("%s, today: %v, %d objects, %d KiB (image.json %d KiB, %d segments %d KiB)", name, took, len(bodies)+1, (int64(len(raw))+sb)>>10, len(raw)>>10, len(bodies), sb>>10)
		pst := pagedState{segs: map[int64]map[uint16]Sha{}, pages: map[int64]Sha{}}
		for k, v := range st.segs {
			pst.segs[k] = v // shared until a page is touched: copied below
		}
		for k := range dirtyLeaves {
			pi := k / pdPageSegs
			if c, ok := pst.segs[pi]; ok {
				cp := make(map[uint16]Sha, len(c)+1)
				for a, b := range c {
					cp[a] = b
				}
				pst.segs[pi] = cp
			}
		}
		for k, v := range st.pages {
			pst.pages[k] = v
		}
		t2 := time.Now()
		o := pdDescribe(next, &pst, dirtyLeaves, put)
		t.Logf("%s, paged: %v, %d objects, %d KiB (root %d KiB)", name, time.Since(t2), o.objects, o.bytes>>10, o.root>>10)
		pdCheck(t, next, &pst, objs)
	}
	commit("1 file", []int64{3})
	spread := make([]int64, 10000)
	for i := range spread {
		spread[i] = rng.Int64N(nb)
	}
	commit("10k files spread", spread)
}

func heldLeaves(m *ImageMap) int {
	n := 0
	m.leaves.each(func(int64, *mapLeaf) bool { n++; return true })
	return n
}
