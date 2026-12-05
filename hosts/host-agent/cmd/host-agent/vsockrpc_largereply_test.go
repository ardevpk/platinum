package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const testMiB = 1024 * 1024

// guestFrame serves one framed reply of n JSON bytes from a stand-in guest
// (net.Pipe) and returns the conn the relay reads, and the frame it sends.
func guestFrame(t *testing.T, n int) (net.Conn, []byte) {
	t.Helper()
	frame := make([]byte, 4+n)
	binary.BigEndian.PutUint32(frame, uint32(n))
	for i := 4; i < len(frame); i++ {
		frame[i] = 'a' + byte(i%26)
	}
	relaySide, guestSide := net.Pipe()
	go func() {
		_, _ = guestSide.Write(frame)
		_ = guestSide.Close()
	}()
	t.Cleanup(func() { _ = relaySide.Close() })
	return relaySide, frame
}

func TestRequestedReplyCap(t *testing.T) {
	for _, c := range []struct {
		header string
		cap    int
		named  bool
	}{
		{"", defaultReplyBytes, false},
		{"lots", defaultReplyBytes, false},
		{"-5", defaultReplyBytes, false},
		{"16777216", defaultReplyBytes, false},
		{"67108864", 64 * testMiB, true},
		{"1073741824", maxLargeReplyBytes, true},
	} {
		h := http.Header{}
		if c.header != "" {
			h.Set(replyCapHeader, c.header)
		}
		if got, named := requestedReplyCap(h); got != c.cap || named != c.named {
			t.Errorf("header %q: cap %d named %v, want %d %v", c.header, got, named, c.cap, c.named)
		}
	}
}

// A call that names no cap is answered exactly as before: 16 MiB, same text.
func TestRelayFramedReplyWithoutACapIsUnchanged(t *testing.T) {
	conn, _ := guestFrame(t, 17*testMiB)
	rec := httptest.NewRecorder()
	relayFramedReply(context.Background(), rec, conn, "sbx_x", defaultReplyBytes, false, newReplyBudget(512*testMiB))
	if rec.Code != http.StatusBadGateway || rec.Body.String() != "oversized framed reply 17825792\n" {
		t.Fatalf("17 MiB frame, no cap: %d %q", rec.Code, rec.Body.String())
	}
	conn, frame := guestFrame(t, 1024)
	rec = httptest.NewRecorder()
	relayFramedReply(context.Background(), rec, conn, "sbx_x", defaultReplyBytes, false, newReplyBudget(512*testMiB))
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), frame) {
		t.Fatalf("1 KiB frame: %d, %d bytes", rec.Code, rec.Body.Len())
	}
}

func TestRelayFramedReplyPassesAFrameUnderItsCap(t *testing.T) {
	conn, frame := guestFrame(t, 64*testMiB)
	rec := httptest.NewRecorder()
	budget := newReplyBudget(512 * testMiB)
	relayFramedReply(context.Background(), rec, conn, "sbx_x", maxLargeReplyBytes, true, budget)
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), frame) {
		t.Fatalf("64 MiB frame under a 192 MiB cap: %d, %d bytes (want 200, %d)", rec.Code, rec.Body.Len(), len(frame))
	}
	if held, waiting, _ := budget.usage(); held != 0 || waiting != 0 {
		t.Fatalf("budget still holds %d (+%d waiting) after the reply", held, waiting)
	}
}

func TestRelayFramedReplyNamesTheCapItRefused(t *testing.T) {
	conn, _ := guestFrame(t, 25_000_000)
	rec := httptest.NewRecorder()
	relayFramedReply(context.Background(), rec, conn, "sbx_x", 20*testMiB, true, newReplyBudget(512*testMiB))
	if rec.Code != http.StatusBadGateway || rec.Body.String() != "oversized framed reply 25000000 > 20971520\n" {
		t.Fatalf("25 MB frame over a 20 MiB cap: %d %q", rec.Code, rec.Body.String())
	}
}

