package main

// The per-sandbox egress proxy: domain-level filtering and per-host request
// transforms for sandbox traffic on :80 and :443.
//
// ── When it is in the path ──────────────────────────────────────────────────
// Only for sandboxes whose policy needs it (a domain allow-list, or a transform
// rule). A pure-CIDR policy — which is every sandbox today — stays entirely in
// nftables: no proxy, no termination, no added latency, no new attack surface.
// applyEgressPolicy installs the redirect rule only when Policy.Proxy is set.
//
// ── How a connection gets here ──────────────────────────────────────────────
// nft `redirect` in table ip platinum_egress rewrites the destination of the
// sandbox's :80/:443 TCP to the bridge address, where this listener sits. The
// original destination survives in the conntrack entry and is read back with
// SO_ORIGINAL_DST. The source address identifies the sandbox — it is the IP the
// host allocator handed that TAP, and the anti-spoof sets in table bridge
// pt_l2_v1 are what stop a guest from claiming a neighbour's (see l2iso.go).
//
// ── What it does NOT decrypt ────────────────────────────────────────────────
// TLS is terminated ONLY for a host that has a transform rule, because
// injecting a header into an encrypted stream is impossible otherwise. Domain
// filtering alone never terminates: the SNI is plaintext in the ClientHello, so
// those connections are inspected and then spliced through byte-for-byte. This
// is the difference between "the platform can see which host you called" and
// "the platform can see what you sent", and it is worth keeping sharp.
//
// The ONE exception is a sandbox with an armed org-secret binding
// (egresssecrets.go). There every :443 connection is terminated, including
// hosts with no rule of their own, because the response scrubber cannot see
// through a splice and a credential written to one allow-listed host comes
// back from wherever that host chooses to serve it. Arming a credential is
// therefore also a decision to decrypt that sandbox's HTTPS, and the arming
// path refuses outright when it cannot (no authority, no default-deny).
//
// ── The two properties that make it safe ────────────────────────────────────
//  1. A hostile guest controls BOTH the address it dials and the name it
//     claims, so an SNI is a request, not evidence. For a domain-allowed
//     connection the proxy RESOLVES the name itself and dials that — claiming
//     google.com gets you google.com, not whatever address you pointed at it.
//  2. The proxy's upstream sockets are host-originated, so they traverse OUTPUT
//     and are seen by NONE of the forward-hook rules that contain a sandbox.
//     egresspolicy.CheckDialable is what replaces them, and it runs both on the
//     resolved address and inside the dialer's Control hook on the real
//     sockaddr — which is what closes the rebinding window between the two.

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// proxyPort is where redirected sandbox traffic lands. Fixed rather than
// configurable: it is an implementation detail of a rule this same binary
// writes, and a mismatch between the two would silently blackhole egress.
const proxyPort = 18050

const (
	// helloTimeout bounds how long a connection may sit without telling us what
	// it wants. A guest that opens sockets and says nothing must not pin memory.
	helloTimeout = 10 * time.Second
	// dialTimeout bounds the upstream connect.
	dialTimeout = 15 * time.Second
	// idleTimeout closes a kept-alive client connection that goes quiet.
	idleTimeout = 120 * time.Second
)

// maxInformationalResponses bounds how many 1xx responses the proxy will read
// past while waiting for the final response to one request.
//
// Real traffic sends at most a couple: a 100 Continue answering an Expect:,
// and/or one or two 103 Early Hints from a CDN. Eight is several times that,
// and it is the difference between "an origin that never sends a final
// response ties up one request" and "it ties up the connection for as long as
// it cares to keep talking". Nothing is retained across an iteration, so the
// bound is on time, not memory.
const maxInformationalResponses = 8

// ── policy registry ─────────────────────────────────────────────────────────

// proxyReg maps a sandbox's guest IP to the policy in force for it. Written by
// applyEgressPolicy, read on every connection.
//
// Keyed by IP rather than sandbox id because the source address is all a
// redirected socket carries. Entries are removed at teardown; a connection that
// arrives with no entry is REFUSED, never defaulted to open — the redirect rule
// and the registry entry are installed together, so their disagreement means
// something is wrong and the safe reading of "wrong" is closed.
// byTap is a second index over the same entries. Teardown happens in
// teardownTAP, which knows only the interface name — and there are 22 call
// sites of it, so an index is cheaper and far less error-prone than threading
// the address through every one of them.
var proxyReg = struct {
	sync.RWMutex
	byIP  map[string]*proxyEntry
	byTap map[string]string // tap → ip
}{byIP: map[string]*proxyEntry{}, byTap: map[string]string{}}

