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
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
)

// Sidecar response gates on a real concurrent rootfs GET. It then fails
// validation; the blocked GET must be cancelled/joined with no disk published.
func TestRootfsManifestTransportOverlapsSidecarAndJoinsFailure(t *testing.T) {
	for _, live := range []bool{false, true} {
		t.Run(fmt.Sprint("live=", live), func(t *testing.T) {
			id, refs, desc := validResumeDescriptorFixture()
			descriptor, err := json.Marshal(desc)
			if err != nil {
				t.Fatal(err)
			}
			started, stopped := make(chan struct{}), make(chan struct{})
			var begin, end sync.Once
			var overlap atomic.Bool
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
				w.Header().Set("ETag", `"`+refs.DescriptorETag+`"`)
				switch {
				case strings.HasSuffix(r.URL.Path, "/resume-v2.json"):
					w.Header().Set("Content-Length", fmt.Sprint(len(descriptor)))
					if r.Method != http.MethodHead {
						w.Write(descriptor)
					}
				case strings.HasSuffix(r.URL.Path, "/rootfs.manifest"):
					begin.Do(func() { close(started) })
					<-r.Context().Done()
					end.Do(func() { close(stopped) })
				case strings.HasSuffix(r.URL.Path, "/sidecar.tar"):
					if !live {
						select {
						case <-started:
							overlap.Store(true)
						case <-time.After(2 * time.Second):
						}
					}
					w.Write([]byte("bad sidecar"))
				default:
					t.Errorf("unexpected request before validated sidecar: %s", r.URL.Path)
					http.Error(w, "unexpected", 404)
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
			casMat = cas.NewMaterializer(client.Mc(), refs.S3Bucket, "")
			jail := t.TempDir()
			if live {
				if err := os.WriteFile(filepath.Join(jail, "rootfs.ext4"), []byte("kept"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if err := downloadVMDirFromS3(context.Background(), id, jail, refs); err == nil || !strings.Contains(err.Error(), "sidecar size mismatch") {
				t.Fatalf("bad sidecar result: %v", err)
			}
			if live {
				select {
				case <-started:
					t.Fatal("live disk speculatively fetched manifest")
				default:
				}
				b, err := os.ReadFile(filepath.Join(jail, "rootfs.ext4"))
				if err != nil || string(b) != "kept" {
					t.Fatal("live disk changed", err)
				}
			} else {
				if !overlap.Load() {
					t.Fatal("sidecar returned without concurrent rootfs manifest GET")
				}
				select {
				case <-stopped:
				case <-time.After(time.Second):
					t.Fatal("manifest transport not cancelled/joined")
				}
				entries, err := os.ReadDir(jail)
				if err != nil || len(entries) != 0 {
					t.Fatalf("failed fetch left candidate/output: %v %v", entries, err)
				}
			}
		})
	}
}
