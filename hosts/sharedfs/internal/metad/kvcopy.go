package metad

// CopyStore moves a store to another backend (PostgreSQL to FoundationDB):
// it copies every key of a stopped store into an empty one, then reads both
// back and compares them.
//
// Keys below 0x02 belong to the source backend itself (the PostgreSQL stamp
// mode and clock marks; tuples start 0x02) and are not copied.
//
// Stamps stored in keys and values are carried as bytes: the first 8 bytes
// of a PostgreSQL stamp are its counter, of a FoundationDB stamp its commit
// version, so they compare as one order only if the target already reads
// above the source's current stamp. CopyStore refuses otherwise; advance the
// target first (fdbcli: advanceversion <src stamp + 100000000>). Keep the
// margin small: FoundationDB versions run at about 1e6 a second, so a copied
// stamp reads as (target version - stamp)/1e6 seconds old to history GC, and
// a large jump would age the copied history past its keep.

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
)

// CopyStats reports a CopyStore.
type CopyStats struct {
	Keys, Bytes int64
	SrcStamp    uint64 // the source's current stamp counter
	DstVersion  uint64 // the target's read version before the copy
}

var copyBegin, copyEnd = []byte{0x02}, []byte{0xff}

const (
	copyPage     = 1000
	copyTxnBytes = 2 << 20 // well under FoundationDB's 10 MB transaction limit
)

// storeNow is a store's current stamp counter: at or above every stamp it
// has handed out.
func storeNow(kv KV) (uint64, error) {
	if p, ok := kv.(*pgKV); ok {
		st, err := p.nowStamp(context.Background())
		if err != nil {
			return 0, err
		}
		return binary.BigEndian.Uint64(st), nil
	}
	v, err := kv.ReadVersion()
	return uint64(max(v, 0)), err
}

// readPage reads up to copyPage keys of kv at or after begin.
func readPage(kv KV, begin []byte) ([]KVPair, error) {
	r, err := kv.Read(func(t Tx) (any, error) { return t.SnapGetRange(begin, copyEnd, copyPage).Get() })
	if err != nil {
		return nil, err
	}
	return r.([]KVPair), nil
}

func after(k []byte) []byte { return append(append([]byte(nil), k...), 0) }

// CopyStore copies src into dst (see the file comment). Every metad of src
// must be stopped: a write during the copy fails the comparison. With apply
// false it only checks the stamps and the target and counts what it would
// copy.
func CopyStore(src, dst KV, apply bool) (CopyStats, error) {
	var st CopyStats
	var err error
	if st.SrcStamp, err = storeNow(src); err != nil {
		return st, fmt.Errorf("source stamp: %w", err)
	}
	if st.DstVersion, err = storeNow(dst); err != nil {
		return st, fmt.Errorf("target version: %w", err)
	}
	if st.DstVersion <= st.SrcStamp {
		return st, fmt.Errorf("target reads at %d, not above the source stamp %d: advance it first (fdbcli: advanceversion %d)",
			st.DstVersion, st.SrcStamp, st.SrcStamp+100_000_000)
	}
	first, err := readPage(dst, copyBegin)
	if err != nil {
		return st, fmt.Errorf("target: %w", err)
	}
	if len(first) > 0 {
		return st, fmt.Errorf("target is not empty (first key %x)", first[0].Key)
	}
	for begin := copyBegin; ; {
		page, err := readPage(src, begin)
		if err != nil {
			return st, fmt.Errorf("source: %w", err)
		}
		if len(page) == 0 {
			break
		}
		full, next := len(page) == copyPage, after(page[len(page)-1].Key)
		for len(page) > 0 {
			n, size := 0, 0
			for n < len(page) && (n == 0 || size+len(page[n].Key)+len(page[n].Value) <= copyTxnBytes) {
				size += len(page[n].Key) + len(page[n].Value)
				n++
			}
			if batch := page[:n]; apply {
				if _, _, _, err := dst.Update(func(t Tx) (any, error) {
					for _, p := range batch {
						t.Set(p.Key, p.Value)
					}
					return nil, nil
				}); err != nil {
					return st, fmt.Errorf("target write: %w", err)
				}
			}
			page = page[n:]
			st.Keys += int64(n)
			st.Bytes += int64(size)
		}
		if !full {
			break
		}
		begin = next
	}
	if !apply {
		return st, nil
	}
	return st, CompareStores(src, dst)
}

var errStoresDiffer = errors.New("stores differ")

// CompareStores reports whether a and b hold the same keys and values in
// [0x02, 0xff).
func CompareStores(a, b KV) error {
	ba, bb := copyBegin, copyBegin
	var pa, pb []KVPair
	var err error
	for {
		if len(pa) == 0 && ba != nil {
			if pa, err = readPage(a, ba); err != nil {
				return err
			}
			ba = nil
			if len(pa) == copyPage {
				ba = after(pa[len(pa)-1].Key)
			}
		}
		if len(pb) == 0 && bb != nil {
			if pb, err = readPage(b, bb); err != nil {
				return err
			}
			bb = nil
			if len(pb) == copyPage {
				bb = after(pb[len(pb)-1].Key)
			}
		}
		switch {
		case len(pa) == 0 && len(pb) == 0:
			return nil
		case len(pa) == 0:
			return fmt.Errorf("%w: only the target has %x", errStoresDiffer, pb[0].Key)
		case len(pb) == 0:
			return fmt.Errorf("%w: only the source has %x", errStoresDiffer, pa[0].Key)
		case !bytes.Equal(pa[0].Key, pb[0].Key):
			return fmt.Errorf("%w: source key %x, target key %x", errStoresDiffer, pa[0].Key, pb[0].Key)
		case !bytes.Equal(pa[0].Value, pb[0].Value):
			return fmt.Errorf("%w: value of %x", errStoresDiffer, pa[0].Key)
		}
		pa, pb = pa[1:], pb[1:]
	}
}
