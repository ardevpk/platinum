package vold

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"log"
	"slices"
	"sync"
	"sync/atomic"
)

// ImageMap is a loaded image: one sha per 1 MiB block (zero = hole) plus the
// descriptor fields that carry forward into the next commit.
//
// It is held by segment (SegmentBlocks blocks, the unit image.json names),
// so what it costs follows what the image holds, not its size:
//   - a hole segment is a nil slot and costs nothing;
//   - a loaded segment keeps only its non-zero blocks (sorted offsets and
//     their shas) until it is mostly full, then all of them;
//   - a slot can be lazy: it loads on first touch, once, for every map that
//     shares it, and a failed load is an error of that lookup (never a hole);
//   - Clone shares every slot: a commit's new map copies the segments it
//     writes (Set) and no other.
//
// Concurrency: a map that has been shared (published to readers, or cloned)
// is never written again; its slots' segments are immutable, so any number
// of readers look up blocks without locks. Set and seal are for a map its
// one writer is still building (a commit's newMap before it is stored), the
// same rule the flat slice had.
type ImageMap struct {
	SizeBytes int64
	FS        ImageFS
	slots     []*segSlot // one per segment; nil: an all-hole segment
	segShas   []*string  // the segment shas the slots came from
	// owned: the segments this map copied to write into (Set), by segment,
	// each held whole until seal compacts it; ownedList lists them.
	owned     []*[SegmentBlocks]Sha
	ownedList []int
	// hint: the recipe bundle hint generation (+1) the store last had this
	// map's blocks named under (Daemon.hintBase); 0 is never.
	hint atomic.Uint64
}

// sparseMax is the most blocks a sealed segment keeps as a sorted list; one
// with more keeps every block (128 KiB). At the cut the list is 17 KiB.
const sparseMax = 512

// segment is one segment's blocks. Sealed segments are immutable.
type segment struct {
	n     int                 // non-zero blocks
	dense *[SegmentBlocks]Sha // every block, or nil (sparse)
	idx   []uint16            // sparse: the non-zero blocks' offsets, ascending
	shas  []Sha               // sparse: their shas
}

func (s *segment) at(j int) Sha {
	if s.dense != nil {
		return s.dense[j]
	}
	if i, ok := slices.BinarySearch(s.idx, uint16(j)); ok {
		return s.shas[i]
	}
	return Sha{}
}

// each calls fn for the non-zero blocks at offsets [j0, j1), ascending,
// until fn returns false; it reports whether it went to the end.
func (s *segment) each(j0, j1 int, fn func(j int, sha Sha) bool) bool {
	if s.dense != nil {
		for j := j0; j < j1; j++ {
			if !s.dense[j].IsZero() && !fn(j, s.dense[j]) {
				return false
			}
		}
		return true
	}
	i, _ := slices.BinarySearch(s.idx, uint16(j0))
	for ; i < len(s.idx) && int(s.idx[i]) < j1; i++ {
		if !fn(int(s.idx[i]), s.shas[i]) {
			return false
		}
	}
	return true
}

// fill writes the segment's first len(dst) blocks into dst.
func (s *segment) fill(dst []Sha) {
	if s.dense != nil {
		copy(dst, s.dense[:len(dst)])
		return
	}
	clear(dst)
	for i, j := range s.idx {
		if int(j) < len(dst) {
			dst[j] = s.shas[i]
		}
	}
}

// compactSegment is the sealed form of d: nil when it is all holes.
func compactSegment(d *[SegmentBlocks]Sha) *segment {
	n := 0
	for i := range d {
		if !d[i].IsZero() {
			n++
		}
	}
	if n == 0 {
		return nil
	}
	if n > sparseMax {
		return &segment{n: n, dense: d}
	}
	s := &segment{n: n, idx: make([]uint16, 0, n), shas: make([]Sha, 0, n)}
	for i := range d {
		if !d[i].IsZero() {
			s.idx = append(s.idx, uint16(i))
			s.shas = append(s.shas, d[i])
		}
	}
	return s
}

