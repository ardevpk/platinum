package metad

import (
	"bytes"
	"encoding/binary"
	"log"
	"strconv"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// ---- flush-only recall for an open ----
//
// An open (getattr with Req.CTO) of a file inside another client's live
// lease must see every close the holder returned before the open started
// (close-to-open). The holder's acknowledged ops reach metad when its
// batches commit; nothing else needs to change hands, so the open asks the
// holder to FLUSH, not to release: the holder commits every op it had
// acknowledged when it received the request, answers OFlushed and keeps the
// lease (and its cache and exclusive writes). A release (a holder of an
// older build, or one that cannot flush) satisfies the open just as well.
//
// Rows:
//
//	("lflq", dir) → LE u64: the last flush request posted for the dir's grant
//	("lfl", dir)  → LE u64: the last request the holder answered
//
// Both are cleared with the lease (release), so they exist only while the
// grant does; requests of a grant are numbered from 1. A request travels as
// the holder's ("rq", cid, ep, dir) row with value gen | 1 | seq (a recall
// row is gen alone; older metads read the gen and send a plain recall: the
// holder then releases).
//
// The open posts request n and waits for ("lfl", dir) to reach n (or the
// lease row to change, or the lease's expiry). Its retry reads the answered
// number in the same transaction as the attributes: when it is >= n, every
// op the holder acknowledged before it received request n (hence before the
// open started) is committed at the version this read sees, and the fence
// of that lease is passed. A flush is no recall: it sets no recall deadline,
// no hold-down, and no contended-dir strike. If the wait ends without the
// answer (the holder slow or wedged) the open recalls the lease as before;
// a holder that died stops renewing, its lease expires, and the open's read
// is not fenced by an expired lease.

func (k *keys) lflq(dir uint64) []byte { return cat(k.p, pack("lflq", dir)) }
func (k *keys) lfl(dir uint64) []byte  { return cat(k.p, pack("lfl", dir)) }

// encFlushRq / decRq: the ("rq") row value.
func encFlushRq(gen, seq uint64) []byte {
	b := make([]byte, 24)
	binary.LittleEndian.PutUint64(b, gen)
	binary.LittleEndian.PutUint64(b[8:], 1)
	binary.LittleEndian.PutUint64(b[16:], seq)
	return b
}

func decRq(v []byte) wire2.Recall {
	rc := wire2.Recall{Gen: uint64(leInt(v))}
	if len(v) >= 24 && binary.LittleEndian.Uint64(v[8:])&1 != 0 {
		rc.Flush, rc.Seq = true, binary.LittleEndian.Uint64(v[16:])
	}
	return rc
}

// ctoPass: the flush request an open waited for.
type ctoPass struct{ dir, gen, seq uint64 }

// flushPassed: the open's fence by le may be passed (read in the open's own
// transaction, so the holder's flushed commits are in its snapshot).
func (c *txc) flushPassed(p *ctoPass, le *leasedErr) bool {
	if p == nil || le.dir != p.dir || le.l.Gen != p.gen {
		return false
	}
	return uint64(leInt(must(c.tx.Get(c.k.lfl(p.dir))))) >= p.seq
}

// flushAndWait posts a flush request to le's holder and waits for its
// answer. nil: post nothing to pass (the lease changed meanwhile, or a recall
// of it is pending and was waited for instead).
func (v *Volume) flushAndWait(le *leasedErr, by string) *ctoPass {
	k := v.k
	t0 := time.Now()
	dk := strconv.FormatUint(le.dir, 10)
	rd, fd := v.rdone.wait(dk), v.fdone.wait(dk)
	type post struct {
		gone, recall bool
		seq          uint64
		ans          []byte
	}
	r, _, _, err := v.srv.kv.UpdateHi(func(tx Tx) (any, error) {
		if !bytes.Equal(must(tx.Get(k.lease(le.dir))), le.raw) {
			tx.Add(k.rqbell(le.l.Cid, le.l.Ep), 0) // checked at commit (recallAndWait)
			return post{gone: true}, nil
		}
		ansF := tx.Get(k.lfl(le.dir))
		if cur := must(tx.Get(k.rq(le.l.Cid, le.l.Ep, le.dir))); cur != nil {
			if rc := decRq(cur); rc.Gen == le.l.Gen && !rc.Flush {
				return post{recall: true}, nil // a release is on its way: wait for it
			}
		}
		seq := uint64(leInt(must(tx.Get(k.lflq(le.dir))))) + 1
		tx.Set(k.lflq(le.dir), leBytes(int64(seq)))
		tx.Set(k.rq(le.l.Cid, le.l.Ep, le.dir), encFlushRq(le.l.Gen, seq))
		tx.Add(k.rqbell(le.l.Cid, le.l.Ep), 1)
		return post{seq: seq, ans: must(ansF)}, nil
	})
	if err != nil {
		v.recallAndWait(le, by)
		return nil
	}
	p := r.(post)
	if p.gone {
		v.srv.stats.recallGone.Add(1)
		return nil
	}
	if p.recall {
		v.recallAndWait(le, by)
		return nil
	}
	v.rpush(le.l.Cid, le.l.Ep, wire2.Recall{Ino: le.dir, Gen: le.l.Gen, Flush: true, Seq: p.seq})
	v.srv.stats.flushes.Add(1)
	wait := time.Until(time.Unix(0, le.l.Exp)) + 20*time.Millisecond
	if wait < 0 {
		wait = 0
	}
	ch, stopW := make(chan struct{}), make(chan struct{})
	defer close(stopW)
	go func() {
		// answered, or released / re-granted, through another metad
		ac, c1 := v.srv.kv.Watch(k.lfl(le.dir), p.ans)
		lc, c2 := v.srv.kv.Watch(k.lease(le.dir), le.raw)
		defer func() { c1(); c2() }()
		for {
			select {
			case <-ac:
			case <-lc:
				close(ch)
				return
			case <-stopW:
				return
			}
			// the answer moved: ours, or an earlier request's
			cur, err := v.srv.kv.ReadHi(func(tx Tx) (any, error) { return must(tx.Get(k.lfl(le.dir))), nil })
			if err == nil && uint64(leInt(cur.([]byte))) >= p.seq {
				close(ch)
				return
			}
			c1()
			b, _ := cur.([]byte)
			ac, c1 = v.srv.kv.Watch(k.lfl(le.dir), b)
		}
	}()
	timer := time.NewTimer(wait)
	defer timer.Stop()
	for done := false; !done; {
		select {
		case <-ch:
			done = true
		case <-rd:
			done = true
		case <-fd:
			// an answer through this metad: ours if it reached our number
			fd = v.fdone.wait(dk)
			cur, err := v.srv.kv.ReadHi(func(tx Tx) (any, error) { return must(tx.Get(k.lfl(le.dir))), nil })
			done = err == nil && uint64(leInt(cur.([]byte))) >= p.seq
		case <-timer.C:
			log.Printf("metad vol=%s flush_timeout dir=%d holder=%s seq=%d", v.name, le.dir, le.l.Cid, p.seq)
			done = true
		case <-v.srv.quit:
			done = true
		}
	}
	v.srv.stats.flushLat.add(time.Since(t0))
	return &ctoPass{dir: le.dir, gen: le.l.Gen, seq: p.seq}
}

// flushed: the holder's answer to flush request seq of its grant gen.
func (v *Volume) flushed(cid, ep string, dir, gen, seq uint64) (*wire2.RespL, int) {
	defer v.fdone.fire(strconv.FormatUint(dir, 10))
	k := v.k
	r, _, n, err := v.srv.kv.UpdateHi(func(tx Tx) (any, error) {
		lf, qf, af, rqf := tx.Get(k.lease(dir)), tx.Get(k.lflq(dir)), tx.Get(k.lfl(dir)), tx.Get(k.rq(cid, ep, dir))
		l := decLease(must(lf))
		if l == nil || l.Cid != cid || l.Ep != ep || l.Gen != gen {
			return &wire2.RespL{}, nil // released or broken since: nothing waits on this grant
		}
		seq = min(seq, uint64(leInt(must(qf)))) // never more than was asked
		if seq > uint64(leInt(must(af))) {
			tx.Set(k.lfl(dir), leBytes(int64(seq)))
		}
		if cur := must(rqf); cur != nil {
			if rc := decRq(cur); rc.Flush && rc.Seq <= seq {
				tx.Clear(k.rq(cid, ep, dir))
			}
		}
		return &wire2.RespL{Gen: gen}, nil
	})
	return resultL(r, err), n
}
