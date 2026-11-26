package metad

// Lanes: several groups of one volume in flight at once, the volume lock
// held for server time only.
//
// A group (kv_pgs.go) pre-runs its fns without the lock and, in the old
// path, then takes the lock, re-reads, re-runs and commits: the lock is
// held from the lock's answer to the commit's arrival, at least one round
// trip to the database, so one volume commits at most 1/RTT groups a
// second whatever its writers do. A lane sends the whole tail as ONE
// pipelined batch instead:
//
//	[wait for the group dispatched before it]  pg_advisory_lock/unlock(ticket)
//	volume lock                                pg_advisory_xact_lock(7600, part)
//	check: every store read of the pre-run is  1/0 when anything differs
//	       what the store holds now
//	the writes; the stamp S = nextval under the lock; versionstamped rows
//	with S written in by the server; head = S; COMMIT
//
// so the lock is taken and released by the server inside one batch, and
// the next group's batch, already queued behind it, follows at server
// speed: commit order, stamps and heads are exactly as before (stamps taken
// under the volume lock, head set to S in the same transaction), but the
// round trips of different groups overlap.
//
//   - Order: the combiner dispatches groups in queue order and each holds a
//     session advisory lock (its ticket) until its last commit; the next
//     group's batch waits for that ticket on the server before it takes
//     the volume lock. Groups of one combiner commit in dispatch order,
//     as when they ran one at a time (pipelined dependent ops keep their
//     order). Other metads and multi-volume fns take the volume lock as
//     before.
//   - Isolation: the check compares every read (point, range with its
//     limit, delta rows) the accepted fns made against the store under
//     the lock. Equal reads mean each fn's answer and writes are those it
//     would compute now (fns are functions of what they read; the group's
//     own earlier writes are applied in order before it). Any difference
//     aborts the transaction (nothing commits) and the same fns run on the
//     old path, on the same connection, still holding the ticket.
//   - Fns the batch cannot vouch for go to the old path: the group is cut
//     at the first one and the rest of it runs there, in order (one old
//     group, not one per fn: a re-run pre-run per cut fn made a group of
//     racing creates quadratic): a fn that read head (it needs the stamp before
//     the commit), declared a conflict it did not read, made a read of
//     another kind, or read a row an earlier fn of the group writes with a
//     versionstamp (its value is known only at the commit).

