package client2

// Data-free copies from the shared class into the local class (exp
// "dflink"). bun links every file of its cache (shared) into node_modules
// (local class); before this the link failed EXDEV and bun copied each file
// through ~12 FUSE requests.
//
// link(shared file, name in a local tree) makes the local name a COPY of the
// file, not a second name of it: no op is sent to metad, and both sides
// change independently from then on. When the shared file's bytes sit in an
// on-disk cache file, the local name becomes a hard link of that cache file
// (no bytes copied); a small in-memory cache entry is written to the new
// backing file once. A whole-file copy_file_range from a shared file into an
// empty local file does the same (the destination's backing inode is
// swapped for the cache file, dflink_linux.go).
//
// Copy on write, both ways, always by moving the SHARED side away: before
// the shared side changes its cache file (a local write, truncate, a newer
// remote version, a fetch), and before a local open for writing, a
// truncate or a local hardlink of that inode, the shared cache entry is
// copied to a fresh cache file and drops its name (fileData.unshare). The
// local inode is never replaced, so local handles stay valid.
//
// What stat shows: the local name has its own inode number (the backing
// file's, never the shared inode's), st_nlink 1 (the cache file's name is
// not counted), the source's mode, owner, size and mtime at link time, and
// ctime = the link time. The shared source is unchanged: same inode, same
// st_nlink, same ctime (a POSIX link would add a link to it).

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
)

// cowLinks: backing inode number of a local file -> the shared cache entry
// whose cache file is the same inode.
type cowLinks struct {
	mu sync.Mutex
	m  map[uint64]*fileData
	n  atomic.Int64
}

func (c *Client) cowAdd(ino uint64, fd *fileData) {
	c.cow.mu.Lock()
	if c.cow.m == nil {
		c.cow.m = map[uint64]*fileData{}
	}
	c.cow.m[ino] = fd
	c.cow.n.Store(int64(len(c.cow.m)))
	c.cow.mu.Unlock()
}

func (c *Client) cowGet(ino uint64) *fileData {
	if c.cow.n.Load() == 0 {
		return nil
	}
	c.cow.mu.Lock()
	fd := c.cow.m[ino]
	c.cow.mu.Unlock()
	return fd
}

func (c *Client) cowDel(ino uint64, fd *fileData) {
	c.cow.mu.Lock()
	if c.cow.m[ino] == fd {
		delete(c.cow.m, ino)
		c.cow.n.Store(int64(len(c.cow.m)))
	}
	c.cow.mu.Unlock()
}

// cowNlink: a local file that shares its inode with a cache file does not
// count the cache file's name.
func (c *Client) cowNlink(a *fuse.Attr) {
	if a.Nlink > 1 && c.cowGet(a.Ino&^localInoBit) != nil {
		a.Nlink--
	}
}

// cowBreak: the local side is about to change backing inode ino; if a shared
// cache entry is the same inode, it moves to a copy first.
func (c *Client) cowBreak(ino uint64) syscall.Errno {
	fd := c.cowGet(ino)
	if fd == nil {
		return 0
	}
	fd.mu.Lock()
	defer fd.mu.Unlock()
	if !fd.linked || fd.linkIno != ino {
		return 0
	}
	if err := fd.unshare(); err != nil {
		c.logf("dflink: ino=%d: copy before a local change: %v", fd.ino, err)
		return syscall.EIO
	}
	c.stats.dflinkBreaks.Add(1)
	return 0
}

// cowBreakPath is cowBreak for the inode at backing path p (if any).
func (c *Client) cowBreakPath(p string) syscall.Errno {
	if c.cow.n.Load() == 0 {
		return 0
	}
	var st syscall.Stat_t
	if syscall.Lstat(p, &st) != nil || st.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return 0
	}
	return c.cowBreak(st.Ino)
}

func (c *Client) newCachePath(ino uint64) string {
	return filepath.Join(c.dataDir, strconv.FormatUint(ino, 10)+"-"+strconv.FormatUint(fileSeq.Add(1), 10))
}

