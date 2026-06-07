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
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/minio/minio-go/v7"
)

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
// FAIL-CLOSED: if the manifest list or ANY manifest can't be fetched/decoded we
// abort WITHOUT deleting — a partial live set would mark in-use chunks as
// orphans and trigger a needless re-fetch storm. Belt-and-braces: skip names
// containing ".tmp" (writes in flight) and chunks younger than the safety
// window (a chunk being written for a materialize whose manifest isn't the
// live one yet).
func casGC(dryRun bool) error {
	if s3Client == nil {
		return fmt.Errorf("S3 not configured (PT_S3_* unset) — chunk GC needs S3 to enumerate manifests")
	}
	const safetyWindow = 24 * time.Hour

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

	// 2) Union every live manifest's chunk SHAs. Any failure aborts (fail-closed).
	live := make(map[string]struct{}, 1<<16)
	ctx := context.Background()
	for _, m := range resp.Manifests {
		bucket := s3Client.Bucket()
		if m.Bucket != nil && *m.Bucket != "" {
			bucket = *m.Bucket
		}
		obj, err := s3Client.Mc().GetObject(ctx, bucket, m.Key, minio.GetObjectOptions{})
		if err != nil {
			return fmt.Errorf("get manifest %s/%s (abort, fail-closed): %w", bucket, m.Key, err)
		}
		body, rerr := io.ReadAll(obj)
		obj.Close()
		if rerr != nil {
			return fmt.Errorf("read manifest %s/%s (abort): %w", bucket, m.Key, rerr)
		}
		man, derr := cas.DecodeManifest(body)
		if derr != nil {
			return fmt.Errorf("decode manifest %s/%s (abort): %w", bucket, m.Key, derr)
		}
		for _, sha := range man.Chunks {
			live[sha] = struct{}{}
		}
	}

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
	log.Printf("[cas-gc] %s: liveManifests=%d liveChunks=%d | local=%d (%d MiB) orphans=%d (%d MiB) freed=%d MiB | skipped fresh=%d tmp=%d",
		mode, len(resp.Manifests), len(live), localN, localBytes>>20, orphanN, orphanBytes>>20, freedBytes>>20, skippedFresh, skippedTmp)
	return nil
}
