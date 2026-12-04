package main

import (
	"os"
	"strings"
	"testing"
)

func setFloodEnv(t *testing.T, kv map[string]string) {
	t.Helper()
	for _, k := range []string{envFloodNewConn, envFloodSyn, envFloodUDP, envFloodICMP, envFloodOther, envFloodMode} {
		t.Setenv(k, kv[k])
	}
}

func TestFloodLimitsOffByDefault(t *testing.T) {
	setFloodEnv(t, nil)
	l := floodLimitsFromEnv()
	if l.enabled() {
		t.Fatalf("unset flags must be off, got %+v", l)
	}
	if r := floodRules(l); r != nil {
		t.Fatalf("off must emit no rules, got %v", r)
	}
	if s := floodNftScript(l); s != "" {
		t.Fatalf("off must emit no script, got %q", s)
	}
}

func TestFloodLimitsBadValuesAreOff(t *testing.T) {
	setFloodEnv(t, map[string]string{envFloodUDP: "lots", envFloodSyn: "-5", envFloodICMP: "999999999999", envFloodNewConn: "0", envFloodOther: "1e3"})
	if l := floodLimitsFromEnv(); l.enabled() {
		t.Fatalf("invalid values must be off, got %+v", l)
	}
}

func TestFloodMode(t *testing.T) {
	for in, want := range map[string]string{"": floodModeDrop, "drop": floodModeDrop, " DROP ": floodModeDrop, "counter": floodModeCounter, "count": floodModeCounter, "rejcet": floodModeCounter} {
		setFloodEnv(t, map[string]string{envFloodUDP: "100", envFloodMode: in})
		if got := floodLimitsFromEnv().Mode; got != want {
			t.Errorf("mode %q: got %q want %q", in, got, want)
		}
	}
}

func TestFloodRulesDrop(t *testing.T) {
	l := floodLimits{NewConnPS: 200, SynPS: 300, UDPPPS: 10000, ICMPPPS: 50, Mode: floodModeDrop}
	rules := floodRules(l)
	if len(rules) != 8 {
		t.Fatalf("want 8 rules (4 kinds x 2 families), got %d", len(rules))
	}
	want := []string{
		"ptf-nc4-200-d-v1", "ptf-syn4-300-d-v1", "ptf-udp4-10000-d-v1", "ptf-icmp4-50-d-v1",
		"ptf-nc6-200-d-v1", "ptf-syn6-300-d-v1", "ptf-udp6-10000-d-v1", "ptf-icmp6-50-d-v1",
	}
	for i, r := range rules {
		if r.comment != want[i] {
			t.Errorf("rule %d comment %q want %q", i, r.comment, want[i])
		}
		if !strings.HasPrefix(r.body, `iifname "pt-br0" `) {
			t.Errorf("rule %d must match only guest traffic: %s", i, r.body)
		}
		if !strings.HasSuffix(r.body, " counter drop") {
			t.Errorf("rule %d must count then drop: %s", i, r.body)
		}
	}
	if !strings.Contains(rules[2].body, "meta l4proto udp update @udp4 { ip saddr limit rate over 10000/second burst 20000 packets } update @hit4 { ip saddr }") {
		t.Errorf("udp4 rule: %s", rules[2].body)
	}
	if !strings.Contains(rules[0].body, "ct state new ct status & confirmed == 0 update @nc4") {
		t.Errorf("newconn must count a connection's first packet only: %s", rules[0].body)
	}
	if !strings.Contains(rules[1].body, "tcp flags & (syn | ack) == syn") {
		t.Errorf("syn rule must not match SYN-ACK: %s", rules[1].body)
	}
	if !strings.Contains(rules[7].body, "icmpv6 type != { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert") {
		t.Errorf("icmp6 rule must leave neighbour discovery alone: %s", rules[7].body)
	}
	for _, r := range rules[4:] {
		if !strings.Contains(r.body, "meta nfproto ipv6 ip6 saddr != { ::, fe80::/10 } ") {
			t.Errorf("ipv6 rules must skip the unpinned sources :: and fe80::/10: %s", r.body)
		}
	}
}

