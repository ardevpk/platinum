package main

// Per-sandbox flood guard: packet-rate limits on what a guest SENDS, aimed at
// the traffic that gets a host reported for abuse (SYN, UDP and ICMP floods,
// connection sprays), not at bandwidth.
//
// A NIC bandwidth cap (PT_VM_NET_MBPS, vm_ratelimit.go) does little against a
// flood: under a 500 Mb/s cap a guest still sent about 300k 64-byte packets a
// second on the rig (the cap would allow ~1M). A flood is a packet rate, so this limits packet rates,
// per sandbox, from four host-agent env flags (/etc/platinum/host.env):
//
//	PT_VM_FLOOD_NEWCONN_PS  new connections/s a guest opens (tcp, udp, any protocol)
//	PT_VM_FLOOD_SYN_PS      TCP SYN packets/s (SYN without ACK, retransmits included)
//	PT_VM_FLOOD_UDP_PPS     UDP packets/s
//	PT_VM_FLOOD_ICMP_PPS    ICMP packets/s (ICMPv6 neighbour discovery and MLD excluded)
//	PT_VM_FLOOD_OTHER_PPS   packets/s that none of the kinds above see: every IP
//	                        protocol other than TCP, UDP and ICMP (GRE, ESP, SCTP,
//	                        raw protocols), and TCP/UDP/ICMP packets conntrack calls
//	                        invalid (a RST, FIN or odd-flag flood with no connection)
//	PT_VM_FLOOD_MODE        drop (default) | counter (observe: count what would be dropped, drop nothing)
//
// A new connection is the FIRST packet of a conntrack entry (not yet
// confirmed), not every packet in state NEW: a send-only UDP stream (statsd,
// syslog) stays NEW for its whole life because nothing answers, and must count
// once, not per packet.
//
// Each limit is a token bucket of rate R/s holding 2R packets (two seconds),
// so a short legitimate burst, e.g. a package manager opening its connection
// pool, passes whole.
//
// WHAT THIS DOES NOT BOUND (the NIC caps still do):
//   - Volume of UDP or ICMP. The rules run after the host reassembles IP
//     fragments (defrag, priority -400), so one 64 KB datagram the guest sends
//     as ~45 fragments is ONE packet here and leaves the host as ~45 again. A
//     UDP limit of R pps passes up to R x 64 KB/s; only PT_VM_NET_MBPS (or a TX
//     cap) bounds UDP bandwidth.
//   - Packets inside one tracked TCP connection (an ACK or PSH flood on one
//     tuple that conntrack accepts as established). Each new tuple is a new
//     connection and counts against PT_VM_FLOOD_NEWCONN_PS.
// Raising a guest's TX cap therefore raises what it can flood, guard or not.
//
// Unset, empty or 0 is OFF. With every limit off the guard does not exist:
// no table, no rule, nothing evaluated per packet. A table left by an earlier
// run is deleted at startup, so unsetting the flags and restarting the agent
// is the kill switch. A value that is not a whole number in range is OFF, and
// logged once. An unrecognised mode is counter (it never drops): a typo in a
// new limiter must not cut a tenant off.
//
// WHERE: a table of our own, inet pt_flood, one base chain on prerouting at
// priority -150: after conntrack (-200), so `ct state new` works and a dropped
// packet's conntrack entry is never confirmed (a SYN flood cannot fill the
// host's conntrack table); before the egress proxy's redirect (dstnat -100) and
// every forward filter, so a flood is dropped before anything else spends work
// on it. The egress meter (netmeter.go) counts at priority 50, so a dropped
// packet is never billed. Only packets arriving from the guest bridge are
// matched (iifname pt-br0): inbound traffic and the host's own are untouched.
// Every destination is covered, private ones included.
//
// IDENTITY: br_netfilter is off, so at the IP hooks every guest arrives on
// pt-br0, never on its TAP. The bridge's anti-spoof rules (l2iso) pin each
// TAP to its addresses, which makes `ip saddr` the TAP: each bucket lives in
// a dynamic set keyed by guest address (one element per sandbox, created on
// its first packet, expiring a minute after its last). An address recycled to
// a new sandbox inherits at most that minute of bucket state. Like the meter,
// this relies on anti-spoof: on a host where it is off, a guest that spoofs
// its source gets a fresh bucket per address.
//
// OBSERVABILITY: every rule has a counter (packets over the limit, per kind),
// and every over-limit packet also counts against its guest's address in
// @hit4/@hit6. The agent logs, each minute, which sandboxes went over and by
// how many packets.
//
// Every nft failure here is logged and swallowed: the guard must never fail a
// create or the agent's start.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
)

