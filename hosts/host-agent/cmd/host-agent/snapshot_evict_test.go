package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// mkSnapDir creates a snapshot-templates/<name> dir with a rootfs-template.ext4
// whose atime+mtime are set to `age` ago, and returns its path.
func mkSnapDir(t *testing.T, name string, age time.Duration) string {
	t.Helper()
	dir := filepath.Join(dataRoot, "snapshot-templates", name)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	rootfs := filepath.Join(dir, "rootfs-template.ext4")
	if err := os.WriteFile(rootfs, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	ts := time.Now().Add(-age)
	if err := os.Chtimes(rootfs, ts, ts); err != nil {
		t.Fatal(err)
	}
	return dir
}

// TestSweepUnusedSnapshotTemplates proves the snapshot-template evictor:
//   - deletes an orphaned (not-in-keep-set) + stale (>72h) snapshot,
//   - keeps a live one (in keep-set) even when stale,
//   - keeps an orphaned one that is still fresh (within the retention window),
//   - and is FAIL-CLOSED: with an empty keep-set it evicts nothing.
func TestSweepUnusedSnapshotTemplates(t *testing.T) {
	dataRoot = t.TempDir()
	t.Setenv("PT_TEMPLATE_EVICT_AFTER_HOURS", "72")

	// atime-stale (5 days) — well past the 72h retention window.
	orphanStale := mkSnapDir(t, "stateful-tpl_ORPHAN_STALE", 5*24*time.Hour)
	liveStale := mkSnapDir(t, "stateful-tpl_LIVE_STALE", 5*24*time.Hour)
	orphanFresh := mkSnapDir(t, "stateful-tpl_ORPHAN_FRESH", 1*time.Hour)

	// Fail-closed check first: empty keep-set must evict NOTHING.
	setEvictState([]string{}, nil)
	sweepUnusedSnapshotTemplates()
	for _, d := range []string{orphanStale, liveStale, orphanFresh} {
		if _, err := os.Stat(d); err != nil {
			t.Fatalf("fail-closed violated: empty keep-set evicted %s (err=%v)", d, err)
		}
	}

	// Now with a real keep-set that protects LIVE_STALE.
	setEvictState([]string{"stateful-tpl_LIVE_STALE"}, nil)
	sweepUnusedSnapshotTemplates()

	if _, err := os.Stat(orphanStale); !os.IsNotExist(err) {
		t.Errorf("orphaned+stale snapshot should have been evicted, still present (err=%v)", err)
	}
	if _, err := os.Stat(liveStale); err != nil {
		t.Errorf("live snapshot (in keep-set) must be preserved even when stale, got err=%v", err)
	}
	if _, err := os.Stat(orphanFresh); err != nil {
		t.Errorf("orphaned but FRESH snapshot (within retention) must be preserved, got err=%v", err)
	}
}
