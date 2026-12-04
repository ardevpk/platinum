package main

// A managed-proxy browser's exit lookup, made by the HOST while it restores the
// guest.
//
// A browser created with a managed residential proxy is handed out only once its
// exit has answered a lookup (apps/api/src/browsers/proxy.ts applyProxy): the
// exit IP, its country and its timezone, which the browser's timezone,
// languages and fingerprint follow, and without which a dead exit would be
// handed out. The guest made that lookup with a node process started after the
// restore, on the two vCPUs Chromium was starting on: 1.16-1.51 s on the
// create's critical path (reports/Browser boot speed 2026-12-04.md, 2 and 5.3).
//
// The guest's lookup never left from the guest anyway. Its :443 connection is
// taken by this host's egress proxy, which reads the name and re-originates it
// through the sandbox's residential grant (upstream.go dialForEntry). So the
// host makes the same request itself, through the same grant, from the moment
// it picks up the restore: no guest CPU, and the restore as a head start.
//
// ── The same exit ──────────────────────────────────────────────────────────
// The exit is the provider's session, named by the grant's URL (the session key
// rides in its credentials: residentialProxy.ts residentialSessionKey). The
// lookup takes its grant from upstreamURLFor, the cache every guest connection
// of the sandbox dials through, and the restore's own policy registration keeps
// that grant (grantCarry) where it would otherwise drop it. The browser's first
// connection therefore dials through the very grant the lookup used: there is
// no second fetch that could land on another provider. A grant dropped after
// the lookup started (a policy pushed meanwhile: another country, another
// session) makes its answer unusable.
//
// ── Only through the exit ──────────────────────────────────────────────────
// The request is a CONNECT through the grant's proxy (connectVia) to the name,
// which the exit resolves. Nothing is ever dialed from this host's own address:
// a policy that would not send the name through the exit (a bypass entry, an
// address deny that needs the host to resolve, no upstream) gets no lookup, and
// neither does a sandbox with no grant.
//
// ── Unseen by the guest ────────────────────────────────────────────────────
// The connection is the host's own. It holds none of the guest's proxied
// connection slots (proxyConnAcquire), touches no guest socket or CPU, and its
// bytes count on the sandbox's residential counter, as the guest lookup's did.
// It says what curl says (User-Agent curl/8.5.0), as the guest's probe does:
// a distinct one would mark every exit it ran through as Platinum's.
//
// ── Reporting ──────────────────────────────────────────────────────────────
// The control plane asks for the answer on the vsock-rpc listener
// (GET /v1/exit-probe/<sbx>?wait_ms=N, vsockrpc.go), waiting for it. The answer
// has the guest probe's shape. Anything but an HTTP answer from the far end
// says why, and the control plane then makes the guest lookup as before, so
// every failure decision (a dead exit, an exit in another country) stays the
// guest path's.

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// exitProbeAsk is the restore payload's `exitProbe`: the lookup to make.
type exitProbeAsk struct {
	URL string `json:"url"`
}

// exitProbeAnswer is what the control plane reads, in the guest probe's shape
// (apps/api/src/browsers/proxyGuest.ts probe): ok with the far end's status and
// its JSON body, or not ok with why.
type exitProbeAnswer struct {
	OK     bool              `json:"ok"`
	Status int               `json:"status,omitempty"`
	Body   map[string]string `json:"body"`
	Error  string            `json:"error,omitempty"`
	// TookMs is the lookup's time on this host, from the restore's pickup.
	TookMs int64 `json:"tookMs"`
}

const (
	// exitProbeUA is curl's: the lookup service sees a common client.
	exitProbeUA = "curl/8.5.0"
	// exitProbeBodyMax caps what is read of the lookup's answer.
	exitProbeBodyMax = 64 << 10
	// exitProbeFieldMax caps each field kept from it.
	exitProbeFieldMax = 128
	// exitProbeMaxWait caps how long one ask from the control plane waits.
	exitProbeMaxWait = 15 * time.Second
)

// exitProbeFields are the answer's fields kept: what the lookups name the exit
// IP, its country, city and region, and its timezone by (geo.ts parseLookup).
var exitProbeFields = []string{"ip", "query", "country", "country_code", "countryCode", "city", "region", "timezone", "time_zone"}

// Test seams. exitProbeTimeout bounds one lookup end to end; exitProbeKeep is
// how long an answer (and an unused grant carry) is kept for the control plane;
// exitProbeRoots is nil (the system roots) outside tests.
var (
	exitProbeTimeout = 10 * time.Second
	exitProbeKeep    = 2 * time.Minute
	exitProbeRoots   *x509.CertPool
)