type proxyEntry struct {
	sandboxID string
	tap       string
	policy    *egresspolicy.Policy
	// ca is the per-sandbox MITM authority, non-nil only when the policy has a
	// transform rule. See egressca.go.
	ca *sandboxCA
	// caPending records that the guest was unreachable when the authority was
	// installed (a create-time apply runs before the in-VM agent answers), so
	// syncGuestCA finishes the job at guest-ready.
	caPending bool
}

func proxyRegister(ip, tap, sandboxID string, p *egresspolicy.Policy, ca *sandboxCA) {
	proxyReg.Lock()
	ent := &proxyEntry{sandboxID: sandboxID, tap: tap, policy: p, ca: ca}
	proxyReg.byIP[ip] = ent
	proxyReg.byTap[tap] = ip
	proxyReg.Unlock()
	// A policy re-apply can narrow the domain list or drop a transform rule out
	// from under a credential that is already armed. Re-validate here rather
	// than at the next request: an armed binding whose host no longer forces
	// TLS termination would be spliced through unsubstituted AND unscrubbed,
	// which is silent in the datapath and loud only here.
	reviewArmedSecrets(sandboxID, ent)
}

func proxyUnregister(ip string) {
	proxyReg.Lock()
	sandboxID := ""
	if e := proxyReg.byIP[ip]; e != nil {
		delete(proxyReg.byTap, e.tap)
		sandboxID = e.sandboxID
	}
	delete(proxyReg.byIP, ip)
	proxyReg.Unlock()
	// No proxy entry means no termination, so nothing could be substituted or
	// scrubbed. Leaving a credential armed past that point is a credential with
	// no datapath to protect it. (secretsHealthy would also catch this on the
	// next sweep; doing it here makes the window zero.)
	if sandboxID != "" {
		zeroizeSandbox(sandboxID, "egress proxy registry entry removed")
	}
}

func proxyLookup(ip string) *proxyEntry {
	proxyReg.RLock()
	defer proxyReg.RUnlock()
	return proxyReg.byIP[ip]
}

// proxyIPForTap resolves the teardown path's interface name back to the address
// the registry and the nft rules are keyed on.
func proxyIPForTap(tap string) (ip, sandboxID string) {
	proxyReg.RLock()
	defer proxyReg.RUnlock()
	ip = proxyReg.byTap[tap]
	if e := proxyReg.byIP[ip]; e != nil {
		sandboxID = e.sandboxID
	}
	return ip, sandboxID
}

// ── listener ────────────────────────────────────────────────────────────────

var (
	proxyStartMu sync.Mutex
	proxyLn      net.Listener
)

// startEgressProxy brings the listener up once, lazily — the first time a
// policy needs it. A host whose sandboxes never use domain filtering or
// transforms never opens the socket at all.
//
// Bound to the bridge address specifically, not 0.0.0.0: combined with the
// input rule ensureProxyInput installs (which is itself scoped to the bridge
// interface and the sandbox subnet), that is two independent reasons the port
// is unreachable from anywhere but a sandbox.
// Deliberately NOT a sync.Once. A Once consumed by a FAILED bind would never
// retry, and — far worse — every later call would return nil while no listener
// existed. The policy apply would then report success and install the redirect,
// silently blackholing that sandbox's :80/:443 for the life of the process.
// Only a successful listen is recorded.
func startEgressProxy() error {
	proxyStartMu.Lock()
	defer proxyStartMu.Unlock()
	if proxyLn != nil {
		return nil
	}
	addr := net.JoinHostPort(hostGwIP, strconv.Itoa(proxyPort))
	ln, err := net.Listen("tcp4", addr)
	if err != nil {
		return fmt.Errorf("egress proxy listen %s: %w", addr, err)
	}
	proxyLn = ln
	log.Printf("[egress-proxy] listening on %s", addr)
	go acceptLoop(ln)
	return nil
}

func acceptLoop(ln net.Listener) {
	for {
		c, err := ln.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			// A transient accept error must not kill the loop and take every
			// sandbox's egress with it.
			log.Printf("[egress-proxy] accept: %v", err)
			time.Sleep(50 * time.Millisecond)
			continue
		}
		go func() {
			defer func() {
				// One malformed connection must never take the host-agent down.
				if r := recover(); r != nil {
					log.Printf("[egress-proxy] PANIC recovered: %v", r)
				}
			}()
			handleProxyConn(c)
		}()
	}
}

