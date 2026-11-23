package cas

import (
	"bytes"
	"context"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestManifestPrefetchConsumedExactlyOnceAndBoundToObject(t *testing.T) {
	for _, mismatch := range []bool{false, true} {
		r := newRig(t, "prefetch-exact")
		data := bytes.Repeat([]byte{0x37}, 4096)
		r.publish(data)
		key := r.manifest
		if mismatch {
			key += "-other"
			r.fake.mu.Lock()
			r.fake.objs[key] = r.fake.objs[r.manifest]
			r.fake.mu.Unlock()
		}
		p := r.m.PrefetchManifest(context.Background(), r.bucket, key)
		defer p.Close()
		if _, _, err := p.result(context.Background()); err != nil {
			t.Fatal(err)
		}
		var laterManifestGets atomic.Int64
		r.fake.beforeGet = func(k string, _ int) {
			if k == r.manifest {
				laterManifestGets.Add(1)
			}
		}
		if err := r.m.MaterializeWith(context.Background(), MaterializeRequest{Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest, RootfsPath: r.rootfs, ExpectedSize: int64(len(data)), ManifestPrefetch: p}); err != nil {
			t.Fatal(err)
		}
		r.assertRootfs(data, "prefetched exact object")
		want := int64(0)
		if mismatch {
			want = 1
		}
		if got := laterManifestGets.Load(); got != want {
			t.Fatalf("mismatch=%t later manifest GETs=%d want%d", mismatch, got, want)
		}
		if p.matches(&Materializer{}, r.bucket, key) || p.matches(r.m, r.bucket+"-wrong", key) {
			t.Fatal("foreign owner/bucket trusted")
		}
		p.Close()
	}
}

func TestManifestPrefetchDigestStillCheckedBeforeOutput(t *testing.T) {
	r := newRig(t, "prefetch-bad-digest")
	data := bytes.Repeat([]byte{0x19}, 4096)
	r.publish(data)
	p := r.m.PrefetchManifest(context.Background(), r.bucket, r.manifest)
	defer p.Close()
	err := r.m.MaterializeWith(context.Background(), MaterializeRequest{Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest, RootfsPath: filepath.Join(r.dir, "bad.ext4"), ExpectedSize: int64(len(data)), ManifestSHA256: strings.Repeat("0", 64), ManifestPrefetch: p})
	if err == nil || !strings.Contains(err.Error(), "sha256 mismatch") {
		t.Fatalf("wrong digest accepted: %v", err)
	}
}
