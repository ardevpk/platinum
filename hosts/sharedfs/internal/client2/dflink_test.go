package client2

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// readFrom reads a shared file name in dir through c (close-to-open).
func readFrom(t *testing.T, c *Client, dir uint64, name string) []byte {
	t.Helper()
	in, errno := c.lookup(dir, name)
	if errno != 0 {
		t.Fatalf("lookup %s: %v", name, errno)
	}
	in, errno = c.getattr(in.Ino, true)
	if errno != 0 {
		t.Fatal(errno)
	}
	fd, _ := c.file(in.Ino)
	fd.observe(in)
	fd.mu.Lock()
	fd.ensureCurrent()
	sz := fd.size
	fd.mu.Unlock()
	buf := make([]byte, sz)
	for off := int64(0); off < sz; {
		n, err := fd.read(buf[off:min64(off+128<<10, sz)], off)
		if err != nil {
			t.Fatal(err)
		}
		if n == 0 {
			break
		}
		off += int64(n)
	}
	return buf
}

func localNlink(t *testing.T, c *Client, p string) (uint32, uint64) {
	t.Helper()
	var st syscall.Stat_t
	if err := syscall.Lstat(p, &st); err != nil {
		t.Fatal(err)
	}
	a := fuse.Attr{Ino: st.Ino, Nlink: uint32(st.Nlink)}
	c.cowNlink(&a)
	return a.Nlink, st.Ino
}

// The local name is an independent copy of the shared file: a change on
// either side (write, truncate, unlink) never shows on the other, another
// client sees the shared file unchanged, and stat on the local name shows
// its own inode with one link.
func TestDflinkCopySemantics(t *testing.T) {
	t.Setenv("SFS_EXP", "dflink,memfile")
	for _, tc := range []struct {
		name   string
		size   int
		linked bool // a hard link of the cache file (else: the bytes written once)
	}{{"empty", 0, false}, {"small-inmemory", 3000, false}, {"disk", 300 << 10, true}, {"chunks", 2<<20 + 77, true}} {
		t.Run(tc.name, func(t *testing.T) {
			a, b, _ := realPair(t, nil)
			ctx := context.Background()
			data := rnd(tc.size)
			mk := func(name string) (uint64, string) {
				ino := create(t, a, name)
				if tc.size > 0 {
					writeAll(t, a, ino, 0, data)
				}
				dst := filepath.Join(a.localDir, "1", "node_modules", name)
				os.MkdirAll(filepath.Dir(dst), 0o755)
				l0 := a.stats.dflinks.Load()
				if f, errno := a.dfLink(ctx, &node{c: a, ino: ino}, dst); errno != 0 {
					t.Fatalf("dfLink: %v", errno)
				} else if f != nil {
					f.Close()
				}
				if got := a.stats.dflinks.Load() - l0; (got == 1) != tc.linked {
					t.Fatalf("hard-linked=%d, want linked=%v", got, tc.linked)
				}
				if got, _ := os.ReadFile(dst); !bytes.Equal(got, data) {
					t.Fatal("local copy differs")
				}
				var st syscall.Stat_t
				syscall.Stat(dst, &st)
				if st.Mode&0o7777 != 0o644 || st.Size != int64(tc.size) {
					t.Fatalf("local mode %o size %d", st.Mode&0o7777, st.Size)
				}
				if nl, ino2 := localNlink(t, a, dst); nl != 1 || ino2 == ino {
					t.Fatalf("local nlink %d ino %d (shared ino %d)", nl, ino2, ino)
				}
				return ino, dst
			}
			other := []byte("written on one side only")

			// 1. the shared side writes: the local copy keeps the old bytes
			s1, l1 := mk("s1")
			writeAll(t, a, s1, 7, other)
			want := append([]byte(nil), data...)
			if len(want) < 7+len(other) {
				want = append(want, make([]byte, 7+len(other)-len(want))...)
			}
			copy(want[7:], other)
			if got, _ := os.ReadFile(l1); !bytes.Equal(got, data) {
				t.Fatal("shared write showed in the local copy")
			}
			if !bytes.Equal(readFrom(t, a, 1, "s1"), want) || !bytes.Equal(readAll(t, b, "s1"), want) {
				t.Fatal("shared side lost its own write")
			}
			if nl, _ := localNlink(t, a, l1); nl != 1 {
				t.Fatalf("nlink after the shared side moved away: %d", nl)
			}

			// 2. the local side writes (the FUSE open for writing breaks first)
			s2, l2 := mk("s2")
			if errno := a.cowBreakPath(l2); errno != 0 {
				t.Fatal(errno)
			}
			f, err := os.OpenFile(l2, os.O_WRONLY, 0)
			if err != nil {
				t.Fatal(err)
			}
			f.WriteAt(other, 7)
			f.Close()
			if !bytes.Equal(readFrom(t, a, 1, "s2"), data) || !bytes.Equal(readAll(t, b, "s2"), data) {
				t.Fatal("local write showed in the shared file")
			}
			if got, _ := os.ReadFile(l2); !bytes.Equal(got, want) {
				t.Fatal("local copy lost its write")
			}
			_ = s2

			// 3. truncate, each side
			s3, l3 := mk("s3")
			fd3, _ := a.file(s3)
			fd3.truncate(5)
			if errno := fd3.publish(); errno != 0 {
				t.Fatal(errno)
			}
			if got, _ := os.ReadFile(l3); !bytes.Equal(got, data) {
				t.Fatal("shared truncate showed in the local copy")
			}
			_, l4 := mk("s4")
			a.cowBreakPath(l4)
			os.Truncate(l4, 3)
			if !bytes.Equal(readAll(t, b, "s4"), data) || !bytes.Equal(readFrom(t, a, 1, "s4"), data) {
				t.Fatal("local truncate showed in the shared file")
			}

			// 4. unlink, each side
			s5, l5 := mk("s5")
			c0 := a.stats.dflinkCopies.Load()
			os.Remove(l5)
			writeAll(t, a, s5, 0, other) // nothing left to protect: no copy
			if a.stats.dflinkCopies.Load() != c0 {
				t.Fatal("copied a cache file whose local name was gone")
			}
			s6, l6 := mk("s6")
			if _, errno := a.call(wire2.Req{Op: wire2.OUnlink, Parent: 1, Name: "s6"}); errno != 0 {
				t.Fatal(errno)
			}
			a.dropFile(s6)
			if got, _ := os.ReadFile(l6); !bytes.Equal(got, data) {
				t.Fatal("local copy changed when the shared file went")
			}
			if nl, _ := localNlink(t, a, l6); nl != 1 {
				t.Fatalf("nlink after the shared file went: %d", nl)
			}
		})
	}
}

