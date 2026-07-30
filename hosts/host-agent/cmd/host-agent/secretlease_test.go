package main

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/hkdf"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// ---------------------------------------------------------------------------
// rig
// ---------------------------------------------------------------------------

// testPlaceholder is pt_secret_ + 26 Crockford-base32 characters, the exact
// shape egresssecrets.go's isPlaceholder accepts.
const testPlaceholder = "pt_secret_ABCDEFGHJKMNPQRSTVWXYZ0123"
const testPlaceholder2 = "pt_secret_0123456789ABCDEFGHJKMNPQRS"

// useTestArena installs an unpinned allocator so the arena works in a container
// with a small RLIMIT_MEMLOCK. The production allocator is asserted by a source
// fence (TestProductionArenaIsThePinnedOne) rather than by running it here.
func useTestArena(t *testing.T) {
	t.Helper()
	arena.Lock()
	ready := arena.ready
	if !ready {
		arena.tried = false
		arena.err = nil
	}
	arena.Unlock()
	if ready {
		return
	}
	secretMemAllocFn = func(n int) ([]byte, error) { return make([]byte, n), nil }
	if err := arenaInit(); err != nil {
		t.Fatalf("arena init: %v", err)
	}
}

// sealForTest is the Go mirror of apps/api/src/orgSecrets/seal.ts sealBundle.
// If the two ever disagree, the round-trip test below is the thing that says so.
func sealForTest(t *testing.T, hostPub []byte, hostIDv, sandboxID string, epoch int64, notAfter string, ttl int64, plaintext []byte) *sealedBundle {
	t.Helper()
	eph, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubKey, err := ecdh.X25519().NewPublicKey(hostPub)
	if err != nil {
		t.Fatal(err)
	}
	shared, err := eph.ECDH(pubKey)
	if err != nil {
		t.Fatal(err)
	}
	epk := eph.PublicKey().Bytes()
	aad := sealAad(hostIDv, sandboxID, epoch, notAfter, ttl)
	okm := make([]byte, sealKeyBytes+sealCommitBytes)
	if _, err := io.ReadFull(hkdf.New(sha256.New, shared, append(append([]byte{}, epk...), hostPub...), aad), okm); err != nil {
		t.Fatal(err)
	}
	blk, err := aes.NewCipher(okm[:sealKeyBytes])
	if err != nil {
		t.Fatal(err)
	}
	gcm, err := cipher.NewGCM(blk)
	if err != nil {
		t.Fatal(err)
	}
	nonce := make([]byte, sealNonceBytes)
	if _, err := rand.Read(nonce); err != nil {
		t.Fatal(err)
	}
	kid := sha256.Sum256(hostPub)
	return &sealedBundle{
		V: sealVersion, Alg: sealAlg,
		KidH:       hex.EncodeToString(kid[:]),
		Epk:        base64.StdEncoding.EncodeToString(epk),
		N:          base64.StdEncoding.EncodeToString(nonce),
		C:          base64.StdEncoding.EncodeToString(gcm.Seal(nil, nonce, plaintext, aad)),
		Commit:     base64.StdEncoding.EncodeToString(okm[sealKeyBytes:]),
		Epoch:      epoch,
		NotAfter:   notAfter,
		TTLSeconds: ttl,
	}
}

func testPayload(sandboxID string, epoch int64, values map[string]string) []byte {
	p := map[string]any{"sandboxId": sandboxID, "epoch": epoch}
	binds := []map[string]any{}
	i := 0
	for ph, v := range values {
		i++
		binds = append(binds, map[string]any{
			"bindingId": "sb_test", "placeholder": ph, "envName": "TOK",
			"secretId": "sec_test", "gen": 1,
			"allow": []string{"api.example.com"}, "headers": []string{"authorization"},
			"onEcho": "block", "value": v,
		})
	}
	p["bindings"] = binds
	b, _ := json.Marshal(p)
	return b
}

// sealingForBundleTests gives the process a throwaway sealing identity.
func sealingForBundleTests(t *testing.T) []byte {
	t.Helper()
	sealingTestDir(t)
	k, err := sealingIdentity()
	if err != nil {
		t.Fatal(err)
	}
	return k.PublicKey().Bytes()
}

// ---------------------------------------------------------------------------
// bundle opening
// ---------------------------------------------------------------------------

func TestOpenBundleRoundTrip(t *testing.T) {
	useTestArena(t)
	pub := sealingForBundleTests(t)
	oldID := hostID
	hostID = "host_open"
	defer func() { hostID = oldID }()

	notAfter := time.Now().Add(5 * time.Minute).UTC().Format(time.RFC3339)
	b := sealForTest(t, pub, hostID, "sbx_1", 4, notAfter, 300,
		testPayload("sbx_1", 4, map[string]string{testPlaceholder: "s3cr3t-value"}))

	l, err := openLeaseBundle(b, "sbx_1", time.Now())
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer func() {
		for i := range l.bindings {
			arenaRelease(l.bindings[i].ref)
		}
	}()
	if l.epoch != 4 || len(l.bindings) != 1 {
		t.Fatalf("epoch=%d bindings=%d", l.epoch, len(l.bindings))
	}
	if got := string(arenaValue(l.bindings[0].ref)); got != "s3cr3t-value" {
		t.Fatalf("credential round-tripped as %q", got)
	}
	v := l.bindings[0].view
	if v.Placeholder != testPlaceholder || v.OnEcho != "block" ||
		len(v.Allow) != 1 || v.Allow[0] != "api.example.com" ||
		len(v.Headers) != 1 || v.Headers[0] != "authorization" {
		t.Fatalf("view did not survive: %+v", v)
	}
}

