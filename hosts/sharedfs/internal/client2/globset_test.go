package client2

import (
	"path/filepath"
	"testing"
)

func TestGlobSetMatchesFilepathMatch(t *testing.T) {
	globs := append(parseGlobs(DefaultLocalGlobs), "a?c", "[xy]z", "pre*")
	gs := newGlobSet(globs)
	for _, name := range []string{"node_modules", "node_modules2", "x.sqlite", ".sqlite", "sqlite", "a.db", "db", "abc", "ac",
		"xz", "yz", "zz", "prefix", "pre", "dist", ".cache", "cache", "x.sqlite-wal", "target", "t.sqlite-shm", "README.md"} {
		want := false
		for _, g := range globs {
			if ok, _ := filepath.Match(g, name); ok {
				want = true
			}
		}
		if got := gs.match(name); got != want {
			t.Errorf("%q: got %v want %v", name, got, want)
		}
	}
}