// A copy made from a file created under a lease survives a crash of the
// client: the local file is intact after restart, and the journal replay
// commits the shared file with its own bytes (another client reads them).
// (Inline-sized, so its bytes are in the journal; the cache file is on
// disk without memfile, so the local name is a hard link of it.)
func TestDflinkCrashReplay(t *testing.T) {
	t.Setenv("SFS_EXP", "dflink")
	e := newHenv(t, 1500*time.Millisecond)
	cache := t.TempDir()
	a := e.client("a", cache, true, 2*time.Second)
	b := e.client("b", "", false, 3*time.Second)
	d := leasedDir(t, a, "cache")
	e.cut() // nothing more reaches metad: then the process dies
	data := string(rnd(6000))
	ino, errno := lcreate(t, a, d, "pkg.js", data)
	if errno != 0 {
		t.Fatal(errno)
	}
	dst := filepath.Join(a.localDir, "9", "node_modules", "pkg.js")
	os.MkdirAll(filepath.Dir(dst), 0o755)
	if f, errno := a.dfLink(context.Background(), &node{c: a, ino: ino}, dst); errno != 0 {
		t.Fatal(errno)
	} else if f != nil {
		f.Close()
	}
	if a.stats.dflinks.Load() != 1 {
		t.Fatal("not a hard link of the cache file")
	}
	a.cowBreakPath(dst)
	os.WriteFile(dst, []byte("local edit"), 0o644)
	a.Close()
	e.heal()
	a2 := e.client("a", cache, false, 2*time.Second)
	if got, _ := os.ReadFile(dst); string(got) != "local edit" {
		t.Fatalf("local file after restart: %q", got[:min(len(got), 20)])
	}
	if len(a2.Losses()) != 0 {
		t.Fatalf("losses: %v", a2.Losses())
	}
	if got := readFrom(t, b, d, "pkg.js"); string(got) != data {
		t.Fatalf("replayed shared file: %d bytes, want %d", len(got), len(data))
	}
}
