package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestMaybeHeartbeatThrottlesToInterval(t *testing.T) {
	var hits int32
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		atomic.AddInt32(&hits, 1)
	}))
	defer srv.Close()

	heartbeatURL = srv.URL
	heartbeatInterval = 60 * time.Second
	setLastHeartbeat(time.Time{})
	ctx := context.Background()

	// Three rapid calls inside one interval → exactly one ping.
	maybeHeartbeat(ctx)
	maybeHeartbeat(ctx)
	maybeHeartbeat(ctx)
	waitFor(t, &hits, 1)

	// Interval elapsed → one more ping.
	setLastHeartbeat(time.Now().Add(-2 * time.Minute))
	maybeHeartbeat(ctx)
	waitFor(t, &hits, 2)
}

func setLastHeartbeat(v time.Time) {
	heartbeatMu.Lock()
	lastHeartbeat = v
	heartbeatMu.Unlock()
}

func TestMaybeHeartbeatDisabledIsNoop(t *testing.T) {
	heartbeatURL = ""
	setLastHeartbeat(time.Time{})
	// Must not panic and must not attempt any request.
	maybeHeartbeat(context.Background())
}

// waitFor polls an atomic counter up to ~1s for the expected value (the ping is
// fired from a goroutine).
func waitFor(t *testing.T, counter *int32, want int32) {
	t.Helper()
	for i := 0; i < 50; i++ {
		if atomic.LoadInt32(counter) == want {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("expected counter=%d, got %d", want, atomic.LoadInt32(counter))
}