// unshare (fd.mu held): the cache file is also a local file: copy it to a
// fresh cache file and drop the old name, so the shared side may change it.
func (fd *fileData) unshare() error {
	if !fd.linked {
		return nil
	}
	var st syscall.Stat_t
	if err := syscall.Stat(fd.path, &st); err != nil || st.Ino != fd.linkIno || st.Nlink <= 1 {
		// the local name is gone: the file is the cache's alone again
		fd.linked = false
		fd.c.cowDel(fd.linkIno, fd)
		return nil
	}
	src, err := os.Open(fd.path)
	if err != nil {
		return err
	}
	defer src.Close()
	np := fd.c.newCachePath(fd.ino)
	dst, err := os.OpenFile(np, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(dst, src); err != nil { // copy_file_range on Linux
		dst.Close()
		os.Remove(np)
		return err
	}
	if fd.f != nil {
		fd.f.Close()
	}
	os.Remove(fd.path) // only the cache's name: the local name keeps the inode
	fd.f, fd.path, fd.onDisk = dst, np, true
	fd.linked = false
	fd.c.cowDel(fd.linkIno, fd)
	fd.c.stats.dflinkCopies.Add(1)
	return nil
}

// linkGone (fd.mu held): the local name made from the cache file is gone
// (nlink back to 1): the cache file may be linked again.
func (fd *fileData) linkGone() {
	if !fd.linked {
		return
	}
	var st syscall.Stat_t
	if err := syscall.Stat(fd.path, &st); err != nil || st.Ino != fd.linkIno || st.Nlink <= 1 {
		fd.linked = false
		fd.c.cowDel(fd.linkIno, fd)
	}
}

// dfLink creates dst (a new backing path in a local tree) as a copy of the
// shared file tn: a hard link of its cache file when that is possible,
// else its bytes written once. No op goes to metad unless the file's
// bytes are not all cached yet (they are fetched first). It returns a file
// open on dst when it has one (the new file it wrote; closed by the caller).
func (c *Client) dfLink(ctx context.Context, tn *node, dst string) (*os.File, syscall.Errno) {
	f, errno := c.dfLink1(ctx, tn, dst)
	if errno != 0 && f != nil {
		f.Close()
		f = nil
	}
	return f, errno
}

func (c *Client) dfLink1(ctx context.Context, tn *node, dst string) (*os.File, syscall.Errno) {
	in, errno := c.getattr(tn.ino, false)
	if errno != 0 {
		return nil, stale(errno)
	}
	if in.Type != "f" {
		return nil, syscall.EXDEV // the tool falls back to its own copy
	}
	fd, err := c.file(tn.ino)
	if err != nil {
		return nil, syscall.EIO
	}
	fd, errno = c.liveFD(tn.ino, fd, func(fd *fileData) syscall.Errno { fd.observe(in); return 0 })
	if errno != 0 {
		return nil, errno
	}
	defer fd.mu.Unlock()
	if fd.lost {
		return nil, syscall.EIO
	}
	if fd.gone {
		return nil, syscall.ENOENT
	}
	if err := fd.ensureCurrent(); err != nil {
		return nil, syscall.EIO
	}
	var need []int
	for i := 0; i < nchunks(fd.size, cs); i++ {
		if fd.absent(i) {
			need = append(need, i)
		}
	}
	if err := fd.fetch(need); err != nil {
		return nil, syscall.EIO
	}
	size, mt := fd.size, in.Mtime
	if fd.isDirty() && fd.mtime > 0 {
		mt = fd.mtime
	}
	linked := false
	fd.linkGone()
	if _, mem := fd.f.(*memFile); !mem && fd.onDisk && !fd.linked && size > 0 {
		var st syscall.Stat_t
		if syscall.Stat(fd.path, &st) == nil && st.Nlink == 1 && st.Size == size {
			switch err := syscall.Link(fd.path, dst); err {
			case nil:
				linked = true
				fd.linked, fd.linkIno = true, st.Ino
				c.cowAdd(st.Ino, fd)
			case syscall.EEXIST:
				return nil, syscall.EEXIST
			}
		}
	}
	var nf *os.File
	if !linked {
		if nf, errno = fd.writeCopy(dst, size); errno != 0 {
			return nil, errno
		}
	}
	// a link shows the source's owner, mode and mtime (chown first: it
	// clears suid/sgid); by descriptor when there is one (no path walks)
	t := time.Unix(0, mt)
	mode := os.FileMode(in.Mode&0o777) | unixModeBits(in.Mode)
	chown := os.Getuid() == 0 && (in.Uid != 0 || in.Gid != 0)
	if af, ok := fd.f.(*os.File); linked && ok {
		nf = nil
		setFileAttrs(af, chown, in.Uid, in.Gid, mode, t)
	} else if nf != nil {
		setFileAttrs(nf, chown, in.Uid, in.Gid, mode, t)
	} else {
		if chown {
			os.Lchown(dst, int(in.Uid), int(in.Gid))
		}
		os.Chmod(dst, mode)
		os.Chtimes(dst, t, t)
	}
	if linked {
		c.stats.dflinks.Add(1)
	} else {
		c.stats.dflinkWrites.Add(1)
	}
	return nf, 0
}

func setFileAttrs(f *os.File, chown bool, uid, gid uint32, mode os.FileMode, t time.Time) {
	if chown {
		f.Chown(int(uid), int(gid))
	}
	f.Chmod(mode)
	futimens(f, t)
}

func unixModeBits(m uint32) os.FileMode {
	var fm os.FileMode
	if m&0o4000 != 0 {
		fm |= os.ModeSetuid
	}
	if m&0o2000 != 0 {
		fm |= os.ModeSetgid
	}
	if m&0o1000 != 0 {
		fm |= os.ModeSticky
	}
	return fm
}

// writeCopy writes the cached bytes [0, size) to a new file dst (fd.mu held,
// every chunk present).
// The file stays open for the caller.
func (fd *fileData) writeCopy(dst string, size int64) (*os.File, syscall.Errno) {
	f, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, fs.ToErrno(err)
	}
	if errno := fd.writeCopyTo(f, size); errno != 0 {
		f.Close()
		os.Remove(dst)
		return nil, errno
	}
	return f, 0
}

