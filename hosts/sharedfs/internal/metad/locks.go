package metad

import (
	"encoding/json"
	"math"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// flock / fcntl (POSIX) / OFD locks shared by every client of a volume.
//
// One row per inode: ("lk", ino) → JSON list of lock entries. flock locks
// live in their own space; posix and OFD locks share one space (as on
// Linux). Owner = (client, epoch, owner id chosen by the client: pid for
// posix, open-file id for OFD/flock). Blocking requests watch the lock row
// (or sleep until the earliest conflicting expiry) and retry.
//
// Expiry: a client (id, epoch) holding locks has one lock lease, ("lkl",
// cid, ep) → (gen, exp), and every entry it takes rides on it (Gen). The
// client's ORenew moves that one expiry, however many files it holds locks
// on. An entry is live while its own expiry (Exp) has not passed or its
// lease still has its generation and has not expired. An expired lease is
// never extended: the client's next lock starts a new generation, so a dead
// client's locks vanish at expiry and stay gone. A rewrite of a lock row
// stores in each entry its lease's expiry as of then, so a reader looks up
// a lease only for an entry whose own expiry has passed.
//
// ("lkby", cid, ep, ino) → the entries the client holds on ino, and ("lkn",
// cid, ep) → (files, entries), its sums over them, read by the bounds.

type lockEnt struct {
	Kind  string `json:"k"`
	Type  string `json:"t"`
	Start int64  `json:"s"`
	End   int64  `json:"e"` // exclusive; MaxInt64 = EOF
	Cid   string `json:"c"`
	Ep    string `json:"ep"`
	Owner uint64 `json:"o"`
	Exp   int64  `json:"x"`
	// Gen: the generation of its holder's lock lease the entry rides on; 0
	// for an entry written before lock leases (its own Exp only, until its
	// client's next renew or lock moves it onto a lease)
	Gen int64 `json:"g,omitempty"`
}

// maxLockEnts bounds the entries of one inode's lock row. The row is one
// value, read and rewritten whole by every lock and unlock, so an owner
// locking disjoint ranges of one file (byte 0, byte 2, byte 4, ...) would
// otherwise grow it without bound: each op costing more than the last, on
// a store every volume shares. Past the bound a lock answers ENOLCK, as
// Linux does when its lock table is full. FoundationDB's value limit
// (100 kB) holds about 900 entries.
const maxLockEnts = 512

// maxLockedInodes and maxClientLockEnts bound what one client (id, epoch)
// holds across the volume: the files it has a lock entry on, and its own
// entries summed over them. A host runs one client per volume for all its
// sandboxes, so these are bounds of a host: 16384 files is a hundred
// sandboxes with over 150 locked files each. A renew moves one lease, not
// the files, so they bound the ("lkby") rows a client keeps and what the
// end of its lease drops at once. Past either bound a lock answers ENOLCK,
// as Linux does when its lock table is full; locks on files the client
// already holds still change. (Variables for tests.)
var (
	maxLockedInodes   = 16384
	maxClientLockEnts = 65536
)

func (k *keys) lk(ino uint64) []byte                   { return cat(k.p, pack("lk", ino)) }
func (k *keys) lkby(cid, ep string, ino uint64) []byte { return cat(k.p, pack("lkby", cid, ep, ino)) }
func (k *keys) lkbyPrefix(cid, ep string) []byte       { return cat(k.p, pack("lkby", cid, ep)) }
func (k *keys) lkl(cid, ep string) []byte              { return cat(k.p, pack("lkl", cid, ep)) }
func (k *keys) lkn(cid, ep string) []byte              { return cat(k.p, pack("lkn", cid, ep)) }

// lockLease: a client's lock lease ("lkl"); gen 0 = none.
type lockLease struct{ gen, exp int64 }

func decLockLease(v []byte) lockLease {
	if len(v) != 16 {
		return lockLease{}
	}
	return lockLease{leInt(v[:8]), leInt(v[8:])}
}

func (l lockLease) enc() []byte { return append(leBytes(l.gen), leBytes(l.exp)...) }

func (l lockLease) live(now int64) bool { return l.gen != 0 && l.exp > now }

// lockCount: a client's ("lkn") sums over its ("lkby") rows.
type lockCount struct{ files, ents int }

func decCount(v []byte) lockCount {
	if len(v) != 16 {
		return lockCount{}
	}
	return lockCount{int(leInt(v[:8])), int(leInt(v[8:]))}
}

func (v *Volume) setCount(tx Tx, cid, ep string, c lockCount) {
	if c.files <= 0 {
		tx.Clear(v.k.lkn(cid, ep))
		return
	}
	tx.Set(v.k.lkn(cid, ep), append(leBytes(int64(c.files)), leBytes(int64(max(c.ents, 0)))...))
}

type lockHolder [2]string // (cid, ep)

func lockSpace(kind string) string {
	if kind == wire2.LockFlock {
		return "f"
	}
	return "p"
}

func (a *lockEnt) sameOwner(b *lockEnt) bool {
	return a.Cid == b.Cid && a.Ep == b.Ep && a.Owner == b.Owner && lockSpace(a.Kind) == lockSpace(b.Kind)
}

func (a *lockEnt) conflicts(b *lockEnt) bool {
	return lockSpace(a.Kind) == lockSpace(b.Kind) && !a.sameOwner(b) &&
		a.Start < b.End && b.Start < a.End && (a.Type == wire2.LockWrite || b.Type == wire2.LockWrite)
}

func (a *lockEnt) info() *wire2.LockInfo {
	l := a.End - a.Start
	if a.End == math.MaxInt64 {
		l = 0
	}
	return &wire2.LockInfo{Kind: a.Kind, Type: a.Type, Start: a.Start, Len: l, Cid: a.Cid, Ep: a.Ep, Owner: a.Owner, Exp: a.Exp}
}

func decEnts(v []byte) []lockEnt {
	var ls []lockEnt
	if v != nil {
		json.Unmarshal(v, &ls)
	}
	return ls
}

// liveLocks decodes a lock row and keeps its live entries, each with its
// expiry as of now: its own, or its lease's when that is later. known holds
// leases already read; the others an entry needs (its own expiry passed)
// are read as snapshots, all in one round trip: a lease seen expired cannot
// come back, and one seen live may only move on.
func (v *Volume) liveLocks(tx Tx, raw []byte, now int64, known map[lockHolder]lockLease) []lockEnt {
	ls := decEnts(raw)
	var futs map[lockHolder]Future
	for i := range ls {
		l := &ls[i]
		h := lockHolder{l.Cid, l.Ep}
		if l.Exp > now || l.Gen == 0 {
			continue
		}
		if _, ok := known[h]; ok {
			continue
		}
		if futs == nil {
			futs = map[lockHolder]Future{}
		}
		if futs[h] == nil {
			futs[h] = tx.SnapGet(v.k.lkl(l.Cid, l.Ep))
		}
	}
	leases := known
	if len(futs) > 0 {
		leases = make(map[lockHolder]lockLease, len(known)+len(futs))
		for h, l := range known {
			leases[h] = l
		}
		for h, f := range futs {
			leases[h] = decLockLease(must(f))
		}
	}
	out := ls[:0]
	for _, l := range ls {
		if l.Gen != 0 {
			if le, ok := leases[lockHolder{l.Cid, l.Ep}]; ok && le.gen == l.Gen && le.exp > l.Exp {
				l.Exp = le.exp
			}
		}
		if l.Exp > now {
			out = append(out, l)
		}
	}
	return out
}

// carve removes owner's coverage of [s, e) from ls (POSIX split semantics).
func carve(ls []lockEnt, me *lockEnt) []lockEnt {
	var out []lockEnt
	for _, l := range ls {
		if !l.sameOwner(me) || l.End <= me.Start || me.End <= l.Start {
			out = append(out, l)
			continue
		}
		if l.Start < me.Start {
			left := l
			left.End = me.Start
			out = append(out, left)
		}
		if me.End < l.End {
			right := l
			right.Start = me.End
			out = append(out, right)
		}
	}
	return out
}

// ownLocks: how many entries of ls (cid, ep) holds.
func ownLocks(ls []lockEnt, cid, ep string) int {
	n := 0
	for i := range ls {
		if ls[i].Cid == cid && ls[i].Ep == ep {
			n++
		}
	}
	return n
}

// lkbyCount: the entries a ("lkby", cid, ep, ino) row says its client holds
// on ino (its value; a row written before it carried one counts 1); 0 for
// no row.
func lkbyCount(v []byte) int {
	if v == nil {
		return 0
	}
	if len(v) != 8 {
		return 1
	}
	return max(1, int(leInt(v)))
}

// writeLocks stores ino's lock row and me's client's ("lkby") row for it,
// and returns how that client's sums move, from had entries on ino before.
func (v *Volume) writeLocks(tx Tx, ino uint64, ls []lockEnt, me *lockEnt, had int) lockCount {
	if len(ls) == 0 {
		tx.Clear(v.k.lk(ino))
	} else {
		b, _ := json.Marshal(ls)
		tx.Set(v.k.lk(ino), b)
	}
	n := ownLocks(ls, me.Cid, me.Ep)
	if n > 0 {
		tx.Set(v.k.lkby(me.Cid, me.Ep, ino), leBytes(int64(n)))
	} else {
		tx.Clear(v.k.lkby(me.Cid, me.Ep, ino))
	}
	d := lockCount{ents: n - had}
	switch {
	case n > 0 && had == 0:
		d.files = 1
	case n == 0 && had > 0:
		d.files = -1
	}
	return d
}

func (v *Volume) lockReq(cid, ep string, r *wire2.ReqL) *lockEnt {
	kind := r.LockKind
	if kind == "" {
		kind = wire2.LockPosix
	}
	end := int64(math.MaxInt64)
	if r.LockLen > 0 && r.LockStart <= math.MaxInt64-r.LockLen {
		end = r.LockStart + r.LockLen
	}
	start := r.LockStart
	if kind == wire2.LockFlock {
		start, end = 0, math.MaxInt64
	}
	return &lockEnt{Kind: kind, Type: r.LockType, Start: start, End: end, Cid: cid, Ep: ep, Owner: r.LockOwner}
}

func (v *Volume) lock(cid, ep string, r *wire2.ReqL) (*wire2.RespL, int) {
	me := v.lockReq(cid, ep, r)
	if me.Type != wire2.LockRead && me.Type != wire2.LockWrite {
		return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: "lock type must be r or w"}}, 0
	}
	if me.Start < 0 || r.LockLen < 0 {
		return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: "bad range"}}, 0
	}
	waitMs := r.LockWaitMs
	if waitMs <= 0 {
		waitMs = 30000
	}
	t0 := time.Now()
	deadline := t0.Add(time.Duration(waitMs) * time.Millisecond)
	attempts := 0
	for {
		type res struct {
			out     *wire2.RespL
			blocked *lockEnt
			raw     []byte
		}
		rr, _, n, err := v.srv.kv.Update(func(tx Tx) (any, error) {
			now := time.Now().UnixNano()
			if (&txc{v: v, k: v.k, tx: tx, req: &r.Req}).inode(r.Ino) == nil {
				return nil, fail(wire2.ENOENT, "ino %d", r.Ino)
			}
			rowF := tx.Get(v.k.lk(r.Ino))
			var byF, leaseF, cntF Future
			if !r.LockTest { // read with the row: no round trip of their own
				byF = tx.SnapGet(v.k.lkby(cid, ep, r.Ino))
				leaseF = tx.Get(v.k.lkl(cid, ep))
				cntF = tx.Get(v.k.lkn(cid, ep))
			}
			raw := must(rowF)
			var lease lockLease
			var known map[lockHolder]lockLease
			if !r.LockTest {
				lease = decLockLease(must(leaseF))
				known = map[lockHolder]lockLease{{cid, ep}: lease}
			}
			ls := v.liveLocks(tx, raw, now, known)
			for i := range ls {
				if ls[i].conflicts(me) {
					cp := ls[i]
					if r.LockTest {
						return res{out: &wire2.RespL{Lock: cp.info()}}, nil
					}
					return res{blocked: &cp, raw: raw}, nil
				}
			}
			if r.LockTest {
				return res{out: &wire2.RespL{}}, nil
			}
			exp := now + int64(v.ttl())
			had := lkbyCount(must(byF))
			cnt := decCount(must(cntF))
			if !lease.live(now) {
				gen := max(now, lease.gen+1)
				if lease.gen == 0 {
					// no lease yet: entries the client took before lock
					// leases move onto the new one
					cnt = v.adoptLocks(tx, cid, ep, gen, exp, now, r.Ino)
					for i := range ls {
						if ls[i].Cid == cid && ls[i].Ep == ep {
							ls[i].Gen, ls[i].Exp = gen, max(ls[i].Exp, exp)
						}
					}
				} else {
					// expired: its entries are dead (liveLocks dropped this
					// row's), and so are the rows counting them
					b, e := prefixRange(v.k.lkbyPrefix(cid, ep))
					tx.ClearRange(b, e)
					cnt = lockCount{}
				}
				had = 0 // ino's row is not in cnt
				lease = lockLease{gen: gen}
			}
			lease.exp = max(lease.exp, exp)
			tx.Set(v.k.lkl(cid, ep), lease.enc())
			me.Exp, me.Gen = exp, lease.gen
			ls = append(carve(ls, me), *me)
			if len(ls) > maxLockEnts {
				return nil, fail(wire2.ENOLCK, "ino %d holds %d lock entries, the most one file keeps", r.Ino, maxLockEnts)
			}
			files, ents := cnt.files, cnt.ents-had // on files other than ino
			if had > 0 {
				files--
			}
			if files >= maxLockedInodes {
				return nil, fail(wire2.ENOLCK, "client holds locks on %d files, the most one client keeps", files)
			}
			if own := ownLocks(ls, cid, ep); ents+own > maxClientLockEnts {
				return nil, fail(wire2.ENOLCK, "client would hold %d lock entries, the most one client keeps is %d", ents+own, maxClientLockEnts)
			}
			d := v.writeLocks(tx, r.Ino, ls, me, had)
			v.setCount(tx, cid, ep, lockCount{cnt.files + d.files, cnt.ents + d.ents})
			// the holder renews before then; LockWait and LockTTL let it
			// bound the expiry on its own clock, LockGen names the lease
			// the entry rides on (client2 locks.go)
			return res{out: &wire2.RespL{Expires: me.Exp, LockTTL: int64(v.ttl()), LockWait: max(0, now-t0.UnixNano()), LockGen: me.Gen}}, nil
		})
		attempts += n
		if err != nil {
			return resultL(nil, err), attempts
		}
		x := rr.(res)
		if x.out != nil {
			return x.out, attempts
		}
		if !r.LockWait || time.Now().After(deadline) {
			d := "lock held"
			if r.LockWait {
				d = "lock wait timed out"
			}
			return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EAGAIN, Detail: d}, Lock: x.blocked.info()}, attempts
		}
		wait := time.Until(deadline)
		if ex := time.Until(time.Unix(0, x.blocked.Exp)) + 10*time.Millisecond; ex < wait {
			wait = ex
		}
		ch, cancel := v.srv.kv.Watch(v.k.lk(r.Ino), x.raw)
		select {
		case <-ch:
		case <-time.After(wait):
		case <-v.srv.quit:
		}
		cancel()
	}
}