import (
	"context"
	crand "crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// pgsLanes: groups of one volume partition in flight at once per metad
// (SFS_PG_LANES; 1 = one at a time, the old path only).
var pgsLanes = pgEnvInt("SFS_PG_LANES", 8)

var pgLane struct {
	groups, fns, stale, slow, cutHead, cutDeclared, cutKind, cutVS, waitLocal, peak atomic.Int64
}

func pgLaneStats() map[string]int64 {
	return map[string]int64{"groups": pgLane.groups.Load(), "fns": pgLane.fns.Load(), "stale": pgLane.stale.Load(),
		"slow": pgLane.slow.Load(), "cut_head": pgLane.cutHead.Load(), "cut_declared": pgLane.cutDeclared.Load(),
		"cut_kind": pgLane.cutKind.Load(), "cut_vs": pgLane.cutVS.Load(), "wait_local": pgLane.waitLocal.Load(), "peak_in_flight": pgLane.peak.Load()}
}

// laneFlight: one dispatched group of a combiner.
type laneFlight struct {
	prev   *laneFlight
	ticket int64         // its session lock (0: none, wait for done instead)
	ready  chan struct{} // closed once ticket is held (or known to be 0)
	done   chan struct{} // closed when the group has answered every fn
}

var laneProc = func() int64 {
	var b [4]byte
	crand.Read(b[:])
	return int64(binary.BigEndian.Uint32(b[:]) & 0xffffff)
}()

var laneSeq atomic.Uint32

// nextTicket: a bigint advisory key no other process uses at the same time
// (one-key locks of the control plane are int4 hashes: never this range).
func nextTicket() int64 {
	return 0x5F5A<<48 | laneProc<<24 | int64(laneSeq.Add(1)&0xffffff)
}

// errLaneStale: the pre-run's reads were not what the store held under the lock.
const pgCodeStale = "22012" // division_by_zero, raised by the check

// pgCodeLockTimeout: lock_not_available (the wait for the previous flight's ticket)
const pgCodeLockTimeout = "55P03"

// runLane runs items as one dispatched group of part's combiner, on c
// (acquired by the combiner in dispatch order). It holds the flight's
// ticket from its first round trip to its end.
func (k *pgKV) runLane(c *pgxpool.Conn, part int, items []*gItem, fl *laneFlight) (wrote, took int) {
	var readyOnce sync.Once
	ready := func() { readyOnce.Do(func() { close(fl.ready) }) }
	fl.ticket = nextTicket()
	defer func() {
		ready()
		uctx, ucancel := context.WithTimeout(context.Background(), 2*time.Second)
		if c.Conn().PgConn().TxStatus() != 'I' {
			c.Exec(uctx, "ROLLBACK")
		}
		if _, err := c.Exec(uctx, `SELECT pg_advisory_unlock($1::int8)`, fl.ticket); err != nil {
			c.Conn().Close(context.Background()) // never hand a connection holding a ticket back to the pool
		}
		ucancel()
		finish(c)
		fl.prev = nil
		close(fl.done)
	}()
	ln := &lane{c: c, part: part, fl: fl, prev: fl.prev, ready: ready}
	slowN := 0
	for len(items) > 0 {
		var rest []*gItem
		var w, n int
		if slowN == 0 && !items[0].alone {
			rest, w, n, slowN = k.laneOnce(ln, items)
		} else {
			if slowN == 0 {
				slowN = 1
			}
			ln.waitLocal() // the old path does not wait on the server
			if !ln.began { // the ticket was never taken: take it now
				ln.began = true
				bctx, bcancel := context.WithTimeout(context.Background(), pgsGroupTimeout)
				_, err := c.Exec(bctx, `SELECT pg_advisory_lock($1::int8)`, fl.ticket)
				bcancel()
				ready()
				if err != nil {
					answerAll(items, wrapPg(err, false))
					return
				}
			}
			slowN = min(slowN, len(items))
			pgLane.slow.Add(1)
			ctx, cancel := context.WithTimeout(context.Background(), pgsGroupTimeout)
			var left []*gItem
			left, w, n = k.runGroupOn(ctx, c, time.Now(), []int{part}, items[:slowN])
			cancel()
			rest = append(left, items[slowN:]...)
			slowN = len(left)
		}
		wrote, took = wrote+w, took+n
		items = rest
	}
	return
}

// lane: the state of one flight across its rounds.
type lane struct {
	c     *pgxpool.Conn
	part  int
	fl    *laneFlight
	prev  *laneFlight // nil once waited for
	ready func()
	began bool // the ticket's statement went out
}

// waitLocal waits here for the previous flight to finish.
func (ln *lane) waitLocal() {
	if ln.prev != nil {
		<-ln.prev.done
		ln.prev = nil
	}
}

// serverWait: the ticket the commit batch waits for on the server (0:
// none needed).
func (ln *lane) serverWait() int64 {
	p := ln.prev
	if p == nil {
		return 0
	}
	<-p.ready
	select {
	case <-p.done:
		ln.prev = nil
		return 0
	default:
	}
	return p.ticket
}

// laneEligible: what the batch's check can vouch for (see the top).
func laneEligible(ch *pgsTx) bool {
	if ch.readHead {
		pgLane.cutHead.Add(1)
		return false
	}
	if ch.declared {
		pgLane.cutDeclared.Add(1)
		return false
	}
	for _, r := range ch.sreads {
		if !r.done || r.err != nil || (r.kind != 'g' && r.kind != 'd' && r.kind != 'r') {
			pgLane.cutKind.Add(1)
			return false
		}
	}
	return true
}

// laneOnce: one fast attempt for items, on c (idle). It commits a prefix
// of them and returns the rest; slowN > 0: run the first slowN of rest on
// the old path next.
func (k *pgKV) laneOnce(ln *lane, items []*gItem) (rest []*gItem, wrote, took, slowN int) {
	c, part := ln.c, ln.part
	ctx, cancel := context.WithTimeout(context.Background(), pgsGroupTimeout)
	defer cancel()
	t0 := time.Now()
	for _, it := range items {
		it.grouped = len(items) > 1
	}
	base := &pgTx{kv: k, conn: c, ctx: ctx, w: map[string]*ovl{}, readIso: `BEGIN ISOLATION LEVEL READ COMMITTED`, needPart: -1}
	if !ln.began {
		base.ticket = ln.fl.ticket
		base.onBegin = func() { ln.began = true; ln.ready() }
	}
	rollback := func() {
		if c.Conn().PgConn().TxStatus() != 'I' {
			rctx, rcancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer rcancel()
			if _, err := c.Exec(rctx, "ROLLBACK"); err != nil {
				base.berr = wrapPg(err, false)
			}
		}
	}
	g := &pgsGroup{parts: []int{part}, prev: map[int]int64{part: 0}}
	chs := make([]*pgsTx, len(items))
	runs := make([]childRun, len(items))
	all := make([]int, len(items))
	for i := range all {
		all[i] = i
	}
	base.prerun = true
	base.runSide(all, func(i int) {
		chs[i] = &pgsTx{base: base, g: g, idx: i, w: map[string]*ovl{}, needPart: -1, track: true}
		pgTrips.fns.Add(1)
		runs[i].res, runs[i].err, runs[i].pv = runChild(items[i].fn, chs[i])
	})
	base.prerun = false
	if base.berr != nil {
		answerAll(items, base.berr)
		return nil, 0, 0, 0
	}
	pgPreRun.add(time.Since(t0))
	var wr, vsw groupWrites
	type acc struct {
		it  *gItem
		ch  *pgsTx
		i   int
		res any
		err error
		pv  any
	}
	var ok []acc
	cut := len(items)
	for i, it := range items {
		if wrote >= pgsGroupBytes && len(ok) > 0 {
			cut = i
			pgTrips.deferred.Add(int64(len(items) - i))
			break
		}
		ch := chs[i]
		res, ferr, pv := runs[i].res, runs[i].err, runs[i].pv
		if ch.needPart < 0 && vsw.stale(ch) {
			pgLane.cutVS.Add(1)
			cut, slowN = i, len(items)-i
			break
		}
		if ch.needPart < 0 && wr.stale(ch) {
			pgTrips.reruns.Add(1)
			ch = &pgsTx{base: base, g: g, idx: i, w: map[string]*ovl{}, needPart: -1, track: true}
			pgTrips.fns.Add(1)
			res, ferr, pv = runChild(it.fn, ch)
			if base.berr != nil {
				answerAll(items, base.berr)
				return nil, 0, 0, 0
			}
			if ch.needPart < 0 && vsw.stale(ch) {
				pgLane.cutVS.Add(1)
				cut, slowN = i, len(items)-i
				break
			}
		}
		if ch.needPart >= 0 {
			// it needs another partition's lock: handed back (as the old path does)
			it.err = &pgErr{err: fmt.Errorf("touches partition %d", ch.needPart), code: "part", retry: true, probe: ch.needPart}
			close(it.done)
			continue
		}
		if pv == nil && !laneEligible(ch) {
			cut, slowN = i, len(items)-i
			break
		}
		if pv == nil && ferr == nil && ch.splitsVS(base) {
			pgLane.cutVS.Add(1)
			cut, slowN = i, len(items)-i
			break
		}
		if pv == nil && ferr == nil {
			wrote += ch.mergeLane(base, i)
			wr.addPlain(ch)
			vsw.addVS(ch)
		}
		ok = append(ok, acc{it, ch, i, res, ferr, pv})
	}
	rest = items[cut:]
	if len(ok) == 0 {
		rollback()
		if base.berr != nil {
			answerAll(items[cut:], base.berr)
			return nil, 0, 0, 0
		}
		return rest, 0, 0, slowN
	}
	if err := ctx.Err(); err != nil {
		// out of time before the commit was sent: nothing of it was
		// (groupUpdate re-runs a timed-out group's fns each alone)
		err := wrapPg(err, false)
		rollback()
		for _, a := range ok {
			a.it.err = err
			close(a.it.done)
		}
		answerAll(rest, err)
		return nil, 0, 0, 0
	}
	var ck laneCheck
	for _, a := range ok {
		if a.pv == nil {
			ck.add(a.i, a.ch.sreads)
		}
	}
	// the commit has its own time: a wait for the previous flight on the
	// server is bounded by lock_timeout (a clean abort), never by the
	// context (an unknown outcome)
	cctx, ccancel := context.WithTimeout(context.Background(), pgsGroupTimeout)
	defer ccancel()
	base.ctx = cctx
	S, deltaKeys, err := base.commitLane(part, ln.serverWait(), &ck)
	if err != nil {
		var pe *pgErr
		if asPgErr(err, &pe) && pe.code == pgCodeLockTimeout {
			pgLane.waitLocal.Add(1)
			base.berr = nil
			rollback()
			ln.waitLocal() // the previous flight is slow: wait for it here, then the old path
			pe.code = pgCodeStale
		}
		if asPgErr(err, &pe) && pe.code == pgCodeStale {
			pgLane.stale.Add(1)
			base.berr = nil // the check's abort: the connection is sound
			rollback()
			if base.berr == nil {
				back := make([]*gItem, 0, len(ok)+len(rest))
				for _, a := range ok {
					back = append(back, a.it)
				}
				return append(back, rest...), 0, 0, len(ok)
			}
			err = base.berr
		}
		for _, a := range ok {
			if a.it.err == nil {
				a.it.err = err
			}
			close(a.it.done)
		}
		answerAll(rest, err) // the connection may be dead: nothing more on it
		return nil, 0, 0, 0
	}
	pgLane.groups.Add(1)
	pgLane.fns.Add(int64(len(ok)))
	txStats.commit.add(time.Since(t0))
	txStats.observeCommit(time.Since(t0))
	pgsGroupSize.add(time.Duration(len(ok)) * time.Microsecond)
	for _, a := range ok {
		switch {
		case a.pv != nil:
			a.it.panicV = a.pv
		case a.err != nil:
			a.it.res, a.it.err = a.res, a.err
		default:
			var st []byte
			if a.ch.usedVS {
				st = make([]byte, stampLen)
				binary.BigEndian.PutUint64(st, uint64(S))
				binary.BigEndian.PutUint16(st[8:], uint16(a.i))
			}
			a.it.res, a.it.stamp = a.res, st
		}
		close(a.it.done)
	}
	k.noteDeltas(deltaKeys)
	k.w.kick()
	return rest, wrote, len(ok), slowN
}

// mergeLane replays this fn's writes onto the group's layer as mergeInto
// does, but versionstamped writes stay versionstamped: the server writes
// the stamp's 8 bytes at the commit; the batch order (fn i) is written
// here. A plain write after a versionstamped one of the same key wins
// over it (it drops it), as it would in order.
func (c *pgsTx) mergeLane(b *pgTx, i int) (n int) {
	// keep: ops without the ones match picks. A stamped key's template
	// (zero stamp, fn index) is not the key it becomes: a plain write of
	// the same bytes (fn 0's template equals a key with the zero stamp,
	// which uncollapse writes) is another row, and drops nothing of it.
	keep := func(ops []vsOp, match func(x vsOp) bool) []vsOp {
		out := ops[:0]
		for _, x := range ops {
			if !match(x) {
				out = append(out, x)
			}
		}
		return out
	}
	for _, o := range c.ops {
		n += len(o.key) + len(o.val)
		switch o.kind {
		case 's', 'c', 'a':
			if len(b.vsv) > 0 {
				b.vsv = keep(b.vsv, func(x vsOp) bool { return string(x.key) == string(o.key) })
			}
			switch o.kind {
			case 's':
				b.Set(o.key, o.val)
			case 'c':
				b.Clear(o.key)
			default:
				b.atomic(o.key, o.d)
			}
		case 'r':
			if len(b.vsv)+len(b.vsk) > 0 {
				in := func(k []byte) bool { return string(k) >= string(o.key) && string(k) < string(o.end) }
				b.vsv = keep(b.vsv, func(x vsOp) bool { return in(x.key) })
				// a stamped key is cleared when it lands in the range
				// whatever its stamp: the template (zero stamp) and the
				// same key with the highest stamp both do
				b.vsk = keep(b.vsk, func(x vsOp) bool {
					hi := append([]byte(nil), x.key...)
					copy(hi[x.off:x.off+8], []byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff})
					return in(x.key) && in(hi)
				})
			}
			b.ClearRange(o.key, o.end)
		case 'k':
			k := append([]byte(nil), o.key...)
			binary.BigEndian.PutUint16(k[o.off+8:], uint16(i))
			b.vsk = append(b.vsk, vsOp{k, append([]byte(nil), o.val...), o.off})
		case 'v':
			v := append([]byte(nil), o.val...)
			binary.BigEndian.PutUint16(v[o.off+8:], uint16(i))
			b.vsv = append(b.vsv, vsOp{append([]byte(nil), o.key...), v, o.off})
		}
	}
	return n
}

