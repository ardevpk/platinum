package metad

import (
	"crypto/sha256"
	"encoding"
	"encoding/hex"
	"io"
	"net/http"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
)

// Chunks on their way from a PUT to a pack.
//
// A chunk a client PUTs is checked against its name, stored locally and
// queued for upload; the upload then cuts it, hashes its pieces and hashes
// the pack it builds. What the PUT already learned is kept for the upload
// (freshChunk) so it is not learned twice:
//   - the raw bytes, so the upload does not read the local copy back and
//     decode it;
//   - whether whoever encoded the chunk (the client, or acceptChunk) found
//     that it does not compress: its pieces then go into frames stored raw
//     without another compression sample (volfmt AddRef);
//   - the sha256 state after its raw bytes: a pack that begins with exactly
//     those bytes (a chunk of fresh data that dedupes nothing is one such
//     pack) is named by resuming that state over its footer instead of
//     hashing the whole pack again (volfmt KnownPrefix).
//
// Held in memory up to freshMax bytes; a chunk beyond that, or one whose
// upload is retried, takes the old path (read, decode, sample, hash).

type freshChunk struct {
	raw   []byte
	bare  bool   // stored as its raw bytes because they do not compress
	state []byte // sha256 state after raw (nil: unknown)
	// later: the other node of the peer pair uploads this chunk to S3
	// (uploadLater): this one claims it there after uploadDefer instead of
	// cutting and storing it a second time
	later bool
}

// freshMax bounds the raw bytes held for queued uploads, across every org
// store of the process (freshTotal).
const freshMax = 256 << 20

var freshTotal atomic.Int64

func (s *ChunkStore) addFresh(sha string, fc *freshChunk) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := int64(len(fc.raw))
	if s.fresh[sha] != nil || freshTotal.Load()+n > freshMax {
		return
	}
	if s.fresh == nil {
		s.fresh = map[string]*freshChunk{}
	}
	s.fresh[sha] = fc
	s.freshBytes += n
	freshTotal.Add(n)
}

// takeFresh hands the upload what the chunk's PUT kept, once.
func (s *ChunkStore) takeFresh(sha string) *freshChunk {
	s.mu.Lock()
	defer s.mu.Unlock()
	fc := s.fresh[sha]
	if fc != nil {
		delete(s.fresh, sha)
		s.freshBytes -= int64(len(fc.raw))
		freshTotal.Add(-int64(len(fc.raw)))
	}
	return fc
}

// verifyState is dedupe.Verify that also returns the sha256 state after the
// raw bytes (nil for a pre-codec object verified by its stored bytes).
func verifyState(sha string, stored []byte) ([]byte, []byte, error) {
	if raw, err := dedupe.Decode(stored); err == nil {
		h := sha256.New()
		h.Write(raw)
		st, _ := h.(encoding.BinaryMarshaler).MarshalBinary()
		var sum [32]byte
		if hex.EncodeToString(h.Sum(sum[:0])) == sha {
			return raw, st, nil
		}
	}
	raw, err := dedupe.Verify(sha, stored)
	return raw, nil, err
}

// readChunkBody reads a chunk PUT's body, sized by its Content-Length when
// it has one (io.ReadAll grows its buffer by copying, 2 MiB allocated and
// 1 MiB copied for every 1 MiB chunk).
func readChunkBody(r *http.Request) ([]byte, error) {
	lim := io.LimitReader(r.Body, dedupe.MaxStored+1)
	if n := r.ContentLength; n >= 0 && n <= dedupe.MaxStored {
		b := make([]byte, n)
		if _, err := io.ReadFull(lim, b); err != nil {
			return nil, err
		}
		return b, nil
	}
	return io.ReadAll(lim)
}

// putStats: the stages of a chunk PUT (/stats "chunk_put"): accept = the
// body checked against its name (decode + sha256), local = stored durably
// here, peer = the replica PUT, total = the handler after the body arrived.
var putStats struct{ accept, local, peer, total tring }

func putStatsOut() map[string]any {
	return map[string]any{"accept": putStats.accept.pcts(), "local": putStats.local.pcts(),
		"peer": putStats.peer.pcts(), "total": putStats.total.pcts()}
}

// timedLocal: putLocalF, timed into putStats.local.
func (s *ChunkStore) timedLocal(sha string, data []byte, fc *freshChunk) error {
	t0 := time.Now()
	defer func() { putStats.local.add(time.Since(t0)) }()
	return s.putLocalF(sha, data, false, false, fc)
}

// uploadDefer: how long a chunk the peer uploads waits before this node
// claims it in S3 (packer: uploadBatch). Ample for the peer's write-behind
// (batches fill in under a second); a claim that finds nothing (the peer
// down or behind) uploads the chunk here, so S3 gets it either way.
var uploadDefer = 30 * time.Second

// enqueueLater queues the upload of a chunk the peer uploads first: after
// uploadDefer it goes to the uploaders, which claim the peer's copy in S3
// and store it only if that fails. Until then the housekeeper's re-queue
// leaves it alone; an enqueue meanwhile (a -durability s3 PUT of the same
// chunk here) sends it at once, still claim-first.
func (s *ChunkStore) enqueueLater(sha string) {
	s.mu.Lock()
	if s.later == nil {
		s.later = map[string]bool{}
	}
	s.later[sha] = true
	s.mu.Unlock()
	time.AfterFunc(uploadDefer, func() {
		s.mu.Lock()
		e := s.ents[sha]
		due := s.later[sha] && e != nil && !e.confirmed
		if !due {
			delete(s.later, sha) // gone or stored meanwhile
		}
		s.mu.Unlock()
		if due {
			s.enqueue(sha)
		}
	})
}

// takeLater: whether sha's upload should first claim the peer's copy (once).
func (s *ChunkStore) takeLater(sha string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.later[sha] {
		return false
	}
	delete(s.later, sha)
	return true
}