func (v *Volume) unlock(cid, ep string, r *wire2.ReqL) (*wire2.RespL, int) {
	me := v.lockReq(cid, ep, r)
	_, _, n, err := v.srv.kv.Update(func(tx Tx) (any, error) {
		rowF, byF := tx.Get(v.k.lk(r.Ino)), tx.SnapGet(v.k.lkby(cid, ep, r.Ino))
		leaseF, cntF := tx.SnapGet(v.k.lkl(cid, ep)), tx.Get(v.k.lkn(cid, ep))
		raw := must(rowF)
		ls := v.liveLocks(tx, raw, time.Now().UnixNano(), map[lockHolder]lockLease{{cid, ep}: decLockLease(must(leaseF))})
		had := lkbyCount(must(byF))
		d := v.writeLocks(tx, r.Ino, carve(ls, me), me, had)
		if d != (lockCount{}) {
			c := decCount(must(cntF))
			v.setCount(tx, cid, ep, lockCount{c.files + d.files, c.ents + d.ents})
		}
		return nil, nil
	})
	if err != nil {
		return resultL(nil, err), n
	}
	return &wire2.RespL{}, n
}

// holdsLocks: (cid, ep) has a lock entry, by a read without the volume's
// lock. A lock taken after it was read has its own fresh expiry and is
// extended by the next renew. A failed read says yes (the renew goes on).
func (v *Volume) holdsLocks(cid, ep string) bool {
	b, e := prefixRange(v.k.lkbyPrefix(cid, ep))
	r, err := v.srv.kv.ReadHi(func(tx Tx) (any, error) {
		return len(mustRange(tx.GetRange(b, e, 1))) > 0, nil
	})
	return err != nil || r.(bool)
}

