package metad

import (
	"os"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
)

// One node of a peer pair uploads a chunk to S3; the other claims that
// copy after uploadDefer instead of cutting and storing it again, and still
// stores it itself when the peer never did.
func TestUploadLaterClaimsPeerCopy(t *testing.T) {
	old := uploadDefer
	uploadDefer = 300 * time.Millisecond
	t.Cleanup(func() { uploadDefer = old })
	_, url := newFakeS3(t)
	a, qa := s3Store(t, t.TempDir(), url, "node", 0) // the uploader
	b, qb := s3Store(t, t.TempDir(), url, "node", 0) // the one that claims
	defer close(qa)
	defer close(qb)
	confirmed := func(cs *ChunkStore, sha string) bool {
		fi, err := os.Stat(cs.path(sha))
		return err == nil && fi.Mode().Perm()&0o200 == 0
	}
	put := func(cs *ChunkStore, raw []byte, later bool) string {
		sha := shaHex(raw)
		st := dedupe.Encode(raw)
		if err := cs.putLocalF(sha, st, false, false, &freshChunk{raw: raw, bare: len(st) == len(raw), later: later}); err != nil {
			t.Fatal(err)
		}
		return sha
	}

	raw := randChunk(256 << 10)
	sha := put(a, raw, false)
	put(b, raw, true)
	waitFor(t, "uploader stores it", func() bool { return confirmed(a, sha) })
	waitFor(t, "claimed by the other", func() bool { return confirmed(b, sha) })
	if b.peerClaimed.Load() != 1 || b.packPuts.Load() != 0 || b.newPieceBytes.Load() != 0 {
		t.Fatalf("claimed %d, packs PUT %d, pieces cut %d bytes: stored twice", b.peerClaimed.Load(), b.packPuts.Load(), b.newPieceBytes.Load())
	}
	if got, err := b.GetRaw(sha); err != nil || string(got) != string(raw) {
		t.Fatalf("read back: %v", err)
	}

	// the peer never uploads it: stored here after the claim fails
	alone := randChunk(256 << 10)
	sha = put(b, alone, true)
	time.Sleep(uploadDefer / 2)
	if confirmed(b, sha) {
		t.Fatal("uploaded before uploadDefer")
	}
	waitFor(t, "stored by itself", func() bool { return confirmed(b, sha) })
	if b.peerClaimed.Load() != 1 {
		t.Fatalf("claimed %d", b.peerClaimed.Load())
	}
	// a third store reading only S3 gets it
	c, qc := s3Store(t, t.TempDir(), url, "node", 0)
	defer close(qc)
	if got, err := c.GetRaw(sha); err != nil || string(got) != string(alone) {
		t.Fatalf("from S3: %v", err)
	}
}
