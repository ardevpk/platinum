package client2

// Node/box class: names matching -local-globs (node_modules, .next, …)
// live in a plain local dir on this mount's cache disk and are served by
// go-fuse loopback nodes. They are never sent to metad: other mounts see
// nothing there (a second mount needs its own `bun install`).
//
// The class never hides shared content: a local-class name the volume
// already has is shared (isLocalIn). The default globs are tool install and
// cache dirs that repos do not track; generic names (dist, target, *.db,
// *.sqlite) are not in it, since repos track files under them and a
// checkout on one mount would otherwise keep them from every other mount.
//
// Backing layout: <cache>/local/<parent sfs ino>/<name>. Keyed by the parent's
// inode, so renaming any sfs ancestor needs no backing move.

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
)

const DefaultLocalGlobs = "node_modules,.next,.turbo,.cache"

const localInoBit = uint64(1) << 62 // keeps local root nodes out of the sfs inode space

func (c *Client) isLocalName(name string) bool { return c.localMatch.match(name) }

// globSet answers "does name match one of the local-class globs" without
// running filepath.Match per glob on the hot path: plain names are one map
// probe, "*<suffix>" globs a suffix compare; anything else falls back.
type globSet struct {
	exact    map[string]struct{}
	suffixes []string
	other    []string
}