func handleProxyConn(c net.Conn) {
	defer c.Close()

	src, ok := c.RemoteAddr().(*net.TCPAddr)
	if !ok {
		return
	}
	srcIP := src.IP.String()
	ent := proxyLookup(srcIP)
	if ent == nil {
		// Redirected here with no policy on file. Fail closed and say so: this
		// means the redirect rule outlived its registry entry, which is a bug
		// worth seeing rather than a condition to paper over.
		log.Printf("[egress-proxy] refusing %s: no policy registered", srcIP)
		return
	}

	dst, err := originalDst(c)
	if err != nil {
		log.Printf("[egress-proxy] %s: original dst: %v", ent.sandboxID, err)
		return
	}
	// The redirect rule excludes the bridge subnet so neighbour traffic stays on
	// the forward path where the cross-tenant drops live. Re-check anyway: this
	// is the one place a rule ordering mistake would turn into cross-tenant
	// reachability, and the check costs nothing.
	if err := egresspolicy.CheckDialable(dst.Addr()); err != nil {
		log.Printf("[egress-proxy] %s: refusing original dst: %v", ent.sandboxID, err)
		return
	}

	switch dst.Port() {
	case 443:
		handleTLS(c, ent, dst)
	case 80:
		handleHTTP(c, ent, dst)
	default:
		// Only :80 and :443 are redirected, so this is unreachable unless the
		// nft rule was edited by hand.
		log.Printf("[egress-proxy] %s: unexpected port %d", ent.sandboxID, dst.Port())
	}
}

// ── :443 ────────────────────────────────────────────────────────────────────

func handleTLS(c net.Conn, ent *proxyEntry, dst netip.AddrPort) {
	_ = c.SetReadDeadline(time.Now().Add(helloTimeout))
	hello, sni, err := peekClientHello(c)
	if err != nil {
		// Not TLS (or a hello we cannot read). We have no hostname, so the
		// decision falls back to the address alone.
		if len(hello) == 0 {
			return
		}
		sni = ""
	}
	_ = c.SetReadDeadline(time.Time{})

	verdict := ent.policy.Decide(sni, dst.Addr())
	if verdict == egresspolicy.VerdictDeny {
		proxyLog(ent, "deny", sni, dst, "")
		return
	}

	headers := map[string]string(nil)
	if sni != "" {
		headers = ent.policy.RuleFor(sni)
	}

	// ── Forced termination for a sandbox carrying an armed credential ───────
	//
	// `headers` is per-SNI; Policy.NeedsCA() (which decides whether a CA exists
	// at all) is a global property of the policy. Splicing on "this SNI has no
	// rule" would therefore let an allow-listed host with no rule of its own
	// carry an unsubstituted, UNSCRUBBED response — and a response is exactly
	// where a credential written to one host comes back from another. So for an
	// armed sandbox every :443 connection is terminated, not only the ones that
	// will substitute.
	//
	// Both refusals below are fail-closed by construction. ParseSNI returns
	// ("", nil) as SUCCESS for a hello with no server_name, so an armed
	// sandbox reaching here with sni == "" would otherwise be spliced with no
	// Host↔SNI pin at all; and with no authority there is no leaf, so there is
	// nothing to terminate with.
	armed := armedFor(ent.sandboxID)
	if armed != nil {
		if sni == "" {
			proxyLog(ent, "armed-refuse-no-sni", "", dst, "a credential is armed for this sandbox and this hello carries no server_name")
			return
		}
		if ent.ca == nil {
			proxyLog(ent, "armed-refuse-no-ca", sni, dst, "a credential is armed for this sandbox but it has no egress certificate authority")
			return
		}
	}

	// No transform for this host → splice. The bytes we already read are
	// replayed first; nothing is decrypted, and the guest's TLS session is with
	// the real origin, verified by the guest's own trust store.
	if armed == nil && (len(headers) == 0 || ent.ca == nil) {
		up, err := dialUpstream(verdict, sni, dst, 443)
		if err != nil {
			proxyLog(ent, "dial-fail", sni, dst, err.Error())
			return
		}
		defer up.Close()
		if _, err := up.Write(hello); err != nil {
			return
		}
		proxyLog(ent, "splice", sni, dst, "")
		splice(c, up)
		return
	}

	// Transform on HTTPS: the only path that terminates TLS.
	leaf, err := ent.ca.leafFor(sni)
	if err != nil {
		proxyLog(ent, "cert-fail", sni, dst, err.Error())
		return
	}
	client := tls.Server(&replayConn{Conn: c, pending: hello}, &tls.Config{
		Certificates: []tls.Certificate{*leaf},
		MinVersion:   tls.VersionTLS12,
		// Offer only HTTP/1.1. The transform is applied by parsing HTTP/1.1
		// messages; negotiating h2 and then speaking 1.1 would be a protocol
		// error, so the honest move is to not offer it.
		NextProtos: []string{"http/1.1"},
	})
	_ = client.SetDeadline(time.Now().Add(helloTimeout))
	if err := client.Handshake(); err != nil {
		proxyLog(ent, "mitm-handshake-fail", sni, dst, err.Error())
		return
	}
	_ = client.SetDeadline(time.Time{})
	defer client.Close()

	proxyLog(ent, "transform", sni, dst, fmt.Sprintf("%d header(s) armed=%v", len(headers), armed != nil))
	pumpHTTP(client, ent, verdict, sni, dst, 443, headers)
}

