package main

import (
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// A lookup service on TLS, as the exit reaches it: it answers what ipinfo.io
// answers and records what it was asked.
type fakeLookup struct {
	srv  *httptest.Server
	mu   sync.Mutex
	reqs []*http.Request
	hold chan struct{} // when set, each answer waits for it to close
}

const ipinfoBody = `{"ip":"203.0.113.9","city":"Kansas City","region":"Missouri","country":"US","loc":"39.0997,-94.5786","org":"AS0 Example Residential","postal":"64106","timezone":"America/Chicago","readme":"https://ipinfo.io/missingauth"}`

func newFakeLookup(t *testing.T) *fakeLookup {
	t.Helper()
	l := &fakeLookup{}
	l.srv = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		l.mu.Lock()
		l.reqs = append(l.reqs, r.Clone(r.Context()))
		hold := l.hold
		l.mu.Unlock()
		if hold != nil {
			<-hold
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, ipinfoBody)
	}))
	t.Cleanup(l.srv.Close)
	pool := x509.NewCertPool()
	pool.AddCert(l.srv.Certificate())
	prev := exitProbeRoots
	exitProbeRoots = pool
	t.Cleanup(func() { exitProbeRoots = prev })
	return l
}

func (l *fakeLookup) asked() []*http.Request {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]*http.Request(nil), l.reqs...)
}

// The browser sandbox's create-time policy: the residential proxy, with the
// default bypass list's shape.
func residentialWire(bypass ...string) *egresspolicy.Wire {
	return &egresspolicy.Wire{V: 2, Proxy: true, Upstream: true, Bypass: bypass}
}

// exitProbeSandbox isolates one test's sandbox: its grant seam, its probe and
// carry records, its counter and spool.
func exitProbeSandbox(t *testing.T, sbx string, proxy *fakeConnectProxy, fetches *int) {
	t.Helper()
	prevRoot := dataRoot
	dataRoot = t.TempDir()
	useFakeUpstream(t, sbx, proxy, fetches)
	prevDial := dialUpstreamFn
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		t.Error("the exit lookup dialed from the host's own address")
		return nil, errors.New("direct dial")
	}
	t.Cleanup(func() {
		dialUpstreamFn = prevDial
		dataRoot = prevRoot
		exitProbes.Lock()
		delete(exitProbes.m, sbx)
		exitProbes.Unlock()
		grantCarry.Lock()
		delete(grantCarry.m, sbx)
		grantCarry.Unlock()
	})
}

func waitProbe(t *testing.T, p *exitProbe) exitProbeAnswer {
	t.Helper()
	if p == nil {
		t.Fatal("no exit lookup was started")
	}
	select {
	case <-p.done:
	case <-time.After(10 * time.Second):
		t.Fatal("the exit lookup did not end")
	}
	exitProbes.Lock()
	defer exitProbes.Unlock()
	return p.ans
}

func TestExitProbeAsksThroughTheSandboxGrantAsCurl(t *testing.T) {
	lookup := newFakeLookup(t)
	proxy := newFakeConnectProxy(t, lookup.srv.Listener.Addr().String())
	const sbx = "sbx_exitprobe_ok"
	fetches := 0
	exitProbeSandbox(t, sbx, proxy, &fetches)

	p := startExitProbe(sbx, &exitProbeAsk{URL: "https://example.com/json?token=x"}, residentialWire("registry.npmjs.org"))
	ans := waitProbe(t, p)
	if !ans.OK || ans.Status != 200 {
		t.Fatalf("answer = %+v, want ok with the lookup's 200", ans)
	}
	want := map[string]string{"ip": "203.0.113.9", "country": "US", "city": "Kansas City", "region": "Missouri", "timezone": "America/Chicago"}
	if len(ans.Body) != len(want) {
		t.Fatalf("body = %v, want exactly the exit's ip, country, city, region and timezone", ans.Body)
	}
	for k, v := range want {
		if ans.Body[k] != v {
			t.Fatalf("body[%s] = %q, want %q (body %v)", k, ans.Body[k], v, ans.Body)
		}
	}

	// One CONNECT, to the name (the exit resolves it), with the sandbox's own grant.
	targets, auths := proxy.seen()
	if len(targets) != 1 || targets[0] != "example.com:443" {
		t.Fatalf("CONNECT authorities = %v, want the lookup's name example.com:443", targets)
	}
	if auths[0] != "Basic "+base64.StdEncoding.EncodeToString([]byte("resi-user:resi-pass_session-abcd1234")) {
		t.Fatalf("Proxy-Authorization = %q, want the sandbox's granted credential", auths[0])
	}
	if fetches != 1 {
		t.Fatalf("grant fetches = %d, want 1", fetches)
	}
	// What the lookup service saw: curl, asking for the path, nothing that names us.
	reqs := lookup.asked()
	if len(reqs) != 1 {
		t.Fatalf("lookups = %d, want 1", len(reqs))
	}
	r := reqs[0]
	if r.UserAgent() != "curl/8.5.0" || r.Host != "example.com" || r.URL.RequestURI() != "/json?token=x" {
		t.Fatalf("lookup request = UA %q host %q uri %q, want curl/8.5.0 for example.com/json?token=x", r.UserAgent(), r.Host, r.URL.RequestURI())
	}
	for name := range r.Header {
		if n := strings.ToLower(name); n != "user-agent" && n != "accept" && n != "connection" {
			t.Fatalf("lookup carried header %s; it sends only what curl does", name)
		}
	}
	// Billed like the guest lookup, and none of the guest's connection slots held.
	if n := residentialCounter(sbx).Load(); n < 500 {
		t.Fatalf("residential counter = %d bytes, want the lookup's bytes counted", n)
	}
	proxyConns.Lock()
	held := proxyConns.n[sbx]
	proxyConns.Unlock()
	if held != 0 {
		t.Fatalf("the lookup held %d of the guest's proxied connection slots", held)
	}
}