type exitProbe struct {
	started time.Time
	done    chan struct{}
	ans     exitProbeAnswer
	doneAt  time.Time
	cancel  context.CancelFunc
	// grantDropped: the sandbox's cached grant was dropped while the lookup ran
	// (forgetUpstreamURL), so the guest may dial through another one.
	grantDropped atomic.Bool
	// The two ends (endOf): the lookup's, and the restore's.
	mu                       sync.Mutex
	lookupEnded, restoreDone bool
}

var exitProbes = struct {
	sync.Mutex
	m map[string]*exitProbe
}{m: map[string]*exitProbe{}}

// grantCarry marks a sandbox whose restore made the exit lookup: its first
// proxy registration keeps the grant the lookup fetched (proxyRegister).
var grantCarry = struct {
	sync.Mutex
	m map[string]time.Time
}{m: map[string]time.Time{}}

// takeGrantCarry reports, once, whether sandboxID's registration keeps its grant.
func takeGrantCarry(sandboxID string) bool {
	grantCarry.Lock()
	defer grantCarry.Unlock()
	at, ok := grantCarry.m[sandboxID]
	delete(grantCarry.m, sandboxID)
	return ok && time.Since(at) < exitProbeKeep
}

// noteGrantDropped is forgetUpstreamURL's hook: the sandbox's lookup went
// through a grant the guest may no longer dial through (a policy pushed: another
// country, another session). Its answer is not served from then on, whether the
// lookup is still running or already ended.
func noteGrantDropped(sandboxID string) {
	exitProbes.Lock()
	p := exitProbes.m[sandboxID]
	exitProbes.Unlock()
	if p != nil {
		p.grantDropped.Store(true)
	}
}

const errGrantDropped = "the sandbox's grant was dropped since the lookup (its policy changed)"

// exitProbeTarget checks the asked URL and the restore's policy, and returns
// the name to CONNECT to and the request path. Every refusal leaves the lookup
// to the guest.
func exitProbeTarget(raw string, wire *egresspolicy.Wire) (host, path string, err error) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Fragment != "" || u.Hostname() == "" {
		return "", "", errors.New("the lookup is not a plain https URL")
	}
	if p := u.Port(); p != "" && p != "443" {
		return "", "", errors.New("the lookup is not on port 443")
	}
	host = strings.ToLower(u.Hostname())
	if _, aerr := netip.ParseAddr(host); aerr == nil {
		return "", "", errors.New("the lookup names an address, not a host")
	}
	if _, nerr := egresspolicy.NormalizeDomain(host); nerr != nil {
		return "", "", errors.New("the lookup's host is not a domain name")
	}
	path = u.EscapedPath()
	if path == "" {
		path = "/"
	}
	if u.RawQuery != "" {
		path += "?" + u.RawQuery
	}
	if len(path) > 1024 || strings.ContainsAny(path, " \r\n") {
		return "", "", errors.New("the lookup's path is not plain")
	}
	if wire == nil {
		return "", "", errors.New("the sandbox has no network policy")
	}
	pol, perr := egresspolicy.Parse(*wire)
	if perr != nil {
		return "", "", fmt.Errorf("the network policy does not parse: %v", perr)
	}
	switch {
	case !pol.Proxy || !pol.Upstream:
		return "", "", errors.New("the policy has no residential exit")
	case !pol.ViaUpstream(host):
		return "", "", fmt.Errorf("the policy sends %s around the residential exit", host)
	case pol.HasExplicitDeny():
		return "", "", errors.New("the policy has an address deny, which the exit's resolution would bypass")
	case !pol.HostReachable(host):
		return "", "", fmt.Errorf("the policy does not admit %s", host)
	}
	return host, path, nil
}

