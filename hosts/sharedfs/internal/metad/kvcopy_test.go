package metad

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

func TestCopyStoreMovesEveryTupleKey(t *testing.T) {
	src, dst := NewMemKV(), NewMemKV()
	big := strings.Repeat("v", 3000)
	for i := 0; i < 2*copyPage+7; i++ { // more than two pages, batches split by size
		k := fmt.Sprintf("\x02k%05d", i)
		src.Update(func(tx Tx) (any, error) { tx.Set([]byte(k), []byte(big)); return nil, nil })
	}
	src.Update(func(tx Tx) (any, error) { tx.Set([]byte("\x01sfs-stamp-mode"), []byte("group")); return nil, nil })

	if _, err := CopyStore(src, dst, true); err == nil || !strings.Contains(err.Error(), "advanceversion") {
		t.Fatalf("target behind the source: %v, want a refusal naming advanceversion", err)
	}
	for i := 0; i < 3*copyPage; i++ { // the target's clock moves past the source's
		dst.Update(func(tx Tx) (any, error) { tx.Set([]byte("\x01clock"), []byte{1}); return nil, nil })
	}
	dry, err := CopyStore(src, dst, false)
	if err != nil || dry.Keys != 2*copyPage+7 {
		t.Fatalf("dry run: %+v %v", dry, err)
	}
	st, err := CopyStore(src, dst, true)
	if err != nil || st.Keys != 2*copyPage+7 {
		t.Fatalf("copy: %+v %v", st, err)
	}
	v, _ := dst.Read(func(tx Tx) (any, error) { return tx.Get([]byte("\x01sfs-stamp-mode")).Get() })
	if v.([]byte) != nil {
		t.Fatal("the source backend's own key was copied")
	}
	if _, err := CopyStore(src, dst, true); err == nil || !strings.Contains(err.Error(), "not empty") {
		t.Fatalf("second copy: %v, want refusal (target not empty)", err)
	}
	src.Update(func(tx Tx) (any, error) { tx.Set([]byte("\x02k00003"), []byte("changed")); return nil, nil })
	if err := CompareStores(src, dst); !errors.Is(err, errStoresDiffer) {
		t.Fatalf("a write after the copy: %v, want stores differ", err)
	}
}
