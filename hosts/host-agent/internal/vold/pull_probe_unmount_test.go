//go:build linux && volumekernel

package vold

import (
	"context"
	"errors"
	"os"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A guest writeback RPC owns a real directory descriptor just as doVolSync
// does. The hold must drain that owner before a pull can unmount its volume.
type pullProbeGuest struct {
	fakeGuest
	path    string
	entered chan error
	release chan struct{}
	done    chan struct{}
}

func (g *pullProbeGuest) Sync(ctx context.Context, _, _ string) error {
	defer close(g.done)
	f, err := os.Open(g.path)
	if err != nil {
		g.entered <- err
		return err
	}
	defer f.Close()
	g.entered <- nil
	select {
	case <-g.release:
	case <-ctx.Done():
		return ctx.Err()
	}
	return unix.Syncfs(int(f.Fd()))
}

func TestPullHoldDrainsGuestWritebackBeforeUnmount(t *testing.T) {
	root := t.TempDir()
	if err := unix.Mount("tmpfs", root, "tmpfs", 0, "size=1m"); err != nil {
		t.Fatalf("real-kernel proof requires its private privileged Linux container: %v", err)
	}
	g := &pullProbeGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}, path: root,
		entered: make(chan error, 1), release: make(chan struct{}), done: make(chan struct{})}
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(g.release) }) }
	t.Cleanup(func() {
		release()
		select {
		case <-g.done:
		case <-time.After(2 * time.Second):
			t.Error("writeback RPC did not release its real directory descriptor")
		}
		if err := unix.Unmount(root, 0); err != nil && !errors.Is(err, unix.EINVAL) {
			t.Errorf("private volume cleanup: %v", err)
		}
	})
	m := newTestMount(t, 4*BlockSize)
	m.d.cfg.Guest = g
	m.probeGuest()
	select {
	case err := <-g.entered:
		if err != nil {
			t.Fatalf("opening the real writeback descriptor: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("writeback did not reach its descriptor ownership barrier")
	}
	unmounted := make(chan error, 1)
	go func() {
		m.HoldFor("pull:kernel-proof", time.Second)
		unmounted <- unix.Unmount(root, 0)
	}()
	select {
	case err := <-unmounted:
		if err != nil {
			t.Fatalf("pull's hold returned while its own writeback still pinned the volume: %v", err)
		}
	case <-time.After(100 * time.Millisecond):
		release()
		select {
		case err := <-unmounted:
			if err != nil {
				t.Fatalf("unmount after writeback descriptor release: %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("pull's hold did not finish after writeback released its descriptor")
		}
	}
	m.HoldFor("pull:kernel-proof", 0)
}
