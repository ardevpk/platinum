package main

import (
	"bufio"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// fakeConnectProxy is an HTTP CONNECT proxy on loopback. It answers each
// CONNECT with the next status in statuses (200 after the list runs out) and,
// on 200, tunnels to origin whatever authority was asked for.
type fakeConnectProxy struct {
	url      *url.URL
	mu       sync.Mutex
	targets  []string
	auths    []string
	statuses []int
}

func newFakeConnectProxy(t *testing.T, origin string, statuses ...int) *fakeConnectProxy {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	p := &fakeConnectProxy{statuses: statuses}
	p.url, _ = url.Parse("http://resi-user:resi-pass_session-abcd1234@" + ln.Addr().String())
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go p.serve(c, origin)
		}
	}()
	return p
}

func (p *fakeConnectProxy) serve(c net.Conn, origin string) {
	defer c.Close()
	br := bufio.NewReader(c)
	req, err := http.ReadRequest(br)
	if err != nil {
		return
	}
	p.mu.Lock()
	p.targets = append(p.targets, req.Host)
	p.auths = append(p.auths, req.Header.Get("Proxy-Authorization"))
	code := http.StatusOK
	if len(p.statuses) > 0 {
		code, p.statuses = p.statuses[0], p.statuses[1:]
	}
	p.mu.Unlock()
	if code != http.StatusOK {
		fmt.Fprintf(c, "HTTP/1.1 %d %s\r\nContent-Length: 0\r\n\r\n", code, http.StatusText(code))
		return
	}
	up, err := net.Dial("tcp", origin)
	if err != nil {
		return
	}
	defer up.Close()
	io.WriteString(c, "HTTP/1.1 200 Connection established\r\n\r\n")
	go io.Copy(up, br)
	io.Copy(c, up)
}

func (p *fakeConnectProxy) seen() (targets, auths []string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.targets...), append([]string(nil), p.auths...)
}

func upstreamPolicy(t *testing.T, bypass ...string) *egresspolicy.Policy {
	t.Helper()
	pol, err := egresspolicy.Parse(egresspolicy.Wire{V: 2, Proxy: true, Upstream: true, Bypass: bypass})
	if err != nil {
		t.Fatalf("parse upstream policy: %v", err)
	}
	return pol
}

// useFakeUpstream points the sandbox's grant at proxy and lets the dial reach
// loopback. It also resets the counters and cached grants the test touches.
func useFakeUpstream(t *testing.T, sandboxID string, proxy *fakeConnectProxy, fetches *int) {
	t.Helper()
	prevFetch, prevControl := upstreamFetchFn, upstreamControl
	upstreamControl = func(string, string, syscall.RawConn) error { return nil }
	upstreamFetchFn = func(id string) (*url.URL, error) {
		if fetches != nil {
			*fetches++
		}
		if id != sandboxID {
			return nil, errUpstreamRefused
		}
		return proxy.url, nil
	}
	t.Cleanup(func() {
		upstreamFetchFn, upstreamControl = prevFetch, prevControl
		forgetUpstreamURL(sandboxID)
		resiCounters.Lock()
		delete(resiCounters.m, sandboxID)
		resiCounters.Unlock()
	})
}