// splitsVS: a range this fn clears holds some but not all of the keys an
// earlier fn's stamped key may become (whether its row is cleared depends
// on the stamp, known only at the commit).
func (c *pgsTx) splitsVS(b *pgTx) bool {
	vsk := append([]vsOp(nil), b.vsk...)
	for _, o := range c.ops {
		if o.kind == 'k' {
			vsk = append(vsk, vsOp{key: o.key, off: o.off})
		}
		if o.kind != 'r' {
			continue
		}
		in := func(k []byte) bool { return string(k) >= string(o.key) && string(k) < string(o.end) }
		for _, x := range vsk {
			hi := append([]byte(nil), x.key...)
			copy(hi[x.off:x.off+8], []byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff})
			if in(x.key) != in(hi) || (!in(x.key) && string(o.key) > string(x.key) && string(o.key) < string(hi)) {
				return true
			}
		}
	}
	return false
}

// addPlain records the fn's writes other than versionstamped ones.
func (w *groupWrites) addPlain(c *pgsTx) {
	if w.keys == nil {
		w.keys = map[string]bool{}
	}
	for _, o := range c.ops {
		switch o.kind {
		case 'r':
			w.ranges = append(w.ranges, [2][]byte{o.key, o.end})
		case 's', 'c', 'a':
			w.addKey(string(o.key))
		}
	}
}