// segmentFromRaw builds a segment from n raw 32-byte shas (a segment body
// past its header, or a base.bin span) without holding them all.
func segmentFromRaw(raw []byte) *segment {
	n, cnt := len(raw)/32, 0
	for i := 0; i < n; i++ {
		if !isZero(raw[32*i : 32*i+32]) {
			cnt++
		}
	}
	s := &segment{n: cnt}
	if cnt > sparseMax {
		s.dense = new([SegmentBlocks]Sha)
		for i := 0; i < n; i++ {
			copy(s.dense[i][:], raw[32*i:])
		}
		return s
	}
	s.idx, s.shas = make([]uint16, 0, cnt), make([]Sha, 0, cnt)
	for i := 0; i < n; i++ {
		if b := raw[32*i : 32*i+32]; !isZero(b) {
			var v Sha
			copy(v[:], b)
			s.idx = append(s.idx, uint16(i))
			s.shas = append(s.shas, v)
		}
	}
	return s
}

// decodeSegmentBody parses a map segment of want blocks into a segment.
func decodeSegmentBody(b []byte, want int) (*segment, error) {
	if len(b) < 12 || !bytes.Equal(b[:4], segMagic[:]) {
		return nil, errors.New("map segment: bad magic")
	}
	if v := binary.LittleEndian.Uint16(b[4:]); v != 1 {
		return nil, fmt.Errorf("map segment: version %d", v)
	}
	n := int(binary.LittleEndian.Uint32(b[8:]))
	if n > SegmentBlocks || len(b) != 12+32*n {
		return nil, fmt.Errorf("map segment: n=%d len=%d", n, len(b))
	}
	if n > want {
		return nil, errors.New("overruns the image")
	}
	return segmentFromRaw(b[12:]), nil
}

// segSlot holds one non-hole segment of one or more maps: loaded, or loaded
// on first touch by load (single flight; a failure is retried by the next
// touch).
type segSlot struct {
	seg  atomic.Pointer[segment]
	mu   sync.Mutex
	load func(context.Context) (*segment, error)
}

func loadedSlot(s *segment) *segSlot {
	sl := &segSlot{}
	sl.seg.Store(s)
	return sl
}

func (sl *segSlot) get(ctx context.Context) (*segment, error) {
	if s := sl.seg.Load(); s != nil {
		return s, nil
	}
	sl.mu.Lock()
	defer sl.mu.Unlock()
	if s := sl.seg.Load(); s != nil {
		return s, nil
	}
	if sl.load == nil {
		return nil, errors.New("map segment has no source")
	}
	s, err := sl.load(ctx)
	if err == nil && s == nil {
		err = errors.New("map segment loaded empty")
	}
	if err != nil {
		return nil, err
	}
	sl.seg.Store(s)
	sl.load = nil
	return s, nil
}

// errSegmentNotLoaded: a lookup that does no I/O met a lazy segment.
var errSegmentNotLoaded = errors.New("map segment not loaded")

// NBlocks is the number of 1 MiB blocks.
func (m *ImageMap) NBlocks() int64 { return m.SizeBytes / BlockSize }

func nSegments(nb int64) int { return int((nb + SegmentBlocks - 1) / SegmentBlocks) }

// EmptyImage is an all-hole image of size bytes.
func EmptyImage(size int64) *ImageMap {
	nb := (size + BlockSize - 1) / BlockSize
	return &ImageMap{SizeBytes: nb * BlockSize, FS: ImageFS{Type: "ext4", BlockSize: 4096}, slots: make([]*segSlot, nSegments(nb)), segShas: make([]*string, nSegments(nb))}
}

func (m *ImageMap) slot(si int) *segSlot {
	if si < 0 || si >= len(m.slots) {
		return nil
	}
	return m.slots[si]
}

// Block returns block blk's sha (zero: a hole, or past the end), loading its
// segment if it is lazy. An error is the segment's load failing.
func (m *ImageMap) Block(ctx context.Context, blk int64) (Sha, error) {
	if blk < 0 || blk >= m.NBlocks() {
		return Sha{}, nil
	}
	si := int(blk / SegmentBlocks)
	sl := m.slot(si)
	if sl == nil {
		return Sha{}, nil
	}
	s := sl.seg.Load()
	if s == nil {
		var err error
		if s, err = sl.get(ctx); err != nil {
			return Sha{}, fmt.Errorf("image map segment %d: %w", si, err)
		}
	}
	return s.at(int(blk % SegmentBlocks)), nil
}