func newGlobSet(globs []string) globSet {
	gs := globSet{exact: map[string]struct{}{}}
	for _, g := range globs {
		switch {
		case !strings.ContainsAny(g, `*?[\`):
			gs.exact[g] = struct{}{}
		case g[0] == '*' && len(g) > 1 && !strings.ContainsAny(g[1:], `*?[\/`):
			gs.suffixes = append(gs.suffixes, g[1:])
		default:
			gs.other = append(gs.other, g)
		}
	}
	return gs
}

func (gs *globSet) match(name string) bool {
	if _, ok := gs.exact[name]; ok {
		return true
	}
	for _, s := range gs.suffixes {
		if len(name) >= len(s) && name[len(name)-len(s):] == s {
			return true
		}
	}
	for _, g := range gs.other {
		if ok, _ := filepath.Match(g, name); ok {
			return true
		}
	}
	return false
}

func (c *Client) localParentDir(parent uint64) string {
	return filepath.Join(c.localDir, strconv.FormatUint(parent, 10))
}

func (c *Client) localPath(parent uint64, name string) string {
	return filepath.Join(c.localParentDir(parent), name)
}

// localNode is a loopback node inside one local tree. Renames may only stay
// inside the same tree (anything else is EXDEV: tools fall back to copy),
// since the loopback computes backing paths relative to its root; a hard
// link may join any two local trees (a file node with parents in several
// trees resolves its backing path through its last known parent).
type localNode struct {
	fs.LoopbackNode
	c *Client
}

func (c *Client) newLocalNode(r *fs.LoopbackRoot, _ *fs.Inode, _ string, _ *syscall.Stat_t) fs.InodeEmbedder {
	return &localNode{LoopbackNode: fs.LoopbackNode{RootData: r}, c: c}
}

func (n *localNode) Rename(ctx context.Context, name string, newParent fs.InodeEmbedder, newName string, flags uint32) syscall.Errno {
	np, ok := newParent.(*localNode)
	if !ok || np.RootData != n.RootData {
		return syscall.EXDEV
	}
	if errno := n.c.mayRename(ctx, n, name, np, newName, np == n); errno != 0 {
		return errno
	}
	return n.LoopbackNode.Rename(ctx, name, newParent, newName, flags)
}

func (n *localNode) Link(ctx context.Context, target fs.InodeEmbedder, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	if tn, ok := target.(*node); ok && n.c.exp("dflink") {
		if errno := n.c.may(ctx, n, mayWrite|mayExec); errno != 0 {
			return nil, errno
		}
		return n.linkShared(ctx, tn, name, out)
	}
	t, ok := target.(*localNode)
	if !ok { // a local name never links to a shared entry
		return nil, syscall.EXDEV
	}
	if errno := n.c.may(ctx, n, mayWrite|mayExec); errno != 0 {
		return nil, errno
	}
	// a real hardlink set never includes a cache file
	if errno := n.c.cowBreakPath(t.backingPath()); errno != 0 {
		return nil, errno
	}
	// the new name is the target's node (one kernel inode, one page cache),
	// also across local trees (all local trees live on one cache disk;
	// bun links from its cache's dist/ dirs, local class too, into
	// node_modules) and when the target's node id no longer matches its
	// backing inode number (a data-free copy_file_range swapped it)
	p := filepath.Join(n.backingPath(), name)
	if err := syscall.Link(t.backingPath(), p); err != nil {
		return nil, fs.ToErrno(err)
	}
	var st syscall.Stat_t
	if err := syscall.Lstat(p, &st); err != nil {
		return nil, fs.ToErrno(err)
	}
	out.Attr.FromStat(&st)
	out.Attr.Ino = t.StableAttr().Ino
	n.ttl(out)
	return t.EmbeddedInode(), 0
}

// localChild builds the loopback root node for one local entry.
func (n *node) localChild(ctx context.Context, name string, st *syscall.Stat_t, out *fuse.EntryOut) *fs.Inode {
	r := &fs.LoopbackRoot{Path: n.c.localPath(n.ino, name), Dev: uint64(st.Dev), NewNode: n.c.newLocalNode}
	ln := &localNode{LoopbackNode: fs.LoopbackNode{RootData: r}, c: n.c}
	r.RootNode = ln
	out.Attr.FromStat(st)
	out.Attr.Ino = st.Ino | localInoBit
	n.c.cowNlink(&out.Attr)
	if n.c.exp("localttl") { // only this mount ever has this name
		out.SetEntryTimeout(longTTL)
		out.SetAttrTimeout(longTTL)
	}
	n.traversal(out)
	return n.NewInode(ctx, ln, fs.StableAttr{Mode: uint32(st.Mode) & syscall.S_IFMT, Ino: st.Ino | localInoBit, Gen: 1})
}

func (n *node) localLookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	var st syscall.Stat_t
	if err := syscall.Lstat(n.c.localPath(n.ino, name), &st); err != nil {
		if err == syscall.ENOENT && n.c.exp("localttl") {
			out.SetEntryTimeout(longTTL)
		}
		return nil, fs.ToErrno(err)
	}
	return n.localChild(ctx, name, &st, out), 0
}

func (n *node) localCreate(ctx context.Context, name string, flags, mode uint32, out *fuse.EntryOut) (*fs.Inode, fs.FileHandle, uint32, syscall.Errno) {
	defer n.c.localGen.Add(1) // (after) a new local entry in a shared dir: cached listings are stale
	c := n.c
	c.mkLocalParent(n.ino)
	p := c.localPath(n.ino, name)
	fd, err := syscall.Open(p, int(flags&^syscall.O_APPEND)|syscall.O_CREAT, mode)
	if err != nil {
		return nil, nil, 0, fs.ToErrno(err)
	}
	chownCaller(ctx, p)
	var st syscall.Stat_t
	if err := syscall.Fstat(fd, &st); err != nil {
		syscall.Close(fd)
		return nil, nil, 0, fs.ToErrno(err)
	}
	return n.localChild(ctx, name, &st, out), fs.NewLoopbackFile(fd), c.localOpenFlags(), 0
}

func (n *node) localMkdir(ctx context.Context, name string, mode uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	defer n.c.localGen.Add(1) // (after) a new local entry in a shared dir: cached listings are stale
	c := n.c
	c.mkLocalParent(n.ino)
	p := c.localPath(n.ino, name)
	if err := os.Mkdir(p, os.FileMode(mode&0o7777)); err != nil {
		return nil, fs.ToErrno(err)
	}
	chownCaller(ctx, p)
	return n.localLookup(ctx, name, out)
}

func (n *node) localSymlink(ctx context.Context, target, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	defer n.c.localGen.Add(1) // (after) a new local entry in a shared dir: cached listings are stale
	n.c.mkLocalParent(n.ino)
	p := n.c.localPath(n.ino, name)
	if err := os.Symlink(target, p); err != nil {
		return nil, fs.ToErrno(err)
	}
	chownCaller(ctx, p)
	return n.localLookup(ctx, name, out)
}

func chownCaller(ctx context.Context, p string) {
	if os.Getuid() != 0 {
		return
	}
	if cl, ok := fuse.FromContext(ctx); ok {
		os.Lchown(p, int(cl.Uid), int(cl.Gid))
	}
}

// mkLocalParent creates the backing dir for shared dir parent's local
// entries and remembers that it exists (listings of the other dirs never
// look on disk).
func (c *Client) mkLocalParent(parent uint64) {
	if _, ok := c.localDirs.Load(parent); ok {
		return
	}
	os.MkdirAll(c.localParentDir(parent), 0o755)
	c.localDirs.Store(parent, struct{}{})
}

// scanLocalDirs: the backing dirs left by an earlier run of this mount.
func (c *Client) scanLocalDirs() {
	ents, _ := os.ReadDir(c.localDir)
	for _, e := range ents {
		if ino, err := strconv.ParseUint(e.Name(), 10, 64); err == nil && e.IsDir() {
			c.localDirs.Store(ino, struct{}{})
		}
	}
}

// localEntries lists the local entries of an sfs dir (merged into Readdir).
func (c *Client) localEntries(dir uint64) []fuse.DirEntry {
	if _, ok := c.localDirs.Load(dir); !ok {
		return nil
	}
	ents, err := os.ReadDir(c.localParentDir(dir))
	if err != nil {
		return nil
	}
	out := make([]fuse.DirEntry, 0, len(ents))
	for _, e := range ents {
		var st syscall.Stat_t
		if syscall.Lstat(filepath.Join(c.localParentDir(dir), e.Name()), &st) != nil {
			continue
		}
		out = append(out, fuse.DirEntry{Name: e.Name(), Ino: st.Ino | localInoBit, Mode: uint32(st.Mode) & syscall.S_IFMT})
	}
	return out
}

// hasLocal: the sfs dir still has local entries (rmdir must say ENOTEMPTY).
func (c *Client) hasLocal(dir uint64) bool {
	if _, ok := c.localDirs.Load(dir); !ok {
		return false
	}
	ents, err := os.ReadDir(c.localParentDir(dir))
	return err == nil && len(ents) > 0
}

func (c *Client) dropLocalDir(dir uint64) {
	if err := os.Remove(c.localParentDir(dir)); err == nil || os.IsNotExist(err) {
		c.localDirs.Delete(dir)
	}
}

func parseGlobs(s string) []string {
	var out []string
	for _, g := range strings.Split(s, ",") {
		if g = strings.TrimSpace(g); g != "" {
			out = append(out, g)
		}
	}
	return out
}