// addVS records the fn's versionstamped writes: a stamped key as the range
// of every stamp it may get, a stamped value's key as itself.
func (w *groupWrites) addVS(c *pgsTx) {
	if w.keys == nil {
		w.keys = map[string]bool{}
	}
	for _, o := range c.ops {
		switch o.kind {
		case 'k':
			p := o.key[:o.off]
			w.ranges = append(w.ranges, [2][]byte{cat(p), cat(p, []byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff})})
		case 'v':
			w.addKey(string(o.key))
		}
	}
}

// laneCheck: the store reads a lane's batch checks under the volume lock.
type laneCheck struct {
	// ranges (a point read is the range [k, k\x00)) and the rows each had
	ri     []int32
	rb, re [][]byte
	rlim   []int64 // -1: no limit
	rrev   []bool
	wi     []int32
	wk, wv [][]byte
	// delta reads: the delta rows each saw, in order
	di           []int32
	dk           [][]byte
	ei           []int32
	en           []int64
	eop          []int16
	ed           []int64
	nr, nd, nrow int
}

func (ck *laneCheck) addRange(b, e []byte, lim int64, rev bool, rows []KVPair) {
	i := int32(ck.nr)
	ck.nr++
	ck.ri, ck.rb, ck.re, ck.rlim, ck.rrev = append(ck.ri, i), append(ck.rb, b), append(ck.re, e), append(ck.rlim, lim), append(ck.rrev, rev)
	for _, kv := range rows {
		ck.wi, ck.wk, ck.wv = append(ck.wi, i), append(ck.wk, kv.Key), append(ck.wv, kv.Value)
	}
}

