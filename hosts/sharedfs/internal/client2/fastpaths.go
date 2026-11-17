package client2

// Kernel-side caching and round trips the kernel can skip (fastfuse).
//
// Local class (exp "localttl", "noflush"): node_modules & co are private to
// this mount and only ever changed through this mount's kernel, which keeps
// its own caches coherent with its own changes. So their entries, attrs,
// negative entries, listings and page cache may live as long as the kernel
// likes (24 h), and a close has nothing to flush.
//
// Leased subtree (exp "leasettl"): while this mount holds the lease nobody
// else changes the subtree (a recall flushes first, and every later remote
// change is pushed as an invalidation), so entries, attrs and negative
// entries of loaded dirs live 24 h in the kernel. The cache ends exactly
// when the lease does: release and loss invalidate every loaded dir's
// entries and listing, its children's attrs, and every negative entry this
// mount handed out under the lease (remembered per lease, up to negMax;
// past that, negatives get leasedNegShort).
//
// Close without FLUSH (exp "noflush"): read-only opens of shared files and
// every open of a local-class file have nothing to flush.

import (
	"context"
	"path/filepath"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
)

const (
	longTTL        = 24 * time.Hour
	leasedNegShort = 5 * time.Second
	negMax         = 1 << 16
)

// leasedTTL: kernel entry/attr timeout inside a loaded leased dir.
func (c *Client) leasedTTL() time.Duration {
	if c.exp("leasettl") {
		return longTTL
	}
	return leasedTimeout
}

// leasedEntry marks a reply for a child of parent as cacheable for the
// lease's life when parent is loaded under our lease.
func (c *Client) leasedEntry(parent uint64, out *fuse.EntryOut) {
	if !c.isLoaded(parent) {
		return
	}
	t := c.leasedTTL()
	out.SetEntryTimeout(t)
	out.SetAttrTimeout(t)
}

type negKey struct {
	parent uint64
	name   string
}

// leasedNeg sets the timeout of a negative entry for name in a loaded
// leased dir, remembering it so the lease's end can drop it by name.
func (c *Client) leasedNeg(parent uint64, name string, out *fuse.EntryOut) {
	l := c.leaseFor(parent)
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.readable() || !l.loaded[parent] {
		return
	}
	if !c.exp("leasettl") {
		out.SetEntryTimeout(leasedTimeout)
		return
	}
	k := negKey{parent, name}
	if _, ok := l.negs[k]; !ok && len(l.negs) >= negMax {
		out.SetEntryTimeout(leasedNegShort)
		return
	}
	if l.negs == nil {
		l.negs = map[negKey]struct{}{}
	}
	l.negs[k] = struct{}{}
	out.SetEntryTimeout(longTTL)
}

// invalidateLoaded ends the kernel's lease-long caching of l's subtree.
// Called once the lease no longer covers the subtree (release, loss).
func (c *Client) invalidateLoaded(l *lease, loaded map[uint64]bool) {
	if !c.exp("leasettl") {
		return
	}
	l.mu.Lock()
	negs := l.negs
	l.negs = nil
	l.mu.Unlock()
	var kids []uint64
	c.mu.Lock()
	for d := range loaded {
		if dc := c.dirs[d]; dc != nil {
			for _, e := range dc.ents {
				kids = append(kids, e.Ino)
			}
		}
	}
	c.mu.Unlock()
	for d := range loaded {
		c.notif.allEntries(d)
		c.notif.content(d)
	}
	for _, k := range kids {
		c.notif.attrs(k)
	}
	for k := range negs {
		c.notif.entry(k.parent, k.name, 0)
	}
}

// openFlags: FOPEN_* bits for a new handle on an sfs file. A read-only
// close has nothing to publish. (Write opens keep FLUSH: publishing at
// RELEASE instead ran up to max_background publishes concurrently with the
// tool's own requests on 2 vCPUs and measured slower: tar x 6.8 → 9.3 s.)
func (c *Client) openFlags(parent uint64, write bool) uint32 {
	if c.exp("noflush") && !write {
		return fuse.FOPEN_NOFLUSH
	}
	return 0
}

// ---- local class ----

