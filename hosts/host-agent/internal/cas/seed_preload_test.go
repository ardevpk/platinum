package cas

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

func TestSeedPreloadRetainsFingerprintAndZeros(t *testing.T) {
	seedCopyForTest(t)
	root := t.TempDir()
	base := bytes.Repeat([]byte{0x61}, 10*ChunkSize+17)
	p := makeTestSeed(t, root, base)
	get, join := startSeedRecordLoad(context.Background(), root)
	defer join()
	records := get()
	if len(records) != 1 {
		t.Fatalf("records=%d", len(records))
	}
	target := append([]byte(nil), base...)
	clear(target[len(target)-17:])
	dst, err := os.CreateTemp(t.TempDir(), "out")
	if err != nil {
		t.Fatal(err)
	}
	defer dst.Close()
	if err := dst.Truncate(int64(len(target))); err != nil {
		t.Fatal(err)
	}
	seeded, err := seedTemplateFromRecords(context.Background(), dst, seedTestManifest(target), records)
	if err != nil || seeded == nil {
		t.Fatalf("seed=%v err=%v", seeded, err)
	}
	got, err := os.ReadFile(dst.Name())
	if err != nil || !bytes.Equal(got, target) {
		t.Fatal("changed-to-zero tail not cleared", err)
	}
	// A publisher can replace the seed while its record is being fetched. The
	// old record must never authorize this new inode, even if its path is equal.
	replacement := p + seedSuffix + ".replacement"
	if err := os.WriteFile(replacement, base, 0400); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(replacement, p+seedSuffix); err != nil {
		t.Fatal(err)
	}
	seeded, err = seedTemplateFromRecords(context.Background(), dst, seedTestManifest(base), records)
	if err != nil || seeded != nil {
		t.Fatalf("replacement trusted seed=%v err=%v", seeded, err)
	}
}

func TestSeedPreloadRejectsMalformedRecordAndCancellation(t *testing.T) {
	root := t.TempDir()
	p := filepath.Join(root, "tpl", "rootfs.ext4"+seedSuffix+".json")
	if err := os.MkdirAll(filepath.Dir(p), 0755); err != nil {
		t.Fatal(err)
	}
	m := seedTestManifest([]byte("small"))
	m.Chunks[0] = "invalid"
	b, _ := json.Marshal(seedRecord{Manifest: m})
	if err := os.WriteFile(p, b, 0600); err != nil {
		t.Fatal(err)
	}
	get, join := startSeedRecordLoad(context.Background(), root)
	if got := get(); len(got) != 0 {
		t.Fatal("invalid digest accepted")
	}
	join()
	join()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	get, join = startSeedRecordLoad(ctx, root)
	if got := get(); len(got) != 0 {
		t.Fatal("cancelled preload retained records")
	}
	join()
}

// The handle is request-owned, not a global cache. A supplied preload must be
// consumed rather than rereading a deleted record; final inode fencing remains.
func TestSeedPreloadRequestConsumptionAndForeignOwner(t *testing.T) {
	for _, foreign := range []bool{false, true} {
		t.Run(map[bool]string{false: "same owner", true: "foreign owner"}[foreign], func(t *testing.T) {
			seedCopyForTest(t)
			r := newRig(t, "request-preload")
			data := bytes.Repeat([]byte{0x62}, 10*ChunkSize)
			root := filepath.Join(r.dir, "templates")
			p := makeTestSeed(t, root, data)
			r.publish(data)
			r.m.seedTemplateRoot = root
			owner := r.m
			if foreign {
				owner = &Materializer{seedTemplateRoot: root}
			}
			preload := owner.PreloadTemplateSeeds(context.Background())
			defer preload.Close()
			if len(preload.get()) != 1 {
				t.Fatal("seed not loaded")
			}
			if err := os.Remove(p + seedSuffix + ".json"); err != nil {
				t.Fatal(err)
			}
			ctx := chunkclass.WithClass(context.Background(), chunkclass.SnapRootfs)
			if err := r.m.MaterializeWith(ctx, MaterializeRequest{Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest, RootfsPath: r.rootfs, ExpectedSize: int64(len(data)), SeedPreload: preload}); err != nil {
				t.Fatal(err)
			}
			r.assertRootfs(data, "request preload")
			gets := r.fake.getCount()
			if !foreign && gets != 1 {
				t.Fatalf("supplied records not used; GETs=%d", gets)
			}
			if foreign && gets <= 1 {
				t.Fatal("foreign materializer records trusted")
			}
			preload.Close() // idempotent, no goroutine remains
		})
	}
	var noRoot Materializer
	noRoot.PreloadTemplateSeeds(context.Background()).Close()
}
