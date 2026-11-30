package metad

import (
	"bytes"
	"crypto/rand"
	"net"
	"net/http"
	"os"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
)

// A client-encoded chunk PUT streams to the peer while it arrives: acked
// only once both nodes hold it durably; a body that does not match its name
// is refused by both (nothing stored anywhere); a peer that cannot take it
// fails the PUT (503: the client retries), as when the peer copy went after.
func TestChunkPutStreamsToPeer(t *testing.T) {
	peer := newEnv(t, nil)
	e := newEnv(t, func(c *Config) { c.Peer = "http://" + peer.http })
	put := func(addr, sha string, body []byte) *http.Response {
		t.Helper()
		req, _ := http.NewRequest(http.MethodPut, "http://"+addr+"/chunk/"+sha, bytes.NewReader(body))
		req.Header.Set("X-Sfs-Codec", "1")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp
	}
	for _, n := range []int{100, 1 << 20} {
		raw := make([]byte, n)
		rand.Read(raw[:n/2]) // half random, half zeros: compresses
		sha := shaHex(raw)
		resp := put(e.http, sha, dedupe.Encode(raw))
		if resp.StatusCode != 200 || resp.Header.Get("X-Sfs-Durability") != "peer" {
			t.Fatalf("%d bytes: %d %q", n, resp.StatusCode, resp.Header.Get("X-Sfs-Durability"))
		}
		for _, s := range []*Server{e.s, peer.s} {
			got, err := s.chunks.GetRaw(sha)
			if err != nil || !bytes.Equal(got, raw) {
				t.Fatalf("%d bytes: copy %v", n, err)
			}
		}
	}
	// wrong bytes for the name: refused here and on the peer
	raw := []byte("the name says this")
	bad := dedupe.Encode([]byte("but the body says this"))
	if resp := put(e.http, shaHex(raw), bad); resp.StatusCode != 400 {
		t.Fatalf("mismatch: %d", resp.StatusCode)
	}
	if e.s.chunks.Has(shaHex(raw)) || peer.s.chunks.Has(shaHex(raw)) {
		t.Fatal("a mismatched body was stored")
	}
	// the peer gone: not acked
	peer.s.Close()
	raw = []byte("peer is down")
	if resp := put(e.http, shaHex(raw), dedupe.Encode(raw)); resp.StatusCode != 503 {
		t.Fatalf("peer down: %d", resp.StatusCode)
	}
}

// The two copies are stored at the same time: with each node's chunk store
// taking 400 ms (a slow dir fsync), a PUT takes ~400 ms, where storing the
// peer copy after the local one took 800.
func TestChunkPutPeerCopyInParallel(t *testing.T) {
	kv, prefix := testKV(t)
	var ols, hls []net.Listener
	for i := 0; i < 2; i++ {
		ol, _ := net.Listen("tcp", "127.0.0.1:0")
		hl, _ := net.Listen("tcp", "127.0.0.1:0")
		ols, hls = append(ols, ol), append(hls, hl)
	}
	slow := func(*os.File) error { time.Sleep(400 * time.Millisecond); return nil }
	for i := 0; i < 2; i++ {
		cfg := DefaultConfig()
		cfg.Prefix, cfg.Chunks, cfg.Fsync = prefix, t.TempDir(), true
		cfg.Peer = "http://" + hls[1-i].Addr().String()
		s, err := New(cfg, kv)
		if err != nil {
			t.Fatal(err)
		}
		s.chunks.syncDir = slow // before it serves anything
		s.Serve(ols[i], hls[i])
		t.Cleanup(s.Close)
	}
	raw := randChunk(64 << 10)
	req, _ := http.NewRequest(http.MethodPut, "http://"+hls[0].Addr().String()+"/chunk/"+shaHex(raw), bytes.NewReader(dedupe.Encode(raw)))
	req.Header.Set("X-Sfs-Codec", "1")
	t0 := time.Now()
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("put: %v %v", err, resp)
	}
	resp.Body.Close()
	if d := time.Since(t0); d >= 700*time.Millisecond {
		t.Fatalf("PUT took %v: the peer copy waited for the local one", d)
	}
}