// The commitment is what makes the bundle key-committing. Without it a
// ciphertext can be made to open under two different keys.
func TestCommitMismatchIsRejectedBeforeDecryption(t *testing.T) {
	useTestArena(t)
	pub := sealingForBundleTests(t)
	oldID := hostID
	hostID = "host_commit"
	defer func() { hostID = oldID }()

	notAfter := time.Now().Add(5 * time.Minute).UTC().Format(time.RFC3339)
	b := sealForTest(t, pub, hostID, "sbx_1", 1, notAfter, 300, testPayload("sbx_1", 1, map[string]string{testPlaceholder: "v"}))

	bad := make([]byte, sealCommitBytes)
	b.Commit = base64.StdEncoding.EncodeToString(bad)
	_, err := openLeaseBundle(b, "sbx_1", time.Now())
	if err == nil {
		t.Fatal("a bundle with a wrong commitment opened")
	}
	if !strings.Contains(err.Error(), "commitment") {
		t.Fatalf("commitment must be checked BEFORE the tag, got %v", err)
	}
}

// Every AAD field. The bundle header is plain JSON, so the AAD is the ONLY
// thing protecting it; a field that is not bound can be edited freely.
func TestEveryAadFieldMutationIsRejected(t *testing.T) {
	useTestArena(t)
	pub := sealingForBundleTests(t)
	oldID := hostID
	hostID = "host_aad"
	defer func() { hostID = oldID }()

	notAfter := time.Now().Add(5 * time.Minute).UTC().Format(time.RFC3339)
	pt := testPayload("sbx_1", 9, map[string]string{testPlaceholder: "v"})

	for _, tc := range []struct {
		name   string
		mutate func(b *sealedBundle) (openAs string)
	}{
		{"sandboxId", func(b *sealedBundle) string { return "sbx_2" }},
		{"epoch", func(b *sealedBundle) string { b.Epoch = 10; return "sbx_1" }},
		{"notAfter", func(b *sealedBundle) string {
			b.NotAfter = time.Now().Add(6 * time.Minute).UTC().Format(time.RFC3339)
			return "sbx_1"
		}},
		{"ttlSeconds", func(b *sealedBundle) string { b.TTLSeconds = 301; return "sbx_1" }},
		{"alg", func(b *sealedBundle) string { b.Alg = "AES-256-GCM"; return "sbx_1" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			b := sealForTest(t, pub, hostID, "sbx_1", 9, notAfter, 300, pt)
			as := tc.mutate(b)
			if _, err := openLeaseBundle(b, as, time.Now()); err == nil {
				t.Fatalf("mutating %s was accepted — that field is not bound", tc.name)
			}
		})
	}

	// hostId is bound too, and it is the one that stops a bundle captured on
	// one host from being replayed onto another.
	b := sealForTest(t, pub, "host_other", "sbx_1", 9, notAfter, 300, pt)
	if _, err := openLeaseBundle(b, "sbx_1", time.Now()); err == nil {
		t.Fatal("a bundle sealed for a different host id opened here")
	}
}

// The inner payload must agree with what the AAD bound. Redundant by
// construction, which is exactly why a disagreement must be refused.
func TestInnerPayloadDisagreementIsRejected(t *testing.T) {
	useTestArena(t)
	pub := sealingForBundleTests(t)
	oldID := hostID
	hostID = "host_inner"
	defer func() { hostID = oldID }()
	notAfter := time.Now().Add(5 * time.Minute).UTC().Format(time.RFC3339)

	// Sealed for sbx_1/epoch 3, but the plaintext claims sbx_9/epoch 3.
	b := sealForTest(t, pub, hostID, "sbx_1", 3, notAfter, 300,
		testPayload("sbx_9", 3, map[string]string{testPlaceholder: "v"}))
	if _, err := openLeaseBundle(b, "sbx_1", time.Now()); err == nil {
		t.Fatal("the payload's sandboxId was not checked against the AAD's")
	}

	b = sealForTest(t, pub, hostID, "sbx_1", 3, notAfter, 300,
		testPayload("sbx_1", 4, map[string]string{testPlaceholder: "v"}))
	if _, err := openLeaseBundle(b, "sbx_1", time.Now()); err == nil {
		t.Fatal("the payload's epoch was not checked against the AAD's")
	}
}

func TestBundleForAnotherSealingKeyIsRejected(t *testing.T) {
	useTestArena(t)
	sealingForBundleTests(t)
	oldID := hostID
	hostID = "host_kid"
	defer func() { hostID = oldID }()

	other, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	notAfter := time.Now().Add(5 * time.Minute).UTC().Format(time.RFC3339)
	b := sealForTest(t, other.PublicKey().Bytes(), hostID, "sbx_1", 1, notAfter, 300,
		testPayload("sbx_1", 1, map[string]string{testPlaceholder: "v"}))
	if _, err := openLeaseBundle(b, "sbx_1", time.Now()); err == nil {
		t.Fatal("a bundle sealed to a different host key opened")
	}
	// Even with the routing hint stripped, the crypto must still refuse.
	b.KidH = ""
	if _, err := openLeaseBundle(b, "sbx_1", time.Now()); err == nil {
		t.Fatal("stripping kid_h let a bundle for another key through — kid_h must be a hint, never the check")
	}
}

func TestUnsupportedVersionOrAlgHasNoFallbackBranch(t *testing.T) {
	useTestArena(t)
	pub := sealingForBundleTests(t)
	oldID := hostID
	hostID = "host_v"
	defer func() { hostID = oldID }()
	notAfter := time.Now().Add(5 * time.Minute).UTC().Format(time.RFC3339)

	b := sealForTest(t, pub, hostID, "sbx_1", 1, notAfter, 300, testPayload("sbx_1", 1, map[string]string{testPlaceholder: "v"}))
	b.V = 2
	if _, err := openLeaseBundle(b, "sbx_1", time.Now()); err == nil {
		t.Fatal("an unknown version was accepted")
	}
}

