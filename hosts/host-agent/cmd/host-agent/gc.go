package main

import (
	"context"
	"fmt"
	"io"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/minio/minio-go/v7"
)

// casGCConcurrency bounds how many manifest.json objects we fetch from S3 in
// parallel while building the live-chunk set. Before this, the fetch was serial:
// one org with ~400 templates + thousands of resumable sandboxes = thousands of
// S3 round-trips end-to-end, so a single GC run could never finish before it was
// killed/restarted and NO orphaned local chunk was ever reclaimed — the store
// grew to 2.8 TB and filled the host disk (2026-07-21 ENOSPC incident). A bounded
// worker pool makes building the live set scale to thousands of manifests while
// staying polite to S3. Hardcoded (project rule: no slop env knobs); 16 is well
// within minio-go's default 100-conn pool and saturates S3 latency without
// hammering it.
const casGCConcurrency = 16

// casGCManifestFetchTries is the per-manifest retry budget. We only give up on a
// manifest (and thus abort the whole run, fail-closed) after this many failed
// attempts, so a transient S3 blip doesn't needlessly skip a sweep.
const casGCManifestFetchTries = 3

// casGCMu serializes casGC runs. Two concurrent runs would double the S3 fetch
// load and race the same local walk/delete for no benefit (and could thrash a
// host that's already disk-pressured — exactly when GC matters most). A second
// invocation while one is running logs and returns immediately.
var casGCMu sync.Mutex

// casGC reclaims orphaned local CAS chunks. A chunk is orphaned when NO live
// manifest references it — the CP's /internal/gc/chunk-manifests returns the
// global live set (active templates + every non-deleted sandbox's resumable
// stop-snap, rootfs + memory). We union those manifests' chunk SHAs and sweep
// any local cas-chunk not in the union.
//
// SAFE because every local chunk is S3-backed: primeLocalCache writes a chunk
// locally only after its S3 PUT/HEAD, so a chunk deleted here that turns out to
// be needed is simply re-fetched from S3 on the next materialize/resume — a
// latency cost, never data loss.
//
// FAIL-CLOSED: if the manifest list or ANY manifest can't be fetched/decoded
// (after its per-manifest retries) we abort WITHOUT deleting anything. This is
// the ONE invariant that must be airtight: deleting a chunk that is actually
// live (because the live set was built from an INCOMPLETE manifest union) is the
// only real danger here. An over-conservative abort is always safe — the chunks
// are S3-backed, so skipping a sweep costs nothing but disk that the next
// successful run reclaims. We therefore treat a single permanent manifest-fetch
// failure as a hard abort of the entire GC. Belt-and-braces: skip names
// containing ".tmp" (writes in flight) and chunks younger than the safety window
// (a chunk being written for a materialize whose manifest isn't the live one
// yet).
func casGC(dryRun bool) error {
	// Guard: never run two GCs at once. TryLock so a second caller (e.g. the
	// hourly loop overlapping a still-running one-shot, or the operator kicking
	// a manual run) returns immediately instead of piling on.
	if !casGCMu.TryLock() {
		log.Printf("[cas-gc] another casGC run is already in progress — skipping this invocation")
		return nil
	}
	defer casGCMu.Unlock()

	if s3Client == nil {
		return fmt.Errorf("S3 not configured (PT_S3_* unset) — chunk GC needs S3 to enumerate manifests")
	}
	const safetyWindow = 24 * time.Hour
	started := time.Now()

	// 1) Live manifest keys from the CP (global set across all templates+snaps).
	var resp struct {
		Manifests []struct {
			Bucket *string `json:"bucket"`
			Key    string  `json:"key"`
		} `json:"manifests"`
	}
	if err := postJSON("/internal/gc/chunk-manifests", nil, &resp); err != nil {
		return fmt.Errorf("fetch live-manifest list from CP: %w", err)
	}
	log.Printf("[cas-gc] fetching %d live manifests (%d workers)…", len(resp.Manifests), casGCConcurrency)

	// 2) Union every live manifest's chunk SHAs, fetched in parallel with a
	//    bounded worker pool. Any manifest that permanently fails aborts the
	//    WHOLE run (fail-closed) — we cancel the context so in-flight workers
	//    stop, and we NEVER proceed to the delete phase with a partial live set.
	live := make(map[string]struct{}, 1<<20)
	var liveMu sync.Mutex

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	jobs := make(chan struct {
		bucket string
		key    string
	}, casGCConcurrency)

	var (
		wg          sync.WaitGroup
		fetched     int64 // manifests successfully fetched+decoded (progress)
		firstErr    error
		firstErrMu  sync.Mutex
		nextLogAt   int64 = 500 // log progress at each 500-manifest boundary
		nextLogAtMu sync.Mutex
	)
	fail := func(err error) {
		firstErrMu.Lock()
		if firstErr == nil {
			firstErr = err
		}
		firstErrMu.Unlock()
		cancel() // stop every other worker — we're going to abort regardless
	}

	worker := func() {
		defer wg.Done()
		for j := range jobs {
			// Abort fast if another worker already hit a permanent failure.
			if ctx.Err() != nil {
				return
			}
			shas, err := fetchManifestChunks(ctx, j.bucket, j.key)
			if err != nil {
				// Context-cancelled means someone else already failed; don't
				// clobber the original error, just drain and exit.
				if ctx.Err() != nil {
					return
				}
				fail(fmt.Errorf("get manifest %s/%s (abort, fail-closed): %w", j.bucket, j.key, err))
				return
			}
			liveMu.Lock()
			for _, sha := range shas {
				live[sha] = struct{}{}
			}
			liveChunks := len(live)
			liveMu.Unlock()

			n := atomic.AddInt64(&fetched, 1)
			// Periodic progress so a long run is observable in the log.
			nextLogAtMu.Lock()
			if n >= nextLogAt {
				log.Printf("[cas-gc] progress: fetched %d/%d manifests (%d live chunks so far, %s elapsed)",
					n, len(resp.Manifests), liveChunks, time.Since(started).Round(time.Second))
				nextLogAt += 500
			}
			nextLogAtMu.Unlock()
		}
	}

	wg.Add(casGCConcurrency)
	for i := 0; i < casGCConcurrency; i++ {
		go worker()
	}
	for _, m := range resp.Manifests {
		bucket := s3Client.Bucket()
		if m.Bucket != nil && *m.Bucket != "" {
			bucket = *m.Bucket
		}
		select {
		case jobs <- struct {
			bucket string
			key    string
		}{bucket, m.Key}:
		case <-ctx.Done():
			// A worker already failed — stop feeding jobs.
		}
	}
	close(jobs)
	wg.Wait()

	// FAIL-CLOSED gate: if ANY manifest permanently failed, abort now and delete
	// NOTHING. `live` is (by construction above) an incomplete union, so acting
	// on it could delete chunks that are actually referenced. Skipping the sweep
	// is always safe.
	if firstErr != nil {
		return firstErr
	}
	// Defense in depth: the count of successfully-fetched manifests MUST equal
	// the count the CP handed us. If they diverge for any reason we didn't
	// explicitly surface as firstErr, treat the live set as incomplete and abort.
	if int(fetched) != len(resp.Manifests) {
		return fmt.Errorf("manifest fetch incomplete (%d/%d) — aborting fail-closed, deleting nothing",
			fetched, len(resp.Manifests))
	}
	log.Printf("[cas-gc] live set built: %d manifests → %d unique chunks (%s)", len(resp.Manifests), len(live), time.Since(started).Round(time.Second))

	// 3) Walk local chunks; orphan = not live, not in-flight, older than window.
	cutoff := time.Now().Add(-safetyWindow)
	var localN, orphanN, skippedFresh, skippedTmp int
	var localBytes, orphanBytes, freedBytes int64
	if err := filepath.WalkDir(cas.LocalChunkDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		name := d.Name()
		if strings.Contains(name, ".tmp") {
			skippedTmp++
			return nil
		}
		info, ierr := d.Info()
		if ierr != nil {
			return nil
		}
		localN++
		localBytes += info.Size()
		// Periodic progress on the scan so a multi-million-chunk walk is
		// observable in the log (this phase is disk-bound, not S3-bound).
		if localN%50000 == 0 {
			log.Printf("[cas-gc] progress: scanned %d local chunks (%d orphans, %d freed so far, %s elapsed)",
				localN, orphanN, freedBytes>>20, time.Since(started).Round(time.Second))
		}
		if _, ok := live[name]; ok {
			return nil // referenced — keep
		}
		if info.ModTime().After(cutoff) {
			skippedFresh++
			return nil // too fresh — keep (in-flight / pre-manifest write)
		}
		orphanN++
		orphanBytes += info.Size()
		if !dryRun {
			if rmErr := os.Remove(p); rmErr != nil {
				log.Printf("[cas-gc] remove %s: %v", name, rmErr)
			} else {
				freedBytes += info.Size()
			}
		}
		return nil
	}); err != nil {
		return fmt.Errorf("walk %s: %w", cas.LocalChunkDir, err)
	}

	mode := "DELETED orphans"
	if dryRun {
		mode = "dry-run (nothing deleted)"
	}
	log.Printf("[cas-gc] %s: liveManifests=%d liveChunks=%d | local=%d (%d MiB) orphans=%d (%d MiB) freed=%d MiB | skipped fresh=%d tmp=%d | took %s",
		mode, len(resp.Manifests), len(live), localN, localBytes>>20, orphanN, orphanBytes>>20, freedBytes>>20, skippedFresh, skippedTmp, time.Since(started).Round(time.Second))
	return nil
}

