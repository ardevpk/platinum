//go:build linux

package vold

import (
	"encoding/binary"
	"fmt"
	"math/bits"
	"os"
	"sync"
	"sync/atomic"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

// Unit states within one epoch.
const (
	unitNone    = 0
	unitWritten = 1 // the epoch's overlay file holds the unit's bytes
	unitZero    = 2 // the unit reads as zeros (discarded or write-zeroes)
)

var bitmapMagic = [4]byte{'P', 'T', 'V', 'B'}

const bitmapHeader = 4096

// epochBitmap is an epoch's dirty set at 4 KiB granularity, kept in a
// MAP_SHARED mapping of a file so it survives the death of the process (the
// page cache keeps it) and is persisted with msync at the epoch switch.
//
// Nothing is ever stored into a hole of the file. A store into a mapped hole
// makes the filesystem allocate a block in the page fault, and on a full disk
// that fault is a SIGBUS: it killed vold, every mount on the host with it,
// and the dirty bitmap pages that could not be written back took their
// written bits along, so writes the guest had already fsynced read back as
// zeros after the restart. The header is allocated (fallocate) when the file
// is opened; a page of the bitsets, and the page of the summary over it, is
// allocated before the first unit it holds is set (reserve), so a full disk
// fails that write, cleanly, instead of a page fault. A page of bits covers
// 128 MiB of the image, and the bitsets are 64 MB per TiB of it: allocated up
// front they cost 2.6 GB of disk per epoch of a 40 TiB volume, whatever it
// wrote. A page of the summary covers 4 GiB, and the summary is 1 MB per TiB:
// allocated up front it was 9.8 GB of disk per epoch at 10,000 TiB, and a
// commit scanned all of it. Reading a hole maps the zero page, which
// allocates nothing.
//
// Layout: 4 KiB header, one summary byte per 1 MiB block (non-zero once any
// unit of the block is set), then the written bitset and the zero bitset as
// little-endian uint64 words, each 4 KiB aligned.
type epochBitmap struct {
	f        *os.File
	mem      []byte
	nBlocks  int64
	nUnits   int64
	summary  []byte
	written  []uint64
	zeros    []uint64
	setUnits atomic.Int64 // units with any state, for dirty-byte reporting
	// wOff, zOff: where the bitsets start in the file. pages: one bit per
	// 4 KiB page of the bitsets (the same page of both), set once it is
	// allocated in the file; a page set in an earlier process is allocated
	// again, a no-op.
	wOff, zOff int64
	pages      []uint64
	// sOff: where the summary starts. spages: one bit per 4 KiB page of the
	// summary (4096 blocks), set once it is allocated; the scans over the
	// dirty blocks visit those pages only.
	sOff   int64
	spages []uint64
	resMu  sync.Mutex
	// wseq counts writes per 1 MiB block, bumped after each write's bytes
	// are in the overlay (write-behind only; nil when it is off). In memory:
	// a restart forgets every write-behind record with it. Held in groups of
	// wseqGroup blocks made on the first write to one: a group never written
	// reads as zero (8 bytes a block whole was 320 MB at 40 TiB).
	wseq []atomic.Pointer[[wseqGroup]uint64]
	// addr and size are where mem was mapped, kept after close: a memory
	// fault is matched against them (Mount.notePanic).
	addr, size uintptr
}

// wbAlloc allocates the write sequences (the write-behind is on).
var wbAlloc = writeBehindOn()

// wseqGroup: the blocks of one group of write sequences.
const wseqGroup = 4096

// bump marks blocks [b0, b1] written, after the bytes landed.
func (b *epochBitmap) bump(b0, b1 int64) {
	if b.wseq == nil {
		return
	}
	for blk := b0; blk <= b1 && blk < b.nBlocks; blk++ {
		g := &b.wseq[blk/wseqGroup]
		p := g.Load()
		if p == nil {
			g.CompareAndSwap(nil, new([wseqGroup]uint64))
			p = g.Load()
		}
		atomic.AddUint64(&p[blk%wseqGroup], 1)
	}
}

// wseqOf is block blk's write sequence.
func (b *epochBitmap) wseqOf(blk int64) uint64 {
	if b.wseq == nil || blk >= b.nBlocks {
		return 0
	}
	p := b.wseq[blk/wseqGroup].Load()
	if p == nil {
		return 0
	}
	return atomic.LoadUint64(&p[blk%wseqGroup])
}

// reserve allocates in the file the pages of both bitsets that hold units
// [u0, u1), before any of them is set.
func (b *epochBitmap) reserve(u0, u1 int64) error {
	if u1 <= u0 {
		return nil
	}
	p0, p1 := (u0/64*8)>>12, ((u1-1)/64*8)>>12
	s0, s1 := (u0/unitsPerBlock)>>12, ((u1-1)/unitsPerBlock)>>12
	held := func(p int64) bool { return atomic.LoadUint64(&b.pages[p/64])&(1<<(p%64)) != 0 }
	sheld := func(p int64) bool { return atomic.LoadUint64(&b.spages[p/64])&(1<<(p%64)) != 0 }
	all := true
	for p := p0; p <= p1 && all; p++ {
		all = held(p)
	}
	for p := s0; p <= s1 && all; p++ {
		all = sheld(p)
	}
	if all {
		return nil
	}
	b.resMu.Lock()
	defer b.resMu.Unlock()
	for p := s0; p <= s1; p++ {
		if sheld(p) {
			continue
		}
		if err := unix.Fallocate(int(b.f.Fd()), 0, b.sOff+p<<12, 4096); err != nil {
			return fmt.Errorf("dirty bitmap: allocate 4096 bytes: %w", err)
		}
		orWord(&b.spages[p/64], 1<<(p%64))
	}
	for p := p0; p <= p1; p++ {
		if held(p) {
			continue
		}
		q := p
		for q+1 <= p1 && !held(q+1) {
			q++
		}
		n := (q - p + 1) << 12
		for _, base := range []int64{b.wOff, b.zOff} {
			if err := unix.Fallocate(int(b.f.Fd()), 0, base+p<<12, n); err != nil {
				return fmt.Errorf("dirty bitmap: allocate %d bytes: %w", n, err)
			}
		}
		for r := p; r <= q; r++ {
			orWord(&b.pages[r/64], 1<<(r%64))
		}
		p = q
	}
	return nil
}

func align4k(n int64) int64 { return (n + 4095) &^ 4095 }

func bitmapLayout(nBlocks int64) (summaryOff, writtenOff, zeroOff, total int64) {
	nUnits := nBlocks * unitsPerBlock
	words := (nUnits + 63) / 64
	summaryOff = bitmapHeader
	writtenOff = align4k(summaryOff + nBlocks)
	zeroOff = align4k(writtenOff + words*8)
	total = align4k(zeroOff + words*8)
	return
}

// openBitmap opens or creates the bitmap file for an image of nBlocks.
func openBitmap(path string, nBlocks int64) (*epochBitmap, error) {
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, err
	}
	sOff, wOff, zOff, total := bitmapLayout(nBlocks)
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	fresh := st.Size() == 0
	if !fresh && st.Size() != total {
		f.Close()
		return nil, fmt.Errorf("bitmap %s: size %d, want %d", path, st.Size(), total)
	}
	if fresh {
		if err := f.Truncate(total); err != nil {
			f.Close()
			return nil, err
		}
	}
	// The header; the summary and the bitsets are allocated a page at a
	// time as units are set (reserve). Once allocated this is a no-op, and
	// when the disk cannot hold it the open fails here, cleanly, instead of
	// in a page fault later.
	if err := unix.Fallocate(int(f.Fd()), 0, 0, bitmapHeader); err != nil {
		f.Close()
		return nil, fmt.Errorf("bitmap %s: allocate %d bytes: %w", path, total, err)
	}
	mem, err := syscall.Mmap(int(f.Fd()), 0, int(total), syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_SHARED)
	if err != nil {
		f.Close()
		return nil, err
	}
	b := &epochBitmap{f: f, mem: mem, nBlocks: nBlocks, nUnits: nBlocks * unitsPerBlock, wOff: wOff, zOff: zOff,
		pages: make([]uint64, ((zOff-wOff)>>12+63)/64), sOff: sOff, spages: make([]uint64, ((nBlocks+4095)>>12+63)/64),
		addr: uintptr(unsafe.Pointer(&mem[0])), size: uintptr(len(mem))}
	if wbAlloc {
		b.wseq = make([]atomic.Pointer[[wseqGroup]uint64], (nBlocks+wseqGroup-1)/wseqGroup)
	}
	if fresh {
		copy(mem[0:4], bitmapMagic[:])
		binary.LittleEndian.PutUint64(mem[8:], uint64(nBlocks))
	} else {
		if string(mem[0:4]) != string(bitmapMagic[:]) || int64(binary.LittleEndian.Uint64(mem[8:])) != nBlocks {
			b.close()
			return nil, fmt.Errorf("bitmap %s: bad header", path)
		}
	}
	words := int((b.nUnits + 63) / 64)
	b.summary = mem[sOff : sOff+nBlocks]
	b.written = unsafe.Slice((*uint64)(unsafe.Pointer(&mem[wOff])), words)
	b.zeros = unsafe.Slice((*uint64)(unsafe.Pointer(&mem[zOff])), words)
	if !fresh {
		// The summary pages an earlier process allocated (a file from before
		// the summary was allocated by page has all of them).
		for off := sOff; off < sOff+nBlocks; {
			data, err := unix.Seek(int(f.Fd()), off, unix.SEEK_DATA)
			if err != nil || data >= sOff+nBlocks {
				break
			}
			hole, err := unix.Seek(int(f.Fd()), data, unix.SEEK_HOLE)
			if err != nil {
				hole = sOff + nBlocks
			}
			for p := (data - sOff) >> 12; p<<12 < min(hole, sOff+nBlocks)-sOff; p++ {
				b.spages[p/64] |= 1 << (p % 64)
			}
			off = hole
		}
		b.recount()
	}
	return b, nil
}