// peekClientHello reads until a full ClientHello is buffered and returns those
// bytes alongside the SNI. The bytes are returned so a spliced connection can
// replay them verbatim to the origin.
func peekClientHello(c net.Conn) ([]byte, string, error) {
	buf := make([]byte, 0, 1024)
	tmp := make([]byte, 1024)
	for len(buf) < egresspolicy.MaxClientHello {
		n, err := c.Read(tmp)
		buf = append(buf, tmp[:n]...)
		if n > 0 {
			sni, perr := egresspolicy.ParseSNI(buf)
			if perr == nil {
				return buf, sni, nil
			}
			if !errors.Is(perr, egresspolicy.ErrNeedMore) {
				return buf, "", perr
			}
		}
		if err != nil {
			return buf, "", err
		}
	}
	return buf, "", egresspolicy.ErrNotClientHello
}

// replayConn re-serves already-consumed bytes before reading from the socket.
type replayConn struct {
	net.Conn
	pending []byte
}

func (r *replayConn) Read(p []byte) (int, error) {
	if len(r.pending) > 0 {
		n := copy(p, r.pending)
		r.pending = r.pending[n:]
		return n, nil
	}
	return r.Conn.Read(p)
}

// ── :80 ─────────────────────────────────────────────────────────────────────

func handleHTTP(c net.Conn, ent *proxyEntry, dst netip.AddrPort) {
	pumpHTTP(c, ent, egresspolicy.VerdictDeny /* re-decided per request */, "", dst, 80, nil)
}

