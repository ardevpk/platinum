package metad

// One round trip under the volume lock (group mode, kv_pgs.go).
//
// A group's fns run before the lock (the pre-run), and so does the group's
// merge: each fn's writes go onto the group's layer in queue order, a fn
// that read what an earlier one wrote runs again on that layer (its store
// reads still go to the committed state, before the lock). What the group
// then needs under the lock is a check and its writes, and both go in ONE
// pipelined batch:
//
//	lock; heads; stamp S; SAVEPOINT; sfs_group_check(...); writes; heads := S; NOTIFY; COMMIT
//
// sfs_group_check (below) re-reads, on the state under the lock, every
// store read the group's fns made, when the heads moved since the pre-run
// (when they did not, no group committed in between and every read
// stands), and fails a fn whose read changed, or whose answer rests on the
// head or the stamp the pre-run assumed (S0) when those moved. A failed fn
// raises SQLSTATE SF001 with the failed fns in DETAIL: the writes and the
// COMMIT after it are skipped, the transaction is rolled back to the
// savepoint, which keeps the lock (taken before it), and the group goes on
// as before this file under that lock: the failed fns run again on the
// state under the lock, the merge is redone, and the commit is one more
// round trip.
//
// Versionstamps: the pre-run stamps fn i's writes (S0, i). S is chosen
// under the lock (S0 unless a group with a later stamp committed to these
// partitions first); the batch writes every stamped key and value with
// S's eight bytes over S0's (overlay at the stamp's offset), so a moved S
// costs no second trip. A fn whose answer saw S0 otherwise (it read head,
// or read a stamped write of an earlier fn of the group) fails the check
// when S != S0.

