package main

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

func TestHeavyGateCancelledContextCannotTakeFreeSlot(t *testing.T) {
	g := newHeavyGate(2, 1)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	for _, bg := range []bool{false, true} {
		if err := g.acquireContext(ctx, bg); !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	}
	use, bg, waiting := g.stats()
	if use != 0 || bg != 0 || waiting != 0 {
		t.Fatalf("cancelled free admission leaked: %d %d %d", use, bg, waiting)
	}
}
func TestHeavyGateContextCancellationHandoffRaceNoLeak(t *testing.T) {
	for _, background := range []bool{false, true} {
		for i := 0; i < 200; i++ {
			g := newHeavyGate(2, 1)
			g.acquire(false)
			g.acquire(false)
			ctx, cancel := context.WithCancel(context.Background())
			done := make(chan error, 1)
			go func() {
				err := g.acquireContext(ctx, background)
				if err == nil {
					g.release(background)
				}
				done <- err
			}()
			end := time.Now().Add(time.Second)
			for {
				g.mu.Lock()
				n := len(g.fgQ) + len(g.bgQ)
				g.mu.Unlock()
				if n == 1 {
					break
				}
				if time.Now().After(end) {
					t.Fatal("not queued")
				}
				time.Sleep(time.Microsecond)
			}
			var wg sync.WaitGroup
			wg.Add(2)
			go func() { defer wg.Done(); cancel() }()
			go func() { defer wg.Done(); g.release(false) }()
			wg.Wait()
			select {
			case err := <-done:
				if err != nil && !errors.Is(err, context.Canceled) {
					t.Fatal(err)
				}
			case <-time.After(time.Second):
				t.Fatal("handoff stranded")
			}
			g.release(false)
			g.mu.Lock()
			use, bg, q := g.inUse, g.bgInUse, len(g.fgQ)+len(g.bgQ)
			g.mu.Unlock()
			if use != 0 || bg != 0 || q != 0 {
				t.Fatalf("iteration%d background%t occupancy=%d/%d queue%d", i, background, use, bg, q)
			}
		}
	}
}
func TestHeavyGateCancelledForegroundUnblocksBackground(t *testing.T) {
	g := newHeavyGate(2, 1)
	g.acquire(true)
	ctx, cancel := context.WithCancel(context.Background())
	// A prior foreground reservation keeps background queued. Cancellation must
	// not consume or return anyone else's slot, and surviving FIFO order stays.
	g.acquire(false)
	fgDone := make(chan error, 1)
	go func() { fgDone <- g.acquireContext(ctx, false) }()
	end := time.Now().Add(time.Second)
	for {
		_, _, n := g.stats()
		if n == 1 {
			break
		}
		if time.Now().After(end) {
			t.Fatal("not queued")
		}
		time.Sleep(time.Microsecond)
	}
	bgDone := make(chan error, 1)
	go func() { bgDone <- g.acquireContext(context.Background(), true) }()
	cancel()
	if err := <-fgDone; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	g.release(true)
	select {
	case err := <-bgDone:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("background stranded")
	}
	g.release(true)
	g.release(false)
	if use, bg, fg := g.stats(); use != 0 || bg != 0 || fg != 0 {
		t.Fatal(use, bg, fg)
	}
}