func TestUpstreamSplicesTLSThroughConnectWithTheSNIAsAuthority(t *testing.T) {
	origin := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		io.WriteString(w, "via-residential")
	}))
	t.Cleanup(origin.Close)
	proxy := newFakeConnectProxy(t, origin.Listener.Addr().String())
	const sbx = "sbx_resi_tls"
	useFakeUpstream(t, sbx, proxy, nil)
	prevDial := dialUpstreamFn
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		t.Error("a residential sandbox dialed the origin directly")
		return nil, errors.New("direct dial")
	}
	t.Cleanup(func() { dialUpstreamFn = prevDial })

	ent := &proxyEntry{sandboxID: sbx, policy: upstreamPolicy(t), live: &liveSplices{}, active: &liveSplices{}}
	guestSide, proxySide := net.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		handleTLS(proxySide, ent, netip.AddrPortFrom(netip.MustParseAddr("203.0.113.20"), 443))
	}()
	hc := &http.Client{Transport: &http.Transport{
		DialTLS: func(string, string) (net.Conn, error) {
			tc := tls.Client(guestSide, &tls.Config{ServerName: "shop.example", InsecureSkipVerify: true})
			return tc, tc.Handshake()
		},
	}}
	resp, err := hc.Get("https://shop.example/")
	if err != nil {
		t.Fatalf("guest request through the residential upstream: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != "via-residential" {
		t.Fatalf("guest got %q, want the origin's body", body)
	}
	hc.CloseIdleConnections()
	guestSide.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("upstream splice did not close")
	}

	targets, auths := proxy.seen()
	if len(targets) != 1 || targets[0] != "shop.example:443" {
		t.Fatalf("CONNECT authorities = %v, want the SNI shop.example:443 so the exit resolves it", targets)
	}
	want := "Basic " + base64.StdEncoding.EncodeToString([]byte("resi-user:resi-pass_session-abcd1234"))
	if auths[0] != want {
		t.Fatalf("Proxy-Authorization = %q, want the granted credential", auths[0])
	}
	if n := residentialCounter(sbx).Load(); n < 500 {
		t.Fatalf("residential counter = %d bytes after a TLS exchange, want both directions counted", n)
	}
}

func TestUpstreamBypassHostDialsDirectWithoutAGrant(t *testing.T) {
	const sbx = "sbx_resi_bypass"
	fetches := 0
	useFakeUpstream(t, sbx, &fakeConnectProxy{}, &fetches)
	direct := 0
	prevDial := dialUpstreamFn
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		direct++
		a, b := net.Pipe()
		b.Close()
		return a, nil
	}
	t.Cleanup(func() { dialUpstreamFn = prevDial })

	ent := &proxyEntry{sandboxID: sbx, policy: upstreamPolicy(t, "registry.npmjs.org", "*.pythonhosted.org")}
	dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.21"), 443)
	for _, host := range []string{"registry.npmjs.org", "files.pythonhosted.org"} {
		c, err := dialForEntry(ent, egresspolicy.VerdictAllowByCIDR, host, dst, 443)
		if err != nil {
			t.Fatalf("bypass host %s: %v", host, err)
		}
		c.Close()
	}
	if direct != 2 || fetches != 0 {
		t.Fatalf("direct dials = %d, grant fetches = %d; want 2 direct and no grant for bypass hosts", direct, fetches)
	}
}