const (
	floodTable = "pt_flood"
	floodChain = "ptf_pre"
	floodPrio  = -150

	envFloodNewConn = "PT_VM_FLOOD_NEWCONN_PS"
	envFloodSyn     = "PT_VM_FLOOD_SYN_PS"
	envFloodUDP     = "PT_VM_FLOOD_UDP_PPS"
	envFloodICMP    = "PT_VM_FLOOD_ICMP_PPS"
	envFloodOther   = "PT_VM_FLOOD_OTHER_PPS"
	envFloodMode    = "PT_VM_FLOOD_MODE"

	floodModeDrop    = "drop"
	floodModeCounter = "counter"

	// Above this a value is refused (OFF): far past any NIC's packet rate.
	floodMaxRate = 100_000_000
	// The bucket holds this many seconds of the rate.
	floodBurstSeconds = 2
	// A guest's bucket is forgotten this long after its last packet of the kind.
	floodElemTimeout = "1m"
	// Over-limit tallies are kept this long after a guest's last over-limit packet.
	floodHitTimeout = "10m"
	floodSetSize    = 65536
)

// floodLimits is one host's per-sandbox packet-rate limits. A zero field is no
// limit.
type floodLimits struct {
	NewConnPS uint64
	SynPS     uint64
	UDPPPS    uint64
	ICMPPPS   uint64
	OtherPPS  uint64
	Mode      string // floodModeDrop or floodModeCounter
}

func (l floodLimits) enabled() bool {
	return l.NewConnPS > 0 || l.SynPS > 0 || l.UDPPPS > 0 || l.ICMPPPS > 0 || l.OtherPPS > 0
}

// floodLimitsFromEnv reads the flags. Read at startup only: a change to
// host.env takes effect at the agent's next restart.
func floodLimitsFromEnv() floodLimits {
	l := floodLimits{
		NewConnPS: vmRateEnv(envFloodNewConn, floodMaxRate),
		SynPS:     vmRateEnv(envFloodSyn, floodMaxRate),
		UDPPPS:    vmRateEnv(envFloodUDP, floodMaxRate),
		ICMPPPS:   vmRateEnv(envFloodICMP, floodMaxRate),
		OtherPPS:  vmRateEnv(envFloodOther, floodMaxRate),
	}
	switch raw := strings.ToLower(strings.TrimSpace(os.Getenv(envFloodMode))); raw {
	case "", floodModeDrop:
		l.Mode = floodModeDrop
	case floodModeCounter:
		l.Mode = floodModeCounter
	default:
		l.Mode = floodModeCounter
		if l.enabled() {
			log.Printf("[floodguard] %s=%q is not drop or counter: counting only, nothing is dropped", envFloodMode, raw)
		}
	}
	return l
}

// floodRule is one rule of the chain with the comment the self-heal compares
// against. The comment carries the rate and mode, so a changed flag is a
// changed comment and the chain is rebuilt. set is the bucket set the rule
// updates; two rules of one kind share it.
type floodRule struct{ comment, body, set string }

// floodRules is the chain's rule set, in order; nil when every limit is off.
func floodRules(l floodLimits) []floodRule {
	if !l.enabled() {
		return nil
	}
	verdict := ""
	if l.Mode == floodModeDrop {
		verdict = " drop"
	}
	m := "d"
	if l.Mode != floodModeDrop {
		m = "c"
	}
	in := fmt.Sprintf(`iifname "%s"`, bridgeName)
	var out []floodRule
	// rule is the rule's name in its comment; kind names its bucket set.
	add := func(rule, kind string, rate uint64, fam, match string) {
		if rate == 0 {
			return
		}
		addr, sfx := "ip saddr", "4"
		if fam == "ip6" {
			addr, sfx = "ip6 saddr", "6"
		}
		set := kind + sfx
		out = append(out, floodRule{
			comment: fmt.Sprintf("ptf-%s%s-%d-%s-v1", rule, sfx, rate, m),
			set:     set,
			body: fmt.Sprintf("%s %s update @%s { %s limit rate over %d/second burst %d packets } update @hit%s { %s } counter%s",
				in, match, set, addr, rate, rate*floodBurstSeconds, sfx, addr, verdict),
		})
	}
	for _, fam := range []string{"ip", "ip6"} {
		nf := "meta nfproto ipv4"
		icmp := nf + " meta l4proto icmp"
		known := "{ tcp, udp, icmp }"
		if fam == "ip6" {
			// Anti-spoof leaves :: and fe80::/10 open to every guest (neighbour
			// discovery), so they do not name a sandbox: keyed on them, one
			// guest could mint a fresh bucket per packet and fill the set, and
			// a full set makes `update` fail, so the rule stops matching for
			// every guest. They are never forwarded off the host.
			nf = "meta nfproto ipv6 ip6 saddr != { ::, fe80::/10 }"
			icmp = nf + " meta l4proto ipv6-icmp icmpv6 type != { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert, mld-listener-report, mld2-listener-report }"
			known = "{ tcp, udp, ipv6-icmp }"
		}
		add("nc", "nc", l.NewConnPS, fam, nf+" ct state new ct status & confirmed == 0")
		add("syn", "syn", l.SynPS, fam, nf+" tcp flags & (syn | ack) == syn")
		add("udp", "udp", l.UDPPPS, fam, nf+" meta l4proto udp")
		add("icmp", "icmp", l.ICMPPPS, fam, icmp)
		// Two rules, one bucket; a packet matches at most one of them.
		add("oth", "oth", l.OtherPPS, fam, nf+" meta l4proto != "+known)
		add("inv", "oth", l.OtherPPS, fam, nf+" meta l4proto "+known+" ct state invalid")
	}
	return out
}