func TestFloodRulesOther(t *testing.T) {
	rules := floodRules(floodLimits{OtherPPS: 1000, Mode: floodModeDrop})
	want := []struct{ comment, set, match string }{
		{"ptf-oth4-1000-d-v1", "oth4", "meta l4proto != { tcp, udp, icmp } update @oth4"},
		{"ptf-inv4-1000-d-v1", "oth4", "meta l4proto { tcp, udp, icmp } ct state invalid update @oth4"},
		{"ptf-oth6-1000-d-v1", "oth6", "meta l4proto != { tcp, udp, ipv6-icmp } update @oth6"},
		{"ptf-inv6-1000-d-v1", "oth6", "meta l4proto { tcp, udp, ipv6-icmp } ct state invalid update @oth6"},
	}
	if len(rules) != len(want) {
		t.Fatalf("want %d rules, got %d", len(want), len(rules))
	}
	for i, w := range want {
		if rules[i].comment != w.comment || rules[i].set != w.set || !strings.Contains(rules[i].body, w.match) {
			t.Errorf("rule %d: got %+v want %+v", i, rules[i], w)
		}
	}
	s := floodNftScript(floodLimits{OtherPPS: 1000, Mode: floodModeDrop})
	if strings.Count(s, "add set inet pt_flood oth4 ") != 1 || strings.Contains(s, "inv4 {") {
		t.Errorf("the two rules of a kind share one set:\n%s", s)
	}
	setFloodEnv(t, map[string]string{envFloodOther: "500"})
	if l := floodLimitsFromEnv(); !l.enabled() || l.OtherPPS != 500 {
		t.Errorf("PT_VM_FLOOD_OTHER_PPS alone must turn the guard on: %+v", l)
	}
}

func TestFloodRulesCounterModeNeverDrops(t *testing.T) {
	rules := floodRules(floodLimits{UDPPPS: 100, Mode: floodModeCounter})
	if len(rules) != 2 {
		t.Fatalf("one kind set: want 2 rules, got %d", len(rules))
	}
	for _, r := range rules {
		if strings.Contains(r.body, "drop") || !strings.HasSuffix(r.body, " counter") {
			t.Errorf("counter mode must not drop: %s", r.body)
		}
		if !strings.Contains(r.comment, "-c-") {
			t.Errorf("mode must be in the comment so a mode change rebuilds: %s", r.comment)
		}
	}
}

func TestFloodScript(t *testing.T) {
	s := floodNftScript(floodLimits{SynPS: 300, UDPPPS: 10000, Mode: floodModeDrop})
	for _, want := range []string{
		"add table inet pt_flood\ndelete table inet pt_flood\nadd table inet pt_flood\n",
		"add set inet pt_flood syn4 { type ipv4_addr; size 65536; flags dynamic,timeout; timeout 1m; }",
		"add set inet pt_flood udp6 { type ipv6_addr; size 65536; flags dynamic,timeout; timeout 1m; }",
		"add set inet pt_flood hit4 { type ipv4_addr; size 65536; flags dynamic,timeout; timeout 10m; counter; }",
		"add chain inet pt_flood ptf_pre { type filter hook prerouting priority -150; policy accept; }",
		`comment "ptf-udp6-10000-d-v1"`,
	} {
		if !strings.Contains(s, want) {
			t.Errorf("script missing %q:\n%s", want, s)
		}
	}
	if strings.Contains(s, "nc4") || strings.Contains(s, "icmp4") {
		t.Errorf("unset kinds must have no set or rule:\n%s", s)
	}
	if os.Getenv("FLOOD_PRINT") != "" {
		t.Log("\n" + floodNftScript(floodLimits{NewConnPS: 200, SynPS: 300, UDPPPS: 10000, ICMPPPS: 50, Mode: floodModeDrop}))
	}
}