func TestExitProbeGrantIsTheOneTheGuestDialsThrough(t *testing.T) {
	lookup := newFakeLookup(t)
	proxy := newFakeConnectProxy(t, lookup.srv.Listener.Addr().String())
	const sbx, ip, tap = "sbx_exitprobe_carry", "10.42.201.7", "tap-exitprobe-carry"
	fetches := 0
	exitProbeSandbox(t, sbx, proxy, &fetches)
	t.Cleanup(func() { proxyUnregister(ip) })

	ans := waitProbe(t, startExitProbe(sbx, &exitProbeAsk{URL: "https://example.com/json"}, residentialWire()))
	if !ans.OK {
		t.Fatalf("lookup: %+v", ans)
	}
	// The restore registers the sandbox's egress proxy: it keeps the lookup's grant,
	// so the guest's first connection dials through it, with no second fetch.
	proxyRegister(ip, tap, sbx, upstreamPolicy(t), nil, false)
	if got, err := upstreamURLFor(sbx); err != nil || got.String() != proxy.url.String() {
		t.Fatalf("guest grant = %v %v, want the lookup's", got, err)
	}
	if fetches != 1 {
		t.Fatalf("grant fetches = %d after the restore's registration, want 1: the guest uses the lookup's grant", fetches)
	}
	// Any later registration (a policy push: another country, another session) drops it as before.
	proxyRegister(ip, tap, sbx, upstreamPolicy(t), nil, false)
	if _, err := upstreamURLFor(sbx); err != nil || fetches != 2 {
		t.Fatalf("grant fetches after a policy push = %d (%v), want a new grant", fetches, err)
	}
}