func (ck *laneCheck) add(_ int, reads []*pgRead) {
	for _, r := range reads {
		switch r.kind {
		case 'g':
			var rows []KVPair
			if r.raw != nil {
				rows = []KVPair{{Key: r.key, Value: r.raw}}
			}
			ck.addRange(r.key, cat(r.key, []byte{0x00}), -1, false, rows)
		case 'r':
			lim := int64(-1)
			if l, ok := r.sqlLimit().(int64); ok {
				lim = l
			}
			ck.addRange(r.key, r.end, lim, r.rev, r.rawKVs)
		case 'd':
			var rows []KVPair
			if r.dbase != nil {
				rows = []KVPair{{Key: r.key, Value: r.dbase}}
			}
			ck.addRange(r.key, cat(r.key, []byte{0x00}), -1, false, rows)
			i := int32(ck.nd)
			ck.nd++
			ck.di, ck.dk = append(ck.di, i), append(ck.dk, r.key)
			for j := range r.dops {
				ck.ei, ck.en, ck.eop, ck.ed = append(ck.ei, i), append(ck.en, int64(j+1)), append(ck.eop, r.dops[j]), append(ck.ed, r.dds[j])
			}
		}
	}
}

const sqlLaneCheckRows = `WITH r(i,b,e,lim,rev) AS (SELECT * FROM unnest($1::int4[], $2::bytea[], $3::bytea[], $4::int8[], $5::bool[])),
got AS (SELECT r.i, x.k, x.v FROM r CROSS JOIN LATERAL (
  (SELECT k, v FROM kv WHERE k >= r.b AND k < r.e AND NOT r.rev ORDER BY k LIMIT CASE WHEN r.lim < 0 THEN NULL ELSE r.lim END)
  UNION ALL
  (SELECT k, v FROM kv WHERE k >= r.b AND k < r.e AND r.rev ORDER BY k DESC LIMIT CASE WHEN r.lim < 0 THEN NULL ELSE r.lim END)) x),
want(i,k,v) AS (SELECT * FROM unnest($6::int4[], $7::bytea[], $8::bytea[]))
SELECT 1/(NOT EXISTS (SELECT 1 FROM got FULL JOIN want ON got.i = want.i AND got.k = want.k
  WHERE got.k IS NULL OR want.k IS NULL OR got.v IS DISTINCT FROM want.v))::int`

