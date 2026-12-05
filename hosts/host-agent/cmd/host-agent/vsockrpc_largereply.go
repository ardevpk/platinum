package main

// Exec replies past 16 MiB through /v1/vsock-rpc, for an org the control plane
// allows one (apps/api/src/config.ts orgExecOutputMaxBytes). The CP names the
// call's cap in x-pt-max-reply-bytes; this agent holds the guest's frame to
// that or maxLargeReplyBytes, whichever is lower. A request without the header
// is held to defaultReplyBytes and answered exactly as before, refusal text
// included, so an org without the setting (and a CP that predates it) sees no
// change.
//
// A frame at or under 16 MiB is buffered whole before it is written, as every
// reply here always was. A larger one is never held: it is passed through as
// it arrives, one chunk (largeFrameChunk) at a time, its 200 sent with the
// frame's Content-Length once its length is read, so a cut-off body is a
// short one the CP sees as such, never a reply that looks whole. Backpressure
// runs both ways: the guest is read only as fast as the CP takes the bytes.
// Either side stalling for a whole window (largeFrameRateWindow), or the guest
// sending below largeFrameMinBytesPerS for the time spent waiting on it, ends
// the stream: the connection to the CP is aborted and the guest's is closed.
//
// What a stream costs is its chunk, not its size, so the only bound is on how
// many stream at once (largeStreams). Nothing is refused before the guest runs
// the command, and small replies never count. A slot is taken when a large
// frame starts (its length is read), atomically; with none free the frame
// waits in line until the request ends, reading nothing (the guest holds its
// bytes), and past that is answered 503 "... the command ran" before any
// header. Fairness between orgs is the control plane's (execReplyBudget.ts):
// it is what waits on a slow client, and it sees whose call it is.

import (
	"context"
	"encoding/binary"
	"errors"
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
	// largeFrameChunk is what one stream holds at a time.
	largeFrameChunk = 1 << 20
)

// Variables so a test can shorten them.
var (
	largeFrameMinBytesPerS = int64(1 << 20)
	largeFrameRateWindow   = 30 * time.Second
)

// streamBound counts the large replies streaming through this process, and
// lines up those waiting for a slot.
type streamBound struct {
	mu     sync.Mutex
	active int
	max    int
	peak   int
	line   []chan struct{}
}

// largeStreams: PT_VSOCK_RPC_LARGE_STREAMS_MAX, default 64 (64 chunks of 1 MiB
// and their sockets' buffers).
var largeStreams = &streamBound{max: int(envPositiveInt64("PT_VSOCK_RPC_LARGE_STREAMS_MAX", 64))}

func envPositiveInt64(key string, dflt int64) int64 {
	v, err := strconv.ParseInt(strings.TrimSpace(os.Getenv(key)), 10, 64)
	if err != nil || v <= 0 {
		return dflt
	}
	return v
}

func (b *streamBound) take() {
	b.active++
	if b.active > b.peak {
		b.peak = b.active
	}
}

func (b *streamBound) release() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.active--
	for len(b.line) > 0 && b.active < b.max {
		next := b.line[0]
		b.line = b.line[1:]
		b.take()
		close(next) // the waiter's slot is taken for it
	}
}

func (b *streamBound) releaser() func() {
	var once sync.Once
	return func() { once.Do(b.release) }
}

// acquire takes a slot at once when one is free and nobody waits, else in
// line until ctx ends. The release is idempotent.
func (b *streamBound) acquire(ctx context.Context) (func(), error) {
	b.mu.Lock()
	if len(b.line) == 0 && b.active < b.max {
		b.take()
		b.mu.Unlock()
		return b.releaser(), nil
	}
	ch := make(chan struct{})
	b.line = append(b.line, ch)
	b.mu.Unlock()
	select {
	case <-ch:
		return b.releaser(), nil
	case <-ctx.Done():
		b.mu.Lock()
		for i, c := range b.line {
			if c == ch {
				b.line = append(b.line[:i], b.line[i+1:]...)
				b.mu.Unlock()
				return nil, ctx.Err()
			}
		}
		b.mu.Unlock()
		b.release() // granted as the request ended: give it back
		return nil, ctx.Err()
	}
}

