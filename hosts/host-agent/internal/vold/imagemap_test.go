//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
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
			back, err := readBaseBin(filepath.Join(dir, "base.bin"), nil)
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

// Writing a commit's new map never changes the map it was cloned from, nor
// a clone of it; the segments it did not write stay shared.
func TestImageMapCopyOnWrite(t *testing.T) {
	size := int64(4*SegmentBlocks) * BlockSize
	base := EmptyImage(size)
	for b := int64(0); b < base.NBlocks(); b += 97 {
		base.setT(b, shaOf(int(b)))
	}
	base.describeT(nil)
	before := base.blocksT()
	next := base.Clone()
	sib := base.Clone()
	next.setT(5, shaOf(-1))
	next.setT(SegmentBlocks+3, Sha{})
	next.setT(2*SegmentBlocks+97*3, shaOf(-2))
	if got := base.blocksT(); fmt.Sprint(got) != fmt.Sprint(before) {
		t.Fatal("writing the clone changed its base")
	}
	if got := sib.blocksT(); fmt.Sprint(got) != fmt.Sprint(before) {
		t.Fatal("writing a clone changed its sibling")
	}
	if next.blockT(5) != shaOf(-1) || !next.blockT(SegmentBlocks+3).IsZero() {
		t.Fatal("the clone lost its writes")
	}
	next.describeT(nil)
	for si := range base.slots {
		shared := next.slots[si] == base.slots[si]
		if wrote := si < 3; shared == wrote {
			t.Fatalf("segment %d: shared=%v after the clone wrote segments 0-2", si, shared)
		}
	}
	// A map still being written is cloned by copying what it wrote.
	w := base.Clone()
	w.setT(7, shaOf(-3))
	c := w.Clone()
	w.setT(7, shaOf(-4))
	if c.blockT(7) != shaOf(-3) || w.blockT(7) != shaOf(-4) {
		t.Fatal("a clone of a map being written follows its later writes")
	}
}

// Readers look blocks up while commits clone, write and swap the map, as
// guest reads do while a commit lands: each sees one whole map, never a
// segment half written. Run with -race.
func TestImageMapReadersDuringCommitSwap(t *testing.T) {
	size := int64(3*SegmentBlocks) * BlockSize
	type version struct {
		m    *ImageMap
		want []Sha
	}
	first := EmptyImage(size)
	first.describeT(nil)
	var cur atomic.Pointer[version]
	cur.Store(&version{first, first.blocksT()})
	stop := make(chan struct{})
	var wg sync.WaitGroup
	var reads atomic.Int64
	errc := make(chan error, 8)
	for g := 0; g < 6; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			r := rand.New(rand.NewSource(int64(g)))
			for {
				select {
				case <-stop:
					return
				default:
				}
				v := cur.Load()
				nb := v.m.NBlocks()
				for i := 0; i < 64; i++ {
					b := r.Int63n(nb)
					s, err := v.m.Block(context.Background(), b)
					if err != nil || s != v.want[b] {
						errc <- fmt.Errorf("block %d: %x want %x (%v)", b, s[:4], v.want[b][:4], err)
						return
					}
					if p, ok := v.m.Peek(b); !ok || p != s {
						errc <- fmt.Errorf("peek %d differs", b)
						return
					}
				}
				lo := r.Int63n(nb)
				_ = v.m.Present(context.Background(), lo, lo+300, func(blk int64, s Sha) bool {
					if v.want[blk] != s {
						errc <- fmt.Errorf("present %d differs", blk)
					}
					return true
				})
				reads.Add(1)
			}
		}(g)
	}
	r := rand.New(rand.NewSource(99))
	for c := 0; c < 2000; c++ {
		v := cur.Load()
		next := v.m.Clone()
		want := append([]Sha(nil), v.want...)
		for i := 0; i < 1+r.Intn(200); i++ {
			b := r.Int63n(next.NBlocks())
			s := shaOf(c*1000 + i)
			if r.Intn(6) == 0 {
				s = Sha{}
			}
			next.setT(b, s)
			want[b] = s
		}
		next.describeT(nil)
		cur.Store(&version{next, want})
		select {
		case err := <-errc:
			close(stop)
			wg.Wait()
			t.Fatal(err)
		default:
		}
	}
	close(stop)
	wg.Wait()
	select {
	case err := <-errc:
		t.Fatal(err)
	default:
	}
	if reads.Load() == 0 {
		t.Fatal("no reader ran")
	}
}