// Peek is Block without I/O: ok is false when blk's segment is lazy and not
// loaded yet (a hole, or past the end, is known: zero).
func (m *ImageMap) Peek(blk int64) (sha Sha, ok bool) {
	if blk < 0 || blk >= m.NBlocks() {
		return Sha{}, true
	}
	sl := m.slot(int(blk / SegmentBlocks))
	if sl == nil {
		return Sha{}, true
	}
	s := sl.seg.Load()
	if s == nil {
		return Sha{}, false
	}
	return s.at(int(blk % SegmentBlocks)), true
}

// hintAt is Peek as the store's bundle hints ask for blocks: a block of a
// segment not loaded is named as a hole (a hint, never a read).
func (m *ImageMap) hintAt(i int) [32]byte {
	s, _ := m.Peek(int64(i))
	return s
}

// peekRange is blocks [from, to) by Peek (a readahead window): a block of a
// segment not loaded is a hole.
func (m *ImageMap) peekRange(from, to int64) []Sha {
	out := make([]Sha, max(to-from, 0))
	m.PresentLoaded(from, to, func(blk int64, sha Sha) bool {
		out[blk-from] = sha
		return true
	})
	return out
}

// Set sets block blk to sha on a map that is not shared yet, copying its
// segment on its first write (the segments it shares stay as they are).
func (m *ImageMap) Set(ctx context.Context, blk int64, sha Sha) error {
	if blk < 0 || blk >= m.NBlocks() {
		return fmt.Errorf("block %d outside the image of %d blocks", blk, m.NBlocks())
	}
	si, j := int(blk/SegmentBlocks), int(blk%SegmentBlocks)
	var d *[SegmentBlocks]Sha
	if si < len(m.owned) {
		d = m.owned[si]
	}
	if d == nil {
		sl := m.slots[si]
		if sl == nil && sha.IsZero() {
			return nil // a hole stays a hole
		}
		d = new([SegmentBlocks]Sha)
		n := 0
		if sl != nil {
			s, err := sl.get(ctx)
			if err != nil {
				return fmt.Errorf("image map segment %d: %w", si, err)
			}
			s.fill(d[:])
			n = s.n
		}
		if len(m.owned) < len(m.slots) {
			m.owned = append(m.owned, make([]*[SegmentBlocks]Sha, len(m.slots)-len(m.owned))...)
		}
		m.owned[si] = d
		m.ownedList = append(m.ownedList, si)
		m.slots[si] = loadedSlot(&segment{n: n, dense: d})
		m.segShas[si] = nil
	}
	s := m.slots[si].seg.Load()
	if was := d[j].IsZero(); was != sha.IsZero() {
		if was {
			s.n++
		} else {
			s.n--
		}
	}
	d[j] = sha
	return nil
}

// seal compacts the segments Set wrote. A map is sealed before it is shared
// (Describe does it); a sealed map's next Set copies its segment again.
func (m *ImageMap) seal() {
	for _, si := range m.ownedList {
		if s := compactSegment(m.owned[si]); s == nil {
			m.slots[si] = nil
		} else {
			m.slots[si] = loadedSlot(s)
		}
	}
	m.owned, m.ownedList = nil, nil
}

// Clone is a copy of the map for a commit to write into: every segment is
// shared until the copy writes it. It never writes m: a segment m is still
// writing into is copied.
func (m *ImageMap) Clone() *ImageMap {
	c := &ImageMap{SizeBytes: m.SizeBytes, FS: m.FS, slots: slices.Clone(m.slots), segShas: slices.Clone(m.segShas)}
	for _, si := range m.ownedList {
		cp := *m.owned[si]
		if s := compactSegment(&cp); s == nil {
			c.slots[si] = nil
		} else {
			c.slots[si] = loadedSlot(s)
		}
	}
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
	m.SizeBytes = nb * BlockSize
	if old%SegmentBlocks != 0 {
		if last := int(old / SegmentBlocks); last < len(m.segShas) {
			m.segShas[last] = nil
		}
	}
	for n := nSegments(nb); len(m.slots) < n; {
		m.slots = append(m.slots, nil)
	}
	for n := nSegments(nb); len(m.segShas) < n; {
		m.segShas = append(m.segShas, nil)
	}
	return true
}