const sqlLaneCheckDeltas = `WITH dr(i,k) AS (SELECT * FROM unnest($1::int4[], $2::bytea[])),
got AS (SELECT dr.i, row_number() OVER (PARTITION BY dr.i ORDER BY kvd.id) AS n, kvd.op, kvd.d FROM dr JOIN kvd ON kvd.k = dr.k),
want(i,n,op,d) AS (SELECT * FROM unnest($3::int4[], $4::int8[], $5::int2[], $6::int8[]))
SELECT 1/(NOT EXISTS (SELECT 1 FROM got FULL JOIN want ON got.i = want.i AND got.n = want.n
  WHERE got.n IS NULL OR want.n IS NULL OR got.op <> want.op OR got.d <> want.d))::int`

// queue adds the check's statements; it returns their count.
func (ck *laneCheck) queue(b *pgx.Batch) int {
	n := 0
	if ck.nr > 0 {
		b.Queue(sqlLaneCheckRows, ck.ri, ck.rb, ck.re, ck.rlim, ck.rrev, ck.wi, ck.wk, ck.wv)
		n++
	}
	if ck.nd > 0 {
		b.Queue(sqlLaneCheckDeltas, ck.di, ck.dk, ck.ei, ck.en, ck.eop, ck.ed)
		n++
	}
	return n
}

// sqlStamp8: the 8 bytes of the stamp taken in this transaction (the batch
// order after them is in the template already).
const sqlStamp8 = `(SELECT int8send(currval('sfs_stamp_g')) AS s)`