// A lazy segment that cannot be loaded fails the read that needs it with
// EIO: it never reads as a hole and never panics. The next read loads it.
// A lookup that does no I/O reports it unknown, and the helpers that use
// one answer conservatively.
func TestImageMapLazySegmentLoadFailure(t *testing.T) {
	m := newTestMount(t, 2*SegmentBlocks*BlockSize)
	ms := m.d.cfg.Store.(*memStore)
	raw := bytes.Repeat([]byte{0x3c}, BlockSize)
	h, _, err := ms.Put(context.Background(), "org", raw)
	if err != nil {
		t.Fatal(err)
	}
	sha, _ := ParseSha(h)
	const blk = SegmentBlocks + 9 // in segment 1
	body := make([]Sha, SegmentBlocks)
	body[9] = sha
	enc := EncodeSegment(body)
	var down atomic.Bool
	down.Store(true)
	var loads atomic.Int64
	lazy := EmptyImage(2 * SegmentBlocks * BlockSize)
	lazy.slots[1] = &segSlot{load: func(ctx context.Context) (*segment, error) {
		loads.Add(1)
		if down.Load() {
			return nil, errors.New("object store: 503 slow down")
		}
		return decodeSegmentBody(enc, SegmentBlocks)
	}}
	ls := m.ls.Load()
	m.ls.Store(&layerSet{active: ls.active, base: lazy})

	if _, ok := lazy.Peek(blk); ok {
		t.Fatal("Peek of a lazy segment claims to know it")
	}
	if got := m.ls.Load().zeroRun(blk*unitsPerBlock, (blk+1)*unitsPerBlock); got != 0 {
		t.Fatalf("zeroRun over an unknown segment = %d, want 0 (zero it)", got)
	}
	buf := bytes.Repeat([]byte{0xee}, UnitSize)
	if got := m.handle(&ublk.Request{Ctx: context.Background(), Op: ublk.OpRead, Off: blk * BlockSize, Len: UnitSize, Buf: buf}); got != -int32(syscall.EIO) {
		t.Fatalf("read over a segment that cannot load = %d, want -EIO", got)
	}
	err = m.readAt(context.Background(), make([]byte, UnitSize), blk*BlockSize)
	if err == nil || !strings.Contains(err.Error(), "503") {
		t.Fatalf("read error = %v, want the store's", err)
	}
	// A block of a hole segment still reads without loading anything.
	if err := m.readAt(context.Background(), make([]byte, UnitSize), 3*BlockSize); err != nil {
		t.Fatalf("read of a hole segment: %v", err)
	}
	down.Store(false)
	got := make([]byte, UnitSize)
	if err := m.readAt(context.Background(), got, blk*BlockSize); err != nil || !bytes.Equal(got, raw[:UnitSize]) {
		t.Fatalf("read after the store came back: %v, equal=%v", err, bytes.Equal(got, raw[:UnitSize]))
	}
	n := loads.Load()
	if err := m.readAt(context.Background(), got, blk*BlockSize); err != nil || loads.Load() != n {
		t.Fatalf("a loaded segment loaded again (%d loads, %v)", loads.Load(), err)
	}
	if s, ok := lazy.Peek(blk); !ok || s != sha {
		t.Fatal("Peek after the load does not see the block")
	}
	// Many first readers share one load.
	lazy2 := EmptyImage(2 * SegmentBlocks * BlockSize)
	var loads2 atomic.Int64
	gate := make(chan struct{})
	lazy2.slots[1] = &segSlot{load: func(ctx context.Context) (*segment, error) {
		loads2.Add(1)
		<-gate
		return decodeSegmentBody(enc, SegmentBlocks)
	}}
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if s, err := lazy2.Block(context.Background(), blk); err != nil || s != sha {
				t.Errorf("concurrent first lookup: %x %v", s[:4], err)
			}
		}()
	}
	close(gate)
	wg.Wait()
	if loads2.Load() != 1 {
		t.Fatalf("%d loads for 8 first readers, want 1", loads2.Load())
	}
}