import (
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// pgOneCall: the store has sfs_group_check (pgCheckSchema / PgCreateSchema).
var pgOneCall atomic.Bool

const pgOneCallSQL = `
CREATE OR REPLACE FUNCTION sfs_le_int(b bytea) RETURNS bigint LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE h text := ''; i int;
BEGIN
	IF b IS NULL THEN RETURN 0; END IF;
	FOR i IN REVERSE 7..0 LOOP
		h := h || lpad(to_hex(CASE WHEN i < length(b) THEN get_byte(b, i) ELSE 0 END), 2, '0');
	END LOOP;
	RETURN ('x' || h)::bit(64)::bigint;
END $$;

CREATE OR REPLACE FUNCTION sfs_le_bytes(v bigint) RETURNS bytea LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE be bytea := decode(lpad(to_hex(v), 16, '0'), 'hex'); o bytea := '\x0000000000000000'::bytea; i int;
BEGIN
	FOR i IN 0..7 LOOP o := set_byte(o, i, get_byte(be, 7 - i)); END LOOP;
	RETURN o;
END $$;

-- the folded value of a delta key (fold in kv_pg.go): the row, then its
-- deltas in order; the row as stored when it has none
CREATE OR REPLACE FUNCTION sfs_fold(key bytea) RETURNS bytea LANGUAGE plpgsql STABLE AS $$
DECLARE base bytea; v bigint; have bool; n int := 0; r record;
BEGIN
	SELECT kv.v INTO base FROM kv WHERE kv.k = key;
	have := base IS NOT NULL;
	v := sfs_le_int(base);
	FOR r IN SELECT op, d FROM kvd WHERE kvd.k = key ORDER BY id LOOP
		n := n + 1;
		IF r.op = 0 THEN v := v + r.d;
		ELSIF r.op = 1 AND (NOT have OR r.d > v) THEN v := r.d;
		END IF;
		have := true;
	END LOOP;
	IF n = 0 THEN RETURN base; END IF;
	RETURN sfs_le_bytes(v);
END $$;

-- the rows of a range read as sfsRangeDigest hashes them, in read order
CREATE OR REPLACE FUNCTION sfs_range_digest(b bytea, e bytea, lim int, rev bool) RETURNS bytea LANGUAGE plpgsql STABLE AS $$
DECLARE h bytea;
BEGIN
	IF rev THEN
		SELECT string_agg(int4send(length(y.k)) || y.k || int4send(length(y.v)) || y.v, ''::bytea ORDER BY y.k DESC) INTO h
		FROM (SELECT kv.k, kv.v FROM kv WHERE kv.k >= b AND kv.k < e ORDER BY kv.k DESC LIMIT nullif(lim, 0)) y;
	ELSE
		SELECT string_agg(int4send(length(y.k)) || y.k || int4send(length(y.v)) || y.v, ''::bytea ORDER BY y.k) INTO h
		FROM (SELECT kv.k, kv.v FROM kv WHERE kv.k >= b AND kv.k < e ORDER BY kv.k LIMIT nullif(lim, 0)) y;
	END IF;
	RETURN sha256(coalesce(h, ''::bytea));
END $$;

-- flags per fn: 1 its answer holds only while the heads have not moved, 2
-- only while the group's stamp is the one its pre-run assumed (s0)
CREATE OR REPLACE FUNCTION sfs_group_check(parts int4[], h0 int8[], s0 int8,
	fs int4[], fl int2[],
	gk bytea[], gf int4[], gw bytea[],
	dk bytea[], df int4[], dw bytea[], ds int2[],
	rb bytea[], re bytea[], rl int4[], rr bool[], rf int4[], rw bytea[]) RETURNS int LANGUAGE plpgsql AS $$
DECLARE same bool; sok bool; moved bool; bad int4[]; i int; x bytea;
BEGIN
	same := (SELECT array_agg(s ORDER BY p) FROM sfs_heads WHERE p = ANY(parts)) = h0;
	sok := (SELECT max(s) FROM sfs_heads WHERE p = ANY(parts)) < s0;
	SELECT coalesce(array_agg(f), '{}') INTO bad FROM unnest(fs, fl) u(f, l)
		WHERE (l & 1 <> 0 AND NOT same) OR (l & 2 <> 0 AND NOT sok);
	IF NOT same THEN
		bad := bad || coalesce((SELECT array_agg(DISTINCT u.f) FROM unnest(gk, gf, gw) u(k, f, w)
			LEFT JOIN kv ON kv.k = u.k WHERE kv.v IS DISTINCT FROM u.w), '{}');
		FOR i IN 1..coalesce(array_length(dk, 1), 0) LOOP
			x := sfs_fold(dk[i]);
			moved := CASE ds[i] WHEN 0 THEN x IS DISTINCT FROM dw[i]
			                    WHEN 1 THEN sfs_le_int(x) <= 0
			                    ELSE sfs_le_int(x) > 0 END;
			IF moved THEN
				bad := bad || df[i];
			END IF;
		END LOOP;
		FOR i IN 1..coalesce(array_length(rb, 1), 0) LOOP
			IF sfs_range_digest(rb[i], re[i], rl[i], rr[i]) IS DISTINCT FROM rw[i] THEN
				bad := bad || rf[i];
			END IF;
		END LOOP;
	END IF;
	IF cardinality(bad) > 0 THEN
		RAISE EXCEPTION 'sharedfs group check: fns read what changed' USING ERRCODE = 'SF001',
			DETAIL = (SELECT string_agg(DISTINCT f::text, ',') FROM unnest(bad) f);
	END IF;
	RETURN 0;
END $$;
`

// sfsRangeDigest: sha256 over the rows (len32 k, k, len32 v, v) in read order.
func sfsRangeDigest(kvs []KVPair) []byte {
	h := sha256.New()
	var n [4]byte
	for _, x := range kvs {
		binary.BigEndian.PutUint32(n[:], uint32(len(x.Key)))
		h.Write(n[:])
		h.Write(x.Key)
		binary.BigEndian.PutUint32(n[:], uint32(len(x.Value)))
		h.Write(n[:])
		h.Write(x.Value)
	}
	return h.Sum(nil)
}

const (
	ocSame = 1 // holds only while the heads have not moved
	ocS0   = 2 // holds only while S == S0
)

// oneCall: what a group's single batch under the lock carries besides its
// writes.
type oneCall struct {
	parts []int
	h0    []int64
	s0    int64
	fs    []int32
	fl    []int16
	gk    [][]byte
	gf    []int32
	gw    [][]byte
	dk    [][]byte
	df    []int32
	dw    [][]byte
	ds    []int16
	rb    [][]byte
	re    [][]byte
	rl    []int32
	rr    []bool
	rf    []int32
	rw    [][]byte

	// answers, read from the batch before the check
	hs []int64
	S  int64
}

// add records fn i's check: its flags and its store reads (ch.sreads).
func (oc *oneCall) add(i int, ch *pgsTx) {
	var fl int16
	if ch.readHead {
		if i == 0 {
			fl |= ocSame
		} else {
			fl |= ocS0
		}
	}
	if ch.declared {
		fl |= ocSame
	}
	if ch.readStamp {
		fl |= ocS0
	}
	for _, r := range ch.sreads {
		if !r.done || r.err != nil || r.kind == 'c' || r.kind == 'h' {
			fl |= ocSame // revalidate: a fn with such a read is never kept once the heads moved
			continue
		}
		switch {
		case r.sign && len(r.local) > 0:
			// checked on value > 0 with the fn's own deltas on top: kept only while the heads stand
			fl |= ocSame
		case r.sign:
			s := int16(2)
			if leInt(r.val) > 0 {
				s = 1
			}
			oc.dk, oc.df, oc.dw, oc.ds = append(oc.dk, r.key), append(oc.df, int32(i)), append(oc.dw, nil), append(oc.ds, s)
		case r.kind == 'd':
			oc.dk, oc.df, oc.dw, oc.ds = append(oc.dk, r.key), append(oc.df, int32(i)), append(oc.dw, r.raw), append(oc.ds, 0)
		case r.kind == 'r':
			lim := int32(0)
			if r.limit > 0 && len(r.ov) == 0 && len(r.cl) == 0 && !r.logRange {
				lim = int32(r.limit) // the query flushLocked sent
			}
			oc.rb, oc.re, oc.rl, oc.rr = append(oc.rb, r.key), append(oc.re, r.end), append(oc.rl, lim), append(oc.rr, r.rev)
			oc.rf, oc.rw = append(oc.rf, int32(i)), append(oc.rw, sfsRangeDigest(r.rawKVs))
		default: // g, x
			oc.gk, oc.gf, oc.gw = append(oc.gk, r.key), append(oc.gf, int32(i)), append(oc.gw, r.raw)
		}
	}
	if fl != 0 {
		oc.fs, oc.fl = append(oc.fs, int32(i)), append(oc.fl, fl)
	}
}

// queue adds the lock, the heads, the stamp, the savepoint and the check.
func (oc *oneCall) queue(b *pgx.Batch) {
	b.Queue(`SELECT count(pg_advisory_xact_lock(`+pgLockClass+`, p)) FROM unnest($1::int4[]) p`, oc.parts)
	b.Queue(`SELECT array_agg(s ORDER BY p) FROM sfs_heads WHERE p = ANY($1::int4[])`, oc.parts)
	b.Queue(`SELECT set_config('sfs.s', (CASE WHEN max(s) < $2 THEN $2 ELSE nextval('sfs_stamp_g') END)::text, true)::bigint FROM sfs_heads WHERE p = ANY($1::int4[])`, oc.parts, oc.s0)
	b.Queue(`SAVEPOINT sfs_oc`)
	b.Queue(`SELECT sfs_group_check($1::int4[], $2::int8[], $3::int8, $4::int4[], $5::int2[], $6::bytea[], $7::int4[], $8::bytea[], $9::bytea[], $10::int4[], $11::bytea[], $12::int2[], $13::bytea[], $14::bytea[], $15::int4[], $16::bool[], $17::int4[], $18::bytea[])`,
		oc.parts, oc.h0, oc.s0, oc.fs, oc.fl, oc.gk, oc.gf, oc.gw, oc.dk, oc.df, oc.dw, oc.ds, oc.rb, oc.re, oc.rl, oc.rr, oc.rf, oc.rw)
}

func (oc *oneCall) read(br pgx.BatchResults) error {
	if _, err := br.Exec(); err != nil {
		return err
	}
	if err := br.QueryRow().Scan(&oc.hs); err != nil {
		return err
	}
	if err := br.QueryRow().Scan(&oc.S); err != nil {
		return err
	}
	if _, err := br.Exec(); err != nil {
		return err
	}
	var z int
	return br.QueryRow().Scan(&z)
}

// ocStale: the fns the check failed (SF001), or nil if err is not that.
func ocStale(err error) map[int]bool {
	var ge *pgconn.PgError
	if !errors.As(err, &ge) || ge.Code != "SF001" {
		return nil
	}
	out := map[int]bool{}
	for _, f := range strings.Split(ge.Detail, ",") {
		if n, err := strconv.Atoi(f); err == nil {
			out[n] = true
		}
	}
	return out
}

// Pre-run read waves (stats): per wave number (1.., 10 = 10 and later)
// the key kinds its reads were for, and per group how many waves its
// pre-run took. They show which reads a prefetch would have to cover to
// cut a group's waves.
var pgWaveTags sync.Map // "w<n>:<tag>" -> *atomic.Int64

var pgWavesHist [12]atomic.Int64 // groups by pre-run waves: 0..10, 11 = more

func pgWaveNote(wave int, pend []*pgRead) {
	w := min(wave, 10)
	for _, r := range pend {
		t := "w" + strconv.Itoa(w) + ":" + string(r.kind) + ":" + keyTag(r.key)
		v, _ := pgWaveTags.LoadOrStore(t, new(atomic.Int64))
		v.(*atomic.Int64).Add(1)
	}
}

func pgWavesDone(n int) { pgWavesHist[min(n, 11)].Add(1) }

func pgWaveTagsOut() map[string]int64 {
	out := map[string]int64{}
	pgWaveTags.Range(func(k, v any) bool { out[k.(string)] = v.(*atomic.Int64).Load(); return true })
	return out
}

func pgWavesOut() []int64 {
	out := make([]int64, len(pgWavesHist))
	for i := range pgWavesHist {
		out[i] = pgWavesHist[i].Load()
	}
	return out
}