func TestExitProbeAnswerIsUnusableWhenTheGrantIsDroppedDuringIt(t *testing.T) {
	lookup := newFakeLookup(t)
	hold := make(chan struct{})
	lookup.hold = hold
	proxy := newFakeConnectProxy(t, lookup.srv.Listener.Addr().String())
	const sbx = "sbx_exitprobe_dropped"
	exitProbeSandbox(t, sbx, proxy, nil)

	p := startExitProbe(sbx, &exitProbeAsk{URL: "https://example.com/json"}, residentialWire())
	deadline := time.Now().Add(5 * time.Second)
	for len(lookup.asked()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	// A policy push while the lookup is in flight: the guest will dial through another grant.
	forgetUpstreamURL(sbx)
	close(hold)
	if ans := waitProbe(t, p); ans.OK || !strings.Contains(ans.Error, "grant was dropped") {
		t.Fatalf("answer = %+v, want it refused: the grant it went through is not the guest's", ans)
	}

	// Dropped after the lookup ended, before the control plane read it: not served either.
	lookup.mu.Lock()
	lookup.hold = nil
	lookup.mu.Unlock()
	p = startExitProbe(sbx, &exitProbeAsk{URL: "https://example.com/json"}, residentialWire())
	if !waitProbe(t, p).OK {
		t.Fatal("second lookup did not answer")
	}
	forgetUpstreamURL(sbx)
	if ans, found, done := waitExitProbe(t.Context(), sbx, time.Second); !found || !done || ans.OK || !strings.Contains(ans.Error, "grant was dropped") {
		t.Fatalf("served after a drop: %+v found=%v done=%v, want it refused", ans, found, done)
	}
}

func TestExitProbeNeverLeavesAroundTheExit(t *testing.T) {
	lookup := newFakeLookup(t)
	proxy := newFakeConnectProxy(t, lookup.srv.Listener.Addr().String())
	const sbx = "sbx_exitprobe_never"
	fetches := 0
	exitProbeSandbox(t, sbx, proxy, &fetches)

	cases := []struct {
		name string
		url  string
		wire *egresspolicy.Wire
	}{
		{"bypassed host", "https://example.com/json", residentialWire("*.example.com", "example.com")},
		{"no residential exit", "https://example.com/json", &egresspolicy.Wire{V: 2, Proxy: true}},
		{"no policy", "https://example.com/json", nil},
		{"an address deny the exit's resolution would skip", "https://example.com/json", &egresspolicy.Wire{V: 2, Proxy: true, Upstream: true, Deny: []string{"198.51.100.0/24"}}},
		{"plain http", "http://example.com/json", residentialWire()},
		{"another port", "https://example.com:8443/json", residentialWire()},
		{"an address", "https://203.0.113.5/json", residentialWire()},
		{"credentials in the URL", "https://u:p@example.com/json", residentialWire()},
	}
	for _, c := range cases {
		ans := waitProbe(t, startExitProbe(sbx, &exitProbeAsk{URL: c.url}, c.wire))
		if ans.OK || ans.Error == "" {
			t.Fatalf("%s: answer = %+v, want no lookup and a reason", c.name, ans)
		}
		if takeGrantCarry(sbx) {
			t.Fatalf("%s: a lookup that never ran left its grant carry", c.name)
		}
	}
	if targets, _ := proxy.seen(); len(targets) != 0 || fetches != 0 || len(lookup.asked()) != 0 {
		t.Fatalf("CONNECTs %v, grant fetches %d, lookups %d: want none for a lookup the policy rules out", targets, fetches, len(lookup.asked()))
	}

	// No grant: no lookup, and still no direct dial.
	upstreamFetchFn = func(string) (*url.URL, error) { return nil, errUpstreamRefused }
	ans := waitProbe(t, startExitProbe(sbx, &exitProbeAsk{URL: "https://example.com/json"}, residentialWire()))
	if ans.OK || !strings.Contains(ans.Error, "no residential grant") {
		t.Fatalf("refused grant: answer = %+v", ans)
	}
	if targets, _ := proxy.seen(); len(targets) != 0 || len(lookup.asked()) != 0 {
		t.Fatal("a sandbox with no grant was looked up anyway")
	}
	if startExitProbe(sbx, nil, residentialWire()) != nil {
		t.Fatal("a restore that asked for no lookup got one")
	}
}

func TestExitProbeDeadExitIsLeftToTheGuest(t *testing.T) {
	lookup := newFakeLookup(t)
	const sbx = "sbx_exitprobe_dead"

	// The provider has no exit (502): no answer; the control plane asks the guest.
	dead := newFakeConnectProxy(t, lookup.srv.Listener.Addr().String(), http.StatusBadGateway)
	exitProbeSandbox(t, sbx, dead, nil)
	if ans := waitProbe(t, startExitProbe(sbx, &exitProbeAsk{URL: "https://example.com/json"}, residentialWire())); ans.OK || ans.Status != 0 {
		t.Fatalf("dead exit: answer = %+v, want not ok", ans)
	}
	if targets, _ := dead.seen(); len(targets) != 1 {
		t.Fatalf("CONNECTs = %d after a 502, want 1 (not retried)", len(targets))
	}

	// 503 "exit failed" once: retried, as a guest connection would be.
	forgetUpstreamURL(sbx)
	flaky := newFakeConnectProxy(t, lookup.srv.Listener.Addr().String(), http.StatusServiceUnavailable)
	useFakeUpstream(t, sbx, flaky, nil)
	if ans := waitProbe(t, startExitProbe(sbx, &exitProbeAsk{URL: "https://example.com/json"}, residentialWire())); !ans.OK || ans.Status != 200 {
		t.Fatalf("503 then 200: answer = %+v", ans)
	}
	if targets, _ := flaky.seen(); len(targets) != 2 {
		t.Fatalf("CONNECTs = %d, want one retry after 503", len(targets))
	}
}

func TestExitProbeIsServedToTheControlPlane(t *testing.T) {
	lookup := newFakeLookup(t)
	hold := make(chan struct{})
	lookup.hold = hold
	proxy := newFakeConnectProxy(t, lookup.srv.Listener.Addr().String())
	const sbx = "sbx_exitprobe_served"
	exitProbeSandbox(t, sbx, proxy, nil)

	ask := func(id, wait string) (int, map[string]any) {
		w := httptest.NewRecorder()
		serveExitProbe(w, httptest.NewRequest(http.MethodGet, "/v1/exit-probe/"+id+"?wait_ms="+wait, nil), id)
		var body map[string]any
		_ = json.Unmarshal(w.Body.Bytes(), &body)
		return w.Code, body
	}
	if code, _ := ask("sbx_exitprobe_unknown", "0"); code != http.StatusNotFound {
		t.Fatalf("no lookup: %d, want 404", code)
	}
	p := startExitProbe(sbx, &exitProbeAsk{URL: "https://example.com/json"}, residentialWire())
	if code, _ := ask(sbx, "50"); code != http.StatusGatewayTimeout {
		t.Fatalf("lookup still running: %d, want 504", code)
	}
	// An ask that waits gets the answer the moment it is there.
	got := make(chan map[string]any, 1)
	go func() { _, body := ask(sbx, "5000"); got <- body }()
	time.Sleep(20 * time.Millisecond)
	close(hold)
	waitProbe(t, p)
	select {
	case body := <-got:
		// The guest probe's shape: ok, status, body.
		if body["ok"] != true || body["status"] != float64(200) {
			t.Fatalf("answer = %v", body)
		}
		if b, _ := body["body"].(map[string]any); b["country"] != "US" || b["ip"] != "203.0.113.9" || b["timezone"] != "America/Chicago" {
			t.Fatalf("answer body = %v", body["body"])
		}
		if _, ok := body["tookMs"].(float64); !ok {
			t.Fatalf("answer has no tookMs: %v", body)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the waiting ask was not answered when the lookup ended")
	}
}

func TestExitProbeOfAFailedRestoreIsBilledAndForgotten(t *testing.T) {
	lookup := newFakeLookup(t)
	proxy := newFakeConnectProxy(t, lookup.srv.Listener.Addr().String())
	const sbx = "sbx_exitprobe_failed"
	exitProbeSandbox(t, sbx, proxy, nil)

	p := startExitProbe(sbx, &exitProbeAsk{URL: "https://example.com/json"}, residentialWire())
	if !waitProbe(t, p).OK {
		t.Fatal("lookup did not answer")
	}
	moved := residentialCounter(sbx).Load()
	if moved == 0 {
		t.Fatal("the lookup's bytes were not counted")
	}
	// The restore fails: no proxy entry ever held the sandbox.
	p.restoreEnded(sbx, true)
	if resiCounterHeld(sbx) {
		t.Fatal("the failed restore left its lookup's counter live")
	}
	var final *meterRecord
	for _, r := range meterSpoolPending(time.Now()) {
		if r.SandboxID == sbx {
			r := r
			final = &r
		}
	}
	if final == nil || !final.Final || final.ResidentialBytes != moved {
		t.Fatalf("spooled final = %+v, want the lookup's %d bytes billed", final, moved)
	}
	if takeGrantCarry(sbx) {
		t.Fatal("a failed restore left its grant carry for a later registration")
	}
	if _, found, _ := waitExitProbe(t.Context(), sbx, 0); found {
		t.Fatal("the control plane is still served the failed restore's lookup")
	}
}

// stallingProxy accepts connections and never answers a CONNECT: a provider that
// takes the dial and then hangs. It reports each connection's close.
func stallingProxy(t *testing.T) (*url.URL, chan struct{}) {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	closed := make(chan struct{}, 8)
	var mu sync.Mutex
	var conns []net.Conn
	t.Cleanup(func() {
		ln.Close()
		mu.Lock()
		for _, c := range conns {
			c.Close()
		}
		mu.Unlock()
	})
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			conns = append(conns, c)
			mu.Unlock()
			go func() {
				_, _ = io.Copy(io.Discard, c) // until the far side closes it
				closed <- struct{}{}
			}()
		}
	}()
	u, _ := url.Parse("http://resi-user:resi-pass@" + ln.Addr().String())
	return u, closed
}