// eachSummaryPage calls fn with the blocks [lo, hi) of every allocated page
// of the summary, in order.
func (b *epochBitmap) eachSummaryPage(fn func(lo, hi int64)) {
	for w := range b.spages {
		v := atomic.LoadUint64(&b.spages[w])
		for v != 0 {
			i := int64(bits.TrailingZeros64(v))
			v &^= 1 << i
			lo := (int64(w)*64 + i) << 12
			fn(lo, min(lo+4096, b.nBlocks))
		}
	}
}

func (b *epochBitmap) recount() {
	var n int64
	b.eachSummaryPage(func(lo, hi int64) {
		for blk := lo; blk < hi; blk++ {
			if b.summary[blk] == 0 {
				continue
			}
			w0 := blk * unitsPerBlock / 64
			for w := w0; w < w0+unitsPerBlock/64; w++ {
				n += int64(popcount(atomic.LoadUint64(&b.written[w]) | atomic.LoadUint64(&b.zeros[w])))
			}
		}
	})
	b.setUnits.Store(n)
}

func popcount(x uint64) int {
	n := 0
	for x != 0 {
		x &= x - 1
		n++
	}
	return n
}

func orWord(p *uint64, mask uint64) (old uint64) {
	for {
		old = atomic.LoadUint64(p)
		if old&mask == mask || atomic.CompareAndSwapUint64(p, old, old|mask) {
			return old
		}
	}
}

