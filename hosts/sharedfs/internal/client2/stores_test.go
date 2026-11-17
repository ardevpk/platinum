package client2

import "testing"

func TestStoreMatch(t *testing.T) {
	s := newStoreSet(DefaultStores + ",w/bun-cache")
	walk := func(path ...string) bool {
		var st uint64
		for _, c := range path {
			st = s.child(st, c)
		}
		return st&storeIn != 0
	}
	for _, tc := range []struct {
		in   bool
		path []string
	}{
		{true, []string{"root", ".bun", "install", "cache"}},
		{true, []string{"home", "u", ".bun", "install", "cache", "pkg@1", "dist"}},
		{false, []string{"home", ".bun", "install"}},
		{false, []string{".bun", "cache"}},
		{true, []string{"go", "pkg", "mod", "x"}},
		{true, []string{"a", "go", "go", "pkg", "mod"}},
		{true, []string{"w", "bun-cache", "x", "dist"}},
		{false, []string{"bun-cache"}},
		{true, []string{".npm", "_cacache"}},
		{false, []string{"proj", "dist"}},
	} {
		if got := walk(tc.path...); got != tc.in {
			t.Errorf("%v: in store %v, want %v", tc.path, got, tc.in)
		}
	}
}