// Through the daemon: a segment loadImage cannot fetch fails the open, as
// before the map was paged.
func TestLoadImageSegmentMissingFailsOpen(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	d := m.d
	for _, sub := range []string{"images", "maps"} {
		if err := os.MkdirAll(filepath.Join(d.cfg.DataDir, sub), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	blocks := map[int64]Sha{1: shaOf(1), SegmentBlocks + 2: shaOf(2)}
	ref := writeMapScaleImage(t, d, 2*SegmentBlocks, blocks)
	img, _, err := d.loadImage(context.Background(), "org", "vol", ref)
	if err != nil || img.blockT(1) != shaOf(1) || img.blockT(SegmentBlocks+2) != shaOf(2) {
		t.Fatalf("load: %v", err)
	}
	ents, _ := os.ReadDir(filepath.Join(d.cfg.DataDir, "maps"))
	for _, e := range ents {
		_ = os.Remove(filepath.Join(d.cfg.DataDir, "maps", e.Name()))
	}
	// While a map holds its segments, a load of the image takes them from it,
	// reading no file.
	again, _, err := d.loadImage(context.Background(), "org", "vol", ref)
	if err != nil || again.slots[0].seg.Load() != img.slots[0].seg.Load() || again.slots[1].seg.Load() != img.slots[1].seg.Load() {
		t.Fatalf("a second load of an open image: %v, or its segments are copies", err)
	}
	// Once no map holds them, the cache lets them go and the load reads the
	// (missing) files.
	runtime.KeepAlive(img)
	runtime.KeepAlive(again)
	img, again = nil, nil
	for i := 0; d.segs.size() > 0; i++ {
		if i == 200 {
			t.Fatalf("the segment cache still names %d segments no map holds", d.segs.size())
		}
		runtime.GC()
		time.Sleep(10 * time.Millisecond)
	}
	if _, _, err := d.loadImage(context.Background(), "org", "vol", ref); err == nil {
		t.Fatal("an image whose segments are gone loaded")
	}
}

// A commit's image shares every segment the commit did not write with the
// map it was made from: a load of it (the chunk write behind the ack, the
// index job) reads only the segments the commit rewrote.
func TestCommitImageSharesSegments(t *testing.T) {
	r := newBehindRig(t, 2*SegmentBlocks*BlockSize)
	m, d := r.m, r.m.d
	ctx := context.Background()
	for _, sub := range []string{"images", "maps"} {
		if err := os.MkdirAll(filepath.Join(d.cfg.DataDir, sub), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	blocks := map[int64]Sha{1: shaOf(1), SegmentBlocks + 2: shaOf(2)}
	ref := writeMapScaleImage(t, d, 2*SegmentBlocks, blocks)
	img, _, err := d.loadImage(ctx, m.org(), m.st.VolumeID, ref)
	if err != nil {
		t.Fatal(err)
	}
	m.st.BaseRef, m.st.BaseCommitID = ref, ref.CommitID
	ls := m.ls.Load()
	m.ls.Store(&layerSet{active: ls.active, base: img})
	p := bytes.Repeat([]byte{9}, BlockSize)
	if err := m.writeAt(ctx, p, 3*BlockSize); err != nil { // in segment 0
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	res, err := m.commitEpoch(ctx, e)
	if err != nil {
		t.Fatal(err)
	}
	r.waitIdle(t)
	next := m.ls.Load().base
	if res.Ref == nil {
		t.Fatalf("commit %+v names no image", res)
	}
	loaded, _, err := d.loadImage(ctx, m.org(), m.st.VolumeID, *res.Ref)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.slots[1].seg.Load() != img.slots[1].seg.Load() {
		t.Fatal("the commit's image does not share the segment the commit left alone")
	}
	if loaded.slots[0].seg.Load() != next.slots[0].seg.Load() || loaded.blockT(3) != sum(p) {
		t.Fatal("the commit's image does not share the segment the commit wrote with the mount's new base")
	}
}