func andNotWord(p *uint64, mask uint64) {
	for {
		old := atomic.LoadUint64(p)
		if old&mask == 0 || atomic.CompareAndSwapUint64(p, old, old&^mask) {
			return
		}
	}
}

// state returns the unit's state.
func (b *epochBitmap) state(u int64) int {
	w, m := u/64, uint64(1)<<(u%64)
	if atomic.LoadUint64(&b.written[w])&m != 0 {
		return unitWritten
	}
	if atomic.LoadUint64(&b.zeros[w])&m != 0 {
		return unitZero
	}
	return unitNone
}

// blockTouched reports whether any unit of block blk is set.
func (b *epochBitmap) blockTouched(blk int64) bool {
	return atomic.LoadUint32((*uint32)(unsafe.Pointer(&b.summary[blk&^3])))>>(8*(blk&3))&0xff != 0
}

func (b *epochBitmap) touch(blk int64) {
	p := (*uint32)(unsafe.Pointer(&b.summary[blk&^3]))
	mask := uint32(1) << (8 * (blk & 3))
	for {
		old := atomic.LoadUint32(p)
		if old&mask != 0 || atomic.CompareAndSwapUint32(p, old, old|mask) {
			return
		}
	}
}

// setWritten marks units [u0, u1) as written. The data must already be in the
// overlay file: a reissued request after a crash only ever sees a bit that
// points at bytes that exist. It fails, setting nothing, when the disk has no
// room for the bitmap's pages.
func (b *epochBitmap) setWritten(u0, u1 int64) error {
	if err := b.reserve(u0, u1); err != nil {
		return err
	}
	for u := u0; u < u1; {
		w := u / 64
		lo := u % 64
		hi := min(int64(64), lo+(u1-u))
		mask := wordMask(lo, hi)
		b.touch(u / unitsPerBlock)
		prevZ := atomic.LoadUint64(&b.zeros[w]) & mask
		old := orWord(&b.written[w], mask)
		andNotWord(&b.zeros[w], mask)
		b.setUnits.Add(int64(popcount(mask &^ old &^ prevZ)))
		u += hi - lo
	}
	return nil
}

