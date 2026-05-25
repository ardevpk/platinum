package main

// Template-presence reporter. Once every ~30s the host-agent scans
// /var/dnah/data/templates/ to figure out which template rootfs files
// exist locally + how big the local CAS chunk cache is. Sent in the
// heartbeat metadata so the admin dashboard's topology view can
// answer "which hosts have which templates materialized?" without
// having to SSH and ls.

import (
	"os"
	"path/filepath"
	"sync/atomic"
)

// presenceEntry mirrors one row of the topology matrix: a template
// directory name and whether its rootfs.ext4 is present locally + size.
type presenceEntry struct {
	Name       string `json:"name"`       // dir name under /var/dnah/data/templates/
	HasRootfs  bool   `json:"hasRootfs"`  // rootfs.ext4 exists at the expected path
	SizeBytes  int64  `json:"sizeBytes"`  // physical disk usage (sparse), 0 if absent
}

// presenceSnapshot is what we ship in the heartbeat. Kept tight so the
// per-tick body stays under a few KB even on hosts with hundreds of
// templates.
type presenceSnapshot struct {
	Templates       []presenceEntry `json:"templates"`
	CasChunksCount  int             `json:"casChunksCount"`  // file count in cas-chunks/, recursive
	CasChunksBytes  int64           `json:"casChunksBytes"`  // total bytes in cas-chunks/
	KernelPresent   bool            `json:"kernelPresent"`   // /var/dnah/data/templates/_kernel/vmlinux exists
}

// scanPresence walks the templates dir + cas-chunks dir. Cheap (one
// stat per template + recursive du-like walk of the chunk shards).
// We skip the kernel subdir from the template list (it's not a template).
func scanPresence() presenceSnapshot {
	templatesRoot := filepath.Join(dataRoot, "templates")
	chunksRoot    := filepath.Join(dataRoot, "cas-chunks")

	out := presenceSnapshot{Templates: []presenceEntry{}}

	entries, err := os.ReadDir(templatesRoot)
	if err == nil {
		for _, e := range entries {
			if !e.IsDir() { continue }
			name := e.Name()
			if name == "_kernel" {
				// Track kernel separately.
				if fi, kerr := os.Stat(filepath.Join(templatesRoot, "_kernel", "vmlinux")); kerr == nil && !fi.IsDir() {
					out.KernelPresent = true
				}
				continue
			}
			rootfsPath := filepath.Join(templatesRoot, name, "rootfs.ext4")
			fi, serr := os.Stat(rootfsPath)
			if serr == nil && !fi.IsDir() {
				out.Templates = append(out.Templates, presenceEntry{
					Name: name, HasRootfs: true, SizeBytes: fi.Size(),
				})
			} else {
				// Dir present but rootfs missing — e.g. half-created during
				// materialize-in-progress or after a manual rm. Surface it so
				// the dashboard can show the "partial" state.
				out.Templates = append(out.Templates, presenceEntry{Name: name})
			}
		}
	}

	// cas-chunks/<2>/<sha> — walk both levels.
	var chunkCount int64
	var chunkBytes int64
	shardEntries, err := os.ReadDir(chunksRoot)
	if err == nil {
		for _, shard := range shardEntries {
			if !shard.IsDir() { continue }
			files, ferr := os.ReadDir(filepath.Join(chunksRoot, shard.Name()))
			if ferr != nil { continue }
			for _, f := range files {
				if !f.Type().IsRegular() { continue }
				atomic.AddInt64(&chunkCount, 1)
				if info, ierr := f.Info(); ierr == nil {
					atomic.AddInt64(&chunkBytes, info.Size())
				}
			}
		}
	}
	out.CasChunksCount = int(chunkCount)
	out.CasChunksBytes = chunkBytes
	return out
}