func shortExitProbeTimeout(t *testing.T, d time.Duration) {
	t.Helper()
	prev := exitProbeTimeout
	exitProbeTimeout = d
	t.Cleanup(func() { exitProbeTimeout = prev })
}

func TestExitProbeEndsWithinItsBoundWhileTheProviderStalls(t *testing.T) {
	const sbx = "sbx_exitprobe_stall"
	exitProbeSandbox(t, sbx, &fakeConnectProxy{}, nil)
	stalled, closed := stallingProxy(t)
	upstreamFetchFn = func(string) (*url.URL, error) { return stalled, nil }

	// The provider takes the dial and never answers the CONNECT: the lookup ends at its own
	// bound, not at the 15 s CONNECT timeout a guest connection waits, and closes the connection.
	shortExitProbeTimeout(t, 300*time.Millisecond)
	t0 := time.Now()
	ans := waitProbe(t, startExitProbe(sbx, &exitProbeAsk{URL: "https://example.com/json"}, residentialWire()))
	if took := time.Since(t0); took > 3*time.Second {
		t.Fatalf("the lookup ended after %v, want about its 300ms bound", took)
	}
	if ans.OK || !strings.Contains(ans.Error, "did not connect") {
		t.Fatalf("answer = %+v, want no answer", ans)
	}
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("the stalled CONNECT's connection was left open")
	}

	// A failed restore's cancel stops a stalled CONNECT at once, whatever the bound.
	shortExitProbeTimeout(t, time.Minute)
	forgetUpstreamURL(sbx)
	p := startExitProbe(sbx, &exitProbeAsk{URL: "https://example.com/json"}, residentialWire())
	time.Sleep(100 * time.Millisecond) // the CONNECT is sent and waiting
	t0 = time.Now()
	p.restoreEnded(sbx, true)
	if ans := waitProbe(t, p); ans.OK {
		t.Fatalf("a cancelled lookup answered: %+v", ans)
	}
	if took := time.Since(t0); took > 3*time.Second {
		t.Fatalf("the cancelled lookup ended %v after its restore failed", took)
	}
}