// setZero marks units [u0, u1) as reading zero (it fails as setWritten does).
func (b *epochBitmap) setZero(u0, u1 int64) error {
	if err := b.reserve(u0, u1); err != nil {
		return err
	}
	for u := u0; u < u1; {
		w := u / 64
		lo := u % 64
		hi := min(int64(64), lo+(u1-u))
		mask := wordMask(lo, hi)
		b.touch(u / unitsPerBlock)
		prevW := atomic.LoadUint64(&b.written[w]) & mask
		old := orWord(&b.zeros[w], mask)
		andNotWord(&b.written[w], mask)
		b.setUnits.Add(int64(popcount(mask &^ old &^ prevW)))
		u += hi - lo
	}
	return nil
}

func wordMask(lo, hi int64) uint64 {
	if hi-lo == 64 {
		return ^uint64(0)
	}
	return ((uint64(1) << (hi - lo)) - 1) << lo
}

// dirtyBlocks lists the blocks with at least one set unit.
func (b *epochBitmap) dirtyBlocks() []int64 {
	var out []int64
	b.eachSummaryPage(func(lo, hi int64) {
		for blk := lo; blk < hi; blk++ {
			if b.summary[blk] != 0 {
				out = append(out, blk)
			}
		}
	})
	return out
}

// empty reports whether nothing was written in this epoch.
func (b *epochBitmap) empty() bool { return b.setUnits.Load() == 0 }

// dirtyExtents lists the set units as byte ranges, merged when adjacent.
func (b *epochBitmap) dirtyExtents() []Extent {
	var out []Extent
	for _, blk := range b.dirtyBlocks() {
		for u := blk * unitsPerBlock; u < (blk+1)*unitsPerBlock; u++ {
			if b.state(u) == unitNone {
				continue
			}
			off := u * UnitSize
			if n := len(out); n > 0 && out[n-1].Off+out[n-1].Len == off {
				out[n-1].Len += UnitSize
			} else {
				out = append(out, Extent{Off: off, Len: UnitSize})
			}
		}
	}
	return out
}

func (b *epochBitmap) sync() error {
	_, _, errno := syscall.Syscall(syscall.SYS_MSYNC, uintptr(unsafe.Pointer(&b.mem[0])), uintptr(len(b.mem)), syscall.MS_SYNC)
	if errno != 0 {
		return errno
	}
	return nil
}

func (b *epochBitmap) close() {
	if b.mem != nil {
		syscall.Munmap(b.mem)
		b.mem = nil
	}
	b.f.Close()
}