// ---------------------------------------------------------------------------
// clock skew
// ---------------------------------------------------------------------------

// Absolute-only expiry breaks in both directions: a fast host hot-loops the
// lease endpoint, a slow one serves past a revocation. Both are refused.
func TestClockSkewRefusedInBothDirections(t *testing.T) {
	now := time.Now()
	ttl := 300 * time.Second

	if _, err := armExpiry(now, now.Add(ttl), ttl); err != nil {
		t.Fatalf("an agreeing pair was refused: %v", err)
	}
	if _, err := armExpiry(now, now.Add(ttl+59*time.Second), ttl); err != nil {
		t.Fatalf("59s of skew was refused, the bound is 60s: %v", err)
	}
	// Host SLOW: notAfter looks further away than the ttl says.
	if _, err := armExpiry(now, now.Add(ttl+10*time.Minute), ttl); err == nil {
		t.Fatal("a 10-minute-slow host was accepted — it would serve credentials ~15 min past a revocation")
	}
	// Host FAST: notAfter looks nearer than the ttl says.
	if _, err := armExpiry(now, now.Add(ttl-10*time.Minute), ttl); err == nil {
		t.Fatal("a 10-minute-fast host was accepted — it would hot-loop the lease endpoint")
	}
}

// min(monotonic now + ttl, wallclock notAfter): whichever is EARLIER wins.
func TestArmExpiryTakesTheEarlierOfTheTwo(t *testing.T) {
	now := time.Now()
	// notAfter 30s before the ttl implies → notAfter wins.
	got, err := armExpiry(now, now.Add(270*time.Second), 300*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if d := got.Sub(now); d > 271*time.Second || d < 269*time.Second {
		t.Fatalf("armed for %s, want ~270s (the earlier bound)", d)
	}
	// ttl shorter than notAfter implies → ttl wins.
	got, err = armExpiry(now, now.Add(330*time.Second), 300*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if d := got.Sub(now); d > 301*time.Second || d < 299*time.Second {
		t.Fatalf("armed for %s, want ~300s (the ttl)", d)
	}
	// An already-expired bundle arms nothing.
	if _, err := armExpiry(now, now.Add(-time.Second), time.Second); err == nil {
		t.Fatal("an expired bundle was armed")
	}
}

// The deadline must be anchored to a monotonic reading, so a wall-clock step
// cannot extend a live lease.
func TestArmedExpiryIsMonotonicAnchored(t *testing.T) {
	now := time.Now()
	got, err := armExpiry(now, now.Add(300*time.Second), 300*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(got.String(), "m=") {
		t.Fatalf("armed expiry %s carries no monotonic reading; an ntp step would move it", got)
	}
}

// ---------------------------------------------------------------------------
// arena + memory hygiene
// ---------------------------------------------------------------------------

func TestArenaSlotIsWipedOnRelease(t *testing.T) {
	useTestArena(t)
	ref, err := arenaPutValue([]byte("hunter2-hunter2"))
	if err != nil {
		t.Fatal(err)
	}
	slot := arena.values.at(ref.slot)
	if string(slot[:15]) != "hunter2-hunter2" {
		t.Fatal("value did not land in the arena")
	}
	arenaRelease(ref)
	for i, b := range slot {
		if b != 0 {
			t.Fatalf("byte %d of the released slot is %#x, not zero — a released credential must not survive in pinned memory", i, b)
		}
	}
}

func TestArenaRefusesOversizeAndExhaustion(t *testing.T) {
	useTestArena(t)
	if _, err := arenaPutValue(make([]byte, secretValueSlotBytes+1)); err == nil {
		t.Fatal("a value larger than the slot was accepted")
	}
	if _, err := arenaPutValue(nil); err == nil {
		t.Fatal("an empty value was accepted")
	}
	var refs []arenaRef
	for {
		r, err := arenaPutValue([]byte("x"))
		if err != nil {
			break
		}
		refs = append(refs, r)
		if len(refs) > secretValueSlots {
			t.Fatal("the value pool handed out more slots than it has")
		}
	}
	for _, r := range refs {
		arenaRelease(r)
	}
	if _, err := arenaPutValue([]byte("x")); err != nil {
		t.Fatalf("the pool did not recover after release: %v", err)
	}
}

// A non-zero core-file limit means somebody expects core dumps from this
// process, and a core dump of this process is the whole arena in a file.
func TestParseCoreLimitRefusesANonZeroLimit(t *testing.T) {
	const limits = `Limit                     Soft Limit           Hard Limit           Units
Max cpu time              unlimited            unlimited            seconds
Max file size             unlimited            unlimited            bytes
Max core file size        0                    unlimited            bytes
Max resident set          unlimited            unlimited            bytes
`
	soft, hard, ok := parseCoreLimit(limits)
	if !ok || soft != "0" || hard != "unlimited" {
		t.Fatalf("parseCoreLimit = %q,%q,%v", soft, hard, ok)
	}
	bad := strings.Replace(limits, "Max core file size        0", "Max core file size        unlimited", 1)
	soft, _, ok = parseCoreLimit(bad)
	if !ok || soft == "0" {
		t.Fatalf("an unlimited core limit was read as %q — it must not pass the boot assertion", soft)
	}
	if _, _, ok := parseCoreLimit("Limit Soft Hard\n"); ok {
		t.Fatal("a limits file with no core row must fail closed, not pass")
	}
}

// ---------------------------------------------------------------------------
// the credential never becomes a Go string on the way in
// ---------------------------------------------------------------------------

func TestJSONUnquoteIntoHandlesEveryEscape(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		{`"plain"`, "plain"},
		{`"a\"b"`, `a"b`},
		{`"a\\b"`, `a\b`},
		{`"a\/b"`, "a/b"},
		{`"a\nb\r\tc\bd\fe"`, "a\nb\r\tc\bd\fe"},
		{`"Aé"`, "Aé"},
		{`"😀"`, "\U0001F600"},
		{`""`, ""},
	} {
		dst := make([]byte, len(tc.in)+8)
		n, err := jsonUnquoteInto([]byte(tc.in), dst)
		if err != nil {
			t.Errorf("%s: %v", tc.in, err)
			continue
		}
		if string(dst[:n]) != tc.want {
			t.Errorf("%s decoded to %q, want %q", tc.in, dst[:n], tc.want)
		}
	}
	for _, bad := range []string{`plain`, `"a`, `"a\`, `"a\q"`, `"a\u00"`} {
		dst := make([]byte, 64)
		if _, err := jsonUnquoteInto([]byte(bad), dst); err == nil {
			t.Errorf("%s was accepted", bad)
		}
	}
}

// ---------------------------------------------------------------------------
// the datapath handoff + the six-condition health gate
// ---------------------------------------------------------------------------

// armableSandbox builds the minimum world in which secretsPolicySupportsArming
// passes: a proxied, default-deny, domain-listed policy with a transform rule
// that places the placeholder in a header the binding names, plus a CA and a
// bound listener.
func armableSandbox(t *testing.T, sandboxID, ip string) func() {
	t.Helper()
	w := egresspolicy.Wire{
		V:       2,
		Deny:    []string{egresspolicy.AllTraffic},
		Domains: []string{"api.example.com"},
		Rules:   []egresspolicy.Rule{{Host: "api.example.com", Headers: map[string]string{"authorization": "Bearer " + testPlaceholder}}},
		Proxy:   true,
	}
	pol, err := egresspolicy.Parse(w)
	if err != nil {
		t.Fatalf("policy: %v", err)
	}
	proxyReg.Lock()
	proxyReg.byIP[ip] = &proxyEntry{sandboxID: sandboxID, tap: "pt-t-" + sandboxID, policy: pol, ca: &sandboxCA{}}
	proxyReg.byTap["pt-t-"+sandboxID] = ip
	proxyReg.Unlock()

	proxyStartMu.Lock()
	hadLn := proxyLn != nil
	var ln net.Listener
	if !hadLn {
		ln, err = net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			proxyStartMu.Unlock()
			t.Fatalf("listen: %v", err)
		}
		proxyLn = ln
	}
	proxyStartMu.Unlock()

	l2Mu.Lock()
	oldAnti := antispoofInstalled
	antispoofInstalled = true
	l2Mu.Unlock()
	oldMode := os.Getenv("PT_L2_ISOLATION")
	os.Setenv("PT_L2_ISOLATION", "enforce")

	vmsMu.Lock()
	vms[sandboxID] = &vmEntry{tapName: "pt-t-" + sandboxID, ip: ip}
	vmsMu.Unlock()

	return func() {
		proxyReg.Lock()
		delete(proxyReg.byIP, ip)
		delete(proxyReg.byTap, "pt-t-"+sandboxID)
		proxyReg.Unlock()
		if ln != nil {
			proxyStartMu.Lock()
			proxyLn = nil
			proxyStartMu.Unlock()
			_ = ln.Close()
		}
		l2Mu.Lock()
		antispoofInstalled = oldAnti
		l2Mu.Unlock()
		os.Setenv("PT_L2_ISOLATION", oldMode)
		vmsMu.Lock()
		delete(vms, sandboxID)
		vmsMu.Unlock()
		zeroizeSandbox(sandboxID, "test cleanup")
	}
}

// installTestLease opens a real bundle and installs it, exactly as the lease
// path does — so what the tests exercise is the production install, not a
// hand-built struct.
func installTestLease(t *testing.T, pub []byte, sandboxID string, epoch int64, ttl int64) {
	t.Helper()
	notAfter := time.Now().Add(time.Duration(ttl) * time.Second).UTC().Format(time.RFC3339)
	b := sealForTest(t, pub, hostID, sandboxID, epoch, notAfter, ttl,
		testPayload(sandboxID, epoch, map[string]string{testPlaceholder: "the-credential"}))
	applyLeaseItems([]leaseItem{{SandboxID: sandboxID, Status: "ok", Epoch: epoch, Bundle: b}}, time.Now())
	if !secretsArmed(sandboxID) {
		t.Fatal("the lease did not arm")
	}
}

func TestArmedLeaseIsHealthyAndLookupIsKeyedOnTheSandbox(t *testing.T) {
	useTestArena(t)
	pub := sealingForBundleTests(t)
	oldID := hostID
	hostID = "host_h"
	defer func() { hostID = oldID }()
	defer armableSandbox(t, "sbx_h", "10.42.9.1")()
	installTestLease(t, pub, "sbx_h", 1, 600)

	if ok, why := secretsHealthy("sbx_h"); !ok {
		t.Fatalf("a freshly armed lease is not healthy: %s", why)
	}
	if blocked, why := secretsBlocked("sbx_h", false); blocked {
		t.Fatalf("a healthy sandbox is blocked: %s", why)
	}

	var got string
	if !secretLookup("sbx_h", testPlaceholder, func(v SecretBindingView, b []byte) { got = string(b) }) {
		t.Fatal("secretLookup missed its own placeholder")
	}
	if got != "the-credential" {
		t.Fatalf("secretLookup returned %q", got)
	}
	// The pair is the key. Another sandbox replaying this placeholder gets
	// nothing — otherwise a guest that observes a neighbour's placeholder gets
	// the neighbour's credential written onto its request.
	if secretLookup("sbx_other", testPlaceholder, func(SecretBindingView, []byte) {}) {
		t.Fatal("a placeholder resolved for a sandbox that does not hold it")
	}
	if secretLookup("sbx_h", testPlaceholder2, func(SecretBindingView, []byte) {}) {
		t.Fatal("an unarmed placeholder resolved")
	}
}

// Condition 6. The proxy identifies a tenant by source IP and nothing else; if
// anti-spoof is off, a guest that forges its neighbour's IP+MAC gets the
// neighbour's credential written onto ITS request, with no placeholder needed.
func TestAntispoofFlipZeroizes(t *testing.T) {
	useTestArena(t)
	pub := sealingForBundleTests(t)
	oldID := hostID
	hostID = "host_anti"
	defer func() { hostID = oldID }()
	defer armableSandbox(t, "sbx_a", "10.42.9.2")()
	installTestLease(t, pub, "sbx_a", 1, 600)

	for _, tc := range []struct {
		name string
		set  func()
		undo func()
	}{
		{"anti-spoof disarmed", func() { l2Mu.Lock(); antispoofInstalled = false; l2Mu.Unlock() },
			func() { l2Mu.Lock(); antispoofInstalled = true; l2Mu.Unlock() }},
		{"L2 in audit mode", func() { os.Setenv("PT_L2_ISOLATION", "audit") },
			func() { os.Setenv("PT_L2_ISOLATION", "enforce") }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			installTestLease(t, pub, "sbx_a", 1, 600)
			tc.set()
			if ok, _ := secretsHealthy("sbx_a"); ok {
				tc.undo()
				t.Fatalf("%s did not make the sandbox unhealthy", tc.name)
			}
			if blocked, _ := secretsBlocked("sbx_a", false); !blocked {
				tc.undo()
				t.Fatalf("%s did not fail the sandbox closed", tc.name)
			}
			secretSweep()
			if secretsArmed("sbx_a") {
				tc.undo()
				t.Fatalf("%s did not zeroize the credential", tc.name)
			}
			tc.undo()
		})
	}
}

func TestListenerAndProxyEntryAreHealthConditions(t *testing.T) {
	useTestArena(t)
	pub := sealingForBundleTests(t)
	oldID := hostID
	hostID = "host_le"
	defer func() { hostID = oldID }()
	cleanup := armableSandbox(t, "sbx_le", "10.42.9.3")
	defer cleanup()
	installTestLease(t, pub, "sbx_le", 1, 600)

	proxyStartMu.Lock()
	saved := proxyLn
	proxyLn = nil
	proxyStartMu.Unlock()
	if ok, why := secretsHealthy("sbx_le"); ok {
		t.Fatal("an unbound proxy listener was reported healthy")
	} else if !strings.Contains(why, "listener") {
		t.Fatalf("wrong reason: %s", why)
	}
	proxyStartMu.Lock()
	proxyLn = saved
	proxyStartMu.Unlock()

	proxyReg.Lock()
	ent := proxyReg.byIP["10.42.9.3"]
	delete(proxyReg.byIP, "10.42.9.3")
	proxyReg.Unlock()
	if ok, why := secretsHealthy("sbx_le"); ok {
		t.Fatal("a sandbox with no proxy registry entry was reported healthy")
	} else if !strings.Contains(why, "registry") {
		t.Fatalf("wrong reason: %s", why)
	}
	proxyReg.Lock()
	proxyReg.byIP["10.42.9.3"] = ent
	proxyReg.Unlock()
}

// The epoch the lease was armed under must match what the CP last asserted.
// The heartbeat feeds this every 5 s, so it is the fastest revocation signal.
func TestEpochMismatchFromTheHeartbeatZeroizes(t *testing.T) {
	useTestArena(t)
	pub := sealingForBundleTests(t)
	oldID := hostID
	hostID = "host_ep"
	defer func() { hostID = oldID }()
	defer armableSandbox(t, "sbx_ep", "10.42.9.4")()
	installTestLease(t, pub, "sbx_ep", 7, 600)

	if ok, _ := secretsHealthy("sbx_ep"); !ok {
		t.Fatal("armed lease is unhealthy before the epoch moves")
	}
	noteCPEpochs(map[string]int64{"sbx_ep": 8})
	if ok, why := secretsHealthy("sbx_ep"); ok {
		t.Fatal("a superseded epoch was reported healthy")
	} else if !strings.Contains(why, "superseded") {
		t.Fatalf("wrong reason: %s", why)
	}
	secretSweep()
	if secretsArmed("sbx_ep") {
		t.Fatal("an epoch bump did not zeroize the credential")
	}
}

// A lease whose bindings the applied policy cannot protect must never be
// installed: secretBindingsFor would answer, the proxy would build an armed set,
// and the credential would be substituted onto a connection about to splice.
func TestALeaseIsNotArmedWhenThePolicyCannotProtectIt(t *testing.T) {
	useTestArena(t)
	pub := sealingForBundleTests(t)
	oldID := hostID
	hostID = "host_np"
	defer func() { hostID = oldID }()

	// No proxy entry at all → no policy → refuse.
	notAfter := time.Now().Add(10 * time.Minute).UTC().Format(time.RFC3339)
	b := sealForTest(t, pub, hostID, "sbx_np", 1, notAfter, 600,
		testPayload("sbx_np", 1, map[string]string{testPlaceholder: "v"}))
	applyLeaseItems([]leaseItem{{SandboxID: "sbx_np", Status: "ok", Epoch: 1, Bundle: b}}, time.Now())
	if secretsArmed("sbx_np") {
		t.Fatal("a lease was armed for a sandbox with no egress policy")
	}
}

// ---------------------------------------------------------------------------
// zeroize triggers
// ---------------------------------------------------------------------------

func TestExpiryZeroizes(t *testing.T) {
	useTestArena(t)
	pub := sealingForBundleTests(t)
	oldID := hostID
	hostID = "host_x"
	defer func() { hostID = oldID }()
	defer armableSandbox(t, "sbx_x", "10.42.9.5")()
	installTestLease(t, pub, "sbx_x", 1, 600)

	secretStore.Lock()
	secretStore.leases["sbx_x"].expiry = time.Now().Add(-time.Second)
	secretStore.Unlock()

	if secretsArmed("sbx_x") {
		t.Fatal("an expired lease still reports armed")
	}
	if secretLookup("sbx_x", testPlaceholder, func(SecretBindingView, []byte) {}) {
		t.Fatal("an expired lease still resolved a placeholder")
	}
	secretSweep()
	secretStore.RLock()
	_, still := secretStore.leases["sbx_x"]
	secretStore.RUnlock()
	if still {
		t.Fatal("the sweep did not drop the expired lease")
	}
}

func TestDeniedItemZeroizes(t *testing.T) {
	useTestArena(t)
	pub := sealingForBundleTests(t)
	oldID := hostID
	hostID = "host_d"
	defer func() { hostID = oldID }()
	defer armableSandbox(t, "sbx_d", "10.42.9.6")()
	installTestLease(t, pub, "sbx_d", 1, 600)

	applyLeaseItems([]leaseItem{{SandboxID: "sbx_d", Status: "denied", Reason: "not-entitled"}}, time.Now())
	if secretsArmed("sbx_d") {
		t.Fatal("a per-item denial did not zeroize")
	}
}

func TestSandboxNoLongerRunningZeroizes(t *testing.T) {
	useTestArena(t)
	pub := sealingForBundleTests(t)
	oldID := hostID
	hostID = "host_g"
	defer func() { hostID = oldID }()
	cleanup := armableSandbox(t, "sbx_g", "10.42.9.7")
	defer cleanup()
	installTestLease(t, pub, "sbx_g", 1, 600)

	vmsMu.Lock()
	delete(vms, "sbx_g")
	vmsMu.Unlock()
	secretSweep()
	if secretsArmed("sbx_g") {
		t.Fatal("a sandbox that left this host kept its credential")
	}
}

// 403/410 are host-level: the CP has said this host may not hold credentials at
// all, so it applies to every sandbox and not just the batch that got the code.
func TestHostLevelRefusalZeroizesEverything(t *testing.T) {
	useTestArena(t)
	pub := sealingForBundleTests(t)
	oldID, oldURL := hostID, cpURL
	hostID = "host_403"
	defer func() { hostID, cpURL = oldID, oldURL }()
	defer armableSandbox(t, "sbx_p", "10.42.9.8")()
	defer armableSandbox(t, "sbx_q", "10.42.9.9")()
	installTestLease(t, pub, "sbx_p", 1, 600)
	installTestLease(t, pub, "sbx_q", 1, 600)

	for _, code := range []int{http.StatusForbidden, http.StatusGone} {
		installTestLease(t, pub, "sbx_p", 1, 600)
		installTestLease(t, pub, "sbx_q", 1, 600)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(code)
			_, _ = w.Write([]byte(`{"error":"nope"}`))
		}))
		cpURL = srv.URL
		if err := leaseOnce(context.Background(), []string{"sbx_p", "sbx_q"}); err == nil {
			t.Fatalf("%d was not reported as an error", code)
		}
		srv.Close()
		if secretsArmed("sbx_p") || secretsArmed("sbx_q") {
			t.Fatalf("%d did not zeroize every sandbox on the host", code)
		}
	}
}

// A transient CP failure must NOT strip credentials: expiry is already the
// bound on how long a partitioned host keeps serving, and zeroizing on a blip
// turns every network hiccup into a fleet-wide outage.
func TestATransientFailureDoesNotZeroize(t *testing.T) {
	useTestArena(t)
	pub := sealingForBundleTests(t)
	oldID, oldURL := hostID, cpURL
	hostID = "host_t"
	defer func() { hostID, cpURL = oldID, oldURL }()
	defer armableSandbox(t, "sbx_t", "10.42.9.10")()
	installTestLease(t, pub, "sbx_t", 1, 600)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer srv.Close()
	cpURL = srv.URL
	if err := leaseOnce(context.Background(), []string{"sbx_t"}); err == nil {
		t.Fatal("502 was not reported as an error")
	}
	if !secretsArmed("sbx_t") {
		t.Fatal("a transient control-plane failure stripped a live credential")
	}
	// 423 (sealing soak) is the same: retryable, never a reason to strip.
	srv423 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusLocked)
	}))
	defer srv423.Close()
	cpURL = srv423.URL
	_ = leaseOnce(context.Background(), []string{"sbx_t"})
	if !secretsArmed("sbx_t") {
		t.Fatal("a 423 during the sealing soak stripped a live credential")
	}
}

// ---------------------------------------------------------------------------
// renewal schedule
// ---------------------------------------------------------------------------

func TestLeaseBackoffSchedule(t *testing.T) {
	want := []time.Duration{time.Second, 2 * time.Second, 4 * time.Second, 8 * time.Second, 16 * time.Second, 30 * time.Second, 30 * time.Second}
	d := time.Duration(0)
	for i, w := range want {
		d = nextLeaseBackoff(d)
		if d != w {
			t.Fatalf("backoff step %d = %s, want %s", i, d, w)
		}
	}
}

func TestRenewFloorScalesWithTheIssuedWindow(t *testing.T) {
	if got := (&secretLease{ttl: 3600 * time.Second}).renewFloor(); got != secretRenewWindow {
		t.Fatalf("a long window renews at %s, want the %s cap", got, secretRenewWindow)
	}
	if got := (&secretLease{ttl: 60 * time.Second}).renewFloor(); got != 30*time.Second {
		t.Fatalf("a 60s window renews at %s, want 30s — otherwise every lease is permanently 'about to expire' and is re-sealed on every tick", got)
	}
}

// `have` is what lets the CP answer `unchanged` and skip re-sealing. It must be
// asserted while the lease is comfortable and DROPPED once it is close to
// expiry, so a CP that cannot re-arm still produces a fresh bundle.
func TestHaveIsAssertedUntilTheLeaseIsCloseToExpiry(t *testing.T) {
	useTestArena(t)
	pub := sealingForBundleTests(t)
	oldID, oldURL := hostID, cpURL
	hostID = "host_have"
	defer func() { hostID, cpURL = oldID, oldURL }()
	defer armableSandbox(t, "sbx_hv", "10.42.9.11")()
	installTestLease(t, pub, "sbx_hv", 5, 600)

	var seen []leaseRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req leaseRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		seen = append(seen, req)
		_, _ = w.Write([]byte(`{"items":[]}`))
	}))
	defer srv.Close()
	cpURL = srv.URL

	if err := leaseOnce(context.Background(), []string{"sbx_hv"}); err != nil {
		t.Fatal(err)
	}
	if seen[0].Have["sbx_hv"] != 5 {
		t.Fatalf("a comfortable lease did not assert have: %+v", seen[0].Have)
	}

	secretStore.Lock()
	secretStore.leases["sbx_hv"].expiry = time.Now().Add(10 * time.Second)
	secretStore.Unlock()
	if err := leaseOnce(context.Background(), []string{"sbx_hv"}); err != nil {
		t.Fatal(err)
	}
	if _, ok := seen[1].Have["sbx_hv"]; ok {
		t.Fatal("a lease inside the renewal window still asserted have — against a CP that does not re-arm, it would expire while the host insists it already has it")
	}
}

// `unchanged` re-arms the plaintext already held, through the same skew check.
func TestUnchangedReArmsThroughTheSameSkewCheck(t *testing.T) {
	useTestArena(t)
	pub := sealingForBundleTests(t)
	oldID := hostID
	hostID = "host_un"
	defer func() { hostID = oldID }()
	defer armableSandbox(t, "sbx_un", "10.42.9.12")()
	installTestLease(t, pub, "sbx_un", 3, 300)

	secretStore.RLock()
	before := secretStore.leases["sbx_un"].expiry
	secretStore.RUnlock()

	resp := leaseResponse{
		Unchanged:  []leaseItem{{SandboxID: "sbx_un", Epoch: 3}},
		NotAfter:   time.Now().Add(900 * time.Second).UTC().Format(time.RFC3339),
		TTLSeconds: 900,
	}
	applyLeaseItems(resp.normalize(), time.Now())
	secretStore.RLock()
	after := secretStore.leases["sbx_un"].expiry
	secretStore.RUnlock()
	if !after.After(before) {
		t.Fatalf("unchanged did not extend the lease (%s → %s)", before, after)
	}

	// A skewed window must be refused, not silently taken.
	resp.NotAfter = time.Now().Add(2 * time.Hour).UTC().Format(time.RFC3339)
	resp.TTLSeconds = 900
	applyLeaseItems(resp.normalize(), time.Now())
	secretStore.RLock()
	third := secretStore.leases["sbx_un"].expiry
	secretStore.RUnlock()
	if third.After(after) {
		t.Fatal("a window implying >60s of skew was accepted on the unchanged path — the skew refusal must apply to both paths")
	}

	// An epoch the host does not hold must not re-arm anything.
	resp = leaseResponse{
		Unchanged:  []leaseItem{{SandboxID: "sbx_un", Epoch: 99}},
		NotAfter:   time.Now().Add(1800 * time.Second).UTC().Format(time.RFC3339),
		TTLSeconds: 1800,
	}
	applyLeaseItems(resp.normalize(), time.Now())
	secretStore.RLock()
	fourth := secretStore.leases["sbx_un"].expiry
	secretStore.RUnlock()
	if fourth.After(third) {
		t.Fatal("an unchanged for an epoch the host does not hold extended the lease")
	}
}

func TestLeaseResponseNormalizeAcceptsBothShapes(t *testing.T) {
	flat := leaseResponse{Items: []leaseItem{{SandboxID: "a", Status: "ok"}, {SandboxID: "b", Status: "denied"}}}
	split := leaseResponse{
		Leases:    []leaseItem{{SandboxID: "a", Bundle: &sealedBundle{}}},
		Revoked:   []leaseItem{{SandboxID: "b"}},
		Unchanged: []leaseItem{{SandboxID: "c"}},
		NotAfter:  "2026-01-01T00:00:00Z", TTLSeconds: 300,
	}
	if got := flat.normalize(); len(got) != 2 || got[0].Status != "ok" || got[1].Status != "denied" {
		t.Fatalf("flat shape: %+v", got)
	}
	got := split.normalize()
	if len(got) != 3 {
		t.Fatalf("split shape produced %d items", len(got))
	}
	byID := map[string]leaseItem{}
	for _, it := range got {
		byID[it.SandboxID] = it
	}
	if byID["a"].Status != "ok" || byID["b"].Status != "denied" || byID["c"].Status != "unchanged" {
		t.Fatalf("split shape statuses: %+v", byID)
	}
	if byID["c"].NotAfter != "2026-01-01T00:00:00Z" || byID["c"].TTLSeconds != 300 {
		t.Fatal("the response-level window was not pushed down onto an unchanged item, so it can never re-arm")
	}
}

// A batch larger than the CP's cap must be paged, not sent whole — the CP
// rejects an oversize batch and the host would lose every lease in it.
func TestLeaseBatchesArePagedAtTheControlPlaneCap(t *testing.T) {
	useTestArena(t)
	sealingForBundleTests(t)
	oldID, oldURL := hostID, cpURL
	hostID = "host_batch"
	defer func() { hostID, cpURL = oldID, oldURL }()

	var sizes []int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req leaseRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		sizes = append(sizes, len(req.SandboxIDs))
		_, _ = w.Write([]byte(`{"items":[]}`))
	}))
	defer srv.Close()
	cpURL = srv.URL

	ids := make([]string, 150)
	for i := range ids {
		ids[i] = "sbx_" + string(rune('a'+i%26)) + string(rune('a'+i/26))
	}
	if err := leaseOnce(context.Background(), ids); err != nil {
		t.Fatal(err)
	}
	if len(sizes) != 3 || sizes[0] != leaseBatchMax || sizes[1] != leaseBatchMax || sizes[2] != 150-2*leaseBatchMax {
		t.Fatalf("batching = %v, want [%d %d %d]", sizes, leaseBatchMax, leaseBatchMax, 150-2*leaseBatchMax)
	}
}

// ---------------------------------------------------------------------------
// hydration / fail-closed
// ---------------------------------------------------------------------------

func TestUnhydratedSandboxFailsClosed(t *testing.T) {
	markHydrationPending([]string{"sbx_hy"})
	defer func() { markPolicyHydrated("sbx_hy"); markLeaseHydrated("sbx_hy") }()

	blocked, why := secretsBlocked("sbx_hy", false)
	if !blocked {
		t.Fatal("a sandbox recovered after a restart must fail closed until BOTH halves are back")
	}
	if !strings.Contains(why, "unhydrated") {
		t.Fatalf("reason %q does not name the state", why)
	}

	markPolicyHydrated("sbx_hy")
	if blocked, why = secretsBlocked("sbx_hy", false); !blocked || !strings.Contains(why, "lease") {
		t.Fatalf("policy alone must not clear the gate (blocked=%v why=%q)", blocked, why)
	}
	markLeaseHydrated("sbx_hy")
	if blocked, _ = secretsBlocked("sbx_hy", false); blocked {
		t.Fatal("both halves hydrated but the sandbox still fails closed")
	}
	if len(pendingHydrationIDs()) != 0 {
		t.Fatal("a fully hydrated sandbox must leave the map, so the hot-path lookup stays O(1) on an empty map")
	}
}

// A sandbox that never had secrets is not in the map and must not be blocked —
// unless the rule for the request in hand carries a placeholder, which means the
// request WOULD have carried a credential and nothing is armed to supply it.
// That third state is where an expired lease lands once secretSweep deletes it,
// and the two map lookups cannot see it.
func TestAnOrdinarySandboxIsNeverBlocked(t *testing.T) {
	if blocked, why := secretsBlocked("sbx_ordinary", false); blocked {
		t.Fatalf("a sandbox with no secrets was blocked: %s", why)
	}
	if blocked, _ := secretsBlocked("sbx_ordinary", true); !blocked {
		t.Fatal("a policy that still carries a placeholder with nothing armed must fail closed, not forward bare")
	}
}

// Once the heartbeat tells the host which sandboxes have secrets, the reconcile
// stops asking about the ones that do not — otherwise every host runs a full
// authz chain per sandbox per tick, forever, for a fleet where almost nothing
// has a binding.
func TestLeaseSetNarrowsOnceTheHeartbeatFeedsEpochs(t *testing.T) {
	secretStore.Lock()
	oldFeed := secretStore.cpEpochFeed
	secretStore.cpEpochFeed = false
	delete(secretStore.cpEpoch, "sbx_with")
	delete(secretStore.cpEpoch, "sbx_without")
	secretStore.Unlock()
	defer func() {
		secretStore.Lock()
		secretStore.cpEpochFeed = oldFeed
		delete(secretStore.cpEpoch, "sbx_with")
		delete(secretStore.cpEpoch, "sbx_without")
		secretStore.Unlock()
	}()

	all := []string{"sbx_with", "sbx_without"}
	if got := leaseWorthAsking(all); len(got) != 2 {
		t.Fatalf("with no heartbeat feed the set must stay complete, got %v", got)
	}
	// A nil map is "this CP has no such field" and must NOT arm the narrowing.
	noteCPEpochFeed(nil)
	if got := leaseWorthAsking(all); len(got) != 2 {
		t.Fatalf("a nil heartbeat field narrowed the set, got %v", got)
	}

	noteCPEpochFeed(map[string]int64{"sbx_with": 3})
	got := leaseWorthAsking(all)
	if len(got) != 1 || got[0] != "sbx_with" {
		t.Fatalf("narrowed set = %v, want [sbx_with]", got)
	}
	// An unhydrated sandbox stays in the set even with no epoch, or a restart
	// would never resolve it and it would fail closed forever.
	markHydrationPending([]string{"sbx_without"})
	defer func() { markPolicyHydrated("sbx_without"); markLeaseHydrated("sbx_without") }()
	if got := leaseWorthAsking(all); len(got) != 2 {
		t.Fatalf("an unhydrated sandbox was dropped from the reconcile set: %v", got)
	}
}