// floodListing is `nft -j list table inet pt_flood` as nft 1.0.9 prints it
// (trimmed to what the parser reads).
const floodListing = `{"nftables": [{"metainfo": {"version": "1.0.9", "release_name": "Old Doc Yak #3", "json_schema_version": 1}},
{"table": {"family": "inet", "name": "pt_flood", "handle": 9}},
{"set": {"family": "inet", "name": "udp4", "table": "pt_flood", "type": "ipv4_addr", "handle": 1, "size": 65536, "flags": ["timeout", "dynamic"], "timeout": 60}},
{"set": {"family": "inet", "name": "hit4", "table": "pt_flood", "type": "ipv4_addr", "handle": 3, "size": 65536, "flags": ["timeout", "dynamic"], "timeout": 600, "stmt": [{"counter": null}],
  "elem": [{"elem": {"val": "10.42.0.7", "timeout": 600, "expires": 588, "counter": {"packets": 1234, "bytes": 99}}}]}},
{"set": {"family": "inet", "name": "hit6", "table": "pt_flood", "type": "ipv6_addr", "handle": 4, "size": 65536, "flags": ["timeout", "dynamic"], "timeout": 600}},
{"chain": {"family": "inet", "table": "pt_flood", "name": "ptf_pre", "handle": 5, "type": "filter", "hook": "prerouting", "prio": -150, "policy": "accept"}},
{"rule": {"family": "inet", "table": "pt_flood", "chain": "ptf_pre", "handle": 6, "comment": "ptf-udp4-10000-d-v1", "expr": [{"match": {"op": "==", "left": {"meta": {"key": "iifname"}}, "right": "pt-br0"}}, {"counter": {"packets": 1234, "bytes": 99}}, {"drop": null}]}},
{"rule": {"family": "inet", "table": "pt_flood", "chain": "ptf_pre", "handle": 7, "comment": "ptf-udp6-10000-d-v1", "expr": [{"counter": {"packets": 0, "bytes": 0}}, {"drop": null}]}}
]}`

func TestParseFloodState(t *testing.T) {
	st, err := parseFloodState([]byte(floodListing))
	if err != nil {
		t.Fatal(err)
	}
	if !st.chainOK {
		t.Fatal("chain spec should match")
	}
	if got := st.hits["10.42.0.7"]; got != 1234 {
		t.Errorf("hits: got %d", got)
	}
	if got := st.kinds["ptf-udp4-10000-d-v1"]; got != 1234 {
		t.Errorf("kind counter: got %d", got)
	}
	want := floodRules(floodLimits{UDPPPS: 10000, Mode: floodModeDrop})
	if !floodMatches(st, want) {
		t.Errorf("listing should match the wanted rules: %v", st.comments)
	}
	if floodMatches(st, floodRules(floodLimits{UDPPPS: 20000, Mode: floodModeDrop})) {
		t.Error("a changed rate must not match")
	}
	if floodMatches(st, floodRules(floodLimits{UDPPPS: 10000, Mode: floodModeCounter})) {
		t.Error("a changed mode must not match")
	}
	if floodMatches(nil, want) {
		t.Error("an absent table must not match")
	}
}

func TestFloodReconcileOffIsNoop(t *testing.T) {
	calls := 0
	old := meterNft
	meterNft = func(stdin string, args ...string) ([]byte, error) { calls++; return nil, nil }
	defer func() { meterNft = old }()
	flood.Lock()
	saved := flood.limits
	savedLoaded := flood.loaded
	flood.limits, flood.loaded = floodLimits{Mode: floodModeDrop}, true
	flood.Unlock()
	defer func() { flood.Lock(); flood.limits, flood.loaded = saved, savedLoaded; flood.Unlock() }()
	floodGuardReconcile()
	if calls != 0 {
		t.Fatalf("off must not call nft from the self-heal loop, got %d calls", calls)
	}
}