func (n *localNode) ttl(out *fuse.EntryOut) {
	if n.c.exp("localttl") {
		out.SetEntryTimeout(longTTL)
		out.SetAttrTimeout(longTTL)
	}
	n.traversal(out)
}

func (n *localNode) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	if errno := n.c.may(ctx, n, mayExec); errno != 0 {
		return nil, errno
	}
	ch, errno := n.LoopbackNode.Lookup(ctx, name, out)
	if errno == 0 {
		n.c.cowNlink(&out.Attr)
		n.ttl(out)
	} else if errno == syscall.ENOENT && n.c.exp("localttl") {
		out.SetEntryTimeout(longTTL)
	}
	n.traversal(out)
	return ch, errno
}

func (n *localNode) Create(ctx context.Context, name string, flags uint32, mode uint32, out *fuse.EntryOut) (*fs.Inode, fs.FileHandle, uint32, syscall.Errno) {
	if n.c.exp("nodefperm") && credOf(ctx).uid != 0 {
		if ch, ok := n.childPattr(name); ok && flags&syscall.O_EXCL == 0 {
			if !permits(credOf(ctx), ch.mode, ch.uid, ch.gid, openMask(flags)) {
				return nil, nil, 0, syscall.EACCES
			}
		} else if errno := n.c.may(ctx, n, mayWrite|mayExec); errno != 0 {
			return nil, nil, 0, errno
		}
	}
	if flags&syscall.O_EXCL == 0 { // may open an existing file for writing
		if errno := n.c.cowBreakPath(filepath.Join(n.backingPath(), name)); errno != 0 {
			return nil, nil, 0, errno
		}
	}
	ch, fh, ff, errno := n.LoopbackNode.Create(ctx, name, flags, mode, out)
	if errno == 0 {
		n.ttl(out)
		ff |= n.c.localOpenFlags()
	}
	return ch, fh, ff, errno
}

func (n *localNode) Mkdir(ctx context.Context, name string, mode uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	if errno := n.c.may(ctx, n, mayWrite|mayExec); errno != 0 {
		return nil, errno
	}
	ch, errno := n.LoopbackNode.Mkdir(ctx, name, mode, out)
	if errno == 0 {
		n.ttl(out)
	}
	return ch, errno
}

func (n *localNode) Mknod(ctx context.Context, name string, mode, rdev uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	if errno := n.c.may(ctx, n, mayWrite|mayExec); errno != 0 {
		return nil, errno
	}
	ch, errno := n.LoopbackNode.Mknod(ctx, name, mode, rdev, out)
	if errno == 0 {
		n.ttl(out)
	}
	return ch, errno
}

func (n *localNode) Symlink(ctx context.Context, target, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	if errno := n.c.may(ctx, n, mayWrite|mayExec); errno != 0 {
		return nil, errno
	}
	ch, errno := n.LoopbackNode.Symlink(ctx, target, name, out)
	if errno == 0 {
		n.ttl(out)
	}
	return ch, errno
}

func (n *localNode) Open(ctx context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	if errno := n.c.may(ctx, n, openMask(flags)); errno != 0 {
		return nil, 0, errno
	}
	if acc := flags & syscall.O_ACCMODE; acc != syscall.O_RDONLY || flags&syscall.O_TRUNC != 0 {
		if errno := n.c.cowBreakPath(n.backingPath()); errno != 0 {
			return nil, 0, errno
		}
	}
	var fh fs.FileHandle
	var ff uint32
	var errno syscall.Errno
	if n.EmbeddedInode() == n.RootData.RootNode.EmbeddedInode() && !n.IsDir() {
		// a local-class FILE in a shared dir (x.sqlite) is its tree's root:
		// the loopback opens roots as dirs (ENOTDIR)
		fd, err := syscall.Open(n.RootData.Path, int(flags&^(syscall.O_APPEND|fuse.FMODE_EXEC))|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0)
		if err != nil {
			return nil, 0, fs.ToErrno(err)
		}
		fh = fs.NewLoopbackFile(fd)
	} else {
		fh, ff, errno = n.LoopbackNode.Open(ctx, flags)
	}
	if errno == 0 {
		ff |= n.c.localOpenFlags()
	}
	return fh, ff, errno
}

