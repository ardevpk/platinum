//go:build linux

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
	"golang.org/x/sys/unix"
)

// The real sidecar server releases a FIFO record only if a seed reader already
// exists. Serial CAS dispatch cannot pass this witness. The sidecar is then
// rejected: optional local reads must not permit any CAS output/publication.
func TestSnapshotSeedReadOverlapsSidecarBeforeAnyMaterialize(t *testing.T) {
	sandboxID, refs, descriptor := validResumeDescriptorFixture()
	body, err := json.Marshal(descriptor)
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	record := filepath.Join(root, "tpl", "rootfs.ext4.cas-seed.json")
	if err := os.MkdirAll(filepath.Dir(record), 0700); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mkfifo(record, 0600); err != nil {
		t.Fatal(err)
	}
	var readerSeen atomic.Bool
	var materializes atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
		w.Header().Set("ETag", `"`+refs.DescriptorETag+`"`)
		switch {
		case strings.HasSuffix(r.URL.Path, "/resume-v2.json"):
			w.Header().Set("Content-Length", fmt.Sprint(len(body)))
			if r.Method != http.MethodHead {
				w.Write(body)
			}
		case strings.HasSuffix(r.URL.Path, "/sidecar.tar"):
			until := time.Now().Add(2 * time.Second)
			for time.Now().Before(until) {
				fd, e := unix.Open(record, unix.O_WRONLY|unix.O_NONBLOCK, 0)
				if e == nil {
					f := os.NewFile(uintptr(fd), record)
					_, e = f.Write([]byte("{}"))
					f.Close()
					if e != nil {
						t.Errorf("release optional record: %v", e)
					} else {
						readerSeen.Store(true)
					}
					break
				}
				if e != unix.ENXIO {
					t.Errorf("FIFO writer: %v", e)
					break
				}
				time.Sleep(time.Millisecond)
			}
			os.Remove(record) // serial control must not subsequently block
			// The descriptor is valid but this object is not. No manifests may run.
			w.Write([]byte("corrupt sidecar"))
		default:
			materializes.Add(1)
			http.Error(w, "must not materialize after invalid sidecar", http.StatusNotFound)
		}
	}))
	defer srv.Close()
	client, err := s3.New(s3.Config{Endpoint: strings.TrimPrefix(srv.URL, "http://"), Region: "fr-par", Bucket: refs.S3Bucket, AccessKey: "test", SecretKey: "test", UseSSL: false})
	if err != nil {
		t.Fatal(err)
	}
	oldS3, oldMat := s3Client, casMat
	defer func() { s3Client, casMat = oldS3, oldMat }()
	s3Client = client
	casMat = cas.NewMaterializerWithOptions(client.Mc(), refs.S3Bucket, "", cas.MaterializerOptions{SeedTemplateRoot: root})
	jail := t.TempDir()
	if err := downloadVMDirFromS3(context.Background(), sandboxID, jail, refs); err == nil || !strings.Contains(err.Error(), "sidecar size mismatch") {
		t.Fatalf("bad sidecar result: %v", err)
	}
	if !readerSeen.Load() {
		t.Fatal("sidecar returned without any concurrent seed record reader")
	}
	if n := materializes.Load(); n != 0 {
		t.Fatalf("materialized before sidecar validation: %d requests", n)
	}
	if _, err := os.Stat(filepath.Join(jail, "rootfs.ext4")); !os.IsNotExist(err) {
		t.Fatalf("published rootfs after bad sidecar: %v", err)
	}
	entries, err := os.ReadDir(jail)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("candidate not cleaned up: %v", entries)
	}
}