// startExitProbe starts the restore's exit lookup, or returns nil when none was
// asked for. A lookup the URL or policy rules out is answered at once.
func startExitProbe(sandboxID string, ask *exitProbeAsk, wire *egresspolicy.Wire) *exitProbe {
	if ask == nil || sandboxID == "" {
		return nil
	}
	now := time.Now()
	p := &exitProbe{started: now, done: make(chan struct{}), cancel: func() {}}
	pruneExitProbes(now)
	host, path, err := exitProbeTarget(ask.URL, wire)
	if err != nil {
		p.finish(exitProbeAnswer{Error: err.Error()})
		putExitProbe(sandboxID, p)
		log.Printf("[exit-probe] %s: no lookup on the host: %v", sandboxID, err)
		return p
	}
	// A grant cached from an earlier life of the sandbox on this host is not
	// this restore's: the lookup fetches its own, and the registration keeps it.
	forgetUpstreamURL(sandboxID)
	grantCarry.Lock()
	grantCarry.m[sandboxID] = now
	grantCarry.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), exitProbeTimeout)
	p.cancel = cancel
	putExitProbe(sandboxID, p)
	go func() {
		defer cancel()
		ans := runExitProbe(ctx, sandboxID, host, path)
		if ans.OK && p.grantDropped.Load() {
			ans = exitProbeAnswer{Error: errGrantDropped}
		}
		// Everything the lookup does to the sandbox's state (its counter's
		// finalize) is done before `done` closes: whoever waits on the answer
		// sees it all, and nothing of it runs after the restore or a test moved on.
		p.endOf(sandboxID, false)
		p.finish(ans)
		if ans.OK {
			log.Printf("[exit-probe] %s: %s answered %d in %dms", sandboxID, host, ans.Status, ans.TookMs)
		} else {
			log.Printf("[exit-probe] %s: no answer in %dms: %s", sandboxID, ans.TookMs, ans.Error)
		}
	}()
	return p
}

func (p *exitProbe) finish(ans exitProbeAnswer) {
	ans.TookMs = time.Since(p.started).Milliseconds()
	exitProbes.Lock()
	p.ans, p.doneAt = ans, time.Now()
	exitProbes.Unlock()
	close(p.done)
}

// restoreEnded is the restore's end. A failed restore stops the lookup, drops
// the grant carry, and tells the control plane there is no lookup.
func (p *exitProbe) restoreEnded(sandboxID string, failed bool) {
	if p == nil {
		return
	}
	if failed {
		p.cancel()
		grantCarry.Lock()
		delete(grantCarry.m, sandboxID)
		grantCarry.Unlock()
		exitProbes.Lock()
		if exitProbes.m[sandboxID] == p {
			delete(exitProbes.m, sandboxID)
		}
		exitProbes.Unlock()
	}
	p.endOf(sandboxID, true)
}

// endOf records one of the two ends. The later one finalizes the sandbox's
// residential counter when no proxy entry holds the sandbox (its restore
// failed, or it was torn down before the lookup ended), so the lookup's bytes
// are spooled and billed rather than left on a counter nothing will finalize.
func (p *exitProbe) endOf(sandboxID string, restore bool) {
	p.mu.Lock()
	if restore {
		p.restoreDone = true
	} else {
		p.lookupEnded = true
	}
	both := p.restoreDone && p.lookupEnded
	p.mu.Unlock()
	if both && !proxyRegisteredFor(sandboxID) {
		finalizeResidential(sandboxID)
	}
}

func putExitProbe(sandboxID string, p *exitProbe) {
	exitProbes.Lock()
	if old := exitProbes.m[sandboxID]; old != nil {
		old.cancel()
	}
	exitProbes.m[sandboxID] = p
	exitProbes.Unlock()
}

// pruneExitProbes drops answers and carries older than exitProbeKeep.
func pruneExitProbes(now time.Time) {
	exitProbes.Lock()
	for id, p := range exitProbes.m {
		select {
		case <-p.done:
			if now.Sub(p.doneAt) > exitProbeKeep {
				delete(exitProbes.m, id)
			}
		default:
		}
	}
	exitProbes.Unlock()
	grantCarry.Lock()
	for id, at := range grantCarry.m {
		if now.Sub(at) > exitProbeKeep {
			delete(grantCarry.m, id)
		}
	}
	grantCarry.Unlock()
}

// proxyRegisteredFor reports whether sandboxID has an egress proxy entry.
func proxyRegisteredFor(sandboxID string) bool {
	proxyReg.RLock()
	defer proxyReg.RUnlock()
	for _, e := range proxyReg.byIP {
		if e.sandboxID == sandboxID {
			return true
		}
	}
	return false
}

