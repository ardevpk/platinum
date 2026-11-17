package client2

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"syscall"
	"time"
	"unsafe"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	"golang.org/x/sys/unix"
)

// cfrLink: copy_file_range of a whole shared file (offsets 0, length at
// least its size) into an empty local-class file swaps the destination's
// backing inode for a hard link of the source's cache file: no bytes are
// copied. The destination keeps its name, mode and owner; its open handle
// is moved onto the new inode (dup3). ok=false: not applicable (small
// in-memory source, destination not empty, ...): the caller copies.
func (c *Client) cfrLink(src *handle, fhOut fs.FileHandle, dstPath string, ln uint64) (uint32, bool) {
	lf, ok := fhOut.(*fs.LoopbackFile)
	if !ok {
		return 0, false
	}
	fd := src.fd
	fd.mu.Lock()
	defer fd.mu.Unlock()
	fd.linkGone()
	if fd.lost || fd.gone || fd.linked || !fd.onDisk || fd.size == 0 || uint64(fd.size) > ln || fd.size >= 1<<32-1 {
		return 0, false
	}
	if _, mem := fd.f.(*memFile); mem { // small: its bytes are copied from memory
		return 0, false
	}
	if fd.ensureCurrent() != nil {
		return 0, false
	}
	var need []int
	for i := 0; i < nchunks(fd.size, cs); i++ {
		if fd.absent(i) {
			need = append(need, i)
		}
	}
	if fd.fetch(need) != nil {
		return 0, false
	}
	var cst syscall.Stat_t
	if syscall.Stat(fd.path, &cst) != nil || cst.Nlink != 1 || cst.Size != fd.size {
		return 0, false
	}
	var da fuse.AttrOut
	if lf.Getattr(context.Background(), &da) != 0 || da.Size != 0 || da.Nlink != 1 || da.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return 0, false
	}
	os.MkdirAll(c.localDir, 0o755)
	tmp := filepath.Join(c.localDir, ".dflink-"+strconv.FormatUint(fileSeq.Add(1), 10))
	if syscall.Link(fd.path, tmp) != nil {
		return 0, false
	}
	undo := func() { syscall.Unlink(tmp) }
	if os.Getuid() == 0 {
		syscall.Lchown(tmp, int(da.Uid), int(da.Gid))
	}
	syscall.Chmod(tmp, da.Mode&0o7777)
	if unix.Renameat2(unix.AT_FDCWD, tmp, unix.AT_FDCWD, dstPath, unix.RENAME_EXCHANGE) != nil {
		undo()
		return 0, false
	}
	// tmp must now name the destination's old inode (nothing renamed it meanwhile)
	var ost syscall.Stat_t
	if syscall.Lstat(tmp, &ost) != nil || ost.Ino != da.Ino {
		unix.Renameat2(unix.AT_FDCWD, tmp, unix.AT_FDCWD, dstPath, unix.RENAME_EXCHANGE)
		undo()
		return 0, false
	}
	nfd, err := syscall.Open(dstPath, syscall.O_RDWR|syscall.O_CLOEXEC, 0)
	var nst syscall.Stat_t
	if err == nil && (syscall.Fstat(nfd, &nst) != nil || nst.Ino != cst.Ino) {
		syscall.Close(nfd)
		err = syscall.ESTALE
	}
	if err == nil {
		if lf.SwapFd(nfd) != 0 {
			err = syscall.EIO
		}
		syscall.Close(nfd)
	}
	if err != nil { // put the empty destination back
		unix.Renameat2(unix.AT_FDCWD, tmp, unix.AT_FDCWD, dstPath, unix.RENAME_EXCHANGE)
		undo()
		return 0, false
	}
	undo() // the old, empty destination inode
	fd.linked, fd.linkIno = true, cst.Ino
	c.cowAdd(cst.Ino, fd)
	ino := cst.Ino
	lf.OnChange(func() syscall.Errno { return c.cowBreak(ino) }) // the handle stays open for writing
	c.stats.dflinks.Add(1)
	return uint32(fd.size), true
}

func adoptFd(n *fs.LoopbackNode, ctx context.Context, name string, f *os.File, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	return n.AdoptChildFd(ctx, name, int(f.Fd()), out)
}

// futimens sets f's atime and mtime to t (ns precision, by descriptor).
func futimens(f *os.File, t time.Time) {
	ts := [2]unix.Timespec{unix.NsecToTimespec(t.UnixNano()), unix.NsecToTimespec(t.UnixNano())}
	unix.Syscall6(unix.SYS_UTIMENSAT, f.Fd(), 0, uintptr(unsafe.Pointer(&ts[0])), 0, 0, 0)
}