// floodNftScript is the nft -f script that (re)builds the whole table in one
// transaction: `add` then `delete` makes the delete safe when the table is
// absent. Only called when the table is missing or differs from the wanted
// shape; the buckets restart full, which is harmless.
func floodNftScript(l floodLimits) string {
	rules := floodRules(l)
	if len(rules) == 0 {
		return ""
	}
	t := "inet " + floodTable
	var b strings.Builder
	fmt.Fprintf(&b, "add table %s\ndelete table %s\nadd table %s\n", t, t, t)
	sets := map[string]bool{}
	for _, r := range rules {
		sets[r.set] = true
	}
	names := make([]string, 0, len(sets))
	for s := range sets {
		names = append(names, s)
	}
	sort.Strings(names)
	for _, s := range names {
		fmt.Fprintf(&b, "add set %s %s { type %s; size %d; flags dynamic,timeout; timeout %s; }\n", t, s, floodAddrType(s), floodSetSize, floodElemTimeout)
	}
	for _, s := range []string{"hit4", "hit6"} {
		fmt.Fprintf(&b, "add set %s %s { type %s; size %d; flags dynamic,timeout; timeout %s; counter; }\n", t, s, floodAddrType(s), floodSetSize, floodHitTimeout)
	}
	fmt.Fprintf(&b, "add chain %s %s { type filter hook prerouting priority %d; policy accept; }\n", t, floodChain, floodPrio)
	for _, r := range rules {
		fmt.Fprintf(&b, "add rule %s %s %s comment \"%s\"\n", t, floodChain, r.body, r.comment)
	}
	return b.String()
}

func floodAddrType(set string) string {
	if strings.HasSuffix(set, "6") {
		return "ipv6_addr"
	}
	return "ipv4_addr"
}

// floodState is what the agent reads back from `nft -j list table inet pt_flood`.
type floodState struct {
	chainOK  bool
	comments []string          // rule comments in chain order
	hits     map[string]uint64 // guest address -> over-limit packets (@hit4/@hit6)
	kinds    map[string]uint64 // rule comment -> over-limit packets
}

func parseFloodState(out []byte) (*floodState, error) {
	var doc struct {
		Nftables []map[string]json.RawMessage `json:"nftables"`
	}
	if err := json.Unmarshal(out, &doc); err != nil {
		return nil, err
	}
	st := &floodState{hits: map[string]uint64{}, kinds: map[string]uint64{}}
	for _, obj := range doc.Nftables {
		if raw, ok := obj["chain"]; ok {
			var c struct {
				Name, Type, Hook string
				Prio             int
			}
			if json.Unmarshal(raw, &c) == nil && c.Name == floodChain {
				st.chainOK = c.Type == "filter" && c.Hook == "prerouting" && c.Prio == floodPrio
			}
		}
		if raw, ok := obj["rule"]; ok {
			var r struct {
				Chain   string            `json:"chain"`
				Comment string            `json:"comment"`
				Expr    []json.RawMessage `json:"expr"`
			}
			if json.Unmarshal(raw, &r) == nil && r.Chain == floodChain {
				st.comments = append(st.comments, r.Comment)
				for _, e := range r.Expr {
					var c struct {
						Counter *struct{ Packets uint64 } `json:"counter"`
					}
					if json.Unmarshal(e, &c) == nil && c.Counter != nil {
						st.kinds[r.Comment] = c.Counter.Packets
					}
				}
			}
		}
		if raw, ok := obj["set"]; ok {
			var s struct {
				Name string            `json:"name"`
				Elem []json.RawMessage `json:"elem"`
			}
			if json.Unmarshal(raw, &s) != nil || (s.Name != "hit4" && s.Name != "hit6") {
				continue
			}
			for _, e := range s.Elem {
				var el struct {
					Elem struct {
						Val     string                    `json:"val"`
						Counter *struct{ Packets uint64 } `json:"counter"`
					} `json:"elem"`
				}
				if json.Unmarshal(e, &el) == nil && el.Elem.Val != "" && el.Elem.Counter != nil {
					st.hits[el.Elem.Val] = el.Elem.Counter.Packets
				}
			}
		}
	}
	return st, nil
}

