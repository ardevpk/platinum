//go:build linux

package main

// The guest-RAM image an S3-backed resume pulls down must be page-cache
// resident when downloadVMDirFromS3 returns. loadAndResume hands the file to CH
// with memory_restore_mode=ondemand, so its UFFD handler faults guest RAM out of
// it *while the vCPUs run*: a cold file turns every fault into a disk read and
// the guest crawls (17 s to first response vs ~2.5 s warm — main.go:815).
//
// This used to hold by accident, because materialize pwrote every chunk into the
// destination and left the pages dirty-then-clean in its page cache. It stopped
// holding the moment assembly could take a path that doesn't write the bytes
// (extent cloning invalidates the destination range instead of populating it,
// and the "already materialized" fast return never touches the bytes at all), so
// it is pinned here rather than left as an emergent property of how chunks land.

import (
	"context"
	"crypto/rand"
	"os"
	"path/filepath"
	"testing"
	"unsafe"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
	"golang.org/x/sys/unix"
)

// residentFraction reports what share of path's pages are in the page cache,
// via mincore(2) over a read-only mapping. Mapping alone populates nothing, so
// measuring does not perturb what it measures.
func residentFraction(t *testing.T, path string) float64 {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatalf("open %s: %v", path, err)
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		t.Fatalf("stat %s: %v", path, err)
	}
	n := int(fi.Size())
	if n == 0 {
		t.Fatalf("%s is empty", path)
	}
	m, err := unix.Mmap(int(f.Fd()), 0, n, unix.PROT_READ, unix.MAP_SHARED)
	if err != nil {
		t.Fatalf("mmap %s: %v", path, err)
	}
	defer unix.Munmap(m)
	vec := make([]byte, (n+os.Getpagesize()-1)/os.Getpagesize())
	// x/sys/unix has no Mincore wrapper; the raw syscall is three arguments.
	if _, _, errno := unix.Syscall(unix.SYS_MINCORE,
		uintptr(unsafe.Pointer(&m[0])), uintptr(len(m)), uintptr(unsafe.Pointer(&vec[0]))); errno != 0 {
		t.Fatalf("mincore %s: %v", path, errno)
	}
	resident := 0
	for _, b := range vec {
		if b&1 == 1 {
			resident++
		}
	}
	return float64(resident) / float64(len(vec))
}

// evictPageCache puts path into the state a clone-assembled (or already-present)
// memory image is in: bytes on disk, nothing in this inode's page cache.
func evictPageCache(t *testing.T, path string) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		t.Fatalf("open %s: %v", path, err)
	}
	defer f.Close()
	if err := unix.Fsync(int(f.Fd())); err != nil {
		t.Fatalf("fsync %s: %v", path, err)
	}
	if err := unix.Fadvise(int(f.Fd()), 0, 0, unix.FADV_DONTNEED); err != nil {
		t.Fatalf("fadvise DONTNEED %s: %v", path, err)
	}
}

func TestS3ResumeLeavesGuestRAMImageResident(t *testing.T) {
	const size = 8 << 20

	dir := t.TempDir()
	jailDir := filepath.Join(dir, "vms", "sbx-warm")
	snapDir := filepath.Join(jailDir, "stop-snap")
	if err := os.MkdirAll(snapDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	buf := make([]byte, size)
	if _, err := rand.Read(buf); err != nil {
		t.Fatalf("rand: %v", err)
	}
	memPath := filepath.Join(snapDir, "memory-ranges")
	if err := os.WriteFile(memPath, buf, 0o644); err != nil {
		t.Fatalf("write memory-ranges: %v", err)
	}

	// S3 is never reached. The endpoint is a closed port, and Materialize's
	// already-materialized fast path treats a failed manifest HEAD as "use the
	// local file" — which is exactly the cold-destination state this test is
	// about. What is under test is the state the fetch leaves behind, not the
	// fetch itself.
	c, err := s3.New(s3.Config{
		Endpoint: "127.0.0.1:1", Bucket: "test", AccessKey: "k", SecretKey: "s", UseSSL: false,
	})
	if err != nil {
		t.Fatalf("s3 client: %v", err)
	}
	prevS3, prevMat := s3Client, casMat
	t.Cleanup(func() { s3Client, casMat = prevS3, prevMat })
	s3Client = c
	casMat = cas.NewMaterializer(c.Mc(), "test", "")

	evictPageCache(t, memPath)
	if before := residentFraction(t, memPath); before > 0.10 {
		t.Skipf("page cache not evictable here (resident=%.0f%%) — needs a disk-backed TMPDIR, not tmpfs", before*100)
	}

	refs := SnapRefs{
		MemManifestKey: "test/vms/sbx-warm/memory.manifest.json",
		MemSizeBytes:   size,
	}
	if err := downloadVMDirFromS3(context.Background(), "sbx-warm", jailDir, refs); err != nil {
		t.Fatalf("downloadVMDirFromS3: %v", err)
	}

	if after := residentFraction(t, memPath); after < 0.95 {
		t.Fatalf("guest RAM image only %.0f%% page-cache resident after the S3 resume fetch; "+
			"CH restores it with memory_restore_mode=ondemand, so each UFFD fault becomes a disk read "+
			"while the vCPUs run", after*100)
	}
}