// renewLocks extends every lock entry of (cid, ep) by moving its lock
// lease (one key, however many files it holds locks on); called from
// ORenew. An expired lease is not extended: its entries are gone, and so
// are the rows that counted them. Returns the files the client holds locks
// on.
func (v *Volume) renewLocks(tx Tx, cid, ep string, now, exp int64) int {
	files, _ := v.renewLocksGen(tx, cid, ep, now, exp)
	return files
}

// renewLocksGen is renewLocks that also returns the generation of the lock
// lease it extended (0: none, the client's locks are gone), for the renew's
// lock report (RespL.LockGen).
func (v *Volume) renewLocksGen(tx Tx, cid, ep string, now, exp int64) (int, int64) {
	lf, cf := tx.Get(v.k.lkl(cid, ep)), tx.Get(v.k.lkn(cid, ep))
	lease := decLockLease(must(lf))
	switch {
	case lease.live(now):
		if exp > lease.exp {
			lease.exp = exp
			tx.Set(v.k.lkl(cid, ep), lease.enc())
		}
		return decCount(must(cf)).files, lease.gen
	case lease.gen != 0:
		b, e := prefixRange(v.k.lkbyPrefix(cid, ep))
		tx.ClearRange(b, e)
		tx.Clear(v.k.lkl(cid, ep))
		tx.Clear(v.k.lkn(cid, ep))
		return 0, 0
	}
	// no lease: entries taken before lock leases move onto one
	c := v.adoptLocks(tx, cid, ep, max(now, 1), exp, now, 0)
	var gen int64
	if c.files > 0 {
		gen = max(now, 1)
		tx.Set(v.k.lkl(cid, ep), lockLease{gen, exp}.enc())
	}
	v.setCount(tx, cid, ep, c)
	return c.files, gen
}