// pumpHTTP proxies HTTP/1.1 messages between a client stream and upstream,
// injecting headers where a rule matches.
//
// The policy decision is re-made for EVERY request. On a kept-alive connection
// the Host header can change between requests, and a decision made once at
// connect time would let the first allowed host escort every later one through.
//
// On the :443 path the hostname is pinned to the SNI the certificate was issued
// for: a request whose Host disagrees with the SNI is refused rather than
// followed, so a transform (or an allow) can never be obtained for one host and
// spent on another.
func pumpHTTP(client net.Conn, ent *proxyEntry, sniVerdict egresspolicy.Verdict,
	pinnedHost string, dst netip.AddrPort, port int, sniHeaders map[string]string) {

	br := bufio.NewReader(client)
	bw := bufio.NewWriter(client)

	var (
		up    net.Conn
		upBr  *bufio.Reader
		upKey string
		// sticky is the last armed credential set seen on this connection. It
		// is never cleared: revoking a lease mid-connection must stop INJECTION
		// (which reads the registry fresh, below) without ever turning the
		// response scrubber off, because the responses still in flight are
		// exactly the ones that might carry what was already injected.
		sticky *armedSet
		// forcedByName pins this connection to resolve-the-name dialing once
		// any request on it has substituted a credential. Monotonic on purpose:
		// a key that flipped with each request would tear down and re-handshake
		// the upstream TLS session on every alternation.
		forcedByName bool
	)
	closeUp := func() {
		if up != nil {
			up.Close()
			up, upBr, upKey = nil, nil, ""
		}
	}
	defer closeUp()

	for {
		_ = client.SetReadDeadline(time.Now().Add(idleTimeout))
		req, err := http.ReadRequest(br)
		if err != nil {
			return // EOF, idle timeout, or a malformed request head
		}
		_ = client.SetReadDeadline(time.Time{})

		host := egresspolicy.RequestHost(req)
		if host == "" {
			writeProxyError(bw, http.StatusBadRequest, "missing Host header")
			return
		}
		if pinnedHost != "" && host != pinnedHost {
			// TLS said one host, HTTP says another. Refuse: the certificate and
			// the allow decision were both for the SNI.
			proxyLog(ent, "host-sni-mismatch", host, dst, "sni="+pinnedHost)
			writeProxyError(bw, http.StatusMisdirectedRequest,
				fmt.Sprintf("Host %q does not match the TLS server name %q", host, pinnedHost))
			return
		}

		verdict := sniVerdict
		if pinnedHost == "" {
			verdict = ent.policy.Decide(host, dst.Addr())
		}
		if verdict == egresspolicy.VerdictDeny {
			proxyLog(ent, "deny", host, dst, req.Method+" "+req.URL.Path)
			writeProxyError(bw, http.StatusForbidden,
				fmt.Sprintf("egress to %q is blocked by this sandbox's network policy", host))
			// Keep the connection open: the next request may target an allowed
			// host, and E2B's contract is that a blocked destination still looks
			// like a working socket from inside the sandbox.
			if !drainAndContinue(req) {
				return
			}
			continue
		}

		headers := sniHeaders
		if pinnedHost == "" {
			headers = ent.policy.RuleFor(host)
		}
		// A transform rule is written onto the connection to the ORIGIN, and on
		// :80 that connection is plaintext: anything Set here would leave the
		// header value in the clear. There is no marker in the data model for
		// "this header is a credential" -- every value is opaque bytes from a
		// Rule -- so the only safe test is port, not content: refuse the whole
		// transform rather than guess at which values are sensitive and fail
		// open on the ones a classifier didn't recognise. handleTLS is the only
		// caller that ever passes port 443, so this can never fire on a
		// connection that actually terminated TLS.
		if len(headers) > 0 && port != 443 {
			proxyLog(ent, "transform-refused-plaintext", host, dst, req.Method+" "+req.URL.Path)
			writeProxyError(bw, http.StatusUpgradeRequired,
				fmt.Sprintf("egress to %q is blocked: this sandbox's policy configures a request transform for this host, and transforms require HTTPS", host))
			// Keep the connection open, same as a policy deny: a later request on
			// this connection may target a host with no transform at all.
			if !drainAndContinue(req) {
				return
			}
			continue
		}
		egresspolicy.ApplyTransform(req.Header, headers)

		// ── org secrets ─────────────────────────────────────────────────────
		// The transform above wrote the PLACEHOLDER into the header. This is
		// where it becomes the credential.
		//
		// The health gate runs first and fails CLOSED. It covers three states:
		// a sandbox recovered from disk whose lease has not arrived yet; an
		// armed sandbox where one of the six conditions in secretsHealthy has
		// stopped holding (an expired lease, a superseded epoch, anti-spoof
		// gone — the last of which means proxyLookup(srcIP) can no longer tell
		// tenants apart at all); and a policy that still carries a placeholder
		// with NOTHING armed, which is where an expired lease lands the moment
		// secretSweep deletes it. The alternative to refusing is forwarding the
		// request bare, i.e. sending everything about it to a destination that
		// will log the credential-less failure.
		//
		// headerCarries is passed IN rather than re-derived inside
		// secretsBlocked: it is a property of the rule for THIS request, and the
		// store knows nothing about it.
		//
		// `why` is for THIS host's log only. "your lease expired" and "your host
		// is still rehydrating" are different facts about the platform, and a
		// guest that can tell them apart can time an attack against the window.
		headerCarries := transformCarriesPlaceholder(headers)
		if headerCarries || secretsArmed(ent.sandboxID) {
			if blocked, why := secretsBlocked(ent.sandboxID, headerCarries); blocked {
				secretLog("refusing %s %s: %s", ent.sandboxID, host, why)
				proxyLog(ent, "secret-unavailable", host, dst, req.Method+" "+req.URL.Path)
				writeProxyError(bw, http.StatusServiceUnavailable,
					fmt.Sprintf("egress to %q is temporarily unavailable for this sandbox", host))
				if !drainAndContinue(req) {
					return
				}
				continue
			}
		}
		cur := armedFor(ent.sandboxID)
		if cur != nil {
			sticky = cur
		}
		wantsContinue := false
		if sticky != nil {
			wantsContinue = sanitizeArmedRequest(req)
		}
		substituted, unresolved := cur.substituteRequest(req, headers, host, port, pinnedHost)
		if substituted > 0 {
			// Dial the NAME from here on, whatever verdict admitted this
			// connection. A guest that points an allow-listed hostname at an
			// address it controls gets in on a CIDR allow — and then the
			// credential is written onto a request delivered to the attacker.
			// The name is what the allow-list and the binding were granted to,
			// so the name is what must be contacted.
			forcedByName = true
			proxyLog(ent, "secret-substituted", host, dst, fmt.Sprintf("%d header(s)", substituted))
		}
		// The BACKSTOP. The gate above covers the whole-sandbox states; this
		// covers the per-request ones it cannot see, which are reachable with the
		// sandbox armed AND healthy — a rule carrying a placeholder for a host
		// that is not on that binding's allow-list, a rule putting it in a header
		// the binding never named, an occurrence past the per-request cap. Every
		// one of them left a literal pt_secret_… on the wire to the origin.
		//
		// `unresolved` is the pass's own count of tokens it declined, not a
		// re-scan of the finished header: a credential whose bytes spell a
		// placeholder must not be mistaken for one that was never substituted.
		// `cur == nil` with a placeholder in the rule is the same failure reached
		// by a different route — nothing armed to resolve it — and the gate above
		// catches all but the sliver where a lease exists whose bindings all fail
		// validation. See the note above substituteRequest in egresssecrets.go.
		if unresolved > 0 || (headerCarries && cur == nil) {
			secretLog("refusing %s %s: %d placeholder(s) in the transform rule could not be resolved",
				ent.sandboxID, host, unresolved)
			proxyLog(ent, "secret-unsubstituted", host, dst, req.Method+" "+req.URL.Path)
			writeProxyError(bw, http.StatusServiceUnavailable,
				fmt.Sprintf("egress to %q is temporarily unavailable for this sandbox", host))
			if !drainAndContinue(req) {
				return
			}
			continue
		}

		dialVerdict := verdict
		if forcedByName {
			dialVerdict = egresspolicy.VerdictAllowByDomain
		}
		key := fmt.Sprintf("%d|%s|%s", dialVerdict, host, dst)
		if upKey != key {
			closeUp()
			nc, err := dialUpstreamFn(dialVerdict, host, dst, port)
			if err != nil {
				proxyLog(ent, "dial-fail", host, dst, err.Error())
				writeProxyError(bw, http.StatusBadGateway, "upstream connect failed: "+err.Error())
				return
			}
			if port == 443 {
				tc, err := reoriginateTLSFn(nc, host)
				if err != nil {
					nc.Close()
					proxyLog(ent, "upstream-tls-fail", host, dst, err.Error())
					writeProxyError(bw, http.StatusBadGateway, "upstream TLS failed: "+err.Error())
					return
				}
				nc = tc
			}
			up, upBr, upKey = nc, bufio.NewReader(nc), key
		}

		// Hop-by-hop headers are ours to manage, not the guest's to forward.
		req.Header.Del("Proxy-Connection")
		req.RequestURI = ""
		if wantsContinue && req.ProtoAtLeast(1, 1) {
			// sanitizeArmedRequest removed the guest's Expect, because a 1xx on
			// an armed connection is a hard failure. RFC 9110 §10.1.1 lets a
			// proxy generate the 100 itself in exactly that case; without it a
			// guest that sent Expect: 100-continue would stall on its own
			// timeout before sending a body we are perfectly willing to relay.
			if _, err := bw.WriteString("HTTP/1.1 100 Continue\r\n\r\n"); err != nil {
				closeUp()
				return
			}
			if err := bw.Flush(); err != nil {
				closeUp()
				return
			}
		}
		if err := req.Write(up); err != nil {
			closeUp()
			return
		}
		resp, err := readFinalResponse(bw, upBr, req, sticky != nil)
		if err != nil {
			closeUp()
			// If the failure was writing to the GUEST, this 502 goes nowhere —
			// bw's error is sticky and the flush is a no-op. Harmless, and worth
			// not branching for.
			writeProxyError(bw, http.StatusBadGateway, "upstream read failed: "+err.Error())
			return
		}
		if sticky != nil {
			if gerr := armedResponseGuard(resp); gerr != nil {
				// The body may be arbitrarily large and we are refusing before
				// reading it, so this connection cannot be reused in either
				// direction: close upstream and let the deferred close take the
				// guest side. Continuing the loop over an undrained body is a
				// guaranteed desync.
				resp.Body.Close()
				closeUp()
				proxyLog(ent, "armed-response-refused", host, dst, gerr.Error())
				writeProxyError(bw, http.StatusBadGateway,
					"this sandbox carries a platform-injected credential, so the response was refused: "+gerr.Error())
				return
			}
			if serr := sticky.scrubResponse(resp, req); serr != nil {
				// onEcho=block, caught in a header. Nothing has been written to
				// the guest yet, so this can still be a clean refusal.
				resp.Body.Close()
				closeUp()
				proxyLog(ent, "armed-response-blocked", host, dst, "")
				writeProxyError(bw, http.StatusBadGateway,
					"this sandbox carries a platform-injected credential and the response echoed it")
				return
			}
		}
		if err := resp.Write(bw); err != nil {
			resp.Body.Close()
			return
		}
		if err := bw.Flush(); err != nil {
			resp.Body.Close()
			return
		}
		resp.Body.Close()

		// A protocol switch (websocket) leaves HTTP framing behind entirely;
		// everything after it is an opaque byte stream in both directions.
		if resp.StatusCode == http.StatusSwitchingProtocols {
			splice(client, up)
			return
		}
		if resp.Close || req.Close {
			return
		}
	}
}

