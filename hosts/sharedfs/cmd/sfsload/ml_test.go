package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"math/rand"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
)

// testMetad: an in-process metad on a memory store. Its chunk dir (and the
// clients' caches) are under SFSLOAD_TEST_DIR when set: metad refuses new
// chunks on a disk with less than 5% free.
func testMetad(t *testing.T) (ops, http, root string) {
	t.Helper()
	root = t.TempDir()
	if d := os.Getenv("SFSLOAD_TEST_DIR"); d != "" {
		var err error
		if root, err = os.MkdirTemp(d, "sfsload-ml-"); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { os.RemoveAll(root) })
	}
	kv, err := metad.OpenKV("mem", "")
	if err != nil {
		t.Fatal(err)
	}
	cfg := metad.DefaultConfig()
	cfg.KV, cfg.Prefix, cfg.Chunks, cfg.Fsync, cfg.Allow = "mem", "t", filepath.Join(root, "chunks"), false, "any"
	s, err := metad.New(cfg, kv)
	if err != nil {
		t.Fatal(err)
	}
	opsLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	httpLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s.Serve(opsLn, httpLn)
	t.Cleanup(func() { s.Close(); kv.Close() })
	return opsLn.Addr().String(), httpLn.Addr().String(), root
}

func writeRand(t *testing.T, p string, n int, seed int64) string {
	t.Helper()
	b := make([]byte, n)
	rand.New(rand.NewSource(seed)).Read(b)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, b, 0o644); err != nil {
		t.Fatal(err)
	}
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// The ML harness end to end, small: a tree and a URL list streamed into one
// volume, many readers on several hosts reading it back checked, writers
// saving checkpoints while appending logs, then a verify of everything.
func TestMLWorkloads(t *testing.T) {
	ops, hp, root := testMetad(t)
	src := filepath.Join(root, "src")
	writeRand(t, filepath.Join(src, "config.json"), 300, 1)
	writeRand(t, filepath.Join(src, "model-00001-of-00002.safetensors"), 3<<20+12345, 2)
	writeRand(t, filepath.Join(src, "model-00002-of-00002.safetensors"), 2<<20, 3)
	writeRand(t, filepath.Join(src, "tok", "tokenizer.json"), 70<<10, 4)
	writeRand(t, filepath.Join(src, "empty"), 0, 5)

	// a URL list with published checksums: one right, then one wrong
	web := filepath.Join(root, "web")
	shaA := writeRand(t, filepath.Join(web, "train-00000.parquet"), 1<<20+7, 6)
	writeRand(t, filepath.Join(web, "train-00001.parquet"), 5000, 7)
	srv := httptest.NewServer(http.FileServer(http.Dir(web)))
	defer srv.Close()

	base := []string{"-metad", ops, "-http", hp, "-cache", filepath.Join(root, "cache"), "-state", filepath.Join(root, "state"), "-max-rss", "0"}
	run := func(f func([]string) error, args ...string) error {
		return f(append(append([]string{}, base...), args...))
	}
	mm := filepath.Join(root, "model.jsonl")
	if err := run(runIngest, "-vol", "ml", "-src", src, "-dst", "models/m1", "-par", "3", "-clients", "2", "-manifest", mm); err != nil {
		t.Fatal(err)
	}
	ms, err := readManifests(mm)
	if err != nil || len(ms) != 5 {
		t.Fatalf("model manifest: %v %d", err, len(ms))
	}
	// a re-run skips what the manifest has
	if err := run(runIngest, "-vol", "ml", "-src", src, "-dst", "models/m1", "-manifest", mm); err != nil {
		t.Fatal(err)
	}
	if ms2, _ := readManifests(mm); len(ms2) != 5 {
		t.Fatalf("re-run added lines: %d", len(ms2))
	}

	urls := filepath.Join(root, "urls.txt")
	os.WriteFile(urls, []byte(fmt.Sprintf("%s/train-00000.parquet data/train-00000.parquet %s\n", srv.URL, shaA)), 0o644)
	dm := filepath.Join(root, "data.jsonl")
	if err := run(runIngest, "-vol", "ml", "-urls", urls, "-manifest", dm); err != nil {
		t.Fatal(err)
	}
	bad := filepath.Join(root, "bad.txt")
	os.WriteFile(bad, []byte(fmt.Sprintf("%s/train-00001.parquet data/train-00001.parquet %s\n", srv.URL, strings.Repeat("0", 64))), 0o644)
	if err := run(runIngest, "-vol", "ml", "-urls", bad, "-manifest", filepath.Join(root, "bad.jsonl")); err == nil {
		t.Fatal("ingest took a file whose checksum is not the published one")
	}

	out := filepath.Join(root, "readers.json")
	if err := run(runReaders, "-vol", "ml", "-manifest", mm+","+dm, "-hosts", "3", "-per-host", "4", "-buf-kb", "256", "-out", out); err != nil {
		t.Fatal(err)
	}
	if err := run(runReaders, "-vol", "ml", "-manifest", mm, "-hosts", "2", "-host-from", "3", "-per-host", "2", "-order", "shuffle"); err != nil {
		t.Fatal(err)
	}

	cm := filepath.Join(root, "ckpt.jsonl")
	if err := run(runCkpt, "-vol", "ml", "-writers", "4", "-hosts", "2", "-size", "3M", "-n", "2", "-log-every", "20ms", "-manifest", cm); err != nil {
		t.Fatal(err)
	}
	if cs, _ := readManifests(cm); len(cs) != 8 {
		t.Fatalf("checkpoints in manifest: %d", len(cs))
	}
	if err := run(runVerify, "-vol", "ml", "-manifest", mm+","+dm+","+cm, "-par", "4"); err != nil {
		t.Fatal(err)
	}
	// a manifest line the volume does not match fails verify
	wrong := filepath.Join(root, "wrong.jsonl")
	os.WriteFile(wrong, []byte(`{"path":"models/m1/config.json","size":300,"sha256":"`+strings.Repeat("1", 64)+`"}`+"\n"), 0o644)
	if err := run(runVerify, "-vol", "ml", "-manifest", wrong); err == nil {
		t.Fatal("verify passed a wrong checksum")
	}
}

func TestParseBytes(t *testing.T) {
	for in, want := range map[string]int64{"1G": 1 << 30, "1.5GiB": 3 << 29, "512M": 512 << 20, "4096": 4096, "2T": 2 << 40, "64kb": 64 << 10} {
		if got, err := parseBytes(in); err != nil || got != want {
			t.Errorf("%s: %d %v, want %d", in, got, err, want)
		}
	}
}
