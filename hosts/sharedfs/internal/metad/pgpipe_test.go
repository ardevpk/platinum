package metad

import (
	"os"
	"sync"
	"testing"
	"time"
)

func needPgGroup(t *testing.T) {
	if os.Getenv("SFS_PG") == "" || !pgGroup {
		t.Skip("needs SFS_PG (group mode)")
	}
}

func pipeWait(t *testing.T, what string, f func() bool) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); !f(); time.Sleep(time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("timed out waiting for %s", what)
		}
	}
}

// TestPgPipelineStalePreRun: group N holds the volume's lock (held by the
// test) while group N+1 runs its pre-run, reads A as it was before N, and
// queues for the lock with its re-reads in the lock's round trip. N then
// commits a new A. N+1 must find its read stale and re-run: B is computed
// from N's A, never from the A its pre-run saw.
func TestPgPipelineStalePreRun(t *testing.T) {
	needPgGroup(t)
	if pgsPipeline < 2 {
		t.Skip("SFS_PG_PIPELINE=1")
	}
	kv, prefix := testKV(t)
	k := newKeys(prefix, "v")
	a, b := k.inode(7), k.inode(8)
	if _, _, _, err := kv.Update(func(tx Tx) (any, error) { tx.Set(a, leBytes(1)); return nil, nil }); err != nil {
		t.Fatal(err)
	}
	held, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	h := func() {
		once.Do(func() { close(held); <-release })
	}
	testGroupLocked.Store(&h)
	defer testGroupLocked.Store(nil)
	folded0, stale0 := pgTrips.folded.Load(), pgTrips.preStale.Load()
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		if _, _, _, err := kv.Update(func(tx Tx) (any, error) { tx.Set(a, leBytes(2)); return nil, nil }); err != nil {
			t.Error(err)
		}
	}()
	<-held
	reads := 0
	var mu sync.Mutex
	go func() {
		defer wg.Done()
		if _, _, _, err := kv.Update(func(tx Tx) (any, error) {
			v := leInt(must(tx.Get(a)))
			mu.Lock()
			reads++
			mu.Unlock()
			tx.Set(b, leBytes(v*10))
			return nil, nil
		}); err != nil {
			t.Error(err)
		}
	}()
	// N+1 finished its pre-run and is queued on the lock behind N
	pipeWait(t, "a folded lock batch", func() bool { return pgTrips.folded.Load() > folded0 })
	close(release)
	wg.Wait()
	got, err := kv.Read(func(tx Tx) (any, error) { return leInt(must(tx.Get(b))), nil })
	if err != nil || got.(int64) != 20 {
		t.Fatalf("B = %v (%v), want 20: the group committed a stale pre-run", got, err)
	}
	if pgTrips.preStale.Load() == stale0 {
		t.Fatalf("the stale pre-run was not counted as stale")
	}
	if reads < 2 {
		t.Fatalf("fn ran %d times, want its pre-run and a re-run", reads)
	}
}

// TestPgPipelineOtherWriter: a second metad (its own store connection)
// commits A after this metad's group read it before the lock, when this
// metad expected no other writer (no fold: the check takes its own round
// trip under the lock). The group must still re-run on the new A.
func TestPgPipelineOtherWriter(t *testing.T) {
	needPgGroup(t)
	kv, prefix := testKV(t)
	kv2, err := OpenKV("pg", os.Getenv("SFS_PG"))
	if err != nil {
		t.Fatal(err)
	}
	k := newKeys(prefix, "v")
	a, b := k.inode(7), k.inode(8)
	if _, _, _, err := kv.Update(func(tx Tx) (any, error) { tx.Set(a, leBytes(1)); return nil, nil }); err != nil {
		t.Fatal(err)
	}
	read, cont := make(chan struct{}), make(chan struct{})
	var once sync.Once
	done := make(chan error, 1)
	go func() {
		_, _, _, err := kv.Update(func(tx Tx) (any, error) {
			v := leInt(must(tx.Get(a)))
			once.Do(func() { close(read); <-cont })
			tx.Set(b, leBytes(v*10))
			return nil, nil
		})
		done <- err
	}()
	<-read
	if _, _, _, err := kv2.Update(func(tx Tx) (any, error) { tx.Set(a, leBytes(3)); return nil, nil }); err != nil {
		t.Fatal(err)
	}
	close(cont)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	got, err := kv.Read(func(tx Tx) (any, error) { return leInt(must(tx.Get(b))), nil })
	if err != nil || got.(int64) != 30 {
		t.Fatalf("B = %v (%v), want 30: the group committed a stale pre-run", got, err)
	}
}

// TestPgPipelineRMW: writers each run read-modify-writes of one counter
// back to back, so groups overlap (pre-run of N+1 beside the commit of N)
// and most pre-runs go stale. No increment is lost or seen twice.
func TestPgPipelineRMW(t *testing.T) {
	needPgGroup(t)
	kv, prefix := testKV(t)
	k := newKeys(prefix, "v")
	ctr := k.inode(7)
	const writers, each = 48, 25
	seen := make([][]int64, writers)
	folded0 := pgTrips.folded.Load()
	var wg sync.WaitGroup
	for w := 0; w < writers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for i := 0; i < each; i++ {
				var saw int64
				if _, _, _, err := kv.Update(func(tx Tx) (any, error) {
					saw = leInt(must(tx.Get(ctr)))
					tx.Set(ctr, leBytes(saw+1))
					return nil, nil
				}); err != nil {
					t.Error(err)
					return
				}
				seen[w] = append(seen[w], saw)
			}
		}(w)
	}
	wg.Wait()
	got, err := kv.Read(func(tx Tx) (any, error) { return leInt(must(tx.Get(ctr))), nil })
	if err != nil || got.(int64) != writers*each {
		t.Fatalf("counter %v (%v), want %d", got, err, writers*each)
	}
	all := map[int64]bool{}
	for _, s := range seen {
		for _, v := range s {
			if all[v] {
				t.Fatalf("two increments read %d", v)
			}
			all[v] = true
		}
	}
	t.Logf("folded lock batches %d", pgTrips.folded.Load()-folded0)
}
