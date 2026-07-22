package main

// Per-sandbox egress firewall via nftables.
//
// Each sandbox gets its own nft chain (named after its TAP) hooked into the
// inet platinum_filter forward chain. Rules apply to traffic LEAVING the
// sandbox (iifname == tap). Cross-tenant isolation is NOT this file's job and
// is not the 03-network.sh drop either: it is enforced by table bridge
// pt_l2_v1 (the switched path, which no ip-layer rule ever sees) plus chain
// inet platinum_filter pt_xtenant (the routed-via-gateway path), both installed
// and re-verified by the host-agent. See l2iso.go. What this file adds is
// per-sandbox outbound CIDR allow/deny.
//
//   mode="allow", cidrs=["10.0.0.0/8"]   deny those cidrs, allow everything else
//   mode="deny",  cidrs=["0.0.0.0/0"]    deny everything (kill all egress)
//   mode="deny",  cidrs=["1.1.1.1/32"]   only allow 1.1.1.1, deny everything else

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/exec"
	"strings"
	"sync"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/netguard"
)

// ---------------------------------------------------------------------------
// Always-on metadata / link-local guard.
//
// The per-sandbox chains below are opt-in AND match on `ip saddr`, so a guest
// that spoofs its source address evades its own policy (see the anti-spoof note
// at the bottom of applyEgressPolicy). The guard chain closes that: it is a
// SECOND base chain on the forward hook at priority -10, so it is evaluated
// before the priority-0 forward chain no matter what order the per-sandbox
// jumps were inserted in, and every rule matches on DESTINATION only, which a
// guest cannot spoof.
//
// Host-originated traffic traverses the OUTPUT hook, never FORWARD, so an
// unqualified forward-hook drop cannot break the host's own metadata access.
// The rules are deliberately not qualified by iifname either: at the IP forward
// hook the iif is the bridge (pt-br0), never the TAP.
//
// Ships in counter-only mode by default. PT_EGRESS_GUARD_MODE=drop enforces;
// PT_EGRESS_GUARD=off is the kill switch.
// ---------------------------------------------------------------------------

const guardChain = netguard.ChainName

var (
	egressGuardMu   sync.Mutex
	guardLastSpec   string
	guardOffLogged  bool
	guardBadModeLog bool
)

// guardMode reads the enforcement mode from the environment.
func guardMode() string {
	raw := os.Getenv("PT_EGRESS_GUARD_MODE")
	mode, ok := netguard.NormalizeMode(raw)
	if !ok && !guardBadModeLog {
		guardBadModeLog = true
		log.Printf("[host-agent] WARN PT_EGRESS_GUARD_MODE=%q not understood, using counter", raw)
	}
	return mode
}

// guardListRules returns the guard chain's current rules, normalised so they
// compare equal to what netguard.Rules builds.
func guardListRules() ([]string, error) {
	out, err := exec.Command("nft", "list", "chain", "inet", "platinum_filter", guardChain).Output()
	if err != nil {
		return nil, err
	}
	var rules []string
	for _, line := range strings.Split(string(out), "\n") {
		l := strings.TrimSpace(line)
		if l == "" || l == "}" || strings.HasPrefix(l, "table ") ||
			strings.HasPrefix(l, "chain ") || strings.HasPrefix(l, "type ") {
			continue
		}
		rules = append(rules, netguard.NormalizeRule(l))
	}
	return rules, nil
}

// guardChainSpecOK reports whether the guard chain exists and, if so, whether
// its base-chain spec is the one we want. `nft add chain` does NOT update an
// existing chain that has a different hook/priority, so without this check any
// future priority change would silently never land on an upgraded host.
func guardChainSpecOK() (exists bool, specOK bool) {
	out, err := exec.Command("nft", "-j", "list", "chain", "inet", "platinum_filter", guardChain).Output()
	if err != nil {
		return false, false
	}
	var doc struct {
		Nftables []struct {
			Chain *struct {
				Type string `json:"type"`
				Hook string `json:"hook"`
				Prio *int   `json:"prio"`
			} `json:"chain"`
		} `json:"nftables"`
	}
	if json.Unmarshal(out, &doc) != nil {
		return false, false
	}
	for _, e := range doc.Nftables {
		if e.Chain == nil {
			continue
		}
		if e.Chain.Prio == nil {
			// Regular (non-base) chain squatting on the name.
			return true, false
		}
		return true, e.Chain.Type == "filter" && e.Chain.Hook == "forward" && *e.Chain.Prio == netguard.Priority
	}
	return false, false
}

