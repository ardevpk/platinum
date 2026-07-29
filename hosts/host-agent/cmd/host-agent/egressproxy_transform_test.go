package main

// Unit tests for the :80/:443 transform guard inside pumpHTTP
// (egressproxy.go).
//
// ── The bug ──────────────────────────────────────────────────────────────
// pumpHTTP used to call egresspolicy.ApplyTransform unconditionally, before
// ever looking at `port`. A rule's header value — which may carry a
// credential, since nothing in the wire shape says otherwise — was therefore
// written onto the plaintext :80 connection to the origin exactly the same
// way it is written onto the TLS-terminated :443 one. These tests pin the
// fix: a matching rule on :80 must be refused rather than applied, on :443 it
// must still be applied, and a host with NO rule must be unaffected on :80.
//
// ── Why these run off-network ────────────────────────────────────────────
// dialUpstreamFn and reoriginateTLSFn (egressproxy.go) exist for exactly this:
// they default to the real dialUpstream/reoriginateTLS, and only a test may
// reassign them. Swapped here for fakes that talk to a local httptest server,
// these tests need no root, no bridge, and no Internet — unlike
// egressproxy_datapath_test.go (build-tagged hostint), which puts real
// packets through real nftables and is skipped by ordinary `go test ./...`.
//
// Each test reads (or fails to read) the header at the fake origin itself,
// rather than only asserting on the guard's boolean — that is what proves the
// header never reached a socket, not just that a branch was taken.

import (
	"bufio"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

const transformTestHeader = "X-Injected-Secret"

// recordingOrigin is a fake upstream that remembers whether it was ever
// dialed at all, and the value of transformTestHeader on the last request it
// saw. Guarded by a mutex so `go test -race` (the CI configuration) is clean
// across the origin's own goroutine and the test goroutine that reads it
// after the HTTP round trip completes.
type recordingOrigin struct {
	*httptest.Server
	mu    sync.Mutex
	hit   bool
	value string
}

func newRecordingOrigin(t *testing.T, useTLS bool) *recordingOrigin {
	t.Helper()
	o := &recordingOrigin{}
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		o.mu.Lock()
		o.hit = true
		o.value = r.Header.Get(transformTestHeader)
		o.mu.Unlock()
		w.WriteHeader(http.StatusOK)
	})
	if useTLS {
		o.Server = httptest.NewTLSServer(h)
	} else {
		o.Server = httptest.NewServer(h)
	}
	t.Cleanup(o.Close)
	return o
}

func (o *recordingOrigin) snapshot() (hit bool, value string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.hit, o.value
}

// fakeDial points dialUpstreamFn at a plain TCP dial to the origin's address,
// ignoring the verdict/host/dst/port pumpHTTP passed. That is the seam that
// lets a test stand in for the real dialUpstream (DNS resolution +
// CheckDialable) without a loopback test server tripping the SSRF guard that
// deliberately refuses 127.0.0.0/8 as a proxy destination (safeaddr.go) —
// correct for production traffic, an obstacle for a hermetic test.
func fakeDial(t *testing.T, addr string) {
	t.Helper()
	prev := dialUpstreamFn
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		return net.Dial("tcp", addr)
	}
	t.Cleanup(func() { dialUpstreamFn = prev })
}

// fakeReorigination points reoriginateTLSFn at the exact handshake production
// performs — real certificate verification, no InsecureSkipVerify — except
// against a root pool that trusts the test server's self-signed leaf instead
// of the host's system roots.
func fakeReorigination(t *testing.T, cert *x509.Certificate) {
	t.Helper()
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	prev := reoriginateTLSFn
	reoriginateTLSFn = func(nc net.Conn, host string) (net.Conn, error) {
		tc := tls.Client(nc, &tls.Config{ServerName: host, RootCAs: pool, MinVersion: tls.VersionTLS12})
		if err := tc.Handshake(); err != nil {
			return nil, err
		}
		return tc, nil
	}
	t.Cleanup(func() { reoriginateTLSFn = prev })
}

// ruleEntry builds the *proxyEntry pumpHTTP needs, carrying a single
// transform rule for ruleHost. ca is deliberately nil: pumpHTTP is exercised
// directly here (the way handleHTTP/handleTLS would call it), so nothing in
// these tests touches the MITM certificate machinery.
func ruleEntry(t *testing.T, ruleHost string, headers map[string]string) *proxyEntry {
	t.Helper()
	pol, err := egresspolicy.Parse(egresspolicy.Wire{
		V: 2, Proxy: true,
		Rules: []egresspolicy.Rule{{Host: ruleHost, Headers: headers}},
	})
	if err != nil {
		t.Fatalf("parse policy: %v", err)
	}
	return &proxyEntry{sandboxID: "sbx_transform_test", policy: pol}
}