// commitLane sends the lane's tail (see the top) and COMMIT in one batch;
// it returns the stamp S. A check that fails is a *pgErr with code
// pgCodeStale and nothing committed.
func (t *pgTx) commitLane(part int, prevTicket int64, ck *laneCheck) (S int64, deltaKeys []string, err error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	var lockedAtUs int64
	tail := func(b *pgx.Batch) func(br pgx.BatchResults) error {
		nPre := 0
		if prevTicket != 0 {
			b.Queue(fmt.Sprintf(`SET LOCAL lock_timeout = %d`, max(1, (pgsGroupTimeout*3/5).Milliseconds())))
			b.Queue(`SELECT pg_advisory_lock($1::int8)`, prevTicket)
			b.Queue(`SELECT pg_advisory_unlock($1::int8)`, prevTicket)
			b.Queue(`SET LOCAL lock_timeout TO DEFAULT`)
			nPre += 4
		}
		b.Queue(`SELECT pg_advisory_xact_lock(`+pgLockClass+`, $1::int4)`, part)
		b.Queue(`SELECT (extract(epoch from clock_timestamp())*1000000)::bigint`)
		nCk := ck.queue(b)
		n, dk := t.queueWrites(b)
		deltaKeys = dk
		b.Queue(`SELECT nextval('sfs_stamp_g')`)
		t.vsk, t.vsv = lastWins(t.vsk), lastWins(t.vsv)
		nVS := 0
		if len(t.vsk) > 0 {
			sort.Slice(t.vsk, func(i, j int) bool { return string(t.vsk[i].key) < string(t.vsk[j].key) })
			var k, v [][]byte
			var o []int32
			for _, x := range t.vsk {
				k, v, o = append(k, x.key), append(v, x.val), append(o, int32(x.off+1))
			}
			b.Queue(`INSERT INTO kv(k,v) SELECT overlay(t.k placing st.s from t.o), t.v FROM unnest($1::bytea[], $2::int4[], $3::bytea[]) AS t(k,o,v), `+sqlStamp8+` st ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v`, k, o, v)
			nVS++
		}
		if len(t.vsv) > 0 {
			sort.Slice(t.vsv, func(i, j int) bool { return string(t.vsv[i].key) < string(t.vsv[j].key) })
			var k, v [][]byte
			var o []int32
			for _, x := range t.vsv {
				k, v, o = append(k, x.key), append(v, x.val), append(o, int32(x.off+1))
			}
			b.Queue(`INSERT INTO kv(k,v) SELECT t.k, overlay(t.v placing st.s from t.o) FROM unnest($1::bytea[], $2::int4[], $3::bytea[]) AS t(k,o,v), `+sqlStamp8+` st ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v`, k, o, v)
			nVS++
		}
		b.Queue(`UPDATE sfs_heads SET s=currval('sfs_stamp_g') WHERE p=$1`, part)
		b.Queue(`COMMIT`)
		return func(br pgx.BatchResults) error {
			for i := 0; i < nPre+1; i++ { // ticket, volume lock
				if _, err := br.Exec(); err != nil {
					return err
				}
			}
			if err := br.QueryRow().Scan(&lockedAtUs); err != nil {
				return err
			}
			for i := 0; i < nCk+n; i++ {
				if _, err := br.Exec(); err != nil {
					return err
				}
			}
			if err := br.QueryRow().Scan(&S); err != nil {
				return err
			}
			for i := 0; i < nVS+2; i++ { // stamped rows, head, COMMIT
				if _, err := br.Exec(); err != nil {
					return err
				}
			}
			return nil
		}
	}
	tSend := time.Now()
	t.wrote = true
	err = t.flushLocked(tail)
	if err != nil {
		var ge *pgconn.PgError
		if errors.As(err, &ge) && (ge.Code == pgCodeStale || ge.Code == pgCodeLockTimeout) {
			err = &pgErr{err: err, code: ge.Code}
		}
		return 0, nil, err
	}
	if lockedAtUs > 0 {
		la := time.UnixMicro(lockedAtUs)
		pgLockHold.add(time.Since(la))
		pgLockWait.add(la.Sub(tSend))
	}
	return S, deltaKeys, nil
}
