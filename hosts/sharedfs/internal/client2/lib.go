package client2

// Lib*: the mount's ops without a kernel (history checker, tests). They run
// the same code paths as the FUSE handlers: createEntry & co (ops.go), the
// data cache and publish (data.go), fsync = flushFor.

import (
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func (c *Client) LibMkdir(parent uint64, name string) (uint64, syscall.Errno) {
	in, _, errno := c.createEntry(wire2.OMkdir, parent, name, 0o755, 0, 0, false, "", 0)
	if errno != 0 {
		return 0, errno
	}
	return in.Ino, 0
}

// LibCreateFile: open(O_CREAT|O_EXCL|O_WRONLY), write data, close.
func (c *Client) LibCreateFile(parent uint64, name string, data []byte) (uint64, syscall.Errno) {
	in, _, errno := c.createEntry(wire2.OCreate, parent, name, 0o644, 0, 0, true, "", 0)
	if errno != 0 {
		return 0, errno
	}
	return in.Ino, c.LibWriteFile(in.Ino, data, false)
}

// LibWriteFile: open(O_WRONLY[|O_TRUNC]), write data at 0, close (publish).
func (c *Client) LibWriteFile(ino uint64, data []byte, trunc bool) syscall.Errno {
	fd, _ := c.file(ino)
	fd, errno := c.liveFD(ino, fd, func(fd *fileData) syscall.Errno {
		in, errno := c.getattr(ino, c.cfg.CTO == "strict" || !c.fresh())
		if errno != 0 {
			return errno
		}
		fd.observe(in)
		return 0
	})
	if errno != 0 {
		return errno
	}
	err := fd.ensureCurrent()
	fd.opens++
	fd.writers++
	fd.mu.Unlock()
	defer func() {
		fd.mu.Lock()
		fd.opens--
		fd.writers--
		fd.mu.Unlock()
		fd.closeIdle()
	}()
	if err != nil {
		return syscall.EIO
	}
	if trunc {
		if err := fd.truncate(0); err != nil {
			return syscall.EIO
		}
	}
	if len(data) > 0 {
		if _, err := fd.write(data, 0); err != nil {
			return syscall.EIO
		}
	}
	return fd.publish()
}

func (c *Client) LibRename(p1 uint64, n1 string, p2 uint64, n2 string) syscall.Errno {
	return c.renameEntry(p1, n1, p2, n2, 0)
}

// PauseApplyForTest stalls this client's event applier for d (checker fault
// injection: a subscriber stream that lags; received frames queue up).
func (c *Client) PauseApplyForTest(d time.Duration) {
	c.testHold.Store(true)
	time.AfterFunc(d, func() { c.testHold.Store(false) })
}

// SlowApplyForTest makes this client's applier sleep per event for d
// (checker fault injection: a slow subscriber, its caches trickling behind).
func (c *Client) SlowApplyForTest(perEvent, d time.Duration) {
	c.testApplyDelay.Store(int64(perEvent))
	time.AfterFunc(d, func() { c.testApplyDelay.Store(0) })
}

// ResyncForTest makes this client drop its caches as on a stream resync
// (checker fault injection: listings are then rebuilt from lookups, partial).
func (c *Client) ResyncForTest() { c.pushResync(c.k.stamp.Load().(string)) }

// LibRmdir mirrors node.Rmdir.
func (c *Client) LibRmdir(parent uint64, name string) syscall.Errno {
	return c.rmdirEntry(parent, name)
}

func (c *Client) LibUnlink(parent uint64, name string) syscall.Errno {
	return c.unlinkEntry(parent, name, 0)
}

// LibFsync: fsync(fd) of a file or a dir: durable when it returns 0.
func (c *Client) LibFsync(ino uint64) syscall.Errno {
	if fd := c.fileIf(ino); fd != nil {
		if errno := fd.publish(); errno != 0 {
			return errno
		}
	}
	return c.flushFor(ino)
}

// LibLookup: the mount's view of parent/name (cache or metad).
func (c *Client) LibLookup(parent uint64, name string) (*wire2.Inode, syscall.Errno) {
	return c.lookup(parent, name)
}

// LibServerLookup asks metad directly (resolving an op of unknown outcome).
func (c *Client) LibServerLookup(parent uint64, name string) (*wire2.Inode, syscall.Errno) {
	r, errno := c.call(wire2.Req{Op: wire2.OLookup, Parent: parent, Name: name})
	if errno != 0 {
		return nil, errno
	}
	return r.Inode, 0
}

// Stats is the /stats map.
func (c *Client) LibStats() map[string]any { return c.Stats() }

// ReleaseAll flushes and releases every lease (graceful stop).
func (c *Client) ReleaseAll() { c.releaseAll("stop", time.Now().Add(4*c.cfg.ReqTimeout)) }

// LibCAS: one compare-and-swap of a small file's bytes (a conditional
// publish in shared mode: commits iff the file is still at version base).
// On ESTALE, cur is the current inode as metad answered it (with its bytes
// when small), or nil from a metad that does not send it.
func (c *Client) LibCAS(ino, base uint64, data []byte) (cur *wire2.Inode, errno syscall.Errno) {
	cur, _, errno = c.LibCASHint(ino, base, data)
	return cur, errno
}

// LibCASHint is LibCAS that also returns metad's retry hint for a loser
// (ms; 0 = none).
func (c *Client) LibCASHint(ino, base uint64, data []byte) (cur *wire2.Inode, retryMs int, errno syscall.Errno) {
	done, e := c.shared(c.parentOf(ino))
	if e != 0 {
		return nil, 0, e
	}
	r, errno := c.call(wire2.Req{Op: wire2.OPublish, Ino: ino, BaseVer: base, Size: int64(len(data)), Data: data, Mtime: time.Now().UnixNano()})
	done()
	if r != nil && r.Inode != nil {
		cur = r.Inode
	}
	if r != nil && errno == syscall.ESTALE {
		retryMs = r.RetryMs
	}
	if errno == 0 && !c.settle(r.Stamp) {
		c.putInode(r.Inode)
	}
	return cur, retryMs, errno
}

// LibGetattr: the inode as metad has it now (no cache).
func (c *Client) LibGetattr(ino uint64) (*wire2.Inode, syscall.Errno) {
	r, errno := c.call(wire2.Req{Op: wire2.OGetattr, Ino: ino})
	if errno != 0 {
		return nil, errno
	}
	return r.Inode, 0
}