func TestUpstreamFailsClosedAndRetriesOnlyProviderExitErrors(t *testing.T) {
	origin, _ := net.Listen("tcp4", "127.0.0.1:0")
	t.Cleanup(func() { origin.Close() })
	go func() {
		for {
			c, err := origin.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()
	const sbx = "sbx_resi_fail"
	prevDial := dialUpstreamFn
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		t.Error("a failed residential connection fell back to a direct dial")
		return nil, errors.New("direct dial")
	}
	t.Cleanup(func() { dialUpstreamFn = prevDial })
	ent := &proxyEntry{sandboxID: sbx, policy: upstreamPolicy(t)}
	dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.22"), 443)

	// 503 "no exits" once, then success: retried.
	retry := newFakeConnectProxy(t, origin.Addr().String(), http.StatusServiceUnavailable)
	useFakeUpstream(t, sbx, retry, nil)
	c, err := dialForEntry(ent, egresspolicy.VerdictAllowByCIDR, "shop.example", dst, 443)
	if err != nil {
		t.Fatalf("503 then 200: %v", err)
	}
	c.Close()
	if targets, _ := retry.seen(); len(targets) != 2 {
		t.Fatalf("CONNECT attempts = %d, want one retry after 503", len(targets))
	}

	// 407 (bad credential or exhausted traffic): not retried, no fallback.
	forgetUpstreamURL(sbx)
	auth := newFakeConnectProxy(t, origin.Addr().String(), http.StatusProxyAuthRequired)
	useFakeUpstream(t, sbx, auth, nil)
	if _, err := dialForEntry(ent, egresspolicy.VerdictAllowByCIDR, "shop.example", dst, 443); err == nil {
		t.Fatal("407 from the provider was treated as a connection")
	}
	if targets, _ := auth.seen(); len(targets) != 1 {
		t.Fatalf("CONNECT attempts after 407 = %d, want exactly 1", len(targets))
	}

	// The control plane refuses the grant: no dial at all.
	forgetUpstreamURL(sbx)
	upstreamFetchFn = func(string) (*url.URL, error) { return nil, errUpstreamRefused }
	if _, err := dialForEntry(ent, egresspolicy.VerdictAllowByCIDR, "shop.example", dst, 443); !errors.Is(err, errUpstreamRefused) {
		t.Fatalf("refused grant: err = %v, want errUpstreamRefused", err)
	}
}

func TestUpstreamGrantCacheRidesOutOutagesButNotRefusals(t *testing.T) {
	const sbx = "sbx_resi_cache"
	t.Cleanup(func() { forgetUpstreamURL(sbx) })
	prev := upstreamFetchFn
	t.Cleanup(func() { upstreamFetchFn = prev })
	u, _ := url.Parse("http://u:p@203.0.113.30:12321")
	calls := 0
	upstreamFetchFn = func(string) (*url.URL, error) { calls++; return u, nil }
	for i := 0; i < 3; i++ {
		if got, err := upstreamURLFor(sbx); err != nil || got != u {
			t.Fatalf("lookup %d: %v %v", i, got, err)
		}
	}
	if calls != 1 {
		t.Fatalf("fetches within the TTL = %d, want 1", calls)
	}

	// Expired and the control plane is down: the stale grant is still used.
	upstreamCreds.m[sbx].at = time.Now().Add(-upstreamCredTTL - time.Second)
	upstreamFetchFn = func(string) (*url.URL, error) { return nil, errors.New("connection refused") }
	if got, err := upstreamURLFor(sbx); err != nil || got != u {
		t.Fatalf("outage with a stale grant: %v %v, want the stale grant", got, err)
	}

	// Expired and the control plane refuses: dropped at once.
	upstreamFetchFn = func(string) (*url.URL, error) { return nil, errUpstreamRefused }
	if _, err := upstreamURLFor(sbx); !errors.Is(err, errUpstreamRefused) {
		t.Fatalf("refusal: err = %v", err)
	}
	upstreamFetchFn = func(string) (*url.URL, error) { return nil, errors.New("connection refused") }
	if _, err := upstreamURLFor(sbx); err == nil {
		t.Fatal("a refused sandbox kept its grant through a later outage")
	}
}

func TestResidentialCountersReportUnderTheirOwnEpochAndSpoolAFinal(t *testing.T) {
	prevRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prevRoot })
	const sbx = "sbx_resi_meter"
	residentialCounter(sbx).Add(4096)
	epoch := residentialCounter(sbx).epoch
	now := time.Now()
	var got *meterRecord
	for _, r := range residentialLiveRecords(map[meterKey]meterAck{}, now) {
		if r.SandboxID == sbx {
			r := r
			got = &r
		}
	}
	if got == nil || got.Epoch != epoch || got.ResidentialBytes != 4096 || got.EgressBytes != 0 {
		t.Fatalf("live record = %+v, want 4096 residential bytes under %s", got, epoch)
	}
	acked := map[meterKey]meterAck{{sbx, epoch}: {bytes: 4096, at: now}}
	for _, r := range residentialLiveRecords(acked, now) {
		if r.SandboxID == sbx {
			t.Fatal("an acked, unchanged counter was resent")
		}
	}
	if !isResiEpoch(epoch) || meterEpochRe.MatchString(epoch) || isResiEpoch(newMeterEpoch()) {
		t.Fatalf("residential epoch %q could collide with an nft counter epoch", epoch)
	}
	if len(epoch) > 64 {
		t.Fatalf("residential epoch %q is longer than the control plane accepts (64)", epoch)
	}
	if !residentialEpochLive(sbx, epoch) || residentialEpochLive(sbx, "rp0000000000000000") {
		t.Fatal("residentialEpochLive does not name exactly the live counter's epoch")
	}

	finalizeResidential(sbx)
	if residentialCounterLive(sbx) || residentialEpochLive(sbx, epoch) {
		t.Fatal("counter survived finalize")
	}
	var final *meterRecord
	for _, r := range meterSpoolPending(now) {
		if r.SandboxID == sbx {
			r := r
			final = &r
		}
	}
	if final == nil || !final.Final || final.ResidentialBytes != 4096 || final.Epoch != epoch {
		t.Fatalf("spooled final = %+v, want the last count", final)
	}
	// The next life is a new counter under a new epoch.
	if next := residentialCounter(sbx); next.Load() != 0 || next.epoch == epoch {
		t.Fatalf("counter after finalize = %d bytes under %s, want 0 under a new epoch", next.Load(), next.epoch)
	}
	finalizeResidential(sbx)
}