// fetchManifestChunks downloads one manifest.json from S3, decodes+validates it,
// and returns its chunk SHAs. It retries transient failures up to
// casGCManifestFetchTries times with a short backoff; only a PERMANENT failure
// (retries exhausted, or ctx cancelled by a peer's abort) returns an error — and
// per casGC's fail-closed contract that error aborts the entire run. A per-try
// timeout keeps one wedged object from stalling a worker forever.
func fetchManifestChunks(ctx context.Context, bucket, key string) ([]string, error) {
	var lastErr error
	for attempt := 0; attempt < casGCManifestFetchTries; attempt++ {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if attempt > 0 {
			// Backoff, but bail immediately if the run is already aborting.
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(time.Duration(attempt) * 500 * time.Millisecond):
			}
		}
		shas, err := getManifestChunksOnce(ctx, bucket, key)
		if err == nil {
			return shas, nil
		}
		lastErr = err
	}
	return nil, fmt.Errorf("after %d attempts: %w", casGCManifestFetchTries, lastErr)
}

// getManifestChunksOnce performs a single get+read+decode of a manifest object.
func getManifestChunksOnce(ctx context.Context, bucket, key string) ([]string, error) {
	gctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	obj, err := s3Client.Mc().GetObject(gctx, bucket, key, minio.GetObjectOptions{})
	if err != nil {
		return nil, err
	}
	body, rerr := io.ReadAll(obj)
	obj.Close()
	if rerr != nil {
		return nil, fmt.Errorf("read: %w", rerr)
	}
	man, derr := cas.DecodeManifest(body)
	if derr != nil {
		return nil, fmt.Errorf("decode: %w", derr)
	}
	return man.Chunks, nil
}