func TestLargeReplyBudgetRefusesBeforeRunAndWaitsAfter(t *testing.T) {
	budget := newReplyBudget(100 * testMiB)
	held, err := budget.acquire(context.Background(), 50*testMiB)
	if err != nil {
		t.Fatal(err)
	}
	// Before the guest is dialled: a 64 MiB cap does not fit beside 50 MiB held.
	rec := httptest.NewRecorder()
	if !refuseLargeBeforeRun(rec, 64*testMiB, budget) || rec.Code != http.StatusServiceUnavailable ||
		!strings.Contains(rec.Body.String(), "large reply budget full") || !strings.Contains(rec.Body.String(), "not run") {
		t.Fatalf("64 MiB cap with 50 of 100 MiB held: %d %q, want 503 ... not run", rec.Code, rec.Body.String())
	}
	if rec := httptest.NewRecorder(); refuseLargeBeforeRun(rec, 40*testMiB, budget) || refuseLargeBeforeRun(rec, defaultReplyBytes, budget) {
		t.Fatal("a cap that fits, or the default, was refused")
	}
	// After the command: a 60 MiB frame waits for room, and gets it when the
	// 50 MiB is released.
	conn, frame := guestFrame(t, 60*testMiB)
	rec = httptest.NewRecorder()
	go func() { time.Sleep(50 * time.Millisecond); held() }()
	relayFramedReply(context.Background(), rec, conn, "sbx_x", 64*testMiB, true, budget)
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), frame) {
		t.Fatalf("60 MiB frame after the release: %d, %d bytes", rec.Code, rec.Body.Len())
	}
	// No release in time: 503, and it says the command ran.
	hold, _ := budget.acquire(context.Background(), 50*testMiB)
	defer hold()
	conn, _ = guestFrame(t, 60*testMiB)
	rec = httptest.NewRecorder()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	relayFramedReply(ctx, rec, conn, "sbx_x", 64*testMiB, true, budget)
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "large reply budget") || !strings.Contains(rec.Body.String(), "the command ran") {
		t.Fatalf("60 MiB frame, no room before the deadline: %d %q", rec.Code, rec.Body.String())
	}
	if h, w, _ := budget.usage(); h != 50*testMiB || w != 0 {
		t.Fatalf("after the refusal the budget holds %d (+%d waiting), want 50 MiB", h, w)
	}
}

// A guest that declares a large frame and trickles it is cut once the rate
// window has passed, and the budget it was admitted to is released.
func TestRelayFramedReplyCutsAGuestThatTricklesALargeFrame(t *testing.T) {
	defer func(r int64, w time.Duration) { largeFrameMinBytesPerS, largeFrameRateWindow = r, w }(largeFrameMinBytesPerS, largeFrameRateWindow)
	largeFrameMinBytesPerS, largeFrameRateWindow = 1<<20, 100*time.Millisecond
	relaySide, guestSide := net.Pipe()
	defer relaySide.Close()
	go func() {
		defer guestSide.Close()
		hdr := make([]byte, 4)
		binary.BigEndian.PutUint32(hdr, uint32(20*testMiB))
		if _, err := guestSide.Write(hdr); err != nil {
			return
		}
		for i := 0; i < 1000; i++ { // 1 KiB every 20 ms: ~50 KiB/s
			if _, err := guestSide.Write(make([]byte, 1024)); err != nil {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
	}()
	budget := newReplyBudget(512 * testMiB)
	rec := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		relayFramedReply(context.Background(), rec, relaySide, "sbx_x", maxLargeReplyBytes, true, budget)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("a guest trickling a 20 MiB frame at ~50 KiB/s held the relay (and 20 MiB of the budget) past 3 s")
	}
	if rec.Code != http.StatusBadGateway || !strings.Contains(rec.Body.String(), "below the minimum") {
		t.Fatalf("trickled frame: %d %q", rec.Code, rec.Body.String())
	}
	if held, waiting, _ := budget.usage(); held != 0 || waiting != 0 {
		t.Fatalf("budget still holds %d (+%d waiting) after the cut", held, waiting)
	}
}

// discardWriter keeps the status and counts the body, so a test can relay a
// frame of hundreds of MiB without a second copy of it.
type discardWriter struct {
	h    http.Header
	code int
	n    int64
}

func (d *discardWriter) Header() http.Header {
	if d.h == nil {
		d.h = http.Header{}
	}
	return d.h
}
func (d *discardWriter) WriteHeader(c int) {
	if d.code == 0 {
		d.code = c
	}
}
func (d *discardWriter) Write(p []byte) (int, error) {
	if d.code == 0 {
		d.code = http.StatusOK
	}
	d.n += int64(len(p))
	return len(p), nil
}

// The largest read measured: `base64 < f` of a 128 MiB base64-text file is
// 241,748,892 bytes of stdout, a 244,888,525-byte frame (~233.5 MiB) once
// each newline is escaped. Under the 256 MiB ceiling it passes whole.
func TestRelayFramedReplyPassesTheLargestReadMeasured(t *testing.T) {
	const n = 244_888_525
	relaySide, guestSide := net.Pipe()
	defer relaySide.Close()
	go func() {
		defer guestSide.Close()
		hdr := make([]byte, 4)
		binary.BigEndian.PutUint32(hdr, n)
		if _, err := guestSide.Write(hdr); err != nil {
			return
		}
		chunk := bytes.Repeat([]byte{'A'}, 1<<20)
		for left := n; left > 0; {
			k := min(left, len(chunk))
			if _, err := guestSide.Write(chunk[:k]); err != nil {
				return
			}
			left -= k
		}
	}()
	w := &discardWriter{}
	budget := newReplyBudget(512 * testMiB)
	relayFramedReply(context.Background(), w, relaySide, "sbx_x", maxLargeReplyBytes, true, budget)
	if w.code != http.StatusOK || w.n != 4+n {
		t.Fatalf("a %d-byte frame under the %d-byte ceiling: %d, %d bytes relayed", n, maxLargeReplyBytes, w.code, w.n)
	}
	if held, waiting, _ := budget.usage(); held != 0 || waiting != 0 {
		t.Fatalf("budget still holds %d (+%d waiting)", held, waiting)
	}
}