// usage is the slots in use, the most ever in use, and the waiters (tests).
func (b *streamBound) usage() (active, peak, waiting int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.active, b.peak, len(b.line)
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

// errStreamCut is a large frame that could not be passed through whole after
// its 200 went out: the caller aborts the connection to the CP.
var errStreamCut = errors.New("large frame cut off")

// relayFramedReply reads one framed reply from the guest and writes it. A
// frame over maxReply is refused with 502 "oversized framed reply N", plus
// " > <cap>" when the request named its cap. A frame over defaultReplyBytes is
// streamed; one that cannot be passed through whole returns an error wrapping
// errStreamCut, and the caller must abort the response (its 200 is out).
func relayFramedReply(ctx context.Context, w http.ResponseWriter, conn net.Conn, sandboxID string, maxReply int, named bool, streams *streamBound) error {
	hdr := make([]byte, 4)
	if _, err := io.ReadFull(conn, hdr); err != nil {
		http.Error(w, fmt.Sprintf("vsock read header: %v", err), http.StatusBadGateway)
		return nil
	}
	n := binary.BigEndian.Uint32(hdr)
	if uint64(n) > uint64(maxReply) {
		if named {
			http.Error(w, fmt.Sprintf("oversized framed reply %d > %d", n, maxReply), http.StatusBadGateway)
		} else {
			http.Error(w, fmt.Sprintf("oversized framed reply %d", n), http.StatusBadGateway)
		}
		return nil
	}
	if n > defaultReplyBytes {
		t0 := time.Now()
		release, err := streams.acquire(ctx)
		if err != nil {
			active, _, waiting := streams.usage()
			http.Error(w, fmt.Sprintf("vsock-rpc: large reply streams full: waited %s for a slot (%d of %d streaming, %d waiting); the command ran",
				time.Since(t0).Round(time.Millisecond), active, streams.max, waiting), http.StatusServiceUnavailable)
			return nil
		}
		defer release()
		return streamFrame(w, conn, sandboxID, hdr, int64(n))
	}
	reply := make([]byte, 4+int(n))
	copy(reply, hdr)
	if _, err := io.ReadFull(conn, reply[4:]); err != nil {
		http.Error(w, fmt.Sprintf("vsock read body: %v", err), http.StatusBadGateway)
		return nil
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Pt-Sandbox", sandboxID)
	_, _ = w.Write(reply)
	return nil
}

// streamFrame passes a large frame of n bytes through, one chunk at a time.
func streamFrame(w http.ResponseWriter, conn net.Conn, sandboxID string, hdr []byte, n int64) error {
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Pt-Sandbox", sandboxID)
	w.Header().Set("Content-Length", strconv.FormatInt(4+n, 10))
	w.WriteHeader(http.StatusOK)
	rc := http.NewResponseController(w)
	_ = rc.SetWriteDeadline(time.Now().Add(largeFrameRateWindow))
	if _, err := w.Write(hdr); err != nil {
		return fmt.Errorf("%w: writing to the control plane: %v", errStreamCut, err)
	}
	buf := make([]byte, largeFrameChunk)
	var sent int64
	var guestWait time.Duration
	for sent < n {
		want := n - sent
		if want > int64(len(buf)) {
			want = int64(len(buf))
		}
		_ = conn.SetReadDeadline(time.Now().Add(largeFrameRateWindow))
		t0 := time.Now()
		k, err := conn.Read(buf[:want])
		guestWait += time.Since(t0)
		if k > 0 {
			_ = rc.SetWriteDeadline(time.Now().Add(largeFrameRateWindow))
			if _, werr := w.Write(buf[:k]); werr != nil {
				return fmt.Errorf("%w after %d of %d bytes: writing to the control plane: %v", errStreamCut, sent, n, werr)
			}
			sent += int64(k)
		}
		if sent == n {
			break
		}
		if err != nil {
			return fmt.Errorf("%w after %d of %d bytes: reading from the guest: %v", errStreamCut, sent, n, err)
		}
		if guestWait >= largeFrameRateWindow && float64(sent) < float64(largeFrameMinBytesPerS)*guestWait.Seconds() {
			return fmt.Errorf("%w: the guest sent %d of %d bytes in %s of waiting, below the minimum %d B/s",
				errStreamCut, sent, n, guestWait.Round(time.Millisecond), largeFrameMinBytesPerS)
		}
	}
	_ = rc.Flush()
	return nil
}