// readFinalResponse reads the response to req, reading PAST any 1xx
// informational responses that precede the final one.
//
// ── Why this loop has to exist here ─────────────────────────────────────────
// http.ReadResponse returns whatever message is next on the wire, 1xx
// included: the loop that hides informational responses from ordinary Go
// clients lives in net/http.Transport, not in ReadResponse. Without this, a
// `100 Continue` (an origin answering a guest's Expect:) or a `103 Early
// Hints` (ordinary CDN traffic) would be handed back as THE response while
// the real one stayed queued on upBr — and every later response on this
// kept-alive connection would be off by one, answering request N with the
// response to request N-1. Both requests belong to the same guest, so today
// that is a correctness bug rather than a leak; it stops being only that the
// moment responses are handled differently from one another.
//
// ── Forwarded, not swallowed ────────────────────────────────────────────────
// Each 1xx is written through to the guest. Three reasons, in order of weight:
//
//  1. It is what the guest would see anyway. handleTLS splices a connection
//     with no transform rule, byte for byte, with nothing parsed — so the same
//     guest talking to the same origin gets the raw 1xx on that path. A guest
//     cannot tell which path it is on, so the two must not disagree.
//  2. 100-continue means something. A guest that sent Expect: 100-continue is
//     waiting for the 100 before it sends its body; swallowing it strands that
//     request until the client's own expect timeout fires.
//  3. RFC 9110 §15.2: a proxy MUST forward a 1xx unless it generated the
//     Expect itself. This proxy never adds one — it only relays the guest's.
//
// Two things are deliberately NOT relayed verbatim. The framing headers are
// stripped, because a 1xx carries no body and this loop consumes none, so
// passing on a Content-Length or Transfer-Encoding from one would hand the
// guest's parser exactly the desync this function exists to prevent. And
// nothing is forwarded to an HTTP/1.0 guest, which has no way to parse a
// non-final response (§15.2 again).
//
// 101 is NOT skipped: it is 1xx by number only. It is terminal, it hands the
// connection to another protocol, and pumpHTTP splices on it.
//
// ── armed ───────────────────────────────────────────────────────────────────
// On a connection carrying an injected credential the loop does not run at
// all: any 1xx is a hard failure. Relaying one is a correctness bug on an
// ordinary connection (both messages belong to the same guest) but on an armed
// one it is a leak — an off-by-one hands the response to an armed request back
// as the answer to an unarmed one, past the guard and past the scrubber. The
// guest cannot provoke it either way, because sanitizeArmedRequest strips the
// Expect that would draw a 100 out of an origin, and pumpHTTP answers the
// guest's 100-continue itself.
func readFinalResponse(bw *bufio.Writer, upBr *bufio.Reader, req *http.Request, armed bool) (*http.Response, error) {
	for n := 0; ; n++ {
		resp, err := http.ReadResponse(upBr, req)
		if err != nil {
			return nil, err
		}
		if resp.StatusCode/100 != 1 || resp.StatusCode == http.StatusSwitchingProtocols {
			return resp, nil
		}
		// A 1xx has no body; ReadResponse gives it http.NoBody regardless of
		// what the origin claimed, so upBr is already positioned at the start of
		// the next message.
		resp.Body.Close()
		if armed {
			return nil, fmt.Errorf("upstream sent an informational (%d) response on a connection carrying an injected credential", resp.StatusCode)
		}
		if n >= maxInformationalResponses {
			return nil, fmt.Errorf("upstream sent more than %d informational (1xx) responses", maxInformationalResponses)
		}
		if !req.ProtoAtLeast(1, 1) {
			continue
		}
		if err := writeInformational(bw, resp); err != nil {
			return nil, err
		}
	}
}