func (n *localNode) OpendirHandle(ctx context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	if errno := n.c.may(ctx, n, mayRead); errno != 0 {
		return nil, 0, errno
	}
	fh, ff, errno := n.LoopbackNode.OpendirHandle(ctx, flags)
	if errno == 0 && n.c.exp("localttl") {
		ff |= fuse.FOPEN_CACHE_DIR | fuse.FOPEN_KEEP_CACHE
	}
	return fh, ff, errno
}

func (n *localNode) Getattr(ctx context.Context, f fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	errno := n.LoopbackNode.Getattr(ctx, f, out)
	if errno == 0 {
		n.c.cowNlink(&out.Attr)
	}
	if errno == 0 && n.c.exp("localttl") {
		out.SetTimeout(longTTL)
	}
	return errno
}

func (n *localNode) Setattr(ctx context.Context, f fs.FileHandle, in *fuse.SetAttrIn, out *fuse.AttrOut) syscall.Errno {
	if n.c.exp("nodefperm") && credOf(ctx).uid != 0 {
		a, errno := n.pattr()
		if errno != 0 {
			return errno
		}
		if errno := setattrCheck(credOf(ctx), &fuse.Attr{Mode: a.mode, Owner: fuse.Owner{Uid: a.uid, Gid: a.gid}}, in); errno != 0 {
			return errno
		}
	}
	if _, ok := in.GetSize(); ok {
		if errno := n.c.cowBreakPath(n.backingPath()); errno != 0 {
			return errno
		}
	}
	errno := n.LoopbackNode.Setattr(ctx, f, in, out)
	if errno == 0 {
		n.c.cowNlink(&out.Attr)
	}
	if errno == 0 && n.c.exp("localttl") {
		out.SetTimeout(longTTL)
	}
	return errno
}

// localOpenFlags: a local-class file is only changed through this mount's
// kernel, so its page cache stays valid across opens, and a close has
// nothing to flush (the backing fd is closed at RELEASE).
func (c *Client) localOpenFlags() uint32 {
	var ff uint32
	if c.exp("localttl") {
		ff |= fuse.FOPEN_KEEP_CACHE
	}
	if c.exp("noflush") {
		ff |= fuse.FOPEN_NOFLUSH
	}
	return ff
}

var (
	_ fs.NodeLookuper       = (*localNode)(nil)
	_ fs.NodeCreater        = (*localNode)(nil)
	_ fs.NodeOpener         = (*localNode)(nil)
	_ fs.NodeOpendirHandler = (*localNode)(nil)
	_ fs.NodeGetattrer      = (*localNode)(nil)
	_ fs.NodeSetattrer      = (*localNode)(nil)
)

func (n *localNode) Unlink(ctx context.Context, name string) syscall.Errno {
	if errno := n.c.mayRemove(ctx, n, name); errno != 0 {
		return errno
	}
	return n.LoopbackNode.Unlink(ctx, name)
}

func (n *localNode) Rmdir(ctx context.Context, name string) syscall.Errno {
	if errno := n.c.mayRemove(ctx, n, name); errno != 0 {
		return errno
	}
	return n.LoopbackNode.Rmdir(ctx, name)
}

func (n *localNode) Getxattr(ctx context.Context, attr string, dest []byte) (uint32, syscall.Errno) {
	if errno := n.c.may(ctx, n, mayRead); errno != 0 {
		return 0, errno
	}
	return n.LoopbackNode.Getxattr(ctx, attr, dest)
}

func (n *localNode) Setxattr(ctx context.Context, attr string, data []byte, flags uint32) syscall.Errno {
	if errno := n.c.may(ctx, n, mayWrite); errno != 0 {
		return errno
	}
	return n.LoopbackNode.Setxattr(ctx, attr, data, flags)
}

func (n *localNode) Removexattr(ctx context.Context, attr string) syscall.Errno {
	if errno := n.c.may(ctx, n, mayWrite); errno != 0 {
		return errno
	}
	return n.LoopbackNode.Removexattr(ctx, attr)
}