// ensureEgressGuard installs (and self-heals) the guard chain. Idempotent and
// safe to call from both the 60s ticker and the CP command path.
func ensureEgressGuard() error {
	egressGuardMu.Lock()
	defer egressGuardMu.Unlock()

	// Kill switch, read on EVERY call so host.env plus a restart is a 30-second
	// mitigation. Without it, backing out a bad rule would need a fleet-wide
	// binary rollback, because the 60s loop re-applies it.
	if strings.EqualFold(strings.TrimSpace(os.Getenv("PT_EGRESS_GUARD")), "off") {
		if !guardOffLogged {
			guardOffLogged = true
			log.Printf("[host-agent] egress guard DISABLED (PT_EGRESS_GUARD=off)")
		}
		return nil
	}

	// The table is created by 01-bootstrap.sh's /etc/nftables.conf, not by us.
	// After an operator's `nft flush ruleset` it is gone and every `add chain`
	// would fail forever, so re-create it first. Idempotent.
	exec.Command("nft", "add", "table", "inet", "platinum_filter").Run()

	exists, specOK := guardChainSpecOK()
	if exists && !specOK {
		if out, err := exec.Command("nft", "delete", "chain", "inet", "platinum_filter", guardChain).CombinedOutput(); err != nil {
			return fmt.Errorf("delete stale guard chain: %w: %s", err, bytes.TrimSpace(out))
		}
		exists = false
	}
	if !exists {
		spec := fmt.Sprintf("{ type filter hook forward priority %d ; policy accept ; }", netguard.Priority)
		if out, err := exec.Command("nft", "add", "chain", "inet", "platinum_filter", guardChain, spec).CombinedOutput(); err != nil {
			return fmt.Errorf("add guard chain: %w: %s", err, bytes.TrimSpace(out))
		}
	}

	mode := guardMode()
	want, skipped := netguard.Rules(mode, bridgeSubnet, netguard.ParseCIDRList(os.Getenv("PT_EGRESS_BLOCK_CIDRS")))
	for _, s := range skipped {
		// Skip, never abort: one bad operator entry must not take the whole
		// guard down.
		log.Printf("[host-agent] WARN egress guard: ignoring invalid PT_EGRESS_BLOCK_CIDRS entry %q", s)
	}
	wantNorm := netguard.NormalizeRules(want)

	// LIST-COMPARE-REPAIR, not flush-rebuild: an unconditional flush every 60s
	// means a real window, every minute, forever, on every host, where the
	// guard is absent.
	if have, err := guardListRules(); err == nil && equalStrings(have, wantNorm) {
		return nil
	}

	if out, err := exec.Command("nft", "flush", "chain", "inet", "platinum_filter", guardChain).CombinedOutput(); err != nil {
		return fmt.Errorf("flush guard chain: %w: %s", err, bytes.TrimSpace(out))
	}
	for _, r := range want {
		args := append([]string{"add", "rule", "inet", "platinum_filter", guardChain}, r...)
		if out, err := exec.Command("nft", args...).CombinedOutput(); err != nil {
			return fmt.Errorf("guard rule %v: %w: %s", r, err, bytes.TrimSpace(out))
		}
	}
	spec := mode + "|" + strings.Join(wantNorm, "|")
	if spec != guardLastSpec {
		guardLastSpec = spec
		log.Printf("[host-agent] egress guard installed: mode=%s rules=%d", mode, len(want))
	}
	return nil
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// applyEgressPolicy programs nftables to enforce a per-sandbox egress policy.
//
// We use a dedicated chain per sandbox (named after its TAP), hooked into the
// inet platinum_filter forward chain. Rules apply to traffic coming OUT of the
// sandbox (iifname == tap). Cross-tenant isolation is enforced elsewhere (table
// bridge pt_l2_v1 and chain pt_xtenant, both host-agent owned, see l2iso.go);
// this adds per-sandbox outbound CIDR allow/deny.
//
//	mode="allow", cidrs=["10.0.0.0/8"]      → deny those cidrs, allow everything else
//	mode="deny",  cidrs=["0.0.0.0/0"]       → deny everything (kill all egress)
//	mode="deny",  cidrs=["1.1.1.1/32"]      → only allow 1.1.1.1, deny everything else
func applyEgressPolicy(sandboxID, mode string, cidrs []string) error {
	// Best-effort: makes it structurally impossible for a per-sandbox chain to
	// exist without the always-on guard. Never fail the policy apply over it.
	if err := ensureEgressGuard(); err != nil {
		log.Printf("[host-agent] WARN egress guard: %v", err)
	}
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	vmsMu.Unlock()
	if !ok {
		return fmt.Errorf("sandbox %s not running on this host", sandboxID)
	}
	if mode != "allow" && mode != "deny" {
		return fmt.Errorf("mode must be allow|deny")
	}
	chain := egressChainName(v.tapName)
	// 1. Ensure chain exists, then flush its rules. `delete chain` (the
	// previous approach) FAILS SILENTLY when the chain still has a jump
	// rule pointing at it from forward — and we don't drop the jump until
	// step 5 below. Result: old rules stayed, new rules appended, both
	// policies in effect, first-match-wins → policy changes silently
	// degraded to "first one wins". `add chain` is idempotent in nft; `flush
	// chain` empties it. Two-step is correct + race-free.
	exec.Command("nft", "add", "chain", "inet", "platinum_filter", chain).Run()
	if out, err := exec.Command("nft", "flush", "chain", "inet", "platinum_filter", chain).CombinedOutput(); err != nil {
		return fmt.Errorf("flush chain: %w: %s", err, out)
	}
	// 2. Cross-tenant isolation — ALWAYS the first rule in the per-sandbox chain.
	// Drop anything destined to the sandbox /16 (i.e. another sandbox) BEFORE the
	// tenant's per-CIDR rules can green-light it. nft `accept` is terminal, so a
	// tenant policy like {mode:"allow",cidrs:[]} or {mode:"deny",cidrs:["10.42.0.0/16"]}
	// would otherwise green-light a neighbour from inside this chain. The
	// gateway (10.42.0.1) is host-local → INPUT hook, never this FORWARD chain,
	// so it needs no carve-out here.
	//
	// DEFENCE IN DEPTH ONLY. The authoritative cross-tenant drops are the
	// host-agent's: table bridge pt_l2_v1 for the switched path (which this
	// chain, and every other ip-layer rule, never sees) and chain pt_xtenant at
	// forward priority -20 for the routed path, ahead of every jump inserted
	// here.
	if out, err := exec.Command("nft", "add", "rule", "inet", "platinum_filter", chain,
		"ip", "daddr", bridgeSubnet, "drop").CombinedOutput(); err != nil {
		return fmt.Errorf("isolation drop: %w: %s", err, out)
	}
	// 3. Per-CIDR rules (external egress only — neighbor traffic already dropped).
	for _, cidr := range cidrs {
		var verdict string
		if mode == "allow" {
			verdict = "drop"
		} else {
			verdict = "accept"
		}
		args := []string{"add", "rule", "inet", "platinum_filter", chain, "ip", "daddr", cidr, verdict}
		if out, err := exec.Command("nft", args...).CombinedOutput(); err != nil {
			return fmt.Errorf("rule %s %s: %w: %s", cidr, verdict, err, out)
		}
	}
	// 4. Default verdict for traffic that didn't match any CIDR.
	def := "accept"
	if mode == "deny" {
		def = "drop"
	}
	if out, err := exec.Command("nft", "add", "rule", "inet", "platinum_filter", chain, def).CombinedOutput(); err != nil {
		return fmt.Errorf("default %s: %w: %s", def, err, out)
	}
	// 5. Hook chain into forward — INSERTED at the top so it runs BEFORE the
	// generic "iifname pt-br0 oifname ext accept" rule (which would otherwise
	// short-circuit the per-sandbox check). Cleanup first: remove any existing
	// jump rules for this sandbox (handle-based delete since nft has no
	// predicate-delete).
	//
	// Match by `ip saddr v.ip` rather than `iifname v.tapName`. When a packet
	// from the sandbox is routed out the bridge, the IP-layer forward chain
	// sees iif=pt-br0 (the bridge), NOT the TAP — even with br_netfilter
	// loaded, you need physiifname to recover the TAP name. Verified live
	// with counter rules: iifname=pt-clo-X matched 0 packets while
	// iifname=pt-br0 carried all traffic. IP-saddr match is bridge-mode
	// independent and matches the per-VM IP that allocIP() owns.
	//
	// Anti-spoof note: this match is only as trustworthy as the source address.
	// That is what the tap_ip / tap_mac sets in table bridge pt_l2_v1 are for —
	// they drop, at the bridge's prerouting hook, any frame whose source does
	// not match the address its TAP was allocated (see l2iso.go).
	//
	// Those rules are NOT always live. They are disarmed while any pt-* bridge
	// port has no binding (a VM recovery could not reach), and they are
	// counter-only under PT_L2_ISOLATION=audit. Both states are logged loudly
	// every cycle. While disarmed, a malicious guest can still forge a source
	// address and dodge its own egress policy; the cross-tenant drops are
	// unaffected either way.
	cleanExistingJumps(v.tapName, v.ip)
	if out, err := exec.Command("nft", "insert", "rule", "inet", "platinum_filter", "forward",
		"ip", "saddr", v.ip, "jump", chain).CombinedOutput(); err != nil {
		return fmt.Errorf("hook chain: %w: %s", err, out)
	}
	log.Printf("[host-agent] egress policy applied: sbx=%s tap=%s mode=%s cidrs=%v", sandboxID, v.tapName, mode, cidrs)
	return nil
}

// removeEgressJumps deletes any rule in the forward chain that jumps to the
// given per-sandbox egress chain. MUST run before `delete chain` at teardown:
// nft refuses to delete a chain that still has a jump referencing it, so the
// delete fails silently and BOTH the jump rule AND the chain leak. Because
// allocIP() recycles IPs, a new sandbox that later gets the freed IP would
// inherit the dead sandbox's `ip saddr <ip> jump egress_<tap>` rule — silent
// connectivity loss or a wrong egress policy. Matching by the jump's TARGET
// chain (not by ip/tap) needs only the tap name, so every teardownTAP caller
// is covered. The trailing space after the chain name avoids matching a
// longer chain that shares this one's prefix (egress_x vs egress_x10).
func removeEgressJumps(chain string) {
	out, err := exec.Command("nft", "-a", "list", "chain", "inet", "platinum_filter", "forward").Output()
	if err != nil {
		return
	}
	for _, line := range strings.Split(string(out), "\n") {
		if !strings.Contains(line, "jump "+chain+" ") {
			continue
		}
		hi := strings.Index(line, "# handle ")
		if hi < 0 {
			continue
		}
		handle := strings.TrimSpace(line[hi+len("# handle "):])
		exec.Command("nft", "delete", "rule", "inet", "platinum_filter", "forward", "handle", handle).Run()
	}
}

// egressChainName returns a stable nft chain name derived from a TAP name. nft
// chain names must be ≤ 32 chars and match [A-Za-z0-9_]+.
func egressChainName(tapName string) string {
	s := strings.ReplaceAll(tapName, "-", "_")
	if len(s) > 32 {
		s = s[:32]
	}
	return "egress_" + s
}

// cleanExistingJumps removes any rules in the forward chain that match
// either `iifname <tap> jump …` (legacy match — present on hosts upgraded
// from before the IP-saddr fix) OR `ip saddr <ip> … jump …` (the current
// match). Used before inserting a fresh jump so we don't accumulate
// duplicates across re-applies of the policy.
func cleanExistingJumps(tapName, ip string) {
	out, err := exec.Command("nft", "-a", "list", "chain", "inet", "platinum_filter", "forward").Output()
	if err != nil {
		return
	}
	for _, line := range strings.Split(string(out), "\n") {
		legacy := strings.Contains(line, "iifname \""+tapName+"\" jump ")
		current := ip != "" && strings.Contains(line, "ip saddr "+ip+" jump ")
		if !legacy && !current {
			continue
		}
		hi := strings.Index(line, "# handle ")
		if hi < 0 {
			continue
		}
		handle := strings.TrimSpace(line[hi+len("# handle "):])
		exec.Command("nft", "delete", "rule", "inet", "platinum_filter", "forward", "handle", handle).Run()
	}
}