// writeInformational relays one 1xx to the guest.
//
// Written by hand rather than through resp.Write, which is built for final
// responses: on a request whose method was POST/PUT/PATCH it synthesises a
// `Content-Length: 0` onto the message, which is precisely the framing claim
// a 1xx must not carry. Flushed immediately — an early hint or a continue that
// arrives batched behind the final response is worth nothing.
func writeInformational(bw *bufio.Writer, resp *http.Response) error {
	status := resp.Status // ReadResponse keeps the code in it: "103 Early Hints"
	if strings.TrimSpace(status) == "" {
		status = strconv.Itoa(resp.StatusCode)
	}
	if !strings.Contains(status, " ") {
		// ReadResponse accepts a status line with no reason phrase; RFC 9112 §4
		// makes the phrase optional but not the space before it. Relaying what
		// arrived would hand a stricter guest a malformed status line.
		status += " "
	}
	if _, err := fmt.Fprintf(bw, "HTTP/1.1 %s\r\n", status); err != nil {
		return err
	}
	h := resp.Header.Clone()
	if h == nil {
		h = http.Header{}
	}
	h.Del("Content-Length")
	h.Del("Transfer-Encoding")
	// Hop-by-hop, and it is this proxy — not the origin — that owns the guest
	// socket's lifetime.
	h.Del("Connection")
	// Header.Write collapses CR/LF in values, so a hostile origin cannot inject
	// a second message into the guest's stream through an early hint.
	if err := h.Write(bw); err != nil {
		return err
	}
	if _, err := bw.WriteString("\r\n"); err != nil {
		return err
	}
	return bw.Flush()
}

// drainAndContinue consumes a rejected request's body so the next request on
// the connection starts at a message boundary. A body we cannot bound is not
// worth draining — close instead.
func drainAndContinue(req *http.Request) bool {
	if req.Body == nil {
		return true
	}
	defer req.Body.Close()
	if req.ContentLength < 0 || req.ContentLength > 1<<20 {
		return false
	}
	_, err := io.Copy(io.Discard, io.LimitReader(req.Body, 1<<20))
	return err == nil
}