func TestPolicyReapplyDropsTheCachedGrant(t *testing.T) {
	const sbx = "sbx_resi_reapply"
	prev := upstreamFetchFn
	t.Cleanup(func() { upstreamFetchFn = prev; proxyUnregister("10.42.200.7") })
	us, _ := url.Parse("http://u:p_country-us@203.0.113.30:12321")
	de, _ := url.Parse("http://u:p_country-de@203.0.113.30:12321")
	grant := us
	upstreamFetchFn = func(string) (*url.URL, error) { return grant, nil }

	proxyRegister("10.42.200.7", "tap-resi-reapply", sbx, upstreamPolicy(t), nil, false)
	if got, _ := upstreamURLFor(sbx); got != us {
		t.Fatalf("first grant = %v, want the us grant", got)
	}
	// The tenant switches the exit country: the control plane now grants de,
	// and the host re-applies the policy.
	grant = de
	proxyRegister("10.42.200.7", "tap-resi-reapply", sbx, upstreamPolicy(t), nil, false)
	if got, _ := upstreamURLFor(sbx); got != de {
		t.Fatalf("grant after a policy re-apply = %v, want the new de grant at once, not after the cache TTL", got)
	}
}

// residentialCounterLive is whether the sandbox holds a counter at all.
func residentialCounterLive(sandboxID string) bool {
	resiCounters.Lock()
	defer resiCounters.Unlock()
	return resiCounters.m[sandboxID] != nil
}

// cpResidentialCursor applies meter records the way the control plane does
// (apps/api/src/egressMetering.ts, ingestNetUsage): per (sandbox, epoch) it
// keeps the highest residential count seen and bills only the increase past it.
type cpResidentialCursor struct {
	last   map[meterKey]uint64
	billed uint64
}

func (c *cpResidentialCursor) apply(recs []meterRecord, sandboxID string) {
	for _, r := range recs {
		if r.SandboxID != sandboxID {
			continue
		}
		k := meterKey{r.SandboxID, r.Epoch}
		if r.ResidentialBytes > c.last[k] {
			c.billed += r.ResidentialBytes - c.last[k]
			c.last[k] = r.ResidentialBytes
		}
	}
}