// present walks the non-zero blocks in [from, to) in ascending order until fn
// returns false. With load false a lazy segment ends the walk with
// errSegmentNotLoaded.
func (m *ImageMap) present(ctx context.Context, load bool, from, to int64, fn func(blk int64, sha Sha) bool) error {
	from, to = max(from, 0), min(to, m.NBlocks())
	for si := int(from / SegmentBlocks); int64(si)*SegmentBlocks < to; si++ {
		sl := m.slot(si)
		if sl == nil {
			continue
		}
		s := sl.seg.Load()
		if s == nil {
			if !load {
				return errSegmentNotLoaded
			}
			var err error
			if s, err = sl.get(ctx); err != nil {
				return fmt.Errorf("image map segment %d: %w", si, err)
			}
		}
		lo := int64(si) * SegmentBlocks
		j0, j1 := int(max(from-lo, 0)), int(min(to-lo, SegmentBlocks))
		if !s.each(j0, j1, func(j int, sha Sha) bool { return fn(lo+int64(j), sha) }) {
			return nil
		}
	}
	return nil
}

// Present calls fn for each non-zero block in [from, to), ascending, loading
// the lazy segments it reaches, until fn returns false.
func (m *ImageMap) Present(ctx context.Context, from, to int64, fn func(blk int64, sha Sha) bool) error {
	return m.present(ctx, true, from, to, fn)
}

// PresentLoaded is Present without I/O: it reports false when a lazy
// segment stopped it.
func (m *ImageMap) PresentLoaded(from, to int64, fn func(blk int64, sha Sha) bool) bool {
	return m.present(context.Background(), false, from, to, fn) == nil
}

