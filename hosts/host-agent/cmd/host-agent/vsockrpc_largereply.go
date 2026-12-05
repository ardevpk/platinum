package main

// Exec replies past 16 MiB through /v1/vsock-rpc, for an org the control plane
// allows one (apps/api/src/config.ts orgExecOutputMaxBytes). The CP names the
// call's cap in x-pt-max-reply-bytes; this agent holds the guest's frame to
// that or maxLargeReplyBytes, whichever is lower. A request without the header
// is held to defaultReplyBytes and answered exactly as before, refusal text
// included, so an org without the setting (and a CP that predates it) sees no
// change.
//
// The frame is buffered whole before it is written, as every reply here is: a
// guest that dies mid-reply is then a 502, never a 200 cut short. Large frames
// are admitted by one byte budget per process (largeReplyBudget):
//
//   - before the guest is dialled, a call whose cap does not fit in what is
//     left (held plus waiting) is refused with 503 "... not run";
//   - once the frame's length is read, its exact size is admitted, waiting for
//     room until the request ends; past it, 503 "... the command ran".
//
// Nothing is reserved before the command runs, so small commands of the same
// org never wait on each other.

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// defaultReplyBytes keeps exec's 16 MiB output promise (docs/exec.md) for
	// every call that names no cap.
	defaultReplyBytes = 16 * 1024 * 1024
	// maxLargeReplyBytes is the most any call gets, whatever it asks for. The
	// CP's EXEC_REPLY_CEILING_BYTES and the guest's execOutputCeilingBytes hold
	// the same number.
	maxLargeReplyBytes = 256 * 1024 * 1024
	// replyCapHeader names one call's cap, in bytes (CP: invmAgent.ts rpcJSONViaProxy).
	replyCapHeader = "X-Pt-Max-Reply-Bytes"
)

// replyBudget bounds the bytes of large frames this process holds at once.
type replyBudget struct {
	mu      sync.Mutex
	limit   int64
	held    int64
	waiting int64
	changed chan struct{} // closed and replaced on every release
}

func newReplyBudget(limit int64) *replyBudget {
	return &replyBudget{limit: limit, changed: make(chan struct{})}
}

// A large frame admitted to the budget must keep coming: a guest that sends
// less than largeFrameMinBytesPerS once largeFrameRateWindow has passed, or
// nothing for a whole window, is cut (502) and its budget released. Without
// it, a guest that declares 256 MiB and trickles it pins that much of the host's
// budget for the whole exec deadline (305 s). Variables so a test can shorten them.
var (
	largeFrameMinBytesPerS = int64(1 << 20)
	largeFrameRateWindow   = 30 * time.Second
)

// readAtRate fills buf from conn at no less than the minimum rate (above).
func readAtRate(conn net.Conn, buf []byte) error {
	start := time.Now()
	got := 0
	for got < len(buf) {
		_ = conn.SetReadDeadline(time.Now().Add(largeFrameRateWindow))
		k, err := conn.Read(buf[got:])
		got += k
		if got == len(buf) {
			return nil
		}
		if err != nil {
			return err
		}
		if el := time.Since(start); el >= largeFrameRateWindow && float64(got) < float64(largeFrameMinBytesPerS)*el.Seconds() {
			return fmt.Errorf("the guest sent %d of %d bytes in %s, below the minimum %d B/s", got, len(buf), el.Round(time.Millisecond), largeFrameMinBytesPerS)
		}
	}
	return nil
}

// largeReplyBudget: PT_VSOCK_RPC_LARGE_REPLY_BUDGET_BYTES, default 512 MiB.
// It counts frame bytes; the frame is the one buffer this process holds per
// reply (read whole, then written), so here that is close to its real cost.
var largeReplyBudget = newReplyBudget(envPositiveInt64("PT_VSOCK_RPC_LARGE_REPLY_BUDGET_BYTES", 512*1024*1024))

func envPositiveInt64(key string, dflt int64) int64 {
	v, err := strconv.ParseInt(strings.TrimSpace(os.Getenv(key)), 10, 64)
	if err != nil || v <= 0 {
		return dflt
	}
	return v
}

// fits reports whether a frame of n could be admitted now, counting frames held
// and waiting. It reserves nothing.
func (b *replyBudget) fits(n int64) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.held+b.waiting+n <= b.limit
}