// runExitProbe is one GET through the sandbox's residential grant, ended by
// ctx (exitProbeTimeout, or the failed restore's cancel) at every step. Its
// bytes, both directions and the CONNECT included, are counted live on the
// sandbox's residential counter, as a guest connection's are (dialForEntry):
// a sandbox torn down mid-lookup has them in the final its teardown spools.
func runExitProbe(ctx context.Context, sandboxID, host, path string) exitProbeAnswer {
	fail := func(format string, a ...any) exitProbeAnswer {
		return exitProbeAnswer{Error: fmt.Sprintf(format, a...)}
	}
	grant, err := grantWithin(ctx, sandboxID)
	if err != nil {
		return fail("no residential grant: %v", err)
	}
	target := net.JoinHostPort(host, "443")
	n := residentialCounter(sandboxID)
	c, err := connectViaCtx(ctx, grant, target, n)
	if err != nil && ctx.Err() == nil && retryableUpstream(err) {
		c, err = connectViaCtx(ctx, grant, target, n)
	}
	if err != nil {
		return fail("the residential exit did not connect: %v", err)
	}
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	if dl, ok := ctx.Deadline(); ok {
		_ = c.SetDeadline(dl)
	}
	tc := tls.Client(c, &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12, RootCAs: exitProbeRoots, NextProtos: []string{"http/1.1"}})
	if err := tc.HandshakeContext(ctx); err != nil {
		return fail("no TLS through the exit: %v", err)
	}
	req := "GET " + path + " HTTP/1.1\r\nHost: " + host + "\r\nAccept: application/json\r\nUser-Agent: " + exitProbeUA + "\r\nConnection: close\r\n\r\n"
	if _, err := io.WriteString(tc, req); err != nil {
		return fail("the lookup could not be sent: %v", err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(tc), nil)
	if err != nil {
		return fail("no answer through the exit: %v", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, exitProbeBodyMax))
	return exitProbeAnswer{OK: true, Status: resp.StatusCode, Body: exitProbeBody(raw)}
}

// grantWithin is upstreamURLFor, waited for no longer than ctx. The fetch it
// starts is not stopped: it ends within fetchUpstreamURL's own 10 s and lands in
// the cache the guest's connections read, so a late grant is not wasted.
func grantWithin(ctx context.Context, sandboxID string) (*url.URL, error) {
	type got struct {
		u   *url.URL
		err error
	}
	ch := make(chan got, 1)
	go func() {
		u, err := upstreamURLFor(sandboxID)
		ch <- got{u, err}
	}()
	select {
	case g := <-ch:
		return g.u, g.err
	case <-ctx.Done():
		return nil, fmt.Errorf("the grant did not come in time (%w)", ctx.Err())
	}
}

// exitProbeBody keeps the lookup answer's known string fields, or nil when it
// is not a JSON object.
func exitProbeBody(raw []byte) map[string]string {
	var obj map[string]any
	if json.Unmarshal(raw, &obj) != nil || obj == nil {
		return nil
	}
	out := map[string]string{}
	for _, k := range exitProbeFields {
		if s, ok := obj[k].(string); ok && s != "" && len(s) <= exitProbeFieldMax {
			out[k] = s
		}
	}
	return out
}

// waitExitProbe waits up to wait for sandboxID's answer. found is false when
// this host has no lookup for it; done is false when it did not end in time.
func waitExitProbe(ctx context.Context, sandboxID string, wait time.Duration) (ans exitProbeAnswer, found, done bool) {
	exitProbes.Lock()
	p := exitProbes.m[sandboxID]
	exitProbes.Unlock()
	if p == nil {
		return exitProbeAnswer{}, false, false
	}
	t := time.NewTimer(wait)
	defer t.Stop()
	select {
	case <-p.done:
		exitProbes.Lock()
		ans = p.ans
		exitProbes.Unlock()
		if ans.OK && p.grantDropped.Load() {
			ans = exitProbeAnswer{Error: errGrantDropped, TookMs: ans.TookMs}
		}
		return ans, true, true
	case <-t.C:
	case <-ctx.Done():
	}
	return exitProbeAnswer{}, true, false
}

// serveExitProbe answers GET /v1/exit-probe/<sbx>?wait_ms=N: 200 with the
// answer, 404 when this host made no lookup for the sandbox, 504 when it has
// not ended within the wait.
func serveExitProbe(w http.ResponseWriter, r *http.Request, sandboxID string) {
	wait := exitProbeMaxWait
	if v, err := strconv.Atoi(r.URL.Query().Get("wait_ms")); err == nil && v >= 0 && time.Duration(v)*time.Millisecond < wait {
		wait = time.Duration(v) * time.Millisecond
	}
	ans, found, done := waitExitProbe(r.Context(), sandboxID, wait)
	w.Header().Set("Content-Type", "application/json")
	switch {
	case !found:
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"error":"no exit lookup on this host for the sandbox"}`))
	case !done:
		w.WriteHeader(http.StatusGatewayTimeout)
		_, _ = w.Write([]byte(`{"error":"the exit lookup has not ended"}`))
	default:
		_ = json.NewEncoder(w).Encode(ans)
	}
}