func TestExitProbeEndsWithinItsBoundWhileTheGrantStalls(t *testing.T) {
	const sbx = "sbx_exitprobe_grantstall"
	proxy := newFakeConnectProxy(t, "127.0.0.1:1")
	exitProbeSandbox(t, sbx, proxy, nil)
	called, release := make(chan struct{}), make(chan struct{})
	upstreamFetchFn = func(string) (*url.URL, error) {
		called <- struct{}{}
		<-release
		return proxy.url, nil
	}
	shortExitProbeTimeout(t, 300*time.Millisecond)
	p := startExitProbe(sbx, &exitProbeAsk{URL: "https://example.com/json"}, residentialWire())
	<-called
	t0 := time.Now()
	ans := waitProbe(t, p)
	close(release)
	if took := time.Since(t0); took > 3*time.Second {
		t.Fatalf("the lookup waited %v for a stalled grant, want about its 300ms bound", took)
	}
	if ans.OK || !strings.Contains(ans.Error, "did not come in time") {
		t.Fatalf("answer = %+v, want no grant in time", ans)
	}
	if targets, _ := proxy.seen(); len(targets) != 0 {
		t.Fatalf("CONNECTs %v after the bound", targets)
	}
}

func TestExitProbeBytesOfASandboxTornDownMidLookupAreInItsFinal(t *testing.T) {
	lookup := newFakeLookup(t)
	hold := make(chan struct{})
	lookup.hold = hold
	proxy := newFakeConnectProxy(t, lookup.srv.Listener.Addr().String())
	const sbx = "sbx_exitprobe_teardown"
	exitProbeSandbox(t, sbx, proxy, nil)

	p := startExitProbe(sbx, &exitProbeAsk{URL: "https://example.com/json"}, residentialWire())
	deadline := time.Now().Add(5 * time.Second)
	for len(lookup.asked()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	// The sandbox is torn down while the answer is outstanding (proxyUnregister's finalize).
	finalizeResidential(sbx)
	close(hold)
	waitProbe(t, p)
	// The CONNECT and the TLS handshake were counted live, so its final carries them; nothing
	// starts a second counter in the same epoch after it, which the control plane's cumulative
	// cursor would bill as 0 or as the difference.
	var final *meterRecord
	for _, r := range meterSpoolPending(time.Now()) {
		if r.SandboxID == sbx {
			r := r
			final = &r
		}
	}
	if final == nil || !final.Final || final.ResidentialBytes < 500 {
		t.Fatalf("spooled final = %+v, want the lookup's CONNECT and handshake bytes in it", final)
	}
	if resiCounterHeld(sbx) {
		t.Fatal("the lookup started a new residential counter after its sandbox's final")
	}
}

// resiCounterHeld is whether the sandbox has a live residential counter, read
// off the counter map itself, whatever type the counter is.
func resiCounterHeld(sandboxID string) bool {
	resiCounters.Lock()
	defer resiCounters.Unlock()
	return resiCounters.m[sandboxID] != nil
}