// lockLeaseGen: the generation of (cid, ep)'s lock lease if it is live, by
// a read without the volume's lock (0: none, or lapsed).
func (v *Volume) lockLeaseGen(cid, ep string) (int64, error) {
	r, err := v.srv.kv.ReadHi(func(tx Tx) (any, error) {
		l := decLockLease(must(tx.Get(v.k.lkl(cid, ep))))
		if !l.live(time.Now().UnixNano()) {
			return int64(0), nil
		}
		return l.gen, nil
	})
	if err != nil {
		return 0, err
	}
	return r.(int64), nil
}

// adoptLocks moves the live entries (cid, ep) holds on every file but skip,
// each on its own expiry (written before lock leases), onto lease
// generation gen with expiry exp, drops its expired ones, rewrites its
// ("lkby") rows to match, and returns its sums over them. It reads and
// rewrites each such file's row, once per client: every later renew moves
// the lease alone. Every lock row is requested before any is used, so a
// store that batches pending reads (Postgres: one statement) answers them
// in one round trip, not one per locked file.
func (v *Volume) adoptLocks(tx Tx, cid, ep string, gen, exp, now int64, skip uint64) lockCount {
	pre := v.k.lkbyPrefix(cid, ep)
	b, e := prefixRange(pre)
	type held struct {
		key []byte
		ino uint64
		row Future
	}
	var hs []held
	for _, kv := range mustRange(tx.GetRange(b, e, 0)) {
		ino, _, err := decodeInt(kv.Key[len(pre):])
		if err != nil || ino == skip {
			continue
		}
		hs = append(hs, held{key: kv.Key, ino: ino, row: tx.Get(v.k.lk(ino))})
	}
	var c lockCount
	for _, h := range hs {
		ls := decEnts(must(h.row))
		out := ls[:0]
		own := 0
		for _, l := range ls {
			if l.Cid == cid && l.Ep == ep {
				if l.Exp <= now {
					continue
				}
				l.Gen, l.Exp = gen, max(l.Exp, exp)
				own++
			}
			out = append(out, l)
		}
		if own == 0 {
			tx.Clear(h.key)
		} else {
			tx.Set(h.key, leBytes(int64(own)))
			c.files++
			c.ents += own
		}
		if len(out) == 0 {
			tx.Clear(v.k.lk(h.ino))
		} else {
			bb, _ := json.Marshal(out)
			tx.Set(v.k.lk(h.ino), bb)
		}
	}
	return c
}
