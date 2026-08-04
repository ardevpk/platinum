package cas

import (
	"bytes"
	"crypto/rand"
	"os"
	"path/filepath"
	"testing"
)

// The materializer's contract is that cloning is an optimization and the pwrite
// is the guarantee. These tests pin that: whatever cloneChunkInto does on the
// filesystem under test — succeed on XFS/btrfs with reflink, fail on ext4,
// tmpfs, macOS — the assembled bytes must be identical either way, and a clone
// failure must never surface as an error.

// helper: write a chunk file and return its path + contents.
func writeChunk(t *testing.T, dir, name string, size int) (string, []byte) {
	t.Helper()
	buf := make([]byte, size)
	if _, err := rand.Read(buf); err != nil {
		t.Fatalf("rand: %v", err)
	}
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, buf, 0o644); err != nil {
		t.Fatalf("write chunk: %v", err)
	}
	return p, buf
}

// assembleLikeMaterializer mirrors the materializer's per-chunk placement:
// try to clone, fall back to pwrite. Returns how many chunks took each path.
func assembleLikeMaterializer(t *testing.T, out *os.File, chunks []string, datas [][]byte, chunkSize int) (cloned, copied int) {
	t.Helper()
	for i, path := range chunks {
		off := int64(i) * int64(chunkSize)
		if cloneChunkInto(out, path, int64(len(datas[i])), off) == nil {
			cloned++
			continue
		}
		if _, err := out.WriteAt(datas[i], off); err != nil {
			t.Fatalf("chunk %d pwrite: %v", i, err)
		}
		copied++
	}
	return cloned, copied
}

// Whichever path each chunk takes, the assembled file must be byte-identical
// to the concatenation of its chunks. This is the property that lets us ship
// cloning without gating it on a filesystem probe.
func TestAssemblyIsIdenticalCloneOrCopy(t *testing.T) {
	const chunkSize = 64 << 10
	const n = 8
	dir := t.TempDir()

	var paths []string
	var datas [][]byte
	var want bytes.Buffer
	for i := 0; i < n; i++ {
		p, d := writeChunk(t, dir, string(rune('a'+i))+".chunk", chunkSize)
		paths = append(paths, p)
		datas = append(datas, d)
		want.Write(d)
	}

	outPath := filepath.Join(dir, "assembled.img")
	out, err := os.Create(outPath)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if err := out.Truncate(int64(n * chunkSize)); err != nil {
		t.Fatalf("truncate: %v", err)
	}
	cloned, copied := assembleLikeMaterializer(t, out, paths, datas, chunkSize)
	if err := out.Sync(); err != nil {
		t.Fatalf("sync: %v", err)
	}
	out.Close()

	got, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	if !bytes.Equal(got, want.Bytes()) {
		t.Fatalf("assembled bytes differ (cloned=%d copied=%d)", cloned, copied)
	}
	if cloned+copied != n {
		t.Fatalf("every chunk must take exactly one path: cloned=%d copied=%d n=%d", cloned, copied, n)
	}
	t.Logf("cloned=%d copied=%d on %s", cloned, copied, dir)
}

// A missing chunk file is a normal, expected condition: primeLocalCache and
// fetchChunk's cache write are both best-effort. It must report an error (so
// the caller falls back) and must never panic or partially write.
func TestCloneMissingChunkFallsBack(t *testing.T) {
	dir := t.TempDir()
	out, err := os.Create(filepath.Join(dir, "out.img"))
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	defer out.Close()

	if err := cloneChunkInto(out, filepath.Join(dir, "does-not-exist"), 4096, 0); err == nil {
		t.Fatal("cloning a nonexistent chunk must return an error so the caller pwrites instead")
	}

	// The failed clone must not have left anything behind.
	fi, err := out.Stat()
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if fi.Size() != 0 {
		t.Fatalf("failed clone wrote %d bytes; it must be a no-op", fi.Size())
	}
}

// A trailing partial chunk is the common non-block-aligned case. Whether the
// filesystem accepts the clone or refuses it, the bytes must land correctly.
func TestPartialTrailingChunk(t *testing.T) {
	const chunkSize = 64 << 10
	dir := t.TempDir()

	full, fullData := writeChunk(t, dir, "0.chunk", chunkSize)
	tail, tailData := writeChunk(t, dir, "1.chunk", 1234) // deliberately unaligned

	outPath := filepath.Join(dir, "out.img")
	out, err := os.Create(outPath)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if err := out.Truncate(int64(chunkSize + len(tailData))); err != nil {
		t.Fatalf("truncate: %v", err)
	}
	assembleLikeMaterializer(t, out,
		[]string{full, tail}, [][]byte{fullData, tailData}, chunkSize)
	out.Sync()
	out.Close()

	got, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	want := append(append([]byte{}, fullData...), tailData...)
	if !bytes.Equal(got, want) {
		t.Fatal("partial trailing chunk did not land correctly")
	}
}
