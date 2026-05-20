package main

// Per-sandbox egress firewall via nftables.
//
// Each sandbox gets its own nft chain (named after its TAP) hooked into the
// inet daytonah_filter forward chain. Rules apply to traffic LEAVING the
// sandbox (iifname == tap). Cross-tenant isolation is already enforced by the
// bridge↔bridge drop in 03-network.sh; this adds per-sandbox outbound CIDR
// allow/deny — same coverage as CubeVS's eBPF egress firewall, but in nft.
//
//   mode="allow", cidrs=["10.0.0.0/8"]   deny those cidrs, allow everything else
//   mode="deny",  cidrs=["0.0.0.0/0"]    deny everything (kill all egress)
//   mode="deny",  cidrs=["1.1.1.1/32"]   only allow 1.1.1.1, deny everything else

import (
	"fmt"
	"log"
	"os/exec"
	"strings"
)

// applyEgressPolicy programs nftables to enforce a per-sandbox egress policy.
//
// We use a dedicated chain per sandbox (named after its TAP), hooked into the
// inet daytonah_filter forward chain. Rules apply to traffic coming OUT of the
// sandbox (iifname == tap). This is the same threat-model coverage as CubeVS's
// eBPF egress firewall — cross-tenant isolation is already enforced by the
// bridge↔bridge drop in 03-network.sh; this adds per-sandbox outbound CIDR
// allow/deny.
//
//   mode="allow", cidrs=["10.0.0.0/8"]      → deny those cidrs, allow everything else
//   mode="deny",  cidrs=["0.0.0.0/0"]       → deny everything (kill all egress)
//   mode="deny",  cidrs=["1.1.1.1/32"]      → only allow 1.1.1.1, deny everything else
func applyEgressPolicy(sandboxID, mode string, cidrs []string) error {
	vmsMu.Lock(); v, ok := vms[sandboxID]; vmsMu.Unlock()
	if !ok { return fmt.Errorf("sandbox %s not running on this host", sandboxID) }
	if mode != "allow" && mode != "deny" { return fmt.Errorf("mode must be allow|deny") }
	chain := egressChainName(v.tapName)
	// 1. Drop any existing rules in our chain (idempotent).
	exec.Command("nft", "delete", "chain", "inet", "daytonah_filter", chain).Run()
	// 2. Create a fresh regular chain (no hook — we jump into it from forward).
	if out, err := exec.Command("nft", "add", "chain", "inet", "daytonah_filter", chain).CombinedOutput(); err != nil {
		return fmt.Errorf("create chain: %w: %s", err, out)
	}
	// 3. Per-CIDR rules.
	for _, cidr := range cidrs {
		var verdict string
		if mode == "allow" { verdict = "drop" } else { verdict = "accept" }
		args := []string{"add", "rule", "inet", "daytonah_filter", chain, "ip", "daddr", cidr, verdict}
		if out, err := exec.Command("nft", args...).CombinedOutput(); err != nil {
			return fmt.Errorf("rule %s %s: %w: %s", cidr, verdict, err, out)
		}
	}
	// 4. Default verdict for traffic that didn't match any CIDR.
	def := "accept"; if mode == "deny" { def = "drop" }
	if out, err := exec.Command("nft", "add", "rule", "inet", "daytonah_filter", chain, def).CombinedOutput(); err != nil {
		return fmt.Errorf("default %s: %w: %s", def, err, out)
	}
	// 5. Hook chain into forward — INSERTED at the top so it runs BEFORE the
	// generic "iifname dnah-br0 oifname ext accept" rule (which would otherwise
	// short-circuit the per-sandbox check). Cleanup first: remove any existing
	// jump rules for this TAP (handle-based delete since nft has no predicate-delete).
	cleanExistingJumps(v.tapName)
	if out, err := exec.Command("nft", "insert", "rule", "inet", "daytonah_filter", "forward",
		"iifname", v.tapName, "jump", chain).CombinedOutput(); err != nil {
		return fmt.Errorf("hook chain: %w: %s", err, out)
	}
	log.Printf("[host-agent] egress policy applied: sbx=%s tap=%s mode=%s cidrs=%v", sandboxID, v.tapName, mode, cidrs)
	return nil
}

// egressChainName returns a stable nft chain name derived from a TAP name. nft
// chain names must be ≤ 32 chars and match [A-Za-z0-9_]+.
func egressChainName(tapName string) string {
	s := strings.ReplaceAll(tapName, "-", "_")
	if len(s) > 32 { s = s[:32] }
	return "egress_" + s
}

// cleanExistingJumps removes any rules in the forward chain that match
// `iifname <tap> jump …`. Used before inserting a fresh jump so we don't
// accumulate duplicates across re-applies of the policy.
func cleanExistingJumps(tapName string) {
	out, err := exec.Command("nft", "-a", "list", "chain", "inet", "daytonah_filter", "forward").Output()
	if err != nil { return }
	for _, line := range strings.Split(string(out), "\n") {
		// Looking for: `iifname "tap-X" jump egress_tap_X # handle N`
		if !strings.Contains(line, "iifname \""+tapName+"\" jump ") { continue }
		hi := strings.Index(line, "# handle ")
		if hi < 0 { continue }
		handle := strings.TrimSpace(line[hi+len("# handle "):])
		exec.Command("nft", "delete", "rule", "inet", "daytonah_filter", "forward", "handle", handle).Run()
	}
}