func writeProxyError(bw *bufio.Writer, code int, msg string) {
	body := msg + "\n"
	fmt.Fprintf(bw, "HTTP/1.1 %d %s\r\n", code, http.StatusText(code))
	fmt.Fprintf(bw, "Content-Type: text/plain; charset=utf-8\r\n")
	fmt.Fprintf(bw, "Content-Length: %d\r\n", len(body))
	// A machine-readable marker so a caller can tell "the platform blocked this"
	// apart from "the origin returned 403".
	fmt.Fprintf(bw, "X-Platinum-Egress: blocked\r\n")
	fmt.Fprintf(bw, "Connection: keep-alive\r\n\r\n")
	bw.WriteString(body)
	bw.Flush()
}

// ── dialing ─────────────────────────────────────────────────────────────────

// dialUpstreamFn and reoriginateTLSFn exist so pumpHTTP's tests can run
// entirely off-network: they substitute a fake upstream and a TLS config that
// trusts a test certificate, without either seam being reachable from the
// production configuration below (both vars default to the real functions
// and nothing outside a _test.go file ever reassigns them).
var (
	dialUpstreamFn   = dialUpstream
	reoriginateTLSFn = reoriginateTLS
)

// dialUpstream connects to the real destination.
//
// VerdictAllowByDomain re-resolves the hostname and dials THAT, deliberately
// ignoring the address the guest chose: the allow was granted to a name, so the
// name is what must be contacted. VerdictAllowByCIDR was granted to an address,
// so the original destination is used as-is.
func dialUpstream(v egresspolicy.Verdict, host string, dst netip.AddrPort, port int) (net.Conn, error) {
	d := &net.Dialer{
		Timeout: dialTimeout,
		// Last line of defence, evaluated on the real sockaddr after resolution
		// and immediately before connect(2). This is what makes a DNS record
		// that flips to 127.0.0.1 between our check and the kernel's connect
		// a failure rather than a host-loopback connection.
		Control: controlDialable,
	}
	if v == egresspolicy.VerdictAllowByDomain && host != "" {
		ctx, cancel := context.WithTimeout(context.Background(), dialTimeout)
		defer cancel()
		ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip4", host)
		if err != nil {
			return nil, fmt.Errorf("resolve %s: %w", host, err)
		}
		ips = egresspolicy.FilterDialable(ips)
		if len(ips) == 0 {
			return nil, fmt.Errorf("%s resolves only to addresses a sandbox may not reach", host)
		}
		var lastErr error
		for _, ip := range ips {
			c, err := d.Dial("tcp4", netip.AddrPortFrom(ip, uint16(port)).String())
			if err == nil {
				return c, nil
			}
			lastErr = err
		}
		return nil, lastErr
	}
	if err := egresspolicy.CheckDialable(dst.Addr()); err != nil {
		return nil, err
	}
	return d.Dial("tcp4", dst.String())
}

// reoriginateTLS wraps an already-dialed upstream connection in a fresh TLS
// client handshake toward host. Used for :443 once a transform has terminated
// the guest's own TLS: the origin's certificate is verified against the
// host's system roots, because terminating the guest's TLS must not become an
// excuse to stop checking the far end.
func reoriginateTLS(nc net.Conn, host string) (net.Conn, error) {
	tc := tls.Client(nc, &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12})
	if err := tc.Handshake(); err != nil {
		return nil, err
	}
	return tc, nil
}

// splice copies in both directions until either side is done.
func splice(a, b net.Conn) {
	var wg sync.WaitGroup
	wg.Add(2)
	cp := func(dst, src net.Conn) {
		defer wg.Done()
		_, _ = io.Copy(dst, src)
		// Half-close so the peer sees EOF instead of waiting out a timeout.
		if cw, ok := dst.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		} else {
			dst.Close()
		}
	}
	go cp(a, b)
	go cp(b, a)
	wg.Wait()
}

// ── logging ─────────────────────────────────────────────────────────────────

// proxyVerbose gates the per-connection allow log. Denials, dial failures and
// mismatches always log: they are the ones an operator needs to see, and they
// are rare by construction.
var proxyVerbose = strings.EqualFold(strings.TrimSpace(os.Getenv("PT_EGRESS_PROXY_LOG")), "all")

func proxyLog(ent *proxyEntry, event, host string, dst netip.AddrPort, detail string) {
	switch event {
	case "splice", "transform", "secret-substituted":
		if !proxyVerbose {
			return
		}
	}
	// detail is a SHAPE — a count, a reason, a host — never anything derived
	// from a credential. armedResponseGuard and the secret code paths are
	// written to that rule; see egresssecrets.go.
	if detail != "" {
		detail = " " + detail
	}
	log.Printf("[egress-proxy] %s %s host=%q dst=%s%s", ent.sandboxID, event, host, dst, detail)
}
