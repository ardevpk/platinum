package client2

// Package stores are always wholly shared. A store (bun/npm/pnpm/yarn/Go
// module cache) is filled once and read by every mount; the local-class
// globs (dist, target, .cache, ...) must not apply inside it, or other mounts
// see cached packages without their dist/ files. Everywhere else the globs
// apply as before, and a dir inside a local-class tree stays local (the
// loopback serves it; this code never sees it).
//
// A store root is matched by the trailing components of its path (anywhere
// under the mount): the default locations below plus -stores entries
// ("w/bun-cache" or "bun-cache"). Each shared dir carries a match state
// (per pattern: how many components of it end at this dir), so a lookup
// classifies a name in O(patterns) without walking paths. A dir moved by
// rename keeps the state it was looked up with until it is looked up again.

import (
	"strings"
	"sync"
	"syscall"
)

const DefaultStores = ".bun/install/cache,.npm,.local/share/pnpm/store,.pnpm-store,.yarn/berry/cache,go/pkg/mod"

const storeIn = uint64(1) << 63 // the dir is inside (or is) a store

type storeSet struct {
	pats [][]string // at most 15 patterns of at most 15 components
	st   sync.Map   // shared dir ino -> match state
}

func newStoreSet(spec string) *storeSet {
	s := &storeSet{}
	for _, p := range strings.Split(spec, ",") {
		var comps []string
		for _, c := range strings.Split(strings.TrimSpace(p), "/") {
			if c != "" && c != "." {
				comps = append(comps, c)
			}
		}
		if len(comps) > 0 && len(comps) < 16 && len(s.pats) < 15 {
			s.pats = append(s.pats, comps)
		}
	}
	return s
}

func (s *storeSet) state(dir uint64) uint64 {
	if v, ok := s.st.Load(dir); ok {
		return v.(uint64)
	}
	return 0
}

// child: the state of name inside a dir in state ps.
func (s *storeSet) child(ps uint64, name string) uint64 {
	if ps&storeIn != 0 {
		return storeIn
	}
	var out uint64
	for i, p := range s.pats {
		m := int(ps >> (4 * i) & 15)
		switch {
		case p[m] == name:
			m++
		case p[0] == name:
			m = 1
		default:
			m = 0
		}
		if m == len(p) {
			return storeIn
		}
		out |= uint64(m) << (4 * i)
	}
	return out
}

// noteDir records the state of shared dir ino, looked up as name in parent.
func (c *Client) noteDir(parent uint64, name string, ino uint64) {
	if c.stores == nil || len(c.stores.pats) == 0 {
		return
	}
	st := c.stores.child(c.stores.state(parent), name)
	if st == 0 {
		if _, ok := c.stores.st.Load(ino); !ok {
			return
		}
		c.stores.st.Delete(ino)
		return
	}
	c.stores.st.Store(ino, st)
}

// localClass: name in shared dir parent matches the local-class globs
// (a store never does).
func (c *Client) localClass(parent uint64, name string) bool {
	if !c.localMatch.match(name) {
		return false
	}
	return c.stores == nil || c.stores.state(parent)&storeIn == 0
}

// isLocalIn: name in shared dir parent is served from this mount's local
// dir. A local-class name is local only while the volume does not have it:
// an entry this mount already created locally stays local; otherwise an
// entry that exists in the volume (published by a mount with other globs,
// part of a fork's tree, ...) is shared, and only a name the volume lacks
// is created locally. One metad lookup per check of a local-class name
// this mount has no local entry for.
func (c *Client) isLocalIn(parent uint64, name string) bool {
	if !c.localClass(parent, name) {
		return false
	}
	if c.hasLocalEntry(parent, name) {
		return true
	}
	_, errno := c.lookup(parent, name)
	return errno == syscall.ENOENT // metad unreachable: shared (the op fails, nothing diverges)
}

// hasLocalEntry: this mount has a local entry parent/name.
func (c *Client) hasLocalEntry(parent uint64, name string) bool {
	if _, ok := c.localDirs.Load(parent); !ok {
		return false
	}
	var st syscall.Stat_t
	return syscall.Lstat(c.localPath(parent, name), &st) == nil
}