// runPumpHTTP drives one request through pumpHTTP over a net.Pipe, mimicking
// how a redirected sandbox connection arrives (origin-form request line, Host
// header identifies the target — never an explicit CONNECT/absolute-URI
// proxy). Returns the response read back on the guest side.
func runPumpHTTP(t *testing.T, ent *proxyEntry, pinnedHost string, port int, sniHeaders map[string]string, reqHost string) *http.Response {
	t.Helper()
	guestSide, proxySide := net.Pipe()
	dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"), uint16(port)) // TEST-NET-3: never actually dialed, dialUpstreamFn is faked

	done := make(chan struct{})
	go func() {
		defer close(done)
		pumpHTTP(proxySide, ent, egresspolicy.VerdictAllowByCIDR, pinnedHost, dst, port, sniHeaders)
	}()

	req, err := http.NewRequest(http.MethodGet, "/", nil)
	if err != nil {
		t.Fatalf("build request: %v", err)
	}
	req.Host = reqHost
	writeErr := make(chan error, 1)
	go func() { writeErr <- req.Write(guestSide) }()

	br := bufio.NewReader(guestSide)
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	if err := <-writeErr; err != nil {
		t.Fatalf("write request: %v", err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	resp.Body.Close()

	_ = guestSide.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("pumpHTTP did not return after the guest connection closed")
	}
	return resp
}

// TestTransformRefusedOnPlaintext proves the fix: a request whose Host
// matches a transform rule, arriving on port 80 (handleHTTP's path — pinned
// host is always "" there, matching production), is refused before the
// origin is ever dialed. The header must not reach the wire at all.
func TestTransformRefusedOnPlaintext(t *testing.T) {
	origin := newRecordingOrigin(t, false)
	fakeDial(t, origin.Listener.Addr().String())

	ent := ruleEntry(t, "example.com", map[string]string{transformTestHeader: "sekrit-value"})

	resp := runPumpHTTP(t, ent, "" /* pinnedHost, as handleHTTP always passes */, 80, nil, "example.com")

	if resp.StatusCode != http.StatusUpgradeRequired {
		t.Fatalf("status = %d, want %d (Upgrade Required)", resp.StatusCode, http.StatusUpgradeRequired)
	}
	if got := resp.Header.Get("X-Platinum-Egress"); got != "blocked" {
		t.Fatalf("X-Platinum-Egress = %q, want %q", got, "blocked")
	}
	if hit, value := origin.snapshot(); hit {
		t.Fatalf("origin was dialed at all (value=%q) — the transform must be refused BEFORE the upstream connection, not stripped after", value)
	}
}

// TestTransformAppliedOnTLS proves the guard is port-scoped, not a blanket
// removal of the feature: the identical rule, on port 443 (handleTLS's
// transform branch — pinnedHost is always the SNI there, matching
// production), still reaches the origin.
func TestTransformAppliedOnTLS(t *testing.T) {
	origin := newRecordingOrigin(t, true)
	fakeDial(t, origin.Listener.Addr().String())
	fakeReorigination(t, origin.Certificate())

	headers := map[string]string{transformTestHeader: "sekrit-value"}
	ent := ruleEntry(t, "example.com", headers)

	// handleTLS resolves the rule once (via RuleFor) and passes it in as
	// sniHeaders; pumpHTTP does not re-look-up when pinnedHost != "".
	resp := runPumpHTTP(t, ent, "example.com" /* pinnedHost = SNI */, 443, headers, "example.com")

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	hit, value := origin.snapshot()
	if !hit {
		t.Fatalf("origin was never dialed")
	}
	if value != "sekrit-value" {
		t.Fatalf("origin saw %s=%q, want the injected value", transformTestHeader, value)
	}
}

// TestNoRuleOnPlaintextUnaffected proves requirement 2: a host with NO
// matching transform rule on port 80 is not touched by the new guard —
// domain filtering / plain proxying on :80 must keep working exactly as
// before this fix.
func TestNoRuleOnPlaintextUnaffected(t *testing.T) {
	origin := newRecordingOrigin(t, false)
	fakeDial(t, origin.Listener.Addr().String())

	// The policy carries a rule, but for a DIFFERENT host than the request
	// below targets — RuleFor(host) must come back empty for this request.
	ent := ruleEntry(t, "example.com", map[string]string{transformTestHeader: "sekrit-value"})

	resp := runPumpHTTP(t, ent, "", 80, nil, "no-rule.invalid")

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 — a host with no transform rule must pass straight through", resp.StatusCode)
	}
	hit, value := origin.snapshot()
	if !hit {
		t.Fatalf("origin was never dialed — an unrelated host's traffic must not be blocked by another host's rule")
	}
	if value != "" {
		t.Fatalf("origin saw %s=%q, want no header — this host has no rule", transformTestHeader, value)
	}
}