var flood = struct {
	sync.Mutex
	limits   floodLimits
	loaded   bool
	lastHits map[string]uint64
}{lastHits: map[string]uint64{}}

func floodListState() (*floodState, bool, error) {
	out, err := meterNft("", "-j", "list", "table", "inet", floodTable)
	if err != nil {
		if bytes.Contains(out, []byte("No such file")) {
			return nil, false, nil
		}
		return nil, false, fmt.Errorf("list %s: %w: %s", floodTable, err, bytes.TrimSpace(out))
	}
	st, err := parseFloodState(out)
	return st, err == nil, err
}

// floodGuardStart reads the flags once and installs the table, or removes a
// table an earlier run left when every limit is now off. Called once at
// startup, after the network is up.
func floodGuardStart() {
	l := floodLimitsFromEnv()
	flood.Lock()
	flood.limits, flood.loaded = l, true
	flood.Unlock()
	if !l.enabled() {
		if _, exists, err := floodListState(); err == nil && exists {
			if out, err := meterNft("", "delete", "table", "inet", floodTable); err != nil {
				log.Printf("[floodguard] WARN remove: %v: %s", err, bytes.TrimSpace(out))
			} else {
				log.Printf("[floodguard] off: removed table inet %s left by an earlier run", floodTable)
			}
		}
		return
	}
	log.Printf("[floodguard] on, mode=%s: per sandbox newconn=%d/s syn=%d/s udp=%d pkt/s icmp=%d pkt/s other=%d pkt/s (0 = no limit, burst %ds)",
		l.Mode, l.NewConnPS, l.SynPS, l.UDPPPS, l.ICMPPPS, l.OtherPPS, floodBurstSeconds)
	floodGuardReconcile()
}

// floodGuardReconcile repairs the table when it is missing or differs, and
// logs which sandboxes went over a limit since the last call. A no-op while
// every limit is off. Called from the agent's 60 s self-heal loop.
func floodGuardReconcile() {
	flood.Lock()
	l, loaded := flood.limits, flood.loaded
	flood.Unlock()
	if !loaded || !l.enabled() {
		return
	}
	want := floodRules(l)
	st, exists, err := floodListState()
	if err != nil {
		log.Printf("[floodguard] WARN %v", err)
	}
	if !exists || !floodMatches(st, want) {
		if out, err := meterNft(floodNftScript(l), "-f", "-"); err != nil {
			log.Printf("[floodguard] WARN install: %v: %s", err, bytes.TrimSpace(out))
			return
		}
		log.Printf("[floodguard] table inet %s installed/repaired (%d rules)", floodTable, len(want))
		flood.Lock()
		flood.lastHits = map[string]uint64{}
		flood.Unlock()
		return
	}
	floodLogHits(st)
}

func floodMatches(st *floodState, want []floodRule) bool {
	if st == nil || !st.chainOK || len(st.comments) != len(want) {
		return false
	}
	for i, r := range want {
		if st.comments[i] != r.comment {
			return false
		}
	}
	return true
}

// floodLogHits logs each guest address whose over-limit tally grew, with the
// sandbox holding it now.
func floodLogHits(st *floodState) {
	if st == nil {
		return
	}
	owner := map[string]string{}
	vmsMu.Lock()
	for id, v := range vms {
		if v != nil && v.ip != "" {
			owner[v.ip] = id
		}
	}
	vmsMu.Unlock()
	flood.Lock()
	defer flood.Unlock()
	addrs := make([]string, 0, len(st.hits))
	for a := range st.hits {
		addrs = append(addrs, a)
	}
	sort.Strings(addrs)
	next := make(map[string]uint64, len(st.hits))
	for _, a := range addrs {
		n := st.hits[a]
		next[a] = n
		prev, seen := flood.lastHits[a]
		if seen && n <= prev {
			continue
		}
		if seen {
			n -= prev
		}
		who := owner[a]
		if who == "" {
			who = "unknown sandbox"
		}
		log.Printf("[floodguard] %s (%s) went over a packet-rate limit: %s packets over, mode=%s", who, a, strconv.FormatUint(n, 10), flood.limits.Mode)
	}
	flood.lastHits = next
}