func (fd *fileData) writeCopyTo(f *os.File, size int64) syscall.Errno {
	if size == 0 {
		return 0
	}
	if m, ok := fd.f.(*memFile); ok && int64(len(m.buf)) >= size {
		if _, err := f.Write(m.buf[:size]); err != nil {
			return fs.ToErrno(err)
		}
		return 0
	}
	src := fd.fh()
	bp := cfrBufs.Get().(*[]byte)
	defer cfrBufs.Put(bp)
	for off := int64(0); off < size; {
		b := (*bp)[:min(int64(len(*bp)), size-off)]
		n, err := src.ReadAt(b, off)
		if n > 0 {
			if _, werr := f.WriteAt(b[:n], off); werr != nil {
				return fs.ToErrno(werr)
			}
			off += int64(n)
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return syscall.EIO
		}
	}
	return fs.ToErrno(f.Truncate(size))
}

// linkToLocal: link(shared file, name) where name is a new entry in the
// local tree n.
func (n *localNode) linkShared(ctx context.Context, tn *node, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	defer track("link_dflink").done()
	f, errno := n.c.dfLink(ctx, tn, filepath.Join(n.backingPath(), name))
	if errno != 0 {
		return nil, errno
	}
	var ch *fs.Inode
	if f != nil {
		ch, errno = adoptFd(&n.LoopbackNode, ctx, name, f, out)
		f.Close()
	} else {
		ch, errno = n.AdoptChild(ctx, name, out)
	}
	if errno != 0 {
		return nil, errno
	}
	n.c.cowNlink(&out.Attr)
	n.ttl(out)
	return ch, 0
}

// linkLocalName: link(shared file, name) where name is a local-class name
// in the shared dir n (a new local tree root).
func (n *node) linkLocalName(ctx context.Context, tn *node, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	defer track("link_dflink").done()
	defer n.c.localGen.Add(1) // (after) a new local entry in a shared dir: cached listings are stale
	n.c.mkLocalParent(n.ino)
	p := n.c.localPath(n.ino, name)
	f, errno := n.c.dfLink(ctx, tn, p)
	if errno != 0 {
		return nil, errno
	}
	if f != nil {
		f.Close()
	}
	var st syscall.Stat_t
	if err := syscall.Lstat(p, &st); err != nil {
		return nil, fs.ToErrno(err)
	}
	ch := n.localChild(ctx, name, &st, out)
	n.c.cowNlink(&out.Attr)
	return ch, 0
}