// Changed calls fn for each block whose sha differs between m and old
// (blocks past old's end compare with holes), ascending, until fn returns
// an error. A segment m shares with old is skipped unread.
func (m *ImageMap) Changed(ctx context.Context, old *ImageMap, fn func(blk int64, cur, was Sha) error) error {
	var a, b [SegmentBlocks]Sha
	nb := m.NBlocks()
	for si := range m.slots {
		cs, os := m.slot(si), old.slot(si)
		if cs == os {
			continue
		}
		lo := int64(si) * SegmentBlocks
		n := int(min(nb-lo, SegmentBlocks))
		for _, x := range []struct {
			sl  *segSlot
			dst []Sha
		}{{cs, a[:n]}, {os, b[:n]}} {
			if x.sl == nil {
				clear(x.dst)
				continue
			}
			s, err := x.sl.get(ctx)
			if err != nil {
				return fmt.Errorf("image map segment %d: %w", si, err)
			}
			s.fill(x.dst)
		}
		if on := old.NBlocks() - lo; on < int64(n) {
			clear(b[max(on, 0):n])
		}
		for j := 0; j < n; j++ {
			if a[j] != b[j] {
				if err := fn(lo+int64(j), a[j], b[j]); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// loadAll loads every lazy segment, lanes at a time; the first error wins.
func (m *ImageMap) loadAll(ctx context.Context, lanes int) error {
	var wg sync.WaitGroup
	errs := make(chan error, 1)
	sem := make(chan struct{}, lanes)
	for si, sl := range m.slots {
		if sl == nil || sl.seg.Load() != nil {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			if _, err := sl.get(ctx); err != nil {
				select {
				case errs <- fmt.Errorf("image map segment %d: %w", si, err):
				default:
				}
			}
		}()
	}
	wg.Wait()
	select {
	case err := <-errs:
		return err
	default:
		return nil
	}
}

// Describe rebuilds the descriptor for m, re-encoding only the segments in
// dirtySegs, the ones Set wrote, and any whose sha is not known locally. It
// returns the segment bodies to upload keyed by segment index. It seals m.
func (m *ImageMap) Describe(ctx context.Context, dirtySegs map[int]bool) (*ImageDesc, map[int][]byte, error) {
	rewritten := map[int]bool{}
	for _, si := range m.ownedList {
		rewritten[si] = true
	}
	m.seal()
	nb := m.NBlocks()
	nseg := nSegments(nb)
	d := &ImageDesc{V: 1, BlockSize: BlockSize, SizeBytes: m.SizeBytes, SegmentBlocks: SegmentBlocks, Segments: make([]*string, nseg), FS: m.FS}
	if d.FS.Type == "" {
		d.FS = ImageFS{Type: "ext4", BlockSize: 4096}
	}
	bodies := map[int][]byte{}
	var buf []Sha
	for s := 0; s < nseg; s++ {
		var seg *segment
		if sl := m.slot(s); sl != nil {
			var err error
			if seg, err = sl.get(ctx); err != nil {
				return nil, nil, fmt.Errorf("image map segment %d: %w", s, err)
			}
		}
		nonZero := seg != nil && seg.n > 0
		if seg != nil {
			d.NonZeroBlocks += int64(seg.n)
		}
		if !dirtySegs[s] && !rewritten[s] && s < len(m.segShas) && (m.segShas[s] != nil || !nonZero) {
			d.Segments[s] = m.segShas[s]
			continue
		}
		if !nonZero {
			d.Segments[s] = nil
			continue
		}
		lo := int64(s) * SegmentBlocks
		if buf == nil {
			buf = make([]Sha, SegmentBlocks)
		}
		part := buf[:min(nb-lo, SegmentBlocks)]
		seg.fill(part)
		body := EncodeSegment(part)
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

// segmentRaw is segment si's blocks as the base.bin bytes hold them (nil:
// all holes), into buf (32 * SegmentBlocks bytes).
func (m *ImageMap) segmentRaw(ctx context.Context, si int, buf []byte) ([]byte, error) {
	sl := m.slot(si)
	if sl == nil {
		return nil, nil
	}
	s, err := sl.get(ctx)
	if err != nil {
		return nil, fmt.Errorf("image map segment %d: %w", si, err)
	}
	if s.n == 0 {
		return nil, nil
	}
	lo := int64(si) * SegmentBlocks
	n := int(min(m.NBlocks()-lo, SegmentBlocks))
	out := buf[:32*n]
	clear(out)
	s.each(0, n, func(j int, sha Sha) bool {
		copy(out[32*j:], sha[:])
		return true
	})
	return out, nil
}

// marshal and unmarshalImageMap are the local base.bin format: the raw sha
// array, preceded by the image size.
func (m *ImageMap) marshal() ([]byte, error) {
	b := make([]byte, 8+32*m.NBlocks())
	binary.LittleEndian.PutUint64(b, uint64(m.SizeBytes))
	buf := make([]byte, 32*SegmentBlocks)
	for si := range m.slots {
		raw, err := m.segmentRaw(context.Background(), si, buf)
		if err != nil {
			return nil, err
		}
		copy(b[8+32*int64(si)*SegmentBlocks:], raw)
	}
	return b, nil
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
	m := &ImageMap{SizeBytes: size, slots: make([]*segSlot, nSegments(nb))}
	for si := range m.slots {
		lo := 8 + 32*int64(si)*SegmentBlocks
		raw := b[lo : lo+32*min(nb-int64(si)*SegmentBlocks, SegmentBlocks)]
		if !isZero(raw) {
			m.slots[si] = loadedSlot(segmentFromRaw(raw))
		}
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

// heldBytes is about what the map holds in memory: its slots and the
// segments loaded (what a host pays per open map).
func (m *ImageMap) heldBytes() int64 {
	n := int64(len(m.slots)+len(m.segShas)) * 8
	for _, sl := range m.slots {
		if sl == nil {
			continue
		}
		n += 64
		if s := sl.seg.Load(); s != nil {
			if s.dense != nil {
				n += 32 * SegmentBlocks
			} else {
				n += int64(cap(s.idx))*2 + int64(cap(s.shas))*32
			}
		}
	}
	return n
}

// logImageMap logs what a mount's base map holds when it is opened: what the
// host pays per open image, and what it would pay for a flat map.
func logImageMap(mountID string, m *ImageMap) {
	segs := 0
	for _, sl := range m.slots {
		if sl != nil {
			segs++
		}
	}
	present, _ := m.presentLoaded()
	log.Printf("[vold] %s image map: %d MiB image, %d of %d segments hold blocks, %d blocks present, held %d KiB (flat %d KiB)",
		mountID, m.SizeBytes>>20, segs, len(m.slots), present, (m.heldBytes()+1023)>>10, (32*m.NBlocks()+1023)>>10)
}

// presentLoaded counts the non-zero blocks of the loaded segments, and
// reports whether every segment is loaded.
func (m *ImageMap) presentLoaded() (n int64, all bool) {
	all = true
	for _, sl := range m.slots {
		if sl == nil {
			continue
		}
		if s := sl.seg.Load(); s != nil {
			n += int64(s.n)
		} else {
			all = false
		}
	}
	return n, all
}
