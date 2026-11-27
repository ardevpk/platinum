package metad

import (
	"encoding/binary"
	"sync"
	"sync/atomic"
	"time"
)

// ---- contended dirs ----
//
// A dir whose lease is recalled again soon after its last hold-down ended is
// written by more than one client: every new grant is taken away again by the
// next foreign write, and each round costs that writer (and everyone queued
// behind it) a recall wait. After contendStrikes such recalls the dir is
// contended: no lease is granted on it at all, so every client's ops in it go
// to metad as shared ops (no recall, no local authority). It leaves the mode
// only through a grant to a client that has been its sole writer, as this
// metad saw it, for the sole-writer window (contended state, contSole); a dir
// re-contended soon after leaving waits twice as long next time (up to
// contMaxLevel doublings). Refusing a grant never changes what any op sees,
// so the mode is a grant policy only: fencing, recall and batches are as
// before.
//
// The state lives in the cool row ("cool", dir), which every recall and grant
// of the dir already reads and writes:
//
//	until    (LE u64) no grant before (the hold-down; older metads read only this)
//	strikes  (LE u64) recalls that came within a hold-down of the last one's end
//	cont     (LE u64) contended since (unix ns), 0 = not contended
//	level    (LE u64) the sole-writer window is Cool << (level-1)
//
// Who writes a contended dir is tracked in memory (contTrack): the shared
// mutations this metad fences that pass through the dir, and the grant
// requests it refuses there. A writer through another metad is not seen; at
// worst the dir leaves the mode early, is recalled once more, and comes back
// at the next level.

const (
	contendStrikes = 2 // recalls within a hold-down of each other before a dir is contended
	contMaxLevel   = 4 // the sole-writer window doubles up to Cool << 3
	contTrackMax   = 4096
)

type coolRow struct{ until, strikes, cont, level int64 }

func decCool(b []byte) coolRow {
	var r coolRow
	f := []*int64{&r.until, &r.strikes, &r.cont, &r.level}
	for i, p := range f {
		if len(b) < 8*(i+1) {
			break
		}
		*p = int64(binary.LittleEndian.Uint64(b[8*i:]))
	}
	return r
}

func (r coolRow) enc() []byte {
	out := make([]byte, 32)
	for i, x := range []int64{r.until, r.strikes, r.cont, r.level} {
		binary.LittleEndian.PutUint64(out[8*i:], uint64(x))
	}
	return out
}

// afterRecall: the row after a recall at now. first: the first recall of this
// grant (recalls of the same grant by other requesters only restart the
// hold-down). entered: the dir became contended.
func (r coolRow) afterRecall(base time.Duration, first bool, now int64) (out coolRow, entered bool) {
	out = r
	if first {
		switch {
		case r.until != 0 && now < r.until+int64(base):
			// re-contended within a hold-down of the last one's end (or of
			// the grant that ended the contended mode, which sets until)
			out.strikes = r.strikes + 1
		default:
			out.strikes = 1
			if r.until == 0 || now > r.until+int64(8*base) {
				out.level = 0 // left alone a long while: forgiven
			}
		}
		if out.cont == 0 && out.strikes >= contendStrikes {
			out.cont, entered = now, true
			out.level = min(out.level+1, contMaxLevel)
		}
	}
	out.until = now + int64(base)
	return out, entered
}

// sole: the window a contended dir's grantee must have been its only writer.
func (r coolRow) sole(base time.Duration) time.Duration {
	return base << (min(max(r.level, 1), contMaxLevel) - 1)
}

// afterExit: the row written with the grant that ends the contended mode. A
// recall soon after it is a strike at once (contendStrikes-1 kept), so a
// still-shared dir is back in the mode after one recall, not two.
func (r coolRow) afterExit(now int64) coolRow {
	return coolRow{until: now, strikes: contendStrikes - 1, level: r.level}
}

type contTrack struct {
	since   int64            // this metad has tracked the dir since
	cont    int64            // the row's cont this entry tracks
	writers map[string]int64 // client id → last write seen (unix ns)
}

type contended struct {
	mu sync.Mutex
	m  map[uint64]*contTrack
	n  atomic.Int32
	// idle: an entry whose dir no two clients wrote within this long is
	// forgotten (8 x Cool); pruned: when prune last ran (unix ns)
	idle   atomic.Int64
	pruned atomic.Int64 // len(m), read without the lock: 0 skips every note
}

// track: start (or keep) tracking dir, contended since cont.
func (s *contended) track(dir uint64, cont, now int64) *contTrack {
	t := s.m[dir]
	if t == nil || t.cont != cont {
		if s.m == nil || len(s.m) >= contTrackMax {
			s.m = map[uint64]*contTrack{} // bounded; a dropped entry only delays its exit
		}
		t = &contTrack{since: now, cont: cont, writers: map[string]int64{}}
		s.m[dir] = t
		s.n.Store(int32(len(s.m)))
	}
	return t
}

func (s *contended) drop(dir uint64) {
	s.mu.Lock()
	delete(s.m, dir)
	s.n.Store(int32(len(s.m)))
	s.mu.Unlock()
}

// note records a write by cid that passes through dir, if dir is contended.
func (s *contended) note(dir uint64, cid string, now int64) {
	if s.n.Load() == 0 || dir == 0 {
		return
	}
	s.prune(now)
	s.mu.Lock()
	if t := s.m[dir]; t != nil {
		t.writers[cid] = now
	}
	s.mu.Unlock()
}

// prune (at most once a second) forgets the dirs no two clients wrote
// within idle: nobody contends them any more, and while any entry is kept
// every shared mutation here notes its walk. The row stays contended; a
// grant request there starts tracking it again (its sole-writer window from
// then on), so forgetting only delays an exit, never grants early.
func (s *contended) prune(now int64) {
	idle := s.idle.Load()
	last := s.pruned.Load()
	if idle <= 0 || now-last < int64(time.Second) || !s.pruned.CompareAndSwap(last, now) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for d, t := range s.m {
		if now-t.since < idle {
			continue
		}
		recent := 0
		for _, at := range t.writers {
			if now-at < idle {
				recent++
			}
		}
		if recent < 2 {
			delete(s.m, d)
		}
	}
	s.n.Store(int32(len(s.m)))
}

// enter: dir became (or is) contended since cont; the two writers of the
// recall are its first known writers.
func (s *contended) enter(dir uint64, cont, now int64, base time.Duration, cids ...string) {
	s.idle.Store(int64(8 * base))
	s.mu.Lock()
	t := s.track(dir, cont, now)
	for _, c := range cids {
		t.writers[c] = now
	}
	s.mu.Unlock()
}

// soleWriter: a grant to cid may end dir's contended mode: this metad has
// tracked it for the window and saw no other client write it in that time.
// The request itself counts as a write by cid.
func (s *contended) soleWriter(dir uint64, cid string, cont, now int64, window time.Duration) bool {
	if s.idle.Load() == 0 {
		s.idle.Store(int64(8 * window))
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.track(dir, cont, now)
	t.writers[cid] = now
	if now-t.since < int64(window) {
		return false
	}
	for w, at := range t.writers {
		if w != cid && now-at < int64(window) {
			return false
		}
	}
	return true
}
