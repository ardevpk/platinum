//go:build linux

package client2

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// link() and whole-file copy_file_range from the shared class into the
// local class (exp dflink) through real FUSE mounts: the local name is an
// independent copy (own inode, one link), the shared source keeps its
// inode and link count, writes/truncates/unlinks on either side never show
// on the other, and another mount reads the shared source unchanged.
func TestFUSEFastDflink(t *testing.T) {
	ms := fuseMountsX(t, 2, "all")
	a, b := ms[0], ms[1]
	d := filepath.Join(a, "w")
	cache := filepath.Join(d, "cache")
	nm := filepath.Join(d, "node_modules")
	for _, p := range []string{d, cache, nm} {
		if err := os.Mkdir(p, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	pat := func(n int, seed byte) []byte {
		x := make([]byte, n)
		for i := range x {
			x[i] = byte(i*7+i>>10) ^ seed
		}
		return x
	}
	sizes := map[string]int{"small": 2000, "disk": 300 << 10, "big": 3<<20 + 5}
	for name, n := range sizes {
		if err := os.WriteFile(filepath.Join(cache, name), pat(n, 1), 0o640); err != nil {
			t.Fatal(err)
		}
	}
	old := time.Unix(1_600_000_000, 0)
	os.Chtimes(filepath.Join(cache, "disk"), old, old)
	stat := func(p string) syscall.Stat_t {
		t.Helper()
		var st syscall.Stat_t
		if err := syscall.Stat(p, &st); err != nil {
			t.Fatalf("stat %s: %v", p, err)
		}
		return st
	}
	read := func(p string) []byte {
		t.Helper()
		g, err := os.ReadFile(p)
		if err != nil {
			t.Fatalf("read %s: %v", p, err)
		}
		return g
	}
	writeAt := func(p string, off int64, s string) {
		t.Helper()
		f, err := os.OpenFile(p, os.O_WRONLY, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteAt([]byte(s), off); err != nil {
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
	}
	bsrc := func(name string) string { return filepath.Join(b, "w", "cache", name) }
	for name, n := range sizes {
		src, dst := filepath.Join(cache, name), filepath.Join(nm, name)
		if err := os.Link(src, dst); err != nil {
			t.Fatalf("%s: link shared -> local: %v", name, err)
		}
		ss, ds := stat(src), stat(dst)
		if ds.Ino == ss.Ino || ds.Nlink != 1 || ss.Nlink != 1 {
			t.Fatalf("%s: stat src ino=%d nlink=%d, dst ino=%d nlink=%d", name, ss.Ino, ss.Nlink, ds.Ino, ds.Nlink)
		}
		if ds.Mode != ss.Mode || ds.Size != int64(n) || ds.Uid != ss.Uid || ds.Mtim != ss.Mtim {
			t.Fatalf("%s: dst mode %o size %d uid %d mtime %v, src mode %o uid %d mtime %v", name, ds.Mode, ds.Size, ds.Uid, ds.Mtim, ss.Mode, ss.Uid, ss.Mtim)
		}
		if !bytes.Equal(read(dst), pat(n, 1)) {
			t.Fatalf("%s: local copy differs", name)
		}
	}
	// local write: the source is unchanged on both mounts
	writeAt(filepath.Join(nm, "disk"), 100, "LOCAL")
	if !bytes.Equal(read(filepath.Join(cache, "disk")), pat(sizes["disk"], 1)) {
		t.Fatal("local write showed in the shared source (same mount)")
	}
	eventually(t, 10*time.Second, func() string {
		if g, err := os.ReadFile(bsrc("disk")); err != nil || !bytes.Equal(g, pat(sizes["disk"], 1)) {
			return fmt.Sprintf("B: source changed (%v)", err)
		}
		return ""
	})
	if g := read(filepath.Join(nm, "disk")); string(g[100:105]) != "LOCAL" {
		t.Fatal("local copy lost its write")
	}
	// shared write: the local copy is unchanged
	writeAt(filepath.Join(cache, "big"), 1<<20+3, "SHARED")
	if !bytes.Equal(read(filepath.Join(nm, "big")), pat(sizes["big"], 1)) {
		t.Fatal("shared write showed in the local copy")
	}
	if g := read(filepath.Join(cache, "big")); string(g[1<<20+3:1<<20+9]) != "SHARED" {
		t.Fatal("shared source lost its write")
	}
	// truncate, each side
	os.Truncate(filepath.Join(nm, "small"), 10)
	if !bytes.Equal(read(filepath.Join(cache, "small")), pat(sizes["small"], 1)) {
		t.Fatal("local truncate showed in the source")
	}
	if st := stat(filepath.Join(nm, "small")); st.Size != 10 {
		t.Fatalf("local truncate: size %d", st.Size)
	}
	// unlink, each side
	os.Remove(filepath.Join(nm, "big"))
	if g := read(filepath.Join(cache, "big")); len(g) != sizes["big"] || string(g[1<<20+3:1<<20+9]) != "SHARED" {
		t.Fatal("source changed when the local copy went")
	}
	if err := os.Link(filepath.Join(cache, "disk"), filepath.Join(nm, "disk2")); err != nil {
		t.Fatal(err)
	}
	os.Remove(filepath.Join(cache, "disk"))
	if !bytes.Equal(read(filepath.Join(nm, "disk2")), pat(sizes["disk"], 1)) {
		t.Fatal("local copy changed when the source went")
	}
	if st := stat(filepath.Join(nm, "disk2")); st.Nlink != 1 {
		t.Fatalf("local nlink after the source went: %d", st.Nlink)
	}
	// a local-class name in a shared dir
	if err := os.Link(filepath.Join(cache, "small"), filepath.Join(d, ".turbo")); err != nil {
		t.Fatal(err)
	}
	writeAt(filepath.Join(d, ".turbo"), 0, "DB")
	if !bytes.Equal(read(filepath.Join(cache, "small")), pat(sizes["small"], 1)) {
		t.Fatal(".turbo write showed in the source")
	}
	if g := read(filepath.Join(d, ".turbo")); string(g[:2]) != "DB" || len(g) != sizes["small"] {
		t.Fatal(".turbo reads back wrong")
	}
	// a local-class file made by create, reopened (a tree root that is a file)
	if err := os.WriteFile(filepath.Join(d, ".cache"), []byte("yy"), 0o644); err != nil {
		t.Fatal(err)
	}
	if string(read(filepath.Join(d, ".cache"))) != "yy" {
		t.Fatal(".cache reopen")
	}
	if _, err := os.Stat(filepath.Join(b, "w", ".turbo")); !os.IsNotExist(err) {
		t.Fatalf("B sees the local-class name: %v", err)
	}

	// whole-file copy_file_range shared -> local (no bytes copied when the
	// source is a disk cache file)
	srcp := filepath.Join(cache, "cfr")
	data := pat(700<<10, 3)
	os.WriteFile(srcp, data, 0o644)
	in, _ := os.Open(srcp)
	out, err := os.OpenFile(filepath.Join(nm, "cfr"), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	var copied int
	for copied < len(data) {
		n, err := unix.CopyFileRange(int(in.Fd()), nil, int(out.Fd()), nil, len(data)-copied, 0)
		if err != nil {
			t.Fatal(err)
		}
		if n == 0 {
			break
		}
		copied += n
	}
	// the handle still works after its backing inode was swapped
	if _, err := out.WriteAt([]byte("TAIL"), int64(len(data)-4)); err != nil {
		t.Fatal(err)
	}
	if err := out.Chmod(0o640); err != nil {
		t.Fatal(err)
	}
	in.Close()
	if err := out.Close(); err != nil {
		t.Fatal(err)
	}
	want := append([]byte(nil), data...)
	copy(want[len(want)-4:], "TAIL")
	if copied != len(data) || !bytes.Equal(read(filepath.Join(nm, "cfr")), want) {
		t.Fatalf("cfr: copied %d, local copy differs", copied)
	}
	if st := stat(filepath.Join(nm, "cfr")); st.Mode&0o7777 != 0o640 || st.Nlink != 1 {
		t.Fatalf("cfr dst mode %o nlink %d", st.Mode&0o7777, st.Nlink)
	}
	if !bytes.Equal(read(srcp), data) {
		t.Fatal("cfr: write to the copy showed in the source")
	}
	eventually(t, 10*time.Second, func() string {
		if g, err := os.ReadFile(bsrc("cfr")); err != nil || !bytes.Equal(g, data) {
			return fmt.Sprintf("B: cfr source differs (%v)", err)
		}
		return ""
	})
	// a real hardlink inside the local tree stays one file
	if err := os.Link(filepath.Join(nm, "cfr"), filepath.Join(nm, "cfr-hl")); err != nil {
		t.Fatal(err)
	}
	writeAt(filepath.Join(nm, "cfr-hl"), 0, "HL")
	if g := read(filepath.Join(nm, "cfr")); string(g[:2]) != "HL" {
		t.Fatal("local hardlink: not the same file")
	}
	if st := stat(filepath.Join(nm, "cfr")); st.Nlink != 2 {
		t.Fatalf("local hardlink nlink %d", st.Nlink)
	}
	if !bytes.Equal(read(srcp), data) {
		t.Fatal("local hardlink write showed in the source")
	}

	// a hard link between two local trees is a real hard link: one file
	dist := filepath.Join(cache, "pkg", ".next")
	if err := os.MkdirAll(dist, 0o755); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(dist, "i.js"), []byte("v1"), 0o644)
	if err := os.Link(filepath.Join(dist, "i.js"), filepath.Join(nm, "i.js")); err != nil {
		t.Fatalf("cross-tree local link: %v", err)
	}
	s1, s2 := stat(filepath.Join(dist, "i.js")), stat(filepath.Join(nm, "i.js"))
	if s1.Ino != s2.Ino || s2.Nlink != 2 {
		t.Fatalf("cross-tree link: ino %d/%d nlink %d", s1.Ino, s2.Ino, s2.Nlink)
	}
	writeAt(filepath.Join(nm, "i.js"), 0, "v2")
	if string(read(filepath.Join(dist, "i.js"))) != "v2" {
		t.Fatal("cross-tree link: not one file")
	}
	os.RemoveAll(filepath.Join(cache, "pkg"))
	writeAt(filepath.Join(nm, "i.js"), 0, "v3")
	if string(read(filepath.Join(nm, "i.js"))) != "v3" || stat(filepath.Join(nm, "i.js")).Nlink != 1 {
		t.Fatal("cross-tree link: the remaining name broke after the other tree went")
	}
}

// A package store is wholly shared: a second mount sees a cached package
// complete, dist/ included; linking from it into node_modules is the
// data-free shared -> local copy for every file.
func TestFUSEFastStoreShared(t *testing.T) {
	ms := fuseMountsX(t, 2, "all")
	a, b := ms[0], ms[1]
	pkg := filepath.Join(a, "h", ".bun", "install", "cache", "lib@1.0.0")
	if err := os.MkdirAll(filepath.Join(pkg, "dist", "util"), 0o755); err != nil {
		t.Fatal(err)
	}
	files := map[string]string{"package.json": "{}", "dist/index.js": "export {}", "dist/util/o.js": "o"}
	for n, v := range files {
		if err := os.WriteFile(filepath.Join(pkg, n), []byte(v), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	bp := filepath.Join(b, "h", ".bun", "install", "cache", "lib@1.0.0")
	eventually(t, 10*time.Second, func() string {
		for n, v := range files {
			if g, err := os.ReadFile(filepath.Join(bp, n)); err != nil || string(g) != v {
				return fmt.Sprintf("B: %s: %q %v", n, g, err)
			}
		}
		return ""
	})
	// outside a store a local-class dir stays local
	os.MkdirAll(filepath.Join(a, "h", "proj", ".next"), 0o755)
	os.WriteFile(filepath.Join(a, "h", "proj", ".next", "out.js"), []byte("x"), 0o644)
	nm := filepath.Join(a, "h", "proj", "node_modules", "lib")
	if err := os.MkdirAll(filepath.Join(nm, "dist", "util"), 0o755); err != nil {
		t.Fatal(err)
	}
	for n := range files {
		if err := os.Link(filepath.Join(pkg, n), filepath.Join(nm, n)); err != nil {
			t.Fatalf("link %s: %v", n, err)
		}
		var s1, s2 syscall.Stat_t
		syscall.Stat(filepath.Join(pkg, n), &s1)
		syscall.Stat(filepath.Join(nm, n), &s2)
		if s1.Ino == s2.Ino || s1.Nlink != 1 || s2.Nlink != 1 {
			t.Fatalf("%s: not a shared -> local copy: ino %d/%d nlink %d/%d", n, s1.Ino, s2.Ino, s1.Nlink, s2.Nlink)
		}
	}
	if _, err := os.Stat(filepath.Join(b, "h", "proj", ".next", "out.js")); !os.IsNotExist(err) {
		t.Fatalf("B sees a local-class dir outside the store: %v", err)
	}
}
