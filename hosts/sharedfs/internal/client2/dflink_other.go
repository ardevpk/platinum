//go:build !linux

package client2

import (
	"context"
	"os"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
)

func (c *Client) cfrLink(src *handle, fhOut fs.FileHandle, dstPath string, ln uint64) (uint32, bool) {
	return 0, false
}

func adoptFd(n *fs.LoopbackNode, ctx context.Context, name string, f *os.File, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	return n.AdoptChild(ctx, name, out)
}

func futimens(f *os.File, t time.Time) { os.Chtimes(f.Name(), t, t) }