func (b *replyBudget) usage() (held, waiting, limit int64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.held, b.waiting, b.limit
}

// acquire admits n bytes, waiting for room until ctx ends. The returned release
// is idempotent.
func (b *replyBudget) acquire(ctx context.Context, n int64) (func(), error) {
	b.mu.Lock()
	if n > b.limit {
		b.mu.Unlock()
		return nil, fmt.Errorf("%d bytes is more than the whole budget of %d", n, b.limit)
	}
	b.waiting += n
	for b.held+n > b.limit {
		ch := b.changed
		b.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
			b.mu.Lock()
			b.waiting -= n
			b.mu.Unlock()
			return nil, ctx.Err()
		}
		b.mu.Lock()
	}
	b.waiting -= n
	b.held += n
	b.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			b.mu.Lock()
			b.held -= n
			close(b.changed)
			b.changed = make(chan struct{})
			b.mu.Unlock()
		})
	}, nil
}

// requestedReplyCap is the cap a request asks its reply to be held to, and
// whether it named one. No header, or one that is not a number above
// defaultReplyBytes: defaultReplyBytes, unnamed (the legacy answer). Past
// maxLargeReplyBytes: maxLargeReplyBytes.
func requestedReplyCap(h http.Header) (int, bool) {
	v, err := strconv.ParseInt(strings.TrimSpace(h.Get(replyCapHeader)), 10, 64)
	if err != nil || v <= defaultReplyBytes {
		return defaultReplyBytes, false
	}
	if v > maxLargeReplyBytes {
		v = maxLargeReplyBytes
	}
	return int(v), true
}

// refuseLargeBeforeRun answers 503 and returns true when a call with this cap
// does not fit in the budget. Called before the guest is dialled.
func refuseLargeBeforeRun(w http.ResponseWriter, maxReply int, budget *replyBudget) bool {
	if maxReply <= defaultReplyBytes || budget.fits(int64(maxReply)) {
		return false
	}
	held, waiting, limit := budget.usage()
	http.Error(w, fmt.Sprintf("vsock-rpc: large reply budget full: %d of %d bytes held or waiting, this call may need %d; not run",
		held+waiting, limit, maxReply), http.StatusServiceUnavailable)
	return true
}

// relayFramedReply reads one framed reply from the guest and writes it whole.
// A frame over maxReply is refused with 502 "oversized framed reply N", plus
// " > <cap>" when the request named its cap. A frame over defaultReplyBytes is
// admitted by budget first.
func relayFramedReply(ctx context.Context, w http.ResponseWriter, conn net.Conn, sandboxID string, maxReply int, named bool, budget *replyBudget) {
	hdr := make([]byte, 4)
	if _, err := io.ReadFull(conn, hdr); err != nil {
		http.Error(w, fmt.Sprintf("vsock read header: %v", err), http.StatusBadGateway)
		return
	}
	n := binary.BigEndian.Uint32(hdr)
	if uint64(n) > uint64(maxReply) {
		if named {
			http.Error(w, fmt.Sprintf("oversized framed reply %d > %d", n, maxReply), http.StatusBadGateway)
		} else {
			http.Error(w, fmt.Sprintf("oversized framed reply %d", n), http.StatusBadGateway)
		}
		return
	}
	if n > defaultReplyBytes {
		release, err := budget.acquire(ctx, int64(n))
		if err != nil {
			held, waiting, limit := budget.usage()
			http.Error(w, fmt.Sprintf("vsock-rpc: large reply budget: %d bytes not admitted (%v; %d of %d held or waiting); the command ran",
				n, err, held+waiting, limit), http.StatusServiceUnavailable)
			return
		}
		defer release()
	}
	reply := make([]byte, 4+int(n))
	copy(reply, hdr)
	var err error
	if n > defaultReplyBytes {
		err = readAtRate(conn, reply[4:])
	} else {
		_, err = io.ReadFull(conn, reply[4:])
	}
	if err != nil {
		http.Error(w, fmt.Sprintf("vsock read body: %v", err), http.StatusBadGateway)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Pt-Sandbox", sandboxID)
	_, _ = w.Write(reply)
}