// A browser stopped and resumed on the same host, under the same agent
// process, starts a new residential counter at 0. Reported under the epoch its
// earlier life already raised, nothing it moves is billed until it passes that
// life's total. Every life must be billed in full.
func TestResidentialBytesOfEveryLifeOnOneHostAreBilled(t *testing.T) {
	prevRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prevRoot })
	const sbx, ip, tap = "sbx_resi_lives", "10.42.200.9", "tap-resi-lives"
	const resiMiB = 1 << 20
	t.Cleanup(func() { proxyUnregister(ip) })
	cp := &cpResidentialCursor{last: map[meterKey]uint64{}}
	now := time.Now()
	var spent uint64
	epochs := map[string]bool{}
	// One life: the create or resume applies the policy, the guest moves bytes
	// with a 30 s report after each burst, and the stop's teardownTAP drops the
	// proxy entry.
	life := func(bursts ...uint64) {
		proxyRegister(ip, tap, sbx, upstreamPolicy(t), nil, false)
		for i, b := range bursts {
			if i == 1 {
				// A policy re-push mid-life is the same life: nothing is
				// lost or billed twice.
				proxyRegister(ip, tap, sbx, upstreamPolicy(t), nil, false)
			}
			residentialCounter(sbx).Add(b)
			spent += b
			recs := residentialLiveRecords(map[meterKey]meterAck{}, now)
			for _, r := range recs {
				if r.SandboxID == sbx {
					epochs[r.Epoch] = true
				}
			}
			cp.apply(recs, sbx)
		}
		proxyUnregister(ip)
	}
	life(30*resiMiB, 10*resiMiB) // first life: 40 MiB
	life(25 * resiMiB)           // resumed on the same host: 25 MiB
	life(5*resiMiB, 20*resiMiB)  // and again: 25 MiB
	cp.apply(meterSpoolPending(now), sbx)
	if cp.billed != spent {
		t.Fatalf("billed %d MiB of the %d MiB three lives moved: %d MiB never billed (epochs used: %d)",
			cp.billed/resiMiB, spent/resiMiB, (spent-cp.billed)/resiMiB, len(epochs))
	}
	if len(epochs) != 3 {
		t.Fatalf("three lives reported under %d epoch(s), want one each", len(epochs))
	}
}

// The agent's residential counters live in its memory. A graceful shutdown
// spools them, so the bytes since the last 30 s report are billed by the next
// process instead of dying with this one.
func TestResidentialCountersAreSpooledOnShutdown(t *testing.T) {
	prevRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prevRoot })
	const a, b = "sbx_resi_shut_a", "sbx_resi_shut_b"
	t.Cleanup(func() {
		resiCounters.Lock()
		delete(resiCounters.m, a)
		delete(resiCounters.m, b)
		resiCounters.Unlock()
	})
	residentialCounter(a).Add(7000)
	residentialCounter(b).Add(9000)
	finalizeAllResidential()
	got := map[string]uint64{}
	for _, r := range meterSpoolPending(time.Now()) {
		if r.Final && (r.SandboxID == a || r.SandboxID == b) {
			got[r.SandboxID] = r.ResidentialBytes
		}
	}
	if got[a] != 7000 || got[b] != 9000 {
		t.Fatalf("spooled finals after shutdown = %v, want every live counter's count", got)
	}
	if residentialCounterLive(a) || residentialCounterLive(b) {
		t.Fatal("a counter survived the shutdown flush")
	}
}

// The spool keeps one record per key, the largest. A residential record's
// EgressBytes is always 0, so comparing that kept whichever line came first.
func TestMeterSpoolKeepsTheLargestResidentialFinal(t *testing.T) {
	prevRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prevRoot })
	at := time.Now().Unix()
	for _, n := range []uint64{4096, 9000, 5000} {
		if err := meterSpoolAppend(meterRecord{SandboxID: "sbx_resi_spool", Epoch: "rpfeedface00", ResidentialBytes: n, Final: true, At: at}); err != nil {
			t.Fatal(err)
		}
	}
	recs := meterSpoolPending(time.Now())
	if len(recs) != 1 || recs[0].ResidentialBytes != 9000 {
		t.Fatalf("spool = %+v, want the one 9000-byte final", recs)
	}
}
