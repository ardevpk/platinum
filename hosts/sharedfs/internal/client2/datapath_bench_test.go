package client2

import (
	"fmt"
	"math/rand"
	"net"
	"os"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Data-path benchmarks: two metads replicating chunks to each other
// (durability peer, chunk files fsynced) on one memory store, and a client
// through the host API, as a mount with -peer metads runs them.
//
//	go test -run XXX -bench DataPath -benchtime 200x ./internal/client2

func peerPair(tb testing.TB) (ops, htp string) {
	tb.Helper()
	kv := metad.NewMemKV()
	var ols, hls []net.Listener
	for i := 0; i < 2; i++ {
		ol, _ := net.Listen("tcp", "127.0.0.1:0")
		hl, _ := net.Listen("tcp", "127.0.0.1:0")
		ols, hls = append(ols, ol), append(hls, hl)
	}
	var o, h []string
	for i := 0; i < 2; i++ {
		cfg := metad.DefaultConfig()
		cfg.Prefix, cfg.Chunks, cfg.Fsync = "dp", tb.TempDir(), os.Getenv("SFS_BENCH_NOFSYNC") == ""
		cfg.Peer = "http://" + hls[1-i].Addr().String()
		cfg.Durability = "peer"
		s, err := metad.New(cfg, kv)
		if err != nil {
			tb.Fatal(err)
		}
		s.Serve(ols[i], hls[i])
		tb.Cleanup(s.Close)
		o, h = append(o, ols[i].Addr().String()), append(h, hls[i].Addr().String())
	}
	return strings.Join(o, ","), strings.Join(h, ",")
}

func peerClient(tb testing.TB, ops, htp, id string) *Client {
	tb.Helper()
	c, err := New(Config{Metad: ops, HTTP: htp, Vol: "dp", Cache: tb.TempDir(), ID: id, Mountpoint: "/x"})
	if err != nil {
		tb.Fatal(err)
	}
	if err := c.Start(); err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(c.Close)
	return c
}

func pct(d []time.Duration, p float64) time.Duration {
	if len(d) == 0 {
		return 0
	}
	s := append([]time.Duration(nil), d...)
	sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
	return s[min(len(s)-1, int(float64(len(s))*p))]
}

// BenchmarkDataPathRandWriteFsync: 4 KiB pwrite at a random offset of a
// 64 MiB file + fsync, one op per iteration (fio randwrite --fsync=1).
func BenchmarkDataPathRandWriteFsync(b *testing.B) {
	for _, leased := range []bool{false, true} {
		b.Run(fmt.Sprintf("leased=%v", leased), func(b *testing.B) {
			ops, htp := peerPair(b)
			c := peerClient(b, ops, htp, "h/rw")
			dir, e := c.Mkdir(wire2.RootIno, "d", 0o755)
			if e != 0 {
				b.Fatal(e)
			}
			f, _, e := c.Create(dir.Ino, "f", 0o644, false, false)
			if e != 0 {
				b.Fatal(e)
			}
			const size = 64 << 20
			blk := make([]byte, 1<<20)
			rand.Read(blk)
			for off := int64(0); off < size; off += int64(len(blk)) {
				if e := f.WriteAt(blk, off); e != 0 {
					b.Fatal(e)
				}
			}
			if e := f.Fsync(); e != 0 {
				b.Fatal(e)
			}
			if leased {
				if !c.waitLeaseForTest(dir.Ino, 5*time.Second) {
					b.Skip("no lease granted")
				}
			}
			buf := make([]byte, 4096)
			rng := rand.New(rand.NewSource(1))
			lat := make([]time.Duration, 0, b.N)
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				rng.Read(buf)
				off := rng.Int63n(size/4096) * 4096
				t0 := time.Now()
				if e := f.WriteAt(buf, off); e != 0 {
					b.Fatal(e)
				}
				if e := f.Fsync(); e != 0 {
					b.Fatal(e)
				}
				lat = append(lat, time.Since(t0))
			}
			b.StopTimer()
			b.ReportMetric(float64(pct(lat, 0.5).Microseconds())/1e3, "p50-ms")
			b.ReportMetric(float64(pct(lat, 0.99).Microseconds())/1e3, "p99-ms")
			f.Close()
		})
	}
}

// BenchmarkDataPathSeqWrite: 1 MiB writes of fresh bytes, one fsync at the
// end (fio write --bs=1m --end_fsync=1); SetBytes = the file.
func BenchmarkDataPathSeqWrite(b *testing.B) {
	ops, htp := peerPair(b)
	c := peerClient(b, ops, htp, "h/seq")
	const size = 256 << 20
	blk := make([]byte, 1<<20)
	b.SetBytes(size)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		f, _, e := c.Create(wire2.RootIno, fmt.Sprintf("big%d", i), 0o644, false, false)
		if e != 0 {
			b.Fatal(e)
		}
		for off := int64(0); off < size; off += int64(len(blk)) {
			rand.Read(blk[:64]) // fresh chunks (no dedupe), mostly incompressible
			for j := 64; j < len(blk); j += 4096 {
				copy(blk[j:j+64], blk[:64])
			}
			if e := f.WriteAt(blk, off); e != 0 {
				b.Fatal(e)
			}
		}
		if e := f.Fsync(); e != 0 {
			b.Fatal(e)
		}
		f.Close()
	}
}

// BenchmarkDataPathRead: a 256 MiB file read front to back in 128 KiB reads
// (the kernel's FUSE reads) by another client: cold (empty cache), then
// again from the client's cache.
func BenchmarkDataPathRead(b *testing.B) {
	ops, htp := peerPair(b)
	w := peerClient(b, ops, htp, "h/w")
	const size = 256 << 20
	f, _, e := w.Create(wire2.RootIno, "big", 0o644, false, false)
	if e != 0 {
		b.Fatal(e)
	}
	blk := make([]byte, 1<<20)
	for off := int64(0); off < size; off += int64(len(blk)) {
		rand.Read(blk)
		f.WriteAt(blk, off)
	}
	if e := f.Close(); e != 0 {
		b.Fatal(e)
	}
	for _, mode := range []string{"cold", "cached"} {
		b.Run(mode, func(b *testing.B) {
			b.SetBytes(size)
			buf := make([]byte, 128<<10)
			for i := 0; i < b.N; i++ {
				b.StopTimer()
				r := peerClient(b, ops, htp, fmt.Sprintf("h/r%s%d", mode, i))
				if mode == "cached" {
					rf, e := r.OpenName(wire2.RootIno, "big", false)
					if e != 0 {
						b.Fatal(e)
					}
					for off := int64(0); off < size; off += int64(len(buf)) {
						rf.ReadAt(buf, off)
					}
					rf.Close()
				}
				b.StartTimer()
				rf, e := r.OpenName(wire2.RootIno, "big", false)
				if e != 0 {
					b.Fatal(e)
				}
				for off := int64(0); off < size; off += int64(len(buf)) {
					if n, e := rf.ReadAt(buf, off); e != 0 || n != len(buf) {
						b.Fatalf("read at %d: %d %v", off, n, e)
					}
				}
				rf.Close()
			}
		})
	}
}

// waitLeaseForTest: ops on dir until this client holds a usable lease on it.
func (c *Client) waitLeaseForTest(dir uint64, d time.Duration) bool {
	end := time.Now().Add(d)
	for time.Now().Before(end) {
		if l := c.leaseFor(dir); l != nil && l.usableNow() {
			return true
		}
		c.noteOp(dir)
		time.Sleep(time.Millisecond)
	}
	return false
}
