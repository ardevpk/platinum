# Audit fix plans: verdicts, severity re-calls, and executable plans
Produced by 53 agents: 1 planner per finding (Fable on the 5 hardest, Opus/Sonnet on the rest), 2 adversarial reviewers per plan (one trying to prove it is not a bug, one asking what breaks in prod), then an Opus decider that re-read the contested code itself and settled it.
**All 13 came back FIX. Zero SKIP.** But almost every one had its severity or its plan changed. Ordered by what I would ship first.

---

## 1. HOST-B2 — CRITICAL (P0 for the multi-tenant isolation claim), scoped honestly: exploitable only between sandboxes CO-RESIDENT ON THE SAME HOST, which is exactly the packing case
**Decision:** FIX · **Effort:** L (upgraded from the original plan's M: five call sites across spawn/fork/clone/restore/pause, a shape change to the fork path, a new fail-closed capability gate, a new OS-independent package, an installer + systemd + persistence-script sweep, and a staged canary rollout on a live fleet) · **Migration:** no

### Severity call
CRITICAL (P0 for the multi-tenant isolation claim), scoped honestly: exploitable only between sandboxes CO-RESIDENT ON THE SAME HOST, which is exactly the packing case. Not exploitable cross-host today, since only TAPs are ever enslaved to pt-br0 (network.go:90, :128) so the segment does not span hosts.

### Why (what the decider verified)
Real bug, confirmed independently at HEAD 8f01acd, not fixed and not misread. One flat /16 (network.go:26-31) with guests handed mask=16 (main.go:3053, invm netconf.go), every isolation drop in an L3 hook (03-network.sh:59, egress.go:65-66), zero bridge-family/ebtables/br_netfilter anywhere in *.go/*.sh (only two comments, egress.go:98 and :106), host-install.sh:102-103 creates the forward chain with policy accept and no rules, 01-bootstrap.sh:258-262 forward body is literally `accept`. HOST-N1 confirmed (applyEgressPolicy has one caller, main.go:2261, the egress_policy command; nothing at spawn). HOST-M5 confirmed and self-documented (egress.go:104-108, "for non-malicious tenants the current match is sufficient"). Blast radius is intra-host co-resident tenants, which is exactly the packing case, and the CP already promises the opposite to users (egressCidr.ts:47 "neighbors are isolated").

The ORIGINAL PLAN is directionally right but ships three fleet-outage bugs, all of which I verified in code rather than taking on the reviewers' word:
1. Its automated test plan does not execute. I ran it: hosts/host-agent `go build ./...` on darwin fails (st.Atim undefined at disk_reclaim.go:153-154, reaper.go:294/449-450). `GOOS=linux GOARCH=amd64 go build ./...` succeeds. Any test in package main is CI-only. REVISED: pure logic moves to a new OS-independent package.
2. tap_mac anti-spoof would break the default hot-spawn path. snapshot.go:688-692 documents that a memory-restored guest keeps the SNAPSHOT's MAC, not vmEntry.mac; the fork branch's reconfigure_net (snapshot.go:471-486) carries no mac key and never calls setGuestMAC; setGuestMAC (snapshot.go:1145-1169) is fire-and-log on every error path. REVISED: tap_mac dropped from v1.
3. Demoting the L3 drop to "redundant, defence in depth" is wrong. ip_forward=1 (03-network.sh:38) and the gateway lives on pt-br0, so a guest can `ip route add <neighbour>/32 via 10.42.0.1`, the frame carries the gateway MAC, is delivered LOCAL_IN, routed, and re-emitted LOCAL_OUT/POSTROUTING, never touching NF_BR_FORWARD. Only the L3 `iifname pt-br0 oifname pt-br0 drop` catches it, and that rule is absent on any host built by host-install.sh or 01-bootstrap.sh. REVISED: the host-agent installs and verifies BOTH layers.
Plus: startup ordering (main.go:680 self-test precedes main.go:688 recoverRunningVMs, so arming anti-spoof there uses an empty set), the fork path bridging with the baked IP (snapshot.go:272), setupTAP called before ip is derived at snapshot.go:336-343, teardownTAP's signature having ~15 call sites plus an existing test, and no rollback/disarm story. All closed below.

Reviewer objections I am OVERRULING: (a) "pt-tapchk and pt-br0 also match pt-*" is factually right (capabilities.go:285) but harmless: the probe TAP is never enslaved to the bridge and a bridge device is never the iif/oif of a bridged frame. Keeping the prefix match, documenting why. (b) "fail-closed gate should be omitted from the first release" is overruled: the audit's whole point is gating schedulability. Instead the gate ships on, with a documented PT_L2_ISOLATION=warn break-glass settable in host.env with no deploy. (c) "hard-fail if a non-pt-* port is enslaved to pt-br0" is overruled: that turns an unknown deployment shape into an instant outage. Log + captureErr instead.

### Final plan
GOAL: enforce cross-tenant isolation at BOTH the bridged path (L2) and the routed-via-gateway path (L3), plus per-TAP IPv4/ARP anti-spoof, installed by the host-agent so it runs on every host regardless of which of the three installers built it, gated fail-closed on schedulability, with a break-glass and a rollback.

NON-GOALS for this change: MAC anti-spoof (blocked on setGuestMAC being synchronous + added to the fork path), IPv6 source anti-spoof, same-tenant multi-sandbox carve-outs (the host-agent has no org identity per TAP).

=== 1. New package: hosts/host-agent/internal/l2iso (OS-independent, unit-testable on macOS) ===

This split exists specifically because cmd/host-agent does not compile on darwin. Everything here must be pure Go with no syscall/linux imports.

l2iso.go exports:
  type Mode string  // ModeEnforce="enforce" (default), ModeAudit="audit", ModeWarn="warn"
  type Binding struct { Tap, IP string }
  func Ruleset(mode Mode, armAntispoof bool, seed []Binding) string
  func AddElementArgs(tap, ip string) []string
  func DelElementArgs(tap, ip string) []string
  func ParseSetElements(nftListSetOutput string) []Binding
  func ReconcileDiff(desired, actual []Binding) (add, del []Binding)
  func VerifyReadback(mode Mode, armAntispoof bool, listTableOutput string) error

Ruleset() emits ONE `nft -f -` script. Two phases, selected by armAntispoof:

  # phase A and B both emit:
  table bridge pt_l2 {
      set tap_ip { type ifname . ipv4_addr ; elements = { <seed...> } }
      chain fwd { type filter hook forward priority -200 ; policy accept ;
          iifname "pt-*" oifname "pt-*" counter <VERDICT>
      }
      chain antispoof { type filter hook prerouting priority -300 ; policy accept ;
          <only when armAntispoof:>
          iifname "pt-*" ether type ip  iifname . ip saddr     != @tap_ip counter <VERDICT>
          iifname "pt-*" ether type arp iifname . arp saddr ip != @tap_ip counter <VERDICT>
      }
  }

VERDICT is `drop` for enforce and warn, and omitted (counter only) for audit. Emit the table as a full `table bridge pt_l2 { ... }` BLOCK preceded by `delete table bridge pt_l2` wrapped so a missing table is not an error (emit `table bridge pt_l2` then `delete table bridge pt_l2` then the full block, the classic nft create-then-delete idiom). Rationale, and this replaces the original plan's add-only design: `add set`/`add chain` against an existing object with a DIFFERENT type or hook spec is an ERROR in modern nft, so an add-only script would fail fleet-wide the first time the ruleset shape changes in a follow-up commit, and the fail-closed gate would then quarantine every host. Delete-and-recreate inside ONE atomic transaction with the seed elements inlined is safe because the transaction is atomic (no window with the drop absent) and because the seed is supplied by the caller from the recovered vms map. Ruleset() MUST inline the seed; a unit test asserts a non-empty seed produces a non-empty `elements = { ... }`.

ReconcileDiff computes EXACT set equality, not presence-only: delete any actual element whose (tap, ip) pair is not exactly present in desired. This closes the recycled-tap-name leak (tap names come from the vsock cid, main.go:3045; IPs from the independent recycling allocator, network.go:48-72, so a (tap, staleIP) pair can otherwise persist and let that TAP legally spoof an IP now owned by another tenant).

VerifyReadback greps the `nft list table bridge pt_l2` text for the exact expected rule bodies and returns a descriptive error if any is missing. Never trust the apply exit code.

l2iso_test.go (RUNS ON MACOS, this is the whole automated surface):
  - Ruleset(ModeEnforce, true, seed) contains all three drop rules, the seed elements, and the `delete table` line.
  - Ruleset(ModeAudit, true, seed) contains `counter` and NOT `drop`.
  - Ruleset(mode, false, seed) contains the fwd drop but NO antispoof rules (phase A must never arm anti-spoof).
  - Ruleset(mode, true, []Binding{}) is only reachable via a caller assertion; add a test that documents phase B with an empty seed still emits the antispoof rules, so the CALLER is responsible for never doing that (see step 3's guard).
  - ParseSetElements round-trips real `nft list set bridge pt_l2 tap_ip` output (paste a realistic fixture).
  - ReconcileDiff: same tap + different ip yields both a del and an add. Extra actual yields del. Missing yields add. Identical yields empty.
  - VerifyReadback errors when the readback lacks a drop line, per mode.

=== 2. Host-side glue: hosts/host-agent/cmd/host-agent/l2iso.go (new, linux-only in practice, no tests) ===

  var runNft = func(args ...string) ([]byte, error) { return exec.Command("nft", args...).CombinedOutput() }
  var applyNftScript = func(script string) ([]byte, error)  // exec `nft -f -` with script on stdin

  func l2Mode() l2iso.Mode  // from env PT_L2_ISOLATION, default ModeEnforce; unknown value => ModeEnforce + a loud log

  func desiredBindings() []l2iso.Binding  // snapshot vms under vmsMu, skip empty tapName/ip

  func ensureL2Isolation(armAntispoof bool) error
     1. exec.Command("modprobe", "nf_tables_bridge").Run()   // ignore error, modern kernels autoload
     2. seed := desiredBindings()
     3. if armAntispoof && len(seed) == 0 && vmsNonEmpty() { return error }  // never arm with a stale-empty seed
     4. applyNftScript(l2iso.Ruleset(l2Mode(), armAntispoof, seed))
     5. out, err := runNft("list", "table", "bridge", "pt_l2"); l2iso.VerifyReadback(...)
     6. ALSO install the L3 layer, idempotently, because the bridge FORWARD hook does NOT see the
        routed-via-gateway path (guest does `ip route add <neighbour>/32 via 10.42.0.1`; the frame
        carries the gateway MAC, is delivered LOCAL_IN, routed by the host since ip_forward=1
        per 03-network.sh:38, and re-emitted LOCAL_OUT/POSTROUTING). Only an L3 forward rule
        catches it, and host-install.sh:102-103 / 01-bootstrap.sh:258-262 have none:
          nft add table inet platinum_filter
          nft add chain inet platinum_filter forward '{ type filter hook forward priority 0; policy accept; }'
          # insert at the TOP so it precedes the per-sandbox egress jumps (egress.go:110 uses `insert`)
          if not already present (parse `nft -a list chain inet platinum_filter forward`):
            nft insert rule inet platinum_filter forward iifname "pt-br0" oifname "pt-br0" drop
        Presence-check by parsing the chain listing for the exact rule text so this is idempotent
        and does not stack duplicates across the 30s ticker. In audit mode install it as a
        `counter` rule instead of `drop`. Verify by re-listing.
     7. Enumerate pt-br0 ports (`bridge link show master pt-br0` or /sys/class/net/pt-br0/brif).
        If any port does NOT match pt-* (i.e. an uplink or VXLAN is enslaved, which network.go:8's
        IP_OFFSET comment hints some deployment might do), log.Printf a loud warning and captureErr.
        Do NOT fail: turning an unknown deployment shape into an instant outage is worse than the
        residual (cross-host guest-to-guest over a shared bridge stays uncovered; see openObjections).

  func checkL2Isolation() error   // READ-ONLY drift check for the 30s ticker
     list both tables, VerifyReadback the bridge table, presence-check the L3 rule, and confirm
     the tap_ip set matches desiredBindings() exactly. On drift: log, then call ensureL2Isolation(true)
     to repair, then re-verify. This is check-then-repair, NOT the original plan's unconditional
     re-apply: re-running a delete-and-recreate transaction twice a minute forever on every host
     turns any transient nft lock contention into a fleet-wide quarantine flap.

  func addTapIP(tap, ip string) error / func delTapIPByTap(tap string) error
     add: runNft(l2iso.AddElementArgs(tap, ip)...)   (idempotent in nft)
     delete BY TAP ONLY: list the set, ParseSetElements, delete every element whose ifname == tap.
     This is deliberate: teardownTAP's signature is teardownTAP(tapName string) (network.go:134) with
     ~15 call sites (main.go:3179/3206/3355/3612, snapshot.go:279/288/294/299/306/335/349/360/428,
     pause.go:561/735) plus snapshot_restorecleanup_test.go:67/72/84 which would stop compiling.
     Deleting by tap needs no ip and no signature change.

  func reconcileL2Sets() error
     desired := desiredBindings(); actual := ParseSetElements(nft list set ...);
     add,del := ReconcileDiff(...); apply each. Log a one-line summary when non-empty.

=== 3. Lifecycle wiring ===

network.go:
  - setupTAP(tapName, mac, ip string): reorder to `tuntap add` -> `link set up` -> addTapIP(tapName, ip)
    -> `link set master pt-br0`. Registering BEFORE the bridge attach means no unprotected frame ever
    reaches the segment. (Today the order is add -> master -> up, network.go:88-92; the reorder to
    up-before-master is harmless and is what makes the registration point exist.)
  - setupTAPDetached(tapName, mac string): UNCHANGED, registers nothing (TAP is off the bridge).
  - attachTAPBridge(tapName, ip string): call addTapIP(tapName, ip) immediately before the `master` command.
  - teardownTAP(tapName string): SIGNATURE UNCHANGED. Add `delTapIPByTap(tapName)` alongside the existing
    removeEgressJumps/delete-chain calls (network.go:134-143), best effort.

Call sites:
  - main.go:3046  setupTAP(tapName, mac) -> setupTAP(tapName, mac, ip). ip is in scope.
  - pause.go:659  setupTAP(meta.Tap, meta.Mac) -> setupTAP(meta.Tap, meta.Mac, meta.IP). meta.IP is parsed just above.
  - snapshot.go:336 (non-clone restore) MUST BE REORDERED. Today `ip` is derived FROM the mac at
    lines ~338-343 (Sscanf of the last two MAC octets) and a usedIPs collision check at ~345-351 can
    bail out after the TAP exists. Move the mac->ip derivation and the ipOct computation ABOVE the
    setupTAP call, keep the collision check where it is (its teardownTAP now also drops the element).
  - snapshot.go:272 (fork/clone branch of restoreVM) CHANGES SHAPE. Today it calls setupTAP, so the
    TAP is bridged before the VM is even resumed, while the restored guest still holds the SNAPSHOT's
    baked IP; reconfigure_net is only sent later at snapshot.go:471-486 and is best-effort ("never
    landed" is merely logged), and verifyGuestOnIP then polls for up to 8s. Under enforce that entire
    window is a hard drop of every frame the fork emits, including the gratuitous ARP.
    FIX: mirror restoreClone exactly. Use setupTAPDetached(tapName, mac) at :272, then after the
    reconfigure_net retry loop at :471-486 and BEFORE verifyGuestOnIP at ~:490, call
    attachTAPBridge(tapName, ip). CH can open a detached TAP fine (restoreClone already relies on
    this, snapshot.go:751). This also removes a pre-existing baked-IP L2 collision on the fork path,
    which is the same bug the detached design was introduced to fix for clones (network.go:101-108).
  - snapshot.go:889 attachTAPBridge(tapName) -> attachTAPBridge(tapName, newIP).

main.go startup, ORDERING IS LOAD-BEARING (today self-test is main.go:680, recoverRunningVMs is main.go:688):
  - PHASE A, inside verifyRuntimeCapabilities (capabilities.go, right after ensureTAPCapability at :250):
      ensureL2Isolation(armAntispoof=false). Installs the table, the bridge fwd drop and the L3 drop.
      Anti-spoof is NOT armed. Returns an error on failure unless l2Mode()==ModeWarn.
      This is what the fail-closed gate keys on (main.go:678-682 leaves the host in 'verifying';
      capabilityWatcher, capabilities.go:487-526, quarantines a running host within 30s).
  - PHASE B, immediately AFTER recoverRunningVMs() (main.go:688), synchronously, before the poll loop:
      reconcileL2Sets(); then ensureL2Isolation(armAntispoof=true).
      Arming only here is mandatory: recoverRunningVMs is NOT fast. entryFromDisk (main.go:3445-3460)
      shells ch-remote with a 2s timeout per jaildir and the in-code comment cites a live incident with
      3956 jaildirs and ~13 minutes of silence. Arming anti-spoof in phase A against an empty set would
      blackhole every already-running guest on the host for that whole window.
      Set a package-level `l2Armed` flag here so verifyRuntimeCapabilities' later ticker invocations
      pass armAntispoof=true.
  - Add a 60s `defer guard(...)` goroutine calling checkL2Isolation(), matching the existing sweep
    pattern at main.go:700-720.

capabilities.go: verifyRuntimeCapabilities calls ensureL2Isolation(l2Armed) in warn/enforce/audit; in
ModeWarn it logs + captureErr and returns nil (the break-glass).

=== 4. Boot-time persistence race (must not be skipped) ===
infra/scripts/setup-vsock-rpc.sh:76 does `{ printf '#!/usr/sbin/nft -f\nflush ruleset\n'; nft list ruleset; } > /etc/nftables.conf`
and 01-bootstrap.sh:269 runs `nft -f /etc/nftables.conf`. That snapshots pt_l2 INCLUDING per-VM set
elements into a file replayed at boot, and a boot or a manual reload flushes the agent's table.
  - Change that line to persist only the tables the script owns: `nft list table inet platinum_filter`
    and `nft list table inet platinum_nat`, never the whole ruleset. Keep the `flush ruleset` header
    out; use explicit `delete table`+`table` blocks for those two so the file stays idempotent without
    nuking pt_l2.
  - Add `After=nftables.service` (and `Wants=` is not needed) to infra/systemd/platinum-host-agent.service,
    which today has only `After=network-online.target`.
  - checkL2Isolation's drift repair is the backstop if the table is flushed anyway.

=== 5. Installer parity (now load-bearing, not cosmetic) ===
Add the L3 `nft add rule inet platinum_filter forward iifname pt-br0 oifname pt-br0 drop` to
infra/scripts/host-install.sh (after :103, which today creates the chain with policy accept and zero
rules) and replace the bare `accept` body in infra/01-bootstrap.sh:258-262 with the established/
bridge-out/drop trio matching 03-network.sh:55-59. The host-agent installs this too, so the installers
are belt-and-braces, but leaving three divergent installers is the trap that produced this finding.

=== 6. Comment debt ===
egress.go lines 6-9, 27-29 and 62-64 assert cross-tenant isolation "is already enforced by the
bridge<->bridge drop in 03-network.sh". That is the exact false belief that caused the hole. Rewrite:
isolation is enforced by `table bridge pt_l2` (L2) plus the L3 forward drop, both installed and verified
by the host-agent. Update the anti-spoof caveat at 104-108 to point at the tap_ip set and to state that
MAC spoofing is still possible (v1 scope).

=== 7. Rollback / disarm (missing from the original plan) ===
nftables state outlives the binary. Rolling the host-agent back leaves pt_l2 installed and unmaintained,
so every NEW sandbox after the rollback gets no tap_ip element and is silently blackholed under enforce.
  - infra/deploy-hosts.sh: on a downgrade path, run `nft delete table bridge pt_l2 2>/dev/null || true`.
  - Document in OPS.md and SECURITY.md the two incident one-liners:
      break-glass, no deploy: set PT_L2_ISOLATION=warn in /etc/platinum/host.env; systemctl restart platinum-host-agent
      full disarm:            nft delete table bridge pt_l2 && (remove the L3 rule by handle)
  - Also document that PT_L2_ISOLATION=audit is the fleet's FIRST deploy setting.

=== 8. infra/scripts/verify-l2-isolation.sh (new, hand-off) ===
Asserts, on a live host: the bridge table and both drops exist; the L3 drop exists; A cannot ping or TCP
to B; A ALSO cannot reach B after `ip route add <B>/32 via 10.42.0.1` (the routed-hairpin bypass, which
must be asserted explicitly or the script passes on a still-exploitable host); A still reaches 1.1.1.1
and 10.42.0.1; a spoofed-source packet from A increments the antispoof counter; a preview URL still
serves; the tap_ip element count equals the running-VM count. Prints all counters.

### Test plan
RUNNABLE ON THIS MAC (verified by me, do not substitute the original plan's commands, they fail):

1. Cross-compile check. Plain `go build ./...` in hosts/host-agent FAILS on darwin today
   (st.Atim undefined at disk_reclaim.go:153-154 and reaper.go:294/449-450) and that is pre-existing,
   not something this change introduces. Use:
     export TMPDIR=/private/tmp/claude-501/-Users-allenabraham999-platinum/<session>/scratchpad   # go dies with "creating work dir: permission denied" otherwise
     cd /Users/allenabraham999/platinum-fixes/hosts/host-agent && GOOS=linux GOARCH=amd64 go build ./... && GOOS=linux GOARCH=amd64 go vet ./...
   I confirmed GOOS=linux build succeeds at HEAD, so this is a real regression gate.

2. Unit tests, which DO run natively because the package is OS-independent:
     cd /Users/allenabraham999/platinum-fixes/hosts/host-agent && go test ./internal/l2iso/... -v
   Cases are enumerated in the plan (step 1). Two of them are the regression guards that matter most:
   - Ruleset(mode, armAntispoof=false, ...) must contain the fwd drop and NO antispoof rule. If this
     ever regresses, phase A arms anti-spoof against an empty set and blackholes every running guest.
   - Ruleset(mode, true, seed) must inline every seed element. An empty `elements = { }` with anti-spoof
     armed is the same outage.
   - ReconcileDiff must delete a (tap, staleIP) pair whose tap is still live with a different IP.

3. There is no macOS test for the exec wiring in cmd/host-agent/l2iso.go. State that plainly in the PR
   body rather than implying coverage. CI (.github/workflows/tests.yml:258-259) runs go build +
   `go test -race ./...` on ubuntu and will compile the whole cmd package.

4. shellcheck infra/scripts/host-install.sh infra/01-bootstrap.sh infra/scripts/setup-vsock-rpc.sh infra/scripts/verify-l2-isolation.sh

5. No apps/api change and no migration, so no bun test and no db:migrate. If you touch the comment at
   apps/api/src/api/egressCidr.ts:47, run that ONE file only (full-suite bun test is broken by
   mock.module leakage): cd apps/api && bun test src/api/egressCidr.test.ts

### Live verification (human hand-off)
All of this needs Linux + /dev/kvm + root. None can run on this Mac and the fix must be correct without it.

0. PROVE THE PREMISE FIRST, on the Scaleway dev box, before deploying anything:
     lsmod | grep br_netfilter                          -> expect nothing
     sysctl net.bridge.bridge-nf-call-iptables          -> expect "no such key"
     nft list ruleset | grep -c '^table bridge'         -> expect 0
   Boot two sandboxes; from A, ping and nc to B's 10.42.x.y. Expect SUCCESS. Then from A run
   `ip route add <B>/32 via 10.42.0.1` and connect again. Expect SUCCESS. Those two successes are the
   bug and the routed-hairpin variant, demonstrated.

1. Deploy with PT_L2_ISOLATION=audit in /etc/platinum/host.env on ONE canary host. Confirm the host
   reaches 'ready'. Confirm `nft list table bridge pt_l2` shows both chains as counters and that the
   tap_ip element count equals the running-VM count.

2. Restart the agent with VMs already running and confirm they keep networking. This is the live proof
   that phase A does not arm anti-spoof and that phase B reseeds from the recovered vms map. Time
   recoverRunningVMs in the log and confirm anti-spoof arms only after it returns.

3. Leave audit mode a day. Read the fwd counter. Any non-zero value is real guest-to-guest traffic you
   are about to break; investigate before flipping.

4. Flip to enforce (unset the env). Re-run step 0's two probes: both must now FAIL. Confirm A still
   reaches 1.1.1.1 and 10.42.0.1, and that a preview URL still serves through the edge proxy.

5. Exercise every restore path, because four of them changed shape:
   - plain spawn (main.go:3046)
   - pause + resume (pause.go:659)
   - fork via /fork (snapshot.go:272, now detached-then-attach: this is the biggest behavioural change,
     check it twice and watch for "clone IP verify" errors)
   - restore_clone from a pool snapshot (snapshot.go:889)
   - non-clone snapshot restore (snapshot.go:336, mac->ip derivation reordered)
   Each must come up with working egress and exactly one correct tap_ip element.

6. Confirm a template build still succeeds with the rules live (podman build --network=host, templates.go:362).

7. Reboot the canary. Confirm pt_l2 survives or is repaired within 60s and that no guest is blackholed
   in between (this is the /etc/nftables.conf persistence race from step 4 of the plan).

8. Test the rollback: deploy the PREVIOUS host-agent binary, confirm the deploy script deleted
   table bridge pt_l2, and confirm a newly created sandbox has networking.

9. Run infra/scripts/verify-l2-isolation.sh. Only then roll the fleet, one host at a time, watching
   host state after each.

### Surviving objections (7)
- Cross-host guest-to-guest over a SHARED bridge is not covered. network.go:8 documents IP_OFFSET as existing 'so multi-host on a shared bridge can be disjoint'. If any deployment enslaves an uplink or VXLAN port to pt-br0, the `iifname pt-* oifname pt-*` rule does not match guest->uplink and cross-host guest-to-guest still flows. I chose to log + captureErr on a non-pt-* bridge port rather than fail-closed, because failing would turn an unknown deployment shape into an instant outage. If you know no such host exists, tighten it to a hard fail.
- MAC anti-spoof is deliberately OUT of v1 and stays a live hole: a guest can still spoof another guest's MAC (ARP-poison the gateway toward a neighbour, or blackhole a neighbour). It cannot be shipped until setGuestMAC (snapshot.go:1145-1169) is synchronous and verified AND the fork path's reconfigure_net (snapshot.go:471-486) actually carries a mac, because snapshot.go:688-692 documents that restored guests keep the snapshot's MAC. Shipping tap_mac now would fail 100% of forks at verifyGuestOnIP.
- IPv6 source spoofing toward the host/gateway is not filtered. Guest-to-guest IPv6 IS covered (the fwd drop is all-ethertype), but the antispoof chain only binds IPv4 and ARP. Low impact today (no IPv6 egress config exists anywhere) but it is a real residual and the PR should say so rather than claim full anti-spoof.
- The exact nft spelling is the one thing that cannot be proven on this Mac. `type ifname . ipv4_addr` concatenated sets, `arp saddr ip` matching in the bridge family, and `iifname \"pt-*\"` wildcards are all Ubuntu-24.04-era supported, but treat every rule string as a draft until verify-l2-isolation.sh passes on the canary. A syntax error is fatal under the fail-closed gate, not cosmetic, which is why the rollout is one host at a time.
- The fail-closed gate is fleet-wide by construction: a host that cannot install the ruleset stays in 'verifying' or self-quarantines within 30s (capabilities.go:487-526), and enough of those means 'no capacity' on create, i.e. a full platform outage rather than a degraded one. PT_L2_ISOLATION=warn is the no-deploy break-glass; make sure whoever is on call knows it exists before this ships.
- Enforcement kills in-flight guest-to-guest TCP immediately (no conntrack in the bridge forward hook). The audit-mode canary day is the only way to find out whether a tenant depends on this before you break them.
- The fork path change (snapshot.go:272 setupTAP -> setupTAPDetached + late attachTAPBridge) is a behavioural change to a hot path that is NOT strictly required to close HOST-B2 (you could instead leave it bridged and accept that forks are dropped for up to 8s under enforce, which is worse). It is the right fix and it also removes a pre-existing baked-IP L2 collision, but it deserves its own review attention and its own canary test, and it is a reasonable thing to split into a preceding commit.

### Files
`hosts/host-agent/internal/l2iso/l2iso.go (new)`, `hosts/host-agent/internal/l2iso/l2iso_test.go (new)`, `hosts/host-agent/cmd/host-agent/l2iso.go (new)`, `hosts/host-agent/cmd/host-agent/network.go`, `hosts/host-agent/cmd/host-agent/capabilities.go`, `hosts/host-agent/cmd/host-agent/main.go`, `hosts/host-agent/cmd/host-agent/snapshot.go`, `hosts/host-agent/cmd/host-agent/pause.go`, `hosts/host-agent/cmd/host-agent/egress.go`, `infra/scripts/host-install.sh`, `infra/01-bootstrap.sh`, `infra/scripts/setup-vsock-rpc.sh`, `infra/systemd/platinum-host-agent.service`, `infra/deploy-hosts.sh`, `infra/scripts/verify-l2-isolation.sh (new)`, `OPS.md`, `SECURITY.md`

### Commit
```
feat(host-agent): enforce cross-tenant guest isolation at L2 and L3 with per-TAP anti-spoof

Sandboxes share one flat bridge, so guest-to-guest frames are L2-switched and
never entered the ip-layer forward hook where every isolation rule lived. A
guest could reach any co-resident tenant's bound ports, and the routed-via-
gateway path bypassed the bridge hook as well.

- host-agent now installs and verifies a bridge-family table (guest-to-guest
  drop) plus the ip-layer bridge-to-bridge drop, on every host, regardless of
  which installer built it
- per-TAP IPv4/ARP anti-spoof bound to each VM's allocated address, armed only
  after VM recovery has reseeded the set so a restart never blackholes a
  running guest
- schedulability is gated on the rules being present; PT_L2_ISOLATION=audit
  measures before enforcing and =warn is the no-deploy break-glass
- fork restore now joins the bridge only after the guest moves off the
  snapshot's baked address, matching the clone path

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
```

---

## 2. HOST-B5 — P1 (high)
**Decision:** FIX · **Effort:** M · **Migration:** no

### Severity call
P1 (high). Confirmed mechanism, unrecoverable running state on hit, triggered by a routine operation (every host-agent restart). Not P0: it requires a probe failure and no mass-kill has been observed in vivo, though a corroborated transient probe failure on a healthy VM is documented at pause.go:262-268 (prod 2026-07-22, sbx_01KX3PPS).

### Why (what the decider verified)
REAL BUG, confirmed by reading the code, not the audit. Mechanism: entryFromDisk (main.go:3445) probes `ch-remote info` under a 2s ctx (3456); recoverRunningVMs treats ANY probe error as proof of death, unlinks api.sock (main.go:3565) and skips trackVM; sweepOrphanCH (reaper.go:38-77) then SIGKILLs every cloud-hypervisor PID not in vms[] with no probe and no proof of death, and it runs synchronously at main.go:701 right after recovery plus every 60s. The audit's core claim is TRUE (the os.Remove at 3565 IS the timeout path; main.go:2981 is unrelated launch-path stale-socket cleanup) and its refutation of the "orphaned but left running" reading is also correct, because the sweep matches on pgrep cmdline, not on the sock file.

Two corrections to the audit's framing. (1) The trigger is not specifically a timeout. pause.go:262-268 documents the one real prod occurrence (sbx_01KX3PPS, 2026-07-22): `ch-remote info` returned exit 1 transiently on a healthy VM under load. Any probe failure of any cause funnels into the same unconditional kill, including a CH-upgrade info-JSON shape change (main.go:3468-3477) which would fail every probe on the host at once. (2) Independent of the sweep, unlinking api.sock permanently un-manages a live VM (CH binds the path once at launch), and it flips pause.go:288-296's only stopped-vs-wedged discriminator.

Severity P1 (not P0): needs a probe failure, and no mass-kill has been observed in vivo. But it is fail-deadly on a routine operation (every host-agent deploy restarts recovery) and the loss is unrecoverable running state.

Both reviewers found real holes and I am adopting their corrections over the original plan. Decisive: the CP phantom reaper (apps/api/src/api/hosts.ts:721-735) marks any 'running' row older than 60s that is absent from ownedSandboxes as failed-start; hosts.ts:697-708 then excludes failed-start from `live`, so the next heartbeat returns it in `stale` and main.go:1332-1334 SIGKILLs it. Keeping a VM alive-but-untracked therefore just moves the execution from t+0ms to t+10s. Reporting recovery-pending IDs in ownedSandboxes is mandatory, and it needs no CP change (I read the CP query; a pending row in state 'running' is `live`, so it will not be marked stale either). I also verified reviewer 1's build claim by running it: cmd/host-agent fails to compile on darwin with 5 `st.Atim undefined` errors, GOOS=linux builds clean, so the pure decision logic goes in a darwin-clean package and CI (.github/workflows/tests.yml go job, ubuntu, `go test -race ./...`) executes the package tests.

I rejected the original plan's classifyProbeErr/probeClass design (the documented real failure was exit 1, not DeadlineExceeded, so class-based gating leaves the observed case fatal), its 8s serial retry on the startup path (main.go:3449-3455 documents the 13-minute silent-startup incident that the 2s timeout exists to prevent), and its sweep-side adoption (reviewer 2 is right that it converts an un-propagated DB delete into a permanently tracked zombie and races teardownVM, which deletes the vms[] entry BEFORE the kill at main.go:3601-3608).

### Final plan
All changes in hosts/host-agent/ plus one new darwin-clean package. No CP change, no schema change.

GUIDING RULE: the discriminant is proof of LIFE (a live CH PID serving that api.sock), never the error class. If the probe failed but a CH is alive on that sock, the VM is alive: keep the sock, keep the IP reserved, keep reporting it as owned, and retry off the startup path.

--- STEP 1. New darwin-clean decision package (so it is unit-testable on macOS)
New file hosts/host-agent/internal/reap/decide.go, package reap. Pure, no os/exec/syscall imports:

  type ProbeOutcome int
  const (
      ProbeOK ProbeOutcome = iota
      ProbeFailedPidAlive   // probe failed, a CH PID is serving the sock
      ProbeFailedPidGone    // probe failed, no CH PID found AND the /proc scan succeeded
      ProbeFailedUnknown    // probe failed, could not determine (proc scan errored)
  )
  // ShouldRemoveSock: only when death is proven.
  func ShouldRemoveSock(o ProbeOutcome) bool { return o == ProbeFailedPidGone }
  // ShouldPend: keep it alive and retry later.
  func ShouldPend(o ProbeOutcome) bool { return o == ProbeFailedPidAlive || o == ProbeFailedUnknown }
  // PendingExpired: escalation after repeated failed re-probes.
  func PendingExpired(attempts, maxAttempts int) bool { return attempts >= maxAttempts }

Note ProbeFailedUnknown exists because findCHPidForSock (main.go:3314-3318) returns 0 both for "no such pid" and for a /proc ReadDir error. Fail-safe toward "alive".

--- STEP 2. Split findCHPidForSock so lookup failure is distinguishable
In main.go, rename the body to:
  func chPidForSock(apiSock string) (pid int, lookupOK bool)
returning (0,false) on the os.ReadDir("/proc") error at main.go:3315-3317, (0,true) when the scan completed with no match, (pid,true) on a match. Additionally require the matched cmdline's argv[0] to be chBinary ("/usr/local/bin/cloud-hypervisor", main.go:49) so the transient `systemd-run` wrapper (cgroup.go builds `systemd-run ... -- /usr/local/bin/cloud-hypervisor --api-socket <sock>`, which contains both substrings) cannot satisfy proof-of-life. argv is NUL-separated: split on "\x00" and compare fields[0].
Keep the existing signature as a thin wrapper so no other call site changes:
  func findCHPidForSock(apiSock string) int { p, _ := chPidForSock(apiSock); return p }
(stop_idempotent_test.go:66 only mentions it in a comment, but keep it anyway.)

--- STEP 3. Parameterize the probe timeout WITHOUT touching pause.go
In main.go:3445, rename to `func entryFromDiskT(sandboxID string, timeout time.Duration) (*vmEntry, error)` and replace the literal at 3456 with `timeout`. Add wrappers:
  func entryFromDisk(sandboxID string) (*vmEntry, error) { return entryFromDiskT(sandboxID, 2*time.Second) }
  func recoverOneFromDiskT(sandboxID string, timeout time.Duration) (*vmEntry, error)  // body of current recoverOneFromDisk, calling entryFromDiskT
  func recoverOneFromDisk(sandboxID string) (*vmEntry, error) { return recoverOneFromDiskT(sandboxID, 2*time.Second) }
DO NOT change the startup timeout (stays 2s) and DO NOT change the maxParallel=32 fan-out (main.go:3537): the 2s exists because of the documented h2 incident (3956 jaildirs, one stuck CH, 13 minutes of no heartbeats, comment at main.go:3449-3455) and recoverRunningVMs is synchronous before heartbeatLoop starts. pause.go is untouched, so the source-scanning assertions in stop_idempotent_test.go:110-134 keep passing.

--- STEP 4. The recovery-pending registry
New file hosts/host-agent/cmd/host-agent/recovery_pending.go:

  type pendingVM struct {
      pid      int
      ip       string   // "10.42.h.l" or "" if unparsed
      ipSlot   int      // (hi<<8)|lo, -1 if unknown
      attempts int
      since    time.Time
  }
  var (
      pendingMu sync.Mutex
      pendingVMs = map[string]*pendingVM{} // sandboxID -> state
  )
  func pendingAdd(sandboxID string, p *pendingVM)
  func pendingDrop(sandboxID string)            // also releases ipSlot iff the VM is NOT in vms[]
  func pendingIDs() []string                    // snapshot for the heartbeat
  func pendingHas(sandboxID string) bool

IP reservation: entryFromDisk derives the IP from the MAC (02:42:00:00:HI:LO). When the probe fails we have no info JSON, so read /proc/<pid>/cmdline for the alive PID and parse the `--net` arg (`tap=...,mac=02:42:00:00:HI:LO`, built at the launch site around main.go:3132) with the same last-two-octet Sscanf entryFromDisk uses. On success set ip/ipSlot and mark usedIPs[ipSlot]=true under ipMu. This closes the double-allocation hole: today usedIPs is only reserved in trackVM (main.go:3510-3518), so a pending VM's address is otherwise free for allocIP to hand to a new sandbox. If the MAC cannot be parsed, log loudly and still pend (a lost VM is worse than a possible IP collision), but count it in the log line.

--- STEP 5. recoverRunningVMs: stop destroying evidence (main.go:3563-3566)
Replace the error branch:

  if r.err != nil {
      apiSock := filepath.Join(dataRoot, "vms", r.name, "api.sock")
      pid, lookupOK := chPidForSock(apiSock)
      var o reap.ProbeOutcome
      switch {
      case pid > 0:   o = reap.ProbeFailedPidAlive
      case !lookupOK: o = reap.ProbeFailedUnknown
      default:        o = reap.ProbeFailedPidGone
      }
      if reap.ShouldRemoveSock(o) {
          _ = os.Remove(apiSock)   // proven dead: same behaviour as today
          continue
      }
      pendingAdd(r.name, newPendingFromPid(r.name, pid))   // parses ip/tap from /proc cmdline
      log.Printf("[host-agent] recovery: %s probe failed (%v) but CH pid=%d is alive — pending re-probe, NOT reaping", r.name, r.err, pid)
      continue
  }

--- STEP 6. Report pending VMs as owned in the heartbeat (MANDATORY — this is what makes the fix work)
main.go:1106-1114, where `owned` is built from vms[]: after the vmsMu section, append pendingIDs() (dedup against inMap). Without this, apps/api/src/api/hosts.ts:721-735 flips the row to failed-start on the FIRST heartbeat after restart (its 60s grace is measured on started_at, not on agent start), hosts.ts:697-708 then excludes failed-start from `live`, the next heartbeat returns the id in `stale`, and main.go:1332-1334 calls reapStaleVM → SIGKILL. Reporting pending IDs is enough on its own: I read the stale query, a pending sandbox still in state 'running' with host_id=this is `live`, so it is not stale either. Caveat to log once at startup: the phantom filter at hosts.ts:723 is uppercase-only (/^sbx_[A-Z0-9]+$/) while the stale filter at hosts.ts:691 is case-insensitive, so a lowercase-suffixed manual/test box (sbx_a4fork) is phantom-reaped regardless. That is pre-existing and out of scope; do not try to fix it here.

--- STEP 7. sweepOrphanCH: skip pending, otherwise UNCHANGED (reaper.go:37-80)
Immediately after the existing `if tracked { continue }` check add:
  if pendingHas(sandboxID) { continue }
That is the ONLY change to the sweep. Do NOT add adoption, do NOT add a consecutive-failure counter, do NOT call findCHPidForSock per candidate:
 - adoption inside the sweep would resurrect a DB-side delete that never propagated (reaper.go:5-9 names that as the sweep's job; such a CH is alive and answers ch-remote by definition, and its jailDir still exists because teardownVM never ran), turning it into a permanently tracked zombie;
 - it would also race the deliberate teardown window, because teardownVM deletes the vms[] entry BEFORE killCHAndWait (main.go:3601-3608) and removes the jailDir only after (3633, never for keepDisk=true), so re-checking jailDir does not detect it and trackVM would re-reserve an IP for a stopped box;
 - a per-candidate /proc scan on a 60s ticker on a 3956-jaildir host is a recurring cost the pending map makes unnecessary.
Everything not in pendingVMs keeps today's immediate-kill semantics, so RAM reclamation for ordinary orphans is not delayed at all.

--- STEP 8. The pending retry loop (adoption lives here, not in the sweep)
In main.go, next to the sweepOrphanCH ticker at main.go:701-707, start:
  go func() { defer guard("retryPendingRecovery"); retryPendingRecoveryLoop() }()
(the `defer guard(...)` is required, matching every other long-lived loop.)
Every 30s, for a snapshot of pendingVMs, with the SAME 32-wide semaphore discipline recovery uses so the retry cannot become the load spike that keeps probes failing:
  1. If syscall.Kill(p.pid, 0) != nil → the CH is gone: pendingDrop (releases the IP slot), os.Remove the api.sock, log, done.
  2. recoverOneFromDiskT(sandboxID, 5*time.Second). On success: pendingDrop BEFORE trackVM ordering does not matter because pendingDrop only releases the IP when the id is absent from vms[]; simplest correct order is trackVM (inside recoverOneFromDiskT) then pendingDrop. Log adoption. recoverOneFromDiskT already attaches the watchCHByPid death-watcher.
  3. On failure: p.attempts++. When reap.PendingExpired(p.attempts, 10) (10 × 30s ≈ 5 min): the CH is alive but genuinely wedged. Log at error level with the sandboxID and pid, pendingDrop, and let the next sweepOrphanCH tick kill it (do not kill inline — one killer is enough). This bounds the RAM leak to ~5 minutes and guarantees wedged CHs never leak forever.
pendingVMs is naturally bounded by the number of jaildirs with an api.sock at startup, and no code path adds to it after recovery, so no extra cap is needed.

--- STEP 9. Log the mass-failure signal
In recoverRunningVMs' final log line, also emit the pending count and, when pending > 0 and recovered == 0, log an explicit warning ("ALL probes failed — suspect a ch-remote/CH-info incompatibility, not dead VMs"). That is the operator-visible signal for the CH-upgrade shape-change scenario (main.go:3468-3477) that would otherwise fail every probe at once.

### Test plan
LOCAL (macOS) — note cmd/host-agent does NOT compile on darwin. I ran it: `go build ./...` fails with 5 errors (st.Atim undefined at reaper.go:294,449,450 and disk_reclaim.go:153,154); `GOOS=linux go build ./...` succeeds. Also export a writable TMPDIR first or the go toolchain fails with "creating work dir: permission denied".
  export TMPDIR=<scratchpad>
  cd hosts/host-agent
  GOOS=linux go build ./...                       # must be clean
  GOOS=linux go vet ./cmd/host-agent/             # must be clean
  GOOS=linux go test -c -o /dev/null ./cmd/host-agent/   # proves the new tests compile
  go test ./internal/reap/                        # RUNS natively on darwin (pure package, no syscall.Stat_t)

internal/reap/decide_test.go (runs locally, this is the guard against an inverted decision):
  - ShouldRemoveSock is true ONLY for ProbeFailedPidGone; false for ProbeOK, ProbeFailedPidAlive, ProbeFailedUnknown. Table-driven over all four values so a future added value fails the test.
  - ShouldPend true for PidAlive and Unknown, false otherwise.
  - PendingExpired boundary: (9,10)=false, (10,10)=true.

cmd/host-agent tests (compile locally, EXECUTE in CI — .github/workflows/tests.yml has a `go` job on ubuntu-latest running `go test -race ./...` for hosts/host-agent, and the dev box):
  - recovery_pending_test.go: pendingAdd/pendingHas/pendingDrop round-trip; pendingIDs returns the ids; pendingDrop releases usedIPs[slot] when the id is NOT in vms[] and does NOT release it when it IS (seed vms[] directly, the maps are package-level).
  - MAC/cmdline parse: a table test over a realistic NUL-separated CH argv containing `--net` `tap=pt-tap-abc,mac=02:42:00:00:0a:07,...` asserting ip=="10.42.10.7" and slot==(10<<8)|7, plus a malformed-argv case returning ip=="" without panicking.
  - chPidForSock argv[0] discrimination: a pure helper `matchesCH(cmdline []byte, apiSock string) bool` extracted from the loop, asserted TRUE for an argv starting with /usr/local/bin/cloud-hypervisor and FALSE for a systemd-run argv that merely contains it (this is the wrapper false-positive).
  - Source-scan regression guard, mirroring the house pattern at stop_idempotent_test.go:110-134: assert the recoverRunningVMs error branch in main.go contains "reap.ShouldRemoveSock" and does NOT contain a bare `_ = os.Remove(filepath.Join(dataRoot, "vms", r.name, "api.sock"))` outside that guard; and assert sweepOrphanCH in reaper.go contains "pendingHas(sandboxID)" ahead of the syscall.Kill. This is the only cheap way to pin the two decisions that have no injectable seam.
  - Heartbeat owned-set: extract the owned-set construction into `func ownedSandboxIDs() []string` and test that it returns tracked ∪ pending with no duplicates. This is the test that would have caught the phantom-reaper hole.
Existing tests: re-run the package file-by-file in CI/on Linux; nothing in pause.go, snapshot.go or capabilities.go changes, so the source-scanning tests at stop_idempotent_test.go:110-134 and capabilities_test.go:136 are unaffected.

### Live verification (human hand-off)
See the numbered dev-box script in the handOffVerification field: shadow ch-remote to force exit-1 and slow probes, restart platinum-host-agent, and assert (a) api.sock survives, (b) no sweep kill, (c) the CP row stays 'running' across several heartbeats, (d) adoption within 30s once the wrapper is removed, (e) a SIGSTOPped CH is still reaped after ~5 min, (f) a delete-not-propagated CH is still reaped immediately, (g) a new sandbox does not get a pending VM's IP.

### Surviving objections (5)
- PRE-EXISTING VICTIMS ARE NOT RECOVERED. Any live CH on the fleet whose api.sock was already unlinked by an earlier failed probe is invisible to recoverRunningVMs (the stat pre-check at main.go:3547-3549 skips socketless jaildirs entirely), so the first restart on the new binary still SIGKILLs it. Recovering those would need a /proc-driven adoption pass mapping CH argv --api-socket back to sandboxIDs without the sock file. Deliberately out of scope; the human should know the first roll can still lose such VMs.
- THE SWEEP'S KILL STILL BYPASSES releaseDeadVM (main.go:3335+). An untracked VM has no death-watcher, so when the sweep kills it nothing releases the TAP, the IP slot or GPU assignments, and nothing publishes failed-start; the row stays 'running' until the CP phantom reaper flips it. Real, adjacent, and NOT fixed here (fixing it means teaching the sweep about TAP/IP names it does not have). Worth a follow-up.
- THE STAT PRE-CHECK AT main.go:3547-3549 IS STILL AN UNRETRIED SINGLE PROBE. A transient stat failure (EIO, a data mount not ready at boot) skips the jaildir with no error at all and funnels into the same sweep kill. This plan hardens only the ch-remote probe. Cheap follow-up: on stat error other than ENOENT, treat as pending.
- IP RESERVATION FOR A PENDING VM DEPENDS ON PARSING THE MAC OUT OF /proc/<pid>/cmdline. If the argv shape changes, ip is empty and the slot is not reserved, reopening the double-allocation window for up to ~5 minutes. The parse has a unit test, but it is a shape dependency on the launch site (around main.go:3132).
- THE PHANTOM FILTER AT apps/api/src/api/hosts.ts:723 IS UPPERCASE-ONLY (/^sbx_[A-Z0-9]+$/) while the stale filter at hosts.ts:691 is case-insensitive. Lowercase-suffixed manual/test boxes (sbx_a4fork) are stripped from the phantom owned-set and therefore always look phantom, whether tracked or pending. Pre-existing, unrelated to this fix, deliberately not touched.

### Files
`hosts/host-agent/internal/reap/decide.go (new)`, `hosts/host-agent/internal/reap/decide_test.go (new)`, `hosts/host-agent/cmd/host-agent/main.go`, `hosts/host-agent/cmd/host-agent/reaper.go`, `hosts/host-agent/cmd/host-agent/recovery_pending.go (new)`, `hosts/host-agent/cmd/host-agent/recovery_pending_test.go (new)`

### Commit
```
fix(host-agent): require proof of death before reaping VMs after recovery

A single failed `ch-remote info` probe during startup recovery was treated as
proof a VM was dead: the agent unlinked its api.sock and skipped tracking it,
and the orphan sweep then SIGKILLed the still-running hypervisor milliseconds
later. Probes can fail transiently under load on a perfectly healthy VM.

Recovery now checks for a live cloud-hypervisor PID serving the socket. If one
exists, the socket is kept, the VM's IP slot stays reserved, the sandbox is
reported as owned in the heartbeat (so the control plane does not reap it as a
phantom), and the orphan sweep skips it while a background loop re-probes with
a longer timeout and adopts it. A hypervisor that stays unresponsive for ~5
minutes is released back to the sweep, so wedged processes are still reclaimed.
Ordinary orphans keep today's immediate-kill behaviour.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
```

---

## 3. SEC-N1 — HIGH (not BLOCKER)
**Decision:** FIX · **Effort:** M · **Migration:** no

### Severity call
HIGH (not BLOCKER). The control genuinely does not exist anywhere in infra/ or hosts/ (verified: zero 169.254 hits). But credential theft is unproven on this fleet: it needs the host to route link-local out EXT_IF and the provider's metadata service to answer a forwarded+masqueraded packet with a decremented TTL. AWS IMDS defaults hop-limit 1 specifically to kill this; the Scaleway bare-metal host has no instance profile at all. It becomes a true blocker the day a sandbox host runs on EC2/GCE with an instance profile, so treat it as a missing baseline control plus a portability blocker, not an actively bleeding leak. The audit's secondary "reaches peer hosts and the CP" claim is mostly false as coded: 03-network.sh:47 masquerades only oifname $EXT_IF and the accept at :55 is oifname $EXT_IF only, so guest traffic toward 100.64.0.0/10 leaves via tailscale0 with an un-NATed 10.42.0.x source and has no return path.

### Why (what the decider verified)
REAL BUG, KEEP THE FIX, BUT THE PLAN NEEDED SURGERY. I re-read every contested line myself.

WHAT I CONFIRMED AGAINST THE CODE:
1. The control is absent. `grep -rn "169\.254" infra/ hosts/` returns nothing. infra/03-network.sh:52-60 is exactly ct-established accept, `iifname pt-br0 oifname $EXT_IF accept`, return-path accept, and one bridge-to-bridge drop. egress.go:82-89 defaults to `accept` for mode=allow and its only always-on rule is the neighbor drop at :65-68. Nothing anywhere blocks link-local on the guest data path. The apps/api hit is webhookEmitter's SSRF guard, a different data path entirely.

2. BOTH REVIEWERS ARE RIGHT AND THE PLAN WAS WRONG ON STEPS 9 AND 10. I verified the semantics at three sites: sandboxes.ts:2814-2826 states "allow mode -> listed CIDRs are dropped, default = accept" and gives `{mode:"allow", cidrs:["169.254.169.254/32","10.0.0.0/8"]}` verbatim as "block IMDS + RFC1918"; docs/networking.md:152-158 has the same table; egress.go:72-77 sets verdict="drop" when mode=="allow". So the docs example at networking.md:133-149 is a metadata BLOCK and is correct today and after the fix. egressCidr.ts is mode-blind (sandboxes.ts:2844 uses one egressCidrList for both modes), so a 169.254 rejection there would 400 the single most security-positive request the API accepts, break the dashboard placeholder at page.tsx:2757, and be a breaking change on input accepted yesterday. Steps 9 and 10 are DELETED. egressCidr.ts and egressCidr.test.ts:12,14 stay untouched.

3. REVIEWER 2'S BIGGEST CATCH IS CORRECT AND THE PLAN HAD IT EXACTLY INVERTED. infra/03-network.sh:52 is `if ! nft list chain inet platinum_filter forward | grep -q '10.42.0.0/16'`. I checked what the rules at :54-59 actually contain: only `ct state`, `iifname`, `oifname` matches. No literal 10.42.0.0/16. Per-sandbox jumps installed by egress.go:110 render as `ip saddr 10.42.1.5 jump egress_...`, which does not match the 15-char pattern either. So the condition is TRUE on essentially every host every run, the block ALWAYS executes, and line 53 `nft flush chain inet platinum_filter forward` destroys every running sandbox's egress-policy jump rule, with no replay path except migration.ts on host move. The plan's risk bullet 3 and its evidence bullet claimed the reverse, and its hand-off step told the operator to run the script TWICE. That would have stripped egress enforcement from every locked-down sandbox on the box. This is now a mandatory in-scope sub-fix.

4. Reviewer objections I accepted on design: the flush-then-add-rules sequence is a multi-exec re-open window repeated every 60s (use one atomic `nft -f -` document); ensureEgressGuard must create the table first or it silently no-ops on exactly the hosts that lack it (host-install.sh:102 and setup-vsock-rpc.sh:61-62 both do this); no kill switch means a bad rule needs a binary rollback; 02-verify.sh:101 is role-agnostic while the Postgres checks at :90-98 are role-gated, so promoting it to `err` would hard-fail CP-only boxes; scaleway-gpu-host-install.sh:46 is a fourth ruleset writer with zero forward filtering and GPU hosts run sandboxes.

5. Reviewer objections I accepted on scope-trimming: `ip daddr 127.0.0.0/8 drop` at the forward hook is a no-op (kernel martian filtering) and `ip6 daddr fe80::/10 drop` is a no-op (the kernel never forwards IPv6 link-local, and guests have no v6 route since the masquerade is v4-only). Both are removed; they inflate perceived coverage. Non-link-local metadata endpoints (Azure 168.63.129.16, Alibaba 100.100.100.200) are real and are handled via the documented env list rather than hardcoded.

6. Where I did NOT split the difference: PT_EGRESS_BLOCK_CIDRS defaults EMPTY. Reviewer 1 says defaulting 100.64.0.0/10 on is a fleet-black-hole risk for a path that mostly does not work; reviewer 2 says defaulting it off ships the audit's second half unfixed. Reviewer 1 is right on the code (no masquerade toward tailscale0, so the flow dies anyway), so the tailnet block stays opt-in and the deferral is stated explicitly in openObjections rather than quietly implied.

7. The strongest argument for doing this at all is one nobody made loudly: the guard is daddr-matched at the forward hook, so unlike the per-sandbox chains (which match `ip saddr v.ip`, and whose own comment at egress.go:99-108 admits a guest can spoof its source to bypass its policy, echoed at docs/networking.md:130) the guard cannot be evaded by source spoofing. That is why it belongs in the base path and not in per-sandbox policy.

### Final plan
GOAL: an always-on, spoof-proof, ordering-independent drop of 169.254.0.0/16 on the sandbox forward path, installed by every ruleset writer and self-healed by the host-agent. Plus the mandatory sub-fix of the 03-network.sh flush bug, which the verification procedure would otherwise trigger.

DESIGN INVARIANTS (do not deviate):
- The guard is its OWN base chain at `type filter hook forward priority -10`, never a rule inserted into `forward`. egress.go:110 uses `nft insert` at the head of forward, so anything merely inserted there gets pushed below the next sandbox's jump. A separate lower-priority base chain is evaluated first unconditionally; a `drop` there is final, and fall-through continues to the priority-0 forward chain, so per-sandbox policy still applies to everything else.
- The rule is NOT qualified by iifname or saddr. Host-originated traffic uses the OUTPUT hook, never FORWARD, so an unqualified forward-hook drop cannot break the host's own metadata access. iifname qualification is also wrong here: egress.go:96-108 records a live-verified finding that at the IP forward hook the iif is pt-br0, never the TAP.
- Every install is ONE atomic `nft -f -` transaction. No flush-then-add-rules sequence.
- Chain name: `pt_guard`. Table: `inet platinum_filter`.

CANONICAL RULESET DOCUMENT (the exact text every writer feeds to `nft -f`):

  table inet platinum_filter {
      chain pt_guard {
          type filter hook forward priority -10; policy accept;
      }
  }
  flush chain inet platinum_filter pt_guard
  table inet platinum_filter {
      chain pt_guard {
          ip daddr 169.254.0.0/16 drop
          # zero or more operator entries, saddr-qualified:
          ip saddr 10.42.0.0/16 ip daddr <CIDR> drop
      }
  }

Declaring the chain when it already exists with the same spec is a no-op; the flush plus re-add in the same document is atomic, so there is never a window where pt_guard exists empty. Operator entries are saddr-qualified by 10.42.0.0/16 so an operator blocking e.g. 100.64.0.0/10 cannot black-hole host-transited traffic. The link-local rule deliberately is not.

STEP 1 (MANDATORY SUB-FIX) infra/03-network.sh:51-60. Replace the broken `if ! ... grep -q '10.42.0.0/16'` block and its `flush chain forward`. The condition never matches, so the flush runs on every invocation and destroys live per-sandbox `ip saddr <ip> jump egress_<tap>` rules. Replace with per-rule presence checks that APPEND only what is missing and never flush:

  ensure_fwd() { # $1 = ERE to look for; rest = nft add rule args
    local pat="$1"; shift
    nft list chain inet platinum_filter forward 2>/dev/null | grep -qE "$pat" \
      || nft add rule inet platinum_filter forward "$@"
  }
  ensure_fwd '^[[:space:]]*ct state .*established.*accept' \
    ct state '{established, related}' accept
  ensure_fwd "iifname \"$BRIDGE\".*oifname \"$EXT_IF\".*accept" \
    iifname "$BRIDGE" oifname "$EXT_IF" accept
  ensure_fwd "iifname \"$EXT_IF\".*oifname \"$BRIDGE\".*established" \
    iifname "$EXT_IF" oifname "$BRIDGE" ct state '{established, related}' accept
  ensure_fwd "iifname \"$BRIDGE\".*oifname \"$BRIDGE\".*drop" \
    iifname "$BRIDGE" oifname "$BRIDGE" drop

Note the first pattern is anchored at line start so it does not match the third rule (which begins with iifname). Appending puts base rules at the TAIL, which is exactly right: per-sandbox jumps live at the head and must still run first.

STEP 2 infra/03-network.sh, after the forward block (line ~61), outside any conditional: install the guard by piping the canonical document to `nft -f -`. Bump the step banners from "N/4" to "N/5".

STEP 3 infra/03-network.sh:85-101, inside the `cat > /usr/local/bin/aec-network-up << EOF` heredoc. This is the boot-persistent path invoked by the unit at :73 and it currently installs NO forward filter rules at all. Add the guard document there too. The heredoc is UNQUOTED, so every `$` that must survive to runtime needs a backslash, exactly like the existing `\$BRIDGE` / `\$EXT_IF` at :91-93. The guard document contains no shell variables, so prefer a nested quoted heredoc inside the generated script (`nft -f - <<'NFTEOF' ... NFTEOF`) to sidestep escaping entirely.

STEP 4 infra/01-bootstrap.sh:246-268, the /etc/nftables.conf template. Add pt_guard as a declarative chain next to `forward`. Because bootstrap runs `nft -f /etc/nftables.conf` and the file has no `flush ruleset`, re-running it MERGES; put an explicit `flush chain inet platinum_filter pt_guard` line ahead of the rule block in the template so re-application does not accumulate duplicates. This is the only thing that makes a freshly bootstrapped host safe before 03-network.sh has ever run, and it is the post-reboot baseline (the forward chain there is a bare `accept`).

STEP 5 infra/scripts/host-install.sh, right after :103. This variant creates `forward { policy accept }` and adds no forward rules at all. Same guard document.

STEP 6 infra/scripts/scaleway-gpu-host-install.sh, right after :46. Same. GPU hosts run sandboxes; this file was missing from the original filesToChange.

STEP 7 hosts/host-agent/cmd/host-agent/egress.go, new code at the bottom of the file:
  a. `func guardRuleset(bridgeSub string, extra []string) string` — PURE builder, returns the nft document text. No exec. Filters `extra`: each entry must pass `net.ParseCIDR` AND match `^[0-9./]+$` (mirror the three-axis reasoning already written at apps/api/src/api/egressCidr.ts:5-12: nft joins argv into one buffer and re-parses it). Invalid entries are logged and skipped, never abort. The 169.254.0.0/16 rule is always emitted first.
  b. `var egressGuardMu sync.Mutex` and `func ensureEgressGuard() error`:
     - if `os.Getenv("PT_EGRESS_GUARD_DISABLE") == "1"` return nil immediately (read EVERY call, not once at startup, so host.env plus a restart is a 30-second mitigation);
     - lock egressGuardMu for the whole body (it is called from both the ticker and the command handler at main.go:2251 `case "sandbox.egress_policy"`);
     - `exec.Command("nft","add","table","inet","platinum_filter").Run()` first, idempotent. Without this the whole thing errors on a table-less host, and fail-open means nobody notices;
     - PRIORITY-DRIFT HANDLING: `nft add chain` against an existing chain with a DIFFERENT priority is a no-op or an error, not an update. Run `nft -j list chain inet platinum_filter pt_guard`; if it exists and its priority is not -10, `nft delete chain inet platinum_filter pt_guard` first. Nothing jumps to pt_guard, so deleting it is safe;
     - feed `guardRuleset(...)` to `nft -f -` via stdin, ONE transaction;
     - read extras from `PT_EGRESS_BLOCK_CIDRS` (comma-separated, DEFAULT EMPTY);
     - log a single line only when the ruleset text differs from the last applied text (cache it in a package var) so the 60s loop is silent in steady state.
  c. Call `ensureEgressGuard()` as the first statement of `applyEgressPolicy` (egress.go:34), best-effort: log on error, do not fail the policy apply. This makes it impossible for a per-sandbox chain to exist without the guard.

STEP 8 hosts/host-agent/cmd/host-agent/main.go, alongside the self-heal loops at :700-721. Copy the ensureNetKeepalives pattern verbatim (call once, then `go func(){ defer guard("ensureEgressGuard"); t := time.NewTicker(60*time.Second); for range t.C { ensureEgressGuard() } }()`). FAIL-OPEN by default with a loud ERROR log: a host whose nft is broken must keep serving rather than refuse every spawn. `PT_EGRESS_GUARD_STRICT=1` makes a startup failure fatal. This is an explicit availability-over-security tradeoff and should be called out in the PR body.

STEP 9 infra/02-verify.sh:101. Keep the existing table check, then add a rule-level assertion gated on role and on the table existing:

  if [ "$ROLE" != "cp" ] && nft list table inet platinum_filter >/dev/null 2>&1; then
    nft list chain inet platinum_filter pt_guard 2>/dev/null | grep -q '169.254.0.0/16' \
      && ok "link-local metadata drop present" \
      || warn "link-local metadata drop MISSING (upgrade host-agent or run 03-network.sh)"
  fi

Use `warn`, NOT `err`, in this PR: 02-verify.sh:104 exits non-zero on any FAIL and every already-provisioned host would fail from the moment this lands until the agent is deployed. Promote to `err` in a follow-up once the fleet is green. While in this file, add the same warn-level assertion for the pre-existing bridge-to-bridge neighbor drop, which is equally invisible today.

STEP 10 infra/deploy-hosts.sh:200-236. The post-deploy health gate checks only unit-active, cloud-hypervisor proc count, and VM re-adoption. There is no data-path check, so a guard rule that black-holes all sandbox egress would pass it host after host. Add: assert `nft list chain inet platinum_filter pt_guard` contains the link-local drop AND does not contain more rules than PT_EGRESS_BLOCK_CIDRS entries plus one. Abort the rollout otherwise.

STEP 11 docs/networking.md. ADDITIVE ONLY. Do NOT touch the `169.254.169.254/32` examples at :133/:137/:141/:149 or the mode table: those are `mode:"allow"` entries, which means "drop these", i.e. they are metadata BLOCKS and remain correct. Add one short paragraph under the egress section: link-local 169.254.0.0/16 is now dropped host-wide on the forward path regardless of per-sandbox policy, so listing it under `mode:"allow"` is redundant but harmless; unlike per-sandbox rules (which match source IP and are spoofable, see the existing caveat at :130) the host-wide drop matches destination and cannot be evaded. Mention PT_EGRESS_BLOCK_CIDRS and name 168.63.129.16/32 (Azure wireserver) and 100.100.100.200/32 (Alibaba) as recommended additions on those clouds, since they are ordinary routable addresses and not covered by the link-local rule. Per house convention, if any language tab in this section is edited, mirror it across ts/py/bash/curl.

DO NOT DO (deleted from the original plan, verified wrong):
- Do NOT add a 169.254 rejection to apps/api/src/api/egressCidr.ts.
- Do NOT invert apps/api/src/api/egressCidr.test.ts:12,14.
- Do NOT rewrite the docs or dashboard 169.254 examples as "lies".
- Do NOT add `ip daddr 127.0.0.0/8 drop` (kernel martian filtering already handles it at the forward hook) or `ip6 daddr fe80::/10 drop` (the kernel never forwards IPv6 link-local, and guests have no v6 route since the masquerade is v4-only).
- Do NOT default PT_EGRESS_BLOCK_CIDRS to 100.64.0.0/10.
- Do NOT bundle the input-hook fix (see openObjections).

ROLLOUT ORDER: land the host-agent binary first (it self-installs the guard within 60s and is the authoritative, idempotent writer), confirm pt_guard appears in `nft list table inet platinum_filter` on one host, then land the infra script changes which cover fresh-host and post-reboot paths. Stage on ONE host before the fleet.

### Test plan
Everything below runs on macOS except the optional CI job and the hand-off. Nothing about the correctness of the fix depends on a live host.

1. New pure unit test, hosts/host-agent/cmd/host-agent/egress_guard_test.go, over `guardRuleset` (no nft, no root, no KVM):
   - the emitted document contains `ip daddr 169.254.0.0/16 drop` and it is the FIRST rule line inside the second table block;
   - the document contains exactly one `flush chain inet platinum_filter pt_guard` and it precedes the rule block;
   - the chain spec line contains `hook forward priority -10`;
   - an operator extra CIDR is emitted saddr-qualified with `ip saddr 10.42.0.0/16`;
   - injection-shaped input ("1.1.1.1/32 accept ; flush ruleset"), non-CIDR input, IPv6, and host-bits-set input are dropped from the output entirely and the rest still emits;
   - no line in the document contains a character outside [A-Za-z0-9_ \t{}/.:;#-] (catches statement-separator smuggling);
   - empty PT_EGRESS_BLOCK_CIDRS still emits the link-local rule.
   Run: `cd hosts/host-agent && go test ./cmd/host-agent/ -run 'TestGuardRuleset' -v`
2. Compile + vet, since egress.go and main.go both change: `cd hosts/host-agent && go build ./... && go vet ./...`
3. Shell syntax on all five infra scripts: `bash -n infra/03-network.sh infra/01-bootstrap.sh infra/02-verify.sh infra/scripts/host-install.sh infra/scripts/scaleway-gpu-host-install.sh` plus `shellcheck` if available.
4. Heredoc-expansion check for the generated /usr/local/bin/aec-network-up (the historical footgun in this file): extract the heredoc body, expand it the way the script would, and `bash -n` the result. Confirm the guard document survived verbatim and that `$BRIDGE`/`$EXT_IF` escaping still matches the :91-93 pattern.
5. THE LOAD-BEARING TEST, and it does NOT need a live host. Add a CI job to .github/workflows/tests.yml on ubuntu-latest: `sudo apt-get install -y nftables`, then inside `sudo unshare -n bash -c '...'` apply the exact generated ruleset, add a fake per-sandbox chain ending in a terminal `accept` hooked into forward the way egress.go:110 does, and assert with `nft list ruleset` that pt_guard sits at priority -10 ahead of forward and that the per-sandbox `accept` cannot short-circuit it. This proves the one claim the whole design rests on, and the argv-charset unit test does not.
6. Do NOT run the apps/api suite for this change; no CP file is touched. If any apps/api file is touched anyway, run PER FILE (`bun test src/...`), never the full suite (mock.module leakage).
7. Regression guard for the STEP 1 sub-fix, in the same netns CI job: install the base forward rules, insert a fake `ip saddr 10.42.1.5 jump egress_fake` at the head, run the new ensure_fwd block twice, and assert the jump rule SURVIVES and no base rule is duplicated. This is the exact failure the old line 53 caused.

HAND-OFF (human, on the Scaleway dev host; not required for the fix to be correct):
 a. PRECONDITION, run this FIRST: `ip route get 169.254.169.254` on the host. No route means the finding is purely latent and the fix is pure defense in depth.
 b. BEFORE the change, from inside a running sandbox: `curl -s -m3 http://169.254.169.254/latest/meta-data/iam/security-credentials/` and `curl -s -m3 http://169.254.42.42/conf`. Record results. This is the repro nobody has run and it settles HIGH vs BLOCKER.
 c. BEFORE the change, capture `nft -a list chain inet platinum_filter forward` so the jump rules are recorded.
 d. Apply, run `bash infra/03-network.sh` TWICE, then re-capture the same listing: the pre-existing per-sandbox jump rules MUST still be present and base rules MUST NOT be duplicated.
 e. `nft list table inet platinum_filter` shows pt_guard exactly once, priority -10, with the link-local drop.
 f. Re-run the curls from a guest: must time out or be refused.
 g. Normal egress still works: `curl -s -m5 https://example.com` from a guest returns 200.
 h. Set a per-sandbox egress policy via the API and confirm it still takes effect (the guard must not shadow the per-sandbox chains hooked in at egress.go:110).
 i. `bash infra/02-verify.sh` exits 0 on a host role and on a cp role.
 j. Reboot the host; re-run (f) and (g) to prove the boot path (aec-network-up plus /etc/nftables.conf) carries the guard.
 k. `nft delete chain inet platinum_filter pt_guard`; the agent restores it within 60s with no log spam in steady state.
 l. Kill-switch drill: set PT_EGRESS_GUARD_DISABLE=1 in /etc/platinum/host.env, restart the unit, confirm the agent stops re-installing.

### Live verification (human hand-off)
Two things this fix cannot prove on macOS. FIRST, the missing repro, and it starts with a precondition nobody checked: `ip route get 169.254.169.254` on the host. If there is no route out EXT_IF, the exposure is latent and the fix is defense in depth. If there is, run from inside a live sandbox BEFORE the change: `curl -s -m3 http://169.254.169.254/latest/meta-data/iam/security-credentials/` and `curl -s -m3 http://169.254.42.42/conf`. Any 200 with credential material upgrades this to a proven blocker; two timeouts confirm HIGH. SECOND, and this one is now non-optional because of the flush bug I found: capture `nft -a list chain inet platinum_filter forward` BEFORE running 03-network.sh, then run it twice and confirm the per-sandbox `ip saddr <ip> jump egress_<tap>` rules SURVIVED. Under the current code they do not, and the original verification procedure would have silently stripped egress enforcement from every locked-down sandbox on the box while appearing to succeed. Then the enforcement and non-regression set: pt_guard present exactly once at priority -10; metadata curls now fail; ordinary `curl https://example.com` from a guest still returns 200; an existing per-sandbox egress policy still applies; 02-verify.sh exits 0 for both host and cp roles; the guard survives a reboot; deleting pt_guard is repaired within 60s; and PT_EGRESS_GUARD_DISABLE=1 plus a restart stops the loop. None of this runs on macOS: nftables, the bridge, and the guests all need Linux plus /dev/kvm.

### Surviving objections (9)
- SEVERITY IS HIGH, NOT BLOCKER, AND THE EXPLOIT IS STILL UNPROVEN. Nobody has ever received a byte from a metadata service through this path. The Scaleway Elastic Metal host has no AWS-style instance profile, so 'steals cloud IAM role credentials' is a portability risk that becomes true the day a sandbox host runs on EC2/GCE with an instance profile. Run the precondition (`ip route get 169.254.169.254`) and the in-guest curls before deciding how loudly to talk about this externally.
- A SEPARATE AND ARGUABLY WORSE FINDING IS BEING DEFERRED, DELIBERATELY. infra/01-bootstrap.sh:249-257 installs an input chain that accepts tcp dport {22, 80, 443, 3000, 8080} with NO iifname restriction, so guests at 10.42.0.x can reach the host's sshd and any CP or edge listener at 10.42.0.1. Unlike the metadata path this is UNCONDITIONAL: it needs no upstream route and no cooperating metadata service. pt_guard is forward-hook only and does NOT close it. The fix is an early `iifname "pt-br0" ct state new drop` in the input chain, but it first needs a check that no guest-to-host service is load-bearing (setup-vsock-rpc.sh:66-75 already threads rules into that same input chain), so it must not be silently bundled here. FILE IT AT A HIGHER SEVERITY THAN SEC-N1.
- THE 03-NETWORK.SH FLUSH BUG (STEP 1) IS A PRE-EXISTING PRODUCTION BUG THAT PREDATES THIS WORK. Any operator who has run infra/03-network.sh on a host with running sandboxes has already silently unhooked their egress policies. Worth an ops check on the live fleet independent of this PR: compare `nft -a list chain inet platinum_filter forward` jump rules against sandboxes that have metadata.egress set.
- THE AUDIT'S SECOND CLAIM (GUEST REACHES THE CP AND PEER HOSTS) SHIPS UNFIXED, BY CHOICE. PT_EGRESS_BLOCK_CIDRS defaults empty. The path is mostly dead anyway: 03-network.sh:47 masquerades only oifname $EXT_IF and the accept at :55 is oifname $EXT_IF only, so traffic toward 100.64.0.0/10 exits tailscale0 with an un-NATed 10.42.0.x source and has no return route. Defaulting the tailnet CIDR on would create a real fleet-black-hole risk to close a mostly-theoretical path. Do not read this PR as closing that half of the finding.
- FAIL-OPEN IS A DELIBERATE AVAILABILITY-OVER-SECURITY TRADEOFF. A host whose nft is broken keeps serving sandboxes unprotected rather than refusing every spawn. PT_EGRESS_GUARD_STRICT=1 inverts it. This should be an explicitly reviewed decision in the PR, not an implementation accident.
- FIVE SEPARATE WRITERS NOW TOUCH platinum_filter (03-network.sh, the aec-network-up heredoc, 01-bootstrap.sh's /etc/nftables.conf, host-install.sh, scaleway-gpu-host-install.sh) plus the agent. They already disagree with each other today. The agent's atomic 60s re-ensure is the authority; the scripts only need to cover the pre-agent and post-reboot windows. If /etc/nftables.conf ever gains `flush ruleset` or `delete table inet platinum_filter`, it will wipe pt_guard AND every live per-sandbox egress chain at once. Leave a comment in that template saying so.
- pt_guard HAS NO LEADING `ct state established,related accept`, so it drops mid-flight packets, not just new flows. Irrelevant for link-local, but any future PT_EGRESS_BLOCK_CIDRS addition severs live guest connections with no drain. Document it where the env var is documented.
- IPv6 IS ENTIRELY UNCOVERED AND THAT IS FINE TODAY (guests have no v6 route; the masquerade is v4-only). If IPv6 guest networking ever ships, the real target is AWS IMDS-over-IPv6 at fd00:ec2::254/128, not the fe80::/10 rule the original plan proposed.
- aec-network-down (03-network.sh:103-107) deletes only platinum_nat, so pt_guard survives a network-down. Benign, but it means the guard can outlive the bridge; stated here so it is not discovered as a surprise.

### Files
`hosts/host-agent/cmd/host-agent/egress.go`, `hosts/host-agent/cmd/host-agent/main.go`, `hosts/host-agent/cmd/host-agent/egress_guard_test.go`, `infra/03-network.sh`, `infra/01-bootstrap.sh`, `infra/scripts/host-install.sh`, `infra/scripts/scaleway-gpu-host-install.sh`, `infra/02-verify.sh`, `infra/deploy-hosts.sh`, `docs/networking.md`, `.github/workflows/tests.yml`

### Commit
```
fix(net): always-on link-local metadata drop on the sandbox forward path

Sandbox egress had no baseline deny: the base forward chain accepted
bridge-to-world unconditionally, per-sandbox policy is opt-in and defaults
to accept, and nothing anywhere blocked 169.254.0.0/16. A guest could reach
the cloud metadata service on any host that routes link-local.

Adds a pt_guard base chain at forward priority -10 that drops link-local
before any other forward rule runs. Because it matches on destination it
cannot be evaded by source spoofing, unlike the source-matched per-sandbox
chains. Installed by every ruleset writer (03-network.sh, the boot-time
aec-network-up script, the nftables.conf template, both host installers)
and re-ensured atomically by the host-agent every 60s, so an operator
reloading nftables cannot silently un-protect a host. Extra destinations
via PT_EGRESS_BLOCK_CIDRS; PT_EGRESS_GUARD_DISABLE is the kill switch.

Also fixes a latent bug in the same file: the forward-chain idempotence
check in 03-network.sh tested for a literal that none of its rules contain,
so the guarded block ran on every invocation and its `flush chain forward`
destroyed the per-sandbox egress jump rules of every running sandbox.
Replaced with per-rule presence checks that append without flushing.

Verified: guardRuleset unit tests, host-agent build + vet, shell syntax on
all five infra scripts, and a netns CI job that applies the real ruleset and
asserts a per-sandbox terminal accept cannot short-circuit the guard.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
```

---

## 4. SEC-C1 — P1 / High — unauthenticated availability DoS, auto-recovering
**Decision:** FIX · **Effort:** M-L (larger than the original M: adds an IP-derivation fix, an observe-mode rollout, and DB-backed knobs) · **Migration:** no

### Severity call
P1 / High — unauthenticated availability DoS, auto-recovering. Real and still open. The audit's *mechanism* is wrong (see rationale) and the *original plan* was more dangerous than the bug; the revised plan below is what should ship.

### Why (what the decider verified)
IS IT A BUG: yes. Verified in the worktree at 8f01acd: grep shows rateAllow() is used at exactly six post-auth sites (contact.ts:23, billing.ts:151/275, sandboxes.ts:635/668/2222) and nowhere globally; the Hono chain from the shutdown gate (server.ts:72) to authMiddleware (server.ts:788) contains no throttle; better-auth is mounted raw at server.ts:810.

WHERE THE AUDIT IS WRONG (reviewer 1 is right, I confirmed it): a credential-less request costs ZERO DB reads. auth.ts:132-133 returns null on no token; authBetterAuth is only reached when a raw Request exists and getSession short-circuits without a cookie. The attacker must craft a `pt_live_a_b`-shaped bearer to buy one indexed select (auth.ts:156). And postgres.js queues on a full pool rather than erroring, so the failure mode is latency, not collapse. The "fleet goes down" chain also needs 5 continuous minutes (reconciler marks hosts lost at >5 min), during which single-threaded Bun CPU, not the 64-conn pool, is the binding constraint. So: not a P0 fleet-kill.

WHY IT IS STILL P1 AND NOT P2: the genuinely cheap vector I confirmed is /api/auth/*. better-auth 1.6.11's own limiter is `enabled: options.rateLimit?.enabled ?? isProduction` (node_modules/better-auth/dist/context/create-context.mjs:168), auth/index.ts sets no `rateLimit` key at all, and NODE_ENV is set nowhere in the repo or infra (only read as a Sentry fallback at observability.ts:62). So the default 3-per-10s sign-in/sign-up rule and the 100-per-10s global rule (dist/api/rate-limiter/index.mjs:185-198) are OFF in prod today. Unauthenticated scrypt password hashing at unlimited rate on a single-threaded runtime is a real, cheap, CPU-bound DoS plus unlimited credential stuffing. That alone justifies shipping.

WHY THE ORIGINAL PLAN MUST BE REVISED (both reviewers found the same blocker; I verified it): apps/web/next.config.ts rewrites /api/*, /internal/*, /v1/*, /status to API_ORIGIN, so all dashboard traffic arrives via Vercel. infra/caddy/Caddyfile's (proxy_to_bun) sets `header_up X-Real-IP {remote_host}` (= the Vercel egress IP) and proxies to 127.0.0.1, so x-pt-peer-ip is loopback. rateLimit.ts:84-89 then resolves `cf-connecting-ip ?? x-real-ip ?? XFF[0]` — and api.platinum.dev is issued via HTTP-01 (Caddyfile header), so it is not Cloudflare-proxied and cf-connecting-ip is absent. x-real-ip WINS. Every dashboard user worldwide therefore shares one bucket. Shipping the original 50 rps / 3-per-s-login defaults on that key is a self-inflicted global outage. Note this also means the EXISTING spawn limiter (sandboxes.ts:668, 5/s per IP) is already over-strict in prod for dashboard-originated creates — a live bug this plan fixes as a side effect.

OBJECTIONS I OVERRULED: (a) reviewer 2's semaphore re-entrancy/deadlock claim is wrong — auth.ts:284 (authenticate) and :296 (authBetterAuth) are SEQUENTIAL calls inside authenticateRequest, not nested, so acquiring in the two leaves needs no token threading. Its instrumentation-point half is right and adopted. (b) reviewer 1's "just enable better-auth's limiter instead" is right about /api/auth but does not cover /v1, /internal, preview or compat, so it becomes layer 0 of the fix, not a replacement. (c) reviewer 1's P2 downgrade is rejected: unlimited unauthenticated scrypt on one thread is worth more than "hardening".

### Final plan
Ship in FOUR layers, in this order. Layers 0 and 3 are safe to enforce immediately; layers 1 and 2 ship in observe mode and are flipped to enforce from the DB config table after reading counters. No schema migration.

--------------------------------------------------------------------
LAYER 0 — turn on better-auth's own limiter (do this first; smallest, highest value)
--------------------------------------------------------------------
apps/api/src/auth/index.ts, in the top-level betterAuth({...}) options object (alongside `trustedOrigins` at :77 / `advanced` at :469), add:

  rateLimit: {
    enabled: true,          // do NOT rely on NODE_ENV; it is unset everywhere in this repo
    window: 10,
    max: 100,               // global per-IP per 10s on /api/auth/*
    customStorage: bauthRateStore,   // see below
  },

Do NOT set NODE_ENV=production to achieve this: create-context.mjs:39 also gates the default-secret guard on isProduction and other behaviour changes with it.

Why this works and needs no IP fix: better-auth resolves its key with getIp (dist/utils/get-request-ip.mjs:8), default header list ["x-forwarded-for"], LEFTMOST entry. Through the Vercel -> Caddy chain the XFF chain is preserved (Caddy appends, per the (proxy_to_bun) comment) so XFF[0] is the real end client. This is the one place where leftmost-XFF is already the right key. It activates the built-in special rules: 3 req / 10s on /sign-in, /sign-up, /change-password, /change-email, and 3 req / 60s on /forget-password + verification-email sends (dist/api/rate-limiter/index.mjs:185-198).

bauthRateStore: default `storage:'memory'` (create-context.mjs:171) uses a Map that only deletes entries lazily on read (dist/api/rate-limiter/index.mjs:78-88) — an XFF-rotation flood grows it without bound. Write a ~25-line customStorage in auth/index.ts (or a new src/authRateStore.ts) with the same get/set contract ({key,count,lastRequest} + expiry) over a Map capped at 50_000 entries, evicting with the stale-first single-pass scan pattern already used at auth.ts:246-258. Ten-line unit test.

--------------------------------------------------------------------
LAYER 1 — pre-auth gate at the Bun.serve choke point (observe -> enforce)
--------------------------------------------------------------------
1a. Fix IP derivation. In apps/api/src/rateLimit.ts do NOT modify the existing clientIpFromHeaders (audit.ts:27 and auth/index.ts:21 depend on its current semantics). ADD two exported functions:

  export function hopIpFromHeaders(h: Headers): string
    // UNSPOOFABLE immediate-hop identity.
    // peer = h.get('x-pt-peer-ip'); if peer && !isLoopbackPeer(peer) return peer;
    // else return h.get('x-real-ip') ?? 'unknown';        // Caddy sets this from {remote_host}
  export function endClientIpFromHeaders(h: Headers): string
    // SPOOFABLE but accurate end-client identity.
    // peer if non-loopback; else cf-connecting-ip; else leftmost XFF; else hopIp.

1b. Bound the bucket map. In rateLimit.ts: add MAX_BUCKETS (default 200_000, injectable for tests) and, when inserting at capacity, evict using a stale-first SINGLE-PASS scan copied from auth.ts:246-258 (break on the first entry older than the idle cutoff, else track the oldest lastRefillMs). Do NOT use `buckets.keys().next().value` — rateAllow mutates in place and never re-inserts, so insertion order evicts the OLDEST-LIVED legitimate client, exactly backwards under a key-rotation flood. Add `.unref()` to the sweep interval at rateLimit.ts:22 (it currently lacks it, unlike auth.ts:81) and drop the idle cutoff from 10 min to 2 min. Export `__resetBucketsForTest()` and allow the cap to be injected, because `buckets` is module-global and rateLimit.test.ts already shares it.

1c. preAuthGate. In rateLimit.ts export:

  export type PreAuthDecision = { allow: boolean; tier: string; key: string };
  export function preAuthDecide(req: Request, method: string, pathname: string, host: string, isPreviewHost: boolean): PreAuthDecision

Logic, in order:
  - method === 'OPTIONS' -> allow, tier 'preflight' (no token). CORS preflights must not halve a browser's budget; the OPTIONS short-circuit at server.ts:757-762 does no DB work.
  - isPreviewHost (caller passes the result of the SAME matchers the fetch handler already uses: matchProxyHost / matchEnvdHost / matchE2bApiHost / matchE2bServiceHost) -> tier 'preview', key `pre:sbx:${endClientIp}`, rate cfgNumber('ratelimit.preview_rate_per_s') default 300, burst 1000. This is CUSTOMER APPLICATION traffic (their SPA, HMR, assets) and must never be throttled at API rates.
  - exact pathname in {'/health','/status','/status.json'} -> tier 'public', key `pre:pub:${hopIp}`, 20/s burst 100. Exempt-but-not-free: /health runs `select 1` (server.ts:696) and /status is DB-backed behind a 15s cache, so an unlimited exemption is a free DB-touching endpoint for anyone who reads this plan.
  - pathname in {'/v1/billing/webhook/stripe','/v1/apps/github/callback'} or matching ^/v1/apps/[^/]+/git-push$ -> tier 'hook', key `pre:hook:${hopIp}`, 50/s burst 500. These are HMAC-authenticated public intake registered before authMiddleware (server.ts:812-825); a 429'd Stripe delivery can lose a paid grant given the known dedup-before-grant defect.
  - pathname.startsWith('/internal/') -> tier 'internal', key `pre:int:${endClientIp}`, 100/s burst 300. Host-agent cadence is ~3-5 req/s per host (poll loop every ~500ms + 30/60s tickers), so this has 20x headroom.
  - pathname.startsWith('/api/auth/') && method === 'POST' -> tier 'login', key `pre:login:${hopIp}`, 5/s burst 30. NOTE: keyed on the UNSPOOFABLE hop, and deliberately loose, because layer 0 already does the precise per-real-client 3-per-10s limiting. This tier exists only to bound the *insertion rate* into better-auth's store under XFF rotation.
  - default -> tier 'api'. Check TWO buckets, deny if either denies:
        `pre:c:${endClientIp}` at cfg('ratelimit.api_rate_per_s') default 50, burst 200      (per real client; correct through Vercel)
        `pre:h:${hopIp}`      at cfg('ratelimit.hop_rate_per_s') default 800, burst 3000    (aggregate ceiling per proxy hop; unspoofable, so XFF rotation cannot escape it)
    The dual key is the whole answer to the Vercel-collapse blocker: normal shared-proxy traffic is judged per real user, while a spoofing attacker still hits the hop ceiling.

  Mode: cfgString('ratelimit.preauth_mode') in {'off','observe','enforce'}, default 'observe'. In 'observe', compute and count but always allow.

  export function preAuthGate(...) -> Response | null  wraps preAuthDecide, increments a module-level counter Map<tier, {checked, wouldBlock, blocked}> (exported for /metrics), and on enforce+deny returns a 429 with body {error:'rate limited', code:'rate_limited'} (set `code` yourself: ensureErrorCode at server.ts:~86 is Hono-only and never runs here), header Retry-After: 1, AND the CORS headers when the Origin is a dashboard origin — export isDashboardOrigin from server.ts (it is currently a private function at server.ts:740) or lift it into a tiny shared module, otherwise a browser sees an opaque network error instead of a 429.

1d. Wire it. apps/api/src/server.ts, inside `async fetch(req, srv)`, immediately after `const reqWithPeer = new Request(req, { headers });` (the line ending the peer-IP stamp block, ~:1433) and BEFORE the e2b block (~:1447), the preview block (~:1491), the terminal branch (~:1518) and `app.fetch` (~:1553):

    const incomingHost = req.headers.get('host') ?? '';
    const isPreviewHost =
      (sandboxDomainConfigured() && matchProxyHost(incomingHost)) ||
      (e2bDomainConfigured() && cfgBool(K.COMPAT_E2B_ENABLED) &&
        (!!matchEnvdHost(incomingHost) || matchE2bApiHost(incomingHost) || !!matchE2bServiceHost(incomingHost)));
    const limited = preAuthGate(reqWithPeer, req.method, url.pathname, incomingHost, isPreviewHost);
    if (limited) return limited;

This is the only placement that covers the pre-Hono short-circuits (the lesson from the earlier security PR). It must contain no awaits and no throws — it runs before Hono's onError, so an exception here 500s the entire CP.

1e. Expose counters. In the /metrics handler (server.ts:1126) emit `platinum_preauth_checked_total{tier=...}`, `..._would_block_total{tier=...}`, `..._blocked_total{tier=...}` from the exported counter map. This is what the operator reads before flipping to enforce.

--------------------------------------------------------------------
LAYER 2 — auth concurrency semaphore (observe -> enforce; the unspoofable backstop)
--------------------------------------------------------------------
New apps/api/src/authSemaphore.ts: one lane, cap = cfgNumber('ratelimit.auth_max_conc') default 32 (0 = unlimited, the kill switch), bounded waiter queue of 128, 300ms wait timeout, and an optional priority sub-lane reserving cfgNumber('ratelimit.auth_reserved_conc') default 0 slots for callers whose hopIp matches PT_AUTH_PRIORITY_CIDRS (default empty). Export `acquireAuthSlot(priority: boolean): Promise<() => void | null>` and `export const AUTH_BUSY: unique symbol`.

Do NOT lane by pathname. Reviewer 2 is right that `/internal/*` is attacker-selectable pre-auth, so a path-selected "reserved lane for host-agents" reserves nothing. The reservation is opt-in by unspoofable source CIDR, left empty by default and populated by ops after observing which source IPs the fleet actually presents.

Instrument the two DB-touching LEAVES, not authenticateRequest:
  - auth.ts:132 `authenticate()` -> return type becomes `Promise<AuthCtx | null | typeof AUTH_BUSY>`; acquire before the first DB touch, release in `finally`.
  - auth.ts:305 `authBetterAuth()` -> same.
There is NO re-entrancy hazard: authenticateRequest calls authenticate (:284) and authBetterAuth (:296) SEQUENTIALLY, never nested, so no held-token threading is needed. Verified in the source. authenticateRequest itself must NOT acquire; it just propagates AUTH_BUSY.

Call sites to update (complete list, greped):
  - server.ts:788 authMiddleware -> AUTH_BUSY => `c.json({error:'overloaded', code:'overloaded'}, 503)` + Retry-After: 1 (must not fall through to the 401 branch).
  - server.ts:1127 /metrics -> AUTH_BUSY => 503 text.
  - server.ts:1524 terminal WS authenticateRequest AND server.ts:1528 the `?token=` fallback `authenticate(...)` -> AUTH_BUSY => `new Response('overloaded', {status:503})`.
  - compat/core/auth.ts:37 authenticateCompat -> propagate AUTH_BUSY (change its return type) and map to 503 at its caller compat/e2b/controlPlane.ts:31 and any daytona twin. This is the hole the original plan left open: the compat surfaces bypass authenticateRequest entirely.
The union return type makes any missed site a compile error; that is the point of using a symbol rather than throwing.

Observe mode: while cfgString('ratelimit.preauth_mode') !== 'enforce', the semaphore counts would-shed but never returns AUTH_BUSY.

--------------------------------------------------------------------
LAYER 3 — fix the existing limiters that already have the Vercel-collapse defect
--------------------------------------------------------------------
apps/api/src/api/sandboxes.ts:665-668: the spawn bucket keys on clientIpFromHeaders, which in prod is the Vercel egress IP, so every dashboard user in the fleet shares one 5/s bucket TODAY. Change to check two buckets and deny if either denies: `spawn:org:${auth.orgId}` at the same 5/s/20 (the semantically correct scope for a post-auth limiter) and `spawn:ip:${endClientIpFromHeaders(...)}` at the same rate. Keep the existing audit row and 429 body shape unchanged.

Optional (audit asked for it, cheap): in the spend-gate middleware (server.ts:~850), after auth resolves, for POST/PUT/PATCH add `rateAllow('orgmut:'+auth.orgId, 20, 60)` -> 429. Bounds a stolen-key spend flood per org.

--------------------------------------------------------------------
CONFIG KEYS (apps/api/src/config.ts REGISTRY — no migration, app_config rows are overrides only)
--------------------------------------------------------------------
Add, category 'ratelimit', every default equal to the values above so an empty app_config == the behaviour described:
  'ratelimit.preauth_mode'        string  default 'observe'   (off|observe|enforce)
  'ratelimit.api_rate_per_s'      number  default 50   min 0 max 100000
  'ratelimit.api_burst'           number  default 200
  'ratelimit.hop_rate_per_s'      number  default 800
  'ratelimit.hop_burst'           number  default 3000
  'ratelimit.preview_rate_per_s'  number  default 300
  'ratelimit.internal_rate_per_s' number  default 100
  'ratelimit.login_rate_per_s'    number  default 5
  'ratelimit.auth_max_conc'       number  default 32   min 0 (0 = unlimited kill switch)
  'ratelimit.auth_reserved_conc'  number  default 0
Use cfgNumber/cfgString (sync, cache-only, never throws, 20s refresh + immediate refresh after an admin write). Env vars are the WRONG home for these: loosening a mis-tuned limiter during an incident must not require a CP restart.

--------------------------------------------------------------------
ROLLOUT (mandatory ordering)
--------------------------------------------------------------------
1. Deploy with preauth_mode='observe' (layer 0 IS enforced from day one; it is per-real-client and has upstream defaults behind it).
2. Read /metrics would_block counters and the audit_events.ip distribution for a week.
3. Flip 'ratelimit.preauth_mode' to 'enforce' through the admin config API. No deploy. Roll back the same way in seconds.
All state is in-process, so a binary rollback fully reverts; in-flight sandboxes and host-agent long-polls (3s timeout) are unaffected by a CP swap.

### Test plan
All runnable on macOS (control plane only). Run tests PER FILE — full-suite `bun test` is broken by mock.module leakage.

cd apps/api
1. bun test src/rateLimit.test.ts — extend with:
   - IP-derivation TABLE TEST over the four header shapes that actually occur, asserting the derived (endClientIp, hopIp) pair. This is the single most important test in the change:
       a) Vercel -> Caddy -> Bun: {x-pt-peer-ip:'127.0.0.1', x-real-ip:'<vercel-egress>', x-forwarded-for:'<client>, <vercel-egress>'} => endClient '<client>', hop '<vercel-egress>'.
       b) SDK direct -> Caddy -> Bun: {x-pt-peer-ip:'::ffff:127.0.0.1', x-real-ip:'<client>', x-forwarded-for:'<client>'} => endClient '<client>', hop '<client>'.
       c) Direct to Bun (dev/:3000): {x-pt-peer-ip:'<client>'} => both '<client>'.
       d) Spoof attempt direct-to-Caddy: {x-pt-peer-ip:'127.0.0.1', x-real-ip:'<attacker>', x-forwarded-for:'1.2.3.4, <attacker>'} => endClient '1.2.3.4' (spoofed, accepted) but hop '<attacker>' (assert the hop bucket still catches it).
   - preAuthDecide tier selection: OPTIONS => 'preflight' allow; /health, /status, /status.json => 'public'; /v1/billing/webhook/stripe, /v1/apps/x/git-push, /v1/apps/github/callback => 'hook'; /internal/hosts/h1/heartbeat => 'internal'; POST /api/auth/sign-in/email => 'login'; isPreviewHost=true => 'preview'; everything else => 'api'.
   - Enforcement: with mode 'observe' a drained bucket still returns allow=true; with 'enforce' it 429s with Retry-After:'1' and body code 'rate_limited'.
   - Dual-key: rotating endClientIp 10_000 times at a fixed hopIp eventually denies on the hop bucket.
   - REGRESSION GUARD: at the internal tier's default, 5 req/s sustained for a simulated 10 minutes (injected `now`, no sleeping) never denies. This is the highest-blast-radius regression the change can cause.
   - MAX_BUCKETS: with an injected cap of 100, insert 1000 keys and assert size <= 100 AND that a bucket touched on every iteration survives (proves stale-first, not insertion-order, eviction). Use __resetBucketsForTest() in beforeEach because `buckets` is module-global and shared with the existing tests.
2. bun test src/authSemaphore.test.ts (new) — concurrency never exceeds the cap with a slow stub; a waiter past 300ms resolves AUTH_BUSY; the slot is released when the wrapped fn throws; cap 0 disables entirely; the priority sub-lane still admits while the main lane is saturated.
3. bun test src/authRateStore.test.ts (new, if layer 0's store is its own file) — expiry, cap, stale-first eviction.
4. Re-run touched neighbours per file: bun test src/rateLimit.test.ts src/scopes.test.ts src/hostConfinement.test.ts src/audit.test.ts src/config.test.ts (each as its own invocation).
5. Typecheck: bunx tsc --noEmit (the AUTH_BUSY union is designed so a missed call site fails here — treat any error in compat/ or server.ts as a real finding, not noise).
6. Local CP integration (PORT=3002 bun src/server.ts). Set 'ratelimit.preauth_mode'='enforce' locally. IMPORTANT: curl from localhost makes the peer non-loopback-free and forwarded headers absent, so you must inject headers to exercise the real code path:
   - 400x `curl -H 'x-forwarded-for: 9.9.9.9' -H 'x-real-ip: 8.8.8.8' -H 'Authorization: Bearer pt_live_x_x' localhost:3002/v1/sandboxes` — 401s flip to 429 at the burst boundary.
   - Same loop with a DIFFERENT x-forwarded-for each iteration — confirms the hop bucket eventually 429s anyway.
   - `curl localhost:3002/health` stays 200 throughout; `curl localhost:3002/internal/hosts/x/heartbeat` at 5/s never 429s.
   - POST /api/auth/sign-in/email 20x with a fixed XFF — confirm better-auth itself returns its 429 after 3 in 10s (proves layer 0 is live).
7. go build ./... in hosts/host-agent (no changes expected; compile check only). Nothing in this change can be runtime-verified for the data plane on macOS.

### Live verification (human hand-off)
Human runs these; none of them are load-bearing for correctness.

1. BEFORE flipping to enforce, settle the IP question with data instead of assumption. On the prod CP box:
   psql "$DATABASE_URL" -c "select ip, count(*) from audit_events where created_at > now() - interval '7 days' and source = 'web' group by 1 order by 2 desc limit 20;"
   If the top rows are a handful of Vercel egress IPs, the collapse is confirmed and the dual-key design is doing exactly what it must. If they are diverse client IPs, raise the hop-tier defaults (the chain is different from what the Caddyfile implies) and say so.
2. Confirm the Vercel XFF assumption directly: from a browser on the dashboard, hit a route that echoes headers (or `sudo journalctl -u caddy | grep -i forwarded`) and verify x-forwarded-for[0] is the real client and x-real-ip is the Vercel egress.
3. Deploy in observe mode. After ~1 week: curl -H "Authorization: Bearer $ADMIN_TOKEN" https://api.platinum.dev/metrics | grep preauth — confirm would_block_total is ~0 for tiers 'internal', 'hook', 'public' and 'preview'. Any nonzero on 'internal' means the defaults are wrong for the fleet: do NOT enforce until it is zero.
4. Watch the fleet for 10 minutes after each deploy: `sudo journalctl -u platinum-host-agent -f` for poll/heartbeat errors, and confirm no host flaps to 'lost' in the admin panel.
5. Verify layer 0 in prod immediately (it enforces on deploy): 5 rapid failed logins from one client should start returning better-auth's 429 with Retry-After after the 3rd within 10s. If real users report being locked out, the fix is `rateLimit: { customRules: { '/sign-in/email': { window: 10, max: 10 } } }`, not disabling it.
6. Only then flip 'ratelimit.preauth_mode' to 'enforce' via the admin config API, and watch /metrics blocked_total plus the support channel for an hour. Rollback is the same API call, no deploy.

### Surviving objections (9)
- Severity is disputed between the reviewers. Reviewer 1 argues P2 because a credential-less flood does zero DB work (true, verified: auth.ts:132 returns null before any query) and postgres.js queues rather than errors. I settled on P1 because /api/auth/* sign-in runs unlimited scrypt on a single-threaded runtime with better-auth's own limiter switched off. If you disagree with that weighting, layer 0 alone is the P1 part and layers 1-2 are the P2 part; they can ship separately.
- The audit's stated mechanism ('1 DB read for API keys, 3 for sessions, per unauthenticated request') is wrong and should be corrected in the audit record. An attacker needs a pt_live_-shaped bearer to buy even one indexed select. The pool-exhaustion arithmetic in the original finding does not hold.
- The end-client tier keys on leftmost-XFF, which a client talking directly to Caddy CAN spoof to rotate bucket keys. This is accepted deliberately: the unspoofable hop-tier bucket and the auth semaphore are the backstops. It does mean the per-client tier is best-effort and must never be relied on for anything security-relevant beyond availability.
- Everything remains per-process in-memory, so N control-plane instances give N times the effective limit, and a blue-green SO_REUSEPORT overlap briefly doubles it. This is the caveat already documented at rateLimit.ts:10-11. Not worsened, not solved. A shared store (the CP-M2 finding) is still open.
- WebSocket frames on already-established terminal and sandbox-proxy tunnels bypass the gate entirely, and those are the most expensive per-byte paths in the CP. The gate covers connection establishment only; do not describe it as universal.
- NODE_ENV being unset fleet-wide is worth its own finding. It silently disabled better-auth's rate limiter (fixed here explicitly) and it also means better-auth's default-secret guard (create-context.mjs:39) never fires. Somebody should confirm BETTER_AUTH_SECRET is actually set in prod.
- The existing spawn limiter (sandboxes.ts:668) is over-strict in prod TODAY for the same Vercel-collapse reason: every dashboard user in the fleet shares one 5/s bucket. Layer 3 fixes it, but if dashboard creates have ever been mysteriously 429ing, that is the cause and it predates this change.
- better-auth's memory rate-limit store deletes entries only lazily on read, so it grows under XFF rotation. Layer 0's customStorage caps it, but that is a wrapper around library behaviour and should be re-checked on the next better-auth bump.
- Neither the TS SDK nor the CLI retries 429 (frozen contract) and there is no 503 retry path, so anything this gate sheds surfaces to a user as a hard error rather than a slowdown. That is why the rollout is observe-first and why every threshold is DB-tunable.

### Files
`apps/api/src/auth/index.ts`, `apps/api/src/rateLimit.ts`, `apps/api/src/authSemaphore.ts (new)`, `apps/api/src/auth.ts`, `apps/api/src/server.ts`, `apps/api/src/config.ts`, `apps/api/src/api/sandboxes.ts`, `apps/api/src/compat/core/auth.ts`, `apps/api/src/rateLimit.test.ts`, `apps/api/src/authSemaphore.test.ts (new)`, `OPS.md`, `SECURITY.md`

### Commit
```
feat(api): pre-auth rate limiting, auth concurrency caps, and correct client-IP derivation behind the proxy chain

Enables the auth library's built-in per-client limiter (it was silently off
because NODE_ENV is unset), which restores the 3-per-10s sign-in rule and
bounds unauthenticated password-hashing work.

Adds a pre-auth token-bucket gate at the Bun.serve entry point, above every
pre-Hono short-circuit (compat hosts, sandbox preview, terminal upgrades), with
separate tiers for customer preview traffic, host-agent internal calls,
signature-authenticated webhooks and the public health/status endpoints. Ships
in observe mode; thresholds and the enforce switch live in the DB-backed config
registry so they change without a restart.

Fixes client-IP derivation for limiting: behind the proxy chain X-Real-IP is the
immediate hop, not the caller, so every dashboard user collapsed into a single
bucket. Limits now check a per-client key and an unspoofable per-hop ceiling,
and the sandbox-spawn limiter is rescoped to org plus client IP.

Adds a bounded concurrency lane around the two credential-verification leaves so
a flood sheds with 503 instead of queueing behind the connection pool, covering
the compat and terminal paths that bypass the main middleware. Bucket-map
eviction switched to a stale-first scan; insertion-order eviction dropped
legitimate long-lived clients first.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
```

---

## 5. CP-C1 — High, not Critical
**Decision:** FIX · **Effort:** S-M (smaller than the original plan: the WS watchdog and the default-on timers are cut) · **Migration:** no

### Severity call
High, not Critical. Both reviewers and the plan agree on the downgrade and the code supports it. One leaked upstream socket + one pending Promise (holding the Request and up to MAX_REQUEST_BODY_BYTES of buffered body) per request against a host that accepts TCP and then goes silent. A vanished peer self-heals via the kernel retransmit budget on the bytes written in open(); a refused connect 502s immediately at sandboxProxy.ts:702. Escalation to CP-wide FD exhaustion needs sustained traffic at a half-dead host.

### Why (what the decider verified)
REAL BUG, still open at 8f01acd, but the audit's prescribed fix (an overall deadline returning 504) is wrong for this codebase and is REJECTED.

Verified by reading: sandboxProxy.ts:511 opens `new Promise<Response>((resolve) => {...})` with no timer anywhere in the executor; bunConnect at :651-697 is called with only hostname/port/socket; the only five settle sites (:625 finishHeaders, :670 header cap, :679 close, :694 error, :702 connect-reject) are ALL socket-event driven; `grep -n signal apps/api/src/sandboxProxy.ts` returns only prose comments at :496 and :686. Nothing in server.ts wraps the two call sites (:1483, :1513) in a race or deadline. No test file references sandboxProxy.

The decisive evidence neither the plan nor the audit surfaced is commit 7396f54, "edge: drop arbitrary connect/dial timeouts — trust client AbortSignal + TCP RTO". Its body documents a real user incident (5xx flapping at exactly 5001-5007ms, caused by EDGE_HTTP_DIAL_TIMEOUT_MS=5000 firing false-negative under host CPU saturation where Bun.connect's open callback is scheduled with multi-second event-loop lag) and explicitly rejects the bump-the-number remedy. That commit removed EDGE_HTTP_DIAL_TIMEOUT_MS, UPSTREAM_WS_CONNECT_TIMEOUT_MS, AND SANDBOX_PROXY_UPSTREAM_CONNECT_TIMEOUT_MS, and in exchange added `signal?: AbortSignal` to the edge forwarder (apps/edge/src/server.ts:371, wired at :529 inside open(), passed at :694). The CP WS leg was left safe because client WS close cascades through closeSandboxProxyUpstream. The CP HTTP leg got NEITHER the timers (removed) NOR the AbortSignal (never added). That is the whole bug: an omission inside a deliberate, documented migration, not a missing timeout feature.

Therefore the fix is to finish 7396f54 on the CP HTTP leg, not to re-litigate it. Reviewer 2's objection to STEP 4 is CORRECT and verified: the proposed WS handshake watchdog is mechanically the same `upstream.close()` + `ws.close(1011, ...)` timer that 7396f54 deleted, addresses no part of CP-C1, and is the only proposed change that can kill a connection a user perceives as working. CUT.

Reviewer 2's three BLOCKERs are all confirmed against the code and are all incorporated:
- sock is assigned ONLY at :698 in `connectPromise.then(s => { sock = s })`. open(s) at :655 does not assign it (apps/edge/src/server.ts:522 does). A connect timer firing before the handshake resolves would therefore find sock === undefined, `sock?.end?.()` no-ops, and a late-resolving connect then assigns a socket nobody ever closes: strictly worse than today.
- Three awaits precede the Promise (lookupRoute :449, buildRouteHint :489, req.arrayBuffer() :503), so a client that gives up during any of them has signal.aborted === true before any listener is attached. A synchronous pre-check is mandatory.
- Module-scope `const X = parseInt(process.env...)` (the existing pattern at :286-289) freezes at import, so process.env-based tests would be vacuous. Timeouts must be per-call options with env-resolved defaults.

Reviewer 1's design objection is also confirmed and incorporated: a single settle()/cleanup() pair cannot own the idle timer, because :625 resolves the promise while the body is still streaming. Two teardowns are required.

Where I overrule the plan on defaults: the plan's justification for a 300s pre-header default ("above Cloudflare's 100s 524, so a legit client is already gone") is wrong, as reviewer 1 showed, because the vendor-compat service URLs (server.ts:1452-1483) are driven by SDKs and curl that need not traverse Cloudflare. Combined with 7396f54's stated position, every new timer ships DEFAULT-DISABLED (0) and is opt-in, with one explicitly gated exception decided by a measurement in STEP 0. The load-bearing fix is the AbortSignal.

### Final plan
GOAL: finish commit 7396f54 on the CP's HTTP proxy leg. The AbortSignal is the fix. Timers are opt-in backstops that ship disabled.

--- STEP 0 (DO THIS FIRST: it decides one default) ---
Measure whether Bun.serve actually aborts req.signal, on macOS with the repo's Bun.
Write a throwaway script under the scratchpad (not committed) with a real Bun.serve on 127.0.0.1:0 whose handler logs `req.signal.aborted` transitions, then:
  (a) client sends a request and destroys the socket mid-flight before any response -> does abort fire?
  (b) handler returns a never-ending ReadableStream, client disconnects -> does abort fire? does the stream's cancel() run?
  (c) client opens a request and goes silent past `idleTimeout: 60` (server.ts:1408) -> does abort fire when Bun reaps the idle connection? (use a 2s idleTimeout for the probe)
Record the three answers in the PR body. They decide PT_SANDBOX_PROXY_HEADER_TIMEOUT_MS's shipped default:
  - if (a) AND (c) fire -> ship default 0 (disabled). The client's deadline is the only honest one; the leak is fully closed by STEP 1.
  - if either does NOT fire -> ship default 900000 (15 min) and say plainly in the PR body that it exists only because Bun does not surface client death on that path. 15 min is far above any legitimate first-byte wait and far below unbounded.
Do not guess. This is a 20-line script and it is the only thing standing between us and re-creating the 7396f54 incident.

--- STEP 1: thread the client AbortSignal (the actual fix) ---
apps/api/src/sandboxProxy.ts
1a. Change :443 to `export async function proxySandboxRequest(req: Request, signal?: AbortSignal): Promise<Response>`.
1b. Add a synchronous pre-check immediately before `return new Promise<Response>(...)` at :511:
      if (signal?.aborted) return notFound('client-aborted', 499);
    This covers a client that gave up during the awaits at :449, :489 or :503.
1c. Inside the executor, register the abort wiring EXACTLY where the edge does it, i.e. inside `open(s)` at :655, plus a second registration path for the pre-open window. Concretely:
      let settled = false;              // promise settled OR socket intentionally torn down
      const onAbort = () => {
        settled = true;
        try { sock?.end?.(); } catch {}
        if (bodyController) { try { bodyController.error(new Error('client aborted')); } catch {} }
        else if (!resolved) { resolved = true; resolve(notFound('client-aborted', 499)); }
        clearTimers();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    Register this ONCE, before bunConnect, not inside open(). Registering before connect is what makes the pre-open window safe; the edge gets away with registering in open() only because it has no long await chain in front of it.
1d. `signal?.removeEventListener('abort', onAbort)` inside clearTimers() (see STEP 3) so a completed request does not pin the listener to a long-lived signal.
1e. Do NOT add a second unsuppressed error log on the abort path: ending the socket while feedBody is mid-enqueue surfaces at error() (:681-694) as "Controller is already closed", which is already suppressed at :690.

apps/api/src/server.ts
1f. Pass the ORIGINAL `req.signal` at both call sites: :1483 -> `return proxySandboxRequest(mappedReq, req.signal);` and :1513 -> `return proxySandboxRequest(reqWithPeer, req.signal);`. Pass it explicitly. Do not rely on `new Request(req, {headers})` inheriting it: this file already documents at :1471-1475 and :1501-1505 that reconstructed Requests lose Bun internals.

--- STEP 2: fix the sock-assignment race (prerequisite for anything that calls sock.end()) ---
apps/api/src/sandboxProxy.ts:655 — assign `sock = s;` as the FIRST line of `open(s)`, matching apps/edge/src/server.ts:522. Keep the existing `.then` at :698 but make it leak-safe:
      connectPromise.then(s => { sock = s; if (settled) { try { s.end(); } catch {} } }).catch(...)
The `if (settled)` clause is mandatory: without it a connect that resolves AFTER an abort or a timer fire hands us a socket nobody closes, which is worse than the bug we are fixing. Do NOT present the race as an observed defect in the PR body: reviewer 1 is right that `data` runs in a later loop turn than the :698 microtask, so the existing `sock?.end?.()` sites are fine today. It becomes load-bearing only once abort and timers can fire before connect resolves.

--- STEP 3: opt-in, phase-scoped timers (all default 0 = disabled except per STEP 0) ---
Knob prefix must match the file's existing knob PT_SANDBOX_PROXY_MAX_HEADERS_BYTES (:286). Use PT_SANDBOX_PROXY_*, NOT PT_SBX_PROXY_*.
Resolve defaults at module scope but pass the VALUES as a per-call options object so tests can override:
      const envMs = (k: string, d: number) => { const v = parseInt(process.env[k] ?? ''); return Number.isFinite(v) && v >= 0 ? v : d; };
      export type ForwardTimeouts = { connectMs?: number; headerMs?: number; idleMs?: number };
      const defaultTimeouts = (): Required<ForwardTimeouts> => ({
        connectMs: envMs('PT_SANDBOX_PROXY_CONNECT_TIMEOUT_MS', 0),
        headerMs:  envMs('PT_SANDBOX_PROXY_HEADER_TIMEOUT_MS',  <STEP 0 decides: 0 or 900000>),
        idleMs:    envMs('PT_SANDBOX_PROXY_IDLE_TIMEOUT_MS',    0),
      });
`defaultTimeouts()` is called per request, so process.env changes in tests take effect. 0 means the timer is never armed.

TWO teardown scopes, not one (reviewer 1's design objection, confirmed against :625):
  - promiseTimers = { connect, header }. Cleared the instant the promise settles: at :625 (just before resolve), :670, :679, :694, :702, on abort, and on any timer fire.
  - socketTimer = idle. Its lifetime is the SOCKET, not the promise. Armed when the header timer is cleared at :625. Reset at the top of `data(_s, chunk)` (:659) on every inbound packet. Cleared at EVERY body-completion point, which the original plan under-counted:
        :540-541  identityRemaining === 0
        :565-566  chunked terminal 0-chunk
        :628-629  CL=0 immediate close inside finishHeaders
        :621      the ReadableStream cancel()
        :677      the WHOLE close() handler, not only the else-if at :679 (when bodyController exists close() takes the first branch and would otherwise never clear)
        :681      the WHOLE error() handler, same reason
    Write `clearTimers()` to clear BOTH scopes and remove the abort listener, and call it from close(), error(), cancel(), and onAbort. Call a narrower `clearPromiseTimers()` from the settle sites that must leave the idle timer running.

Fire behaviour:
  - connect timer: armed immediately before bunConnect, cleared as the first statement of open(). On fire: `settled = true; resolved = true; resolve(notFound('upstream-connect-timeout', 504))`, `try { sock?.end?.() } catch {}` (sock is normally undefined here; the STEP 2 `if (settled)` clause is what actually closes it), and log.
  - header timer: armed in open() after the request bytes are written, cleared at :625 before resolve and by clearPromiseTimers on the other settle paths. On fire: settle 504 'upstream-header-timeout', end the socket, log.
  - idle timer: NOT a deadline. On fire: `try { bodyController?.error(new Error('upstream idle timeout')) } catch {}` then end the socket, log. Because it is reset per inbound packet, a heartbeating SSE stream survives indefinitely; only genuine upstream silence trips it.
Every fire path MUST `console.error(...)` with route.publicIp, EDGE_PORT, route.sbxId and the reason. `notFound(reason, 504)` puts the reason in an HTML body no operator ever sees, so without a log a support report cannot be attributed to these timers. Log the abort path at most at debug level.

--- STEP 4: NOT DOING (was the plan's STEP 4). Justify in the PR body. ---
No WebSocket handshake watchdog. Commit 7396f54 deliberately removed SANDBOX_PROXY_UPSTREAM_CONNECT_TIMEOUT_MS (10s) and its data.connectTimer, which did exactly `upstream.close()` + `ws.close(1011, ...)`, after a user-visible false-negative incident caused by event-loop lag, and it explicitly rejected raising the number as the remedy. Re-landing the same mechanism at 120s addresses no part of CP-C1 and is the only proposed change that can kill a connection a user perceives as working. The WS leg is already client-bounded: server.ts:1711 routes client close into closeSandboxProxyUpstream, which handles the CONNECTING state at sandboxProxy.ts:437.

--- STEP 5: comment hygiene ---
The block at sandboxProxy.ts:274-278 ("No wall-clock dial timer on the CP -> host-edge WS leg either... Client's WS close propagates here") is accurate for the WS leg and STAYS AS IS, unedited, since STEP 4 is cut. Add a short new comment above the HTTP Promise at :511 stating: the wait bounds on this leg are (1) the client's AbortSignal, now wired, (2) the kernel TCP retransmit budget, (3) the upstream responding or closing, and that the three PT_SANDBOX_PROXY_*_TIMEOUT_MS knobs default to 0 and exist only as operator backstops. Mirror the wording of apps/edge/src/server.ts:327-336 so the two files read as one design.

--- STEP 6: testability refactor (do it LAST, keep it pure) ---
Extract the socket-forwarding body (:511-704) into `export function forwardOverTcp(opts: { hostname: string; port: number; reqBytes: Uint8Array; reqBodyBytes: Uint8Array | null; signal?: AbortSignal; timeouts?: ForwardTimeouts; logTag?: string }): Promise<Response>`. proxySandboxRequest keeps all routing/header work and ends in one call. This is a PURE MOVE: zero logic edits to the chunked/identity state machine at :532-584. Diff the moved block against apps/edge/src/server.ts:356-560, which carries the same machine, to confirm no drift.
Do NOT "align" the request-body handling with the edge. The edge streams the request body; the CP fully buffers via req.arrayBuffer() at :503. Stream-vs-buffer is a separate, riskier change and is out of scope.

--- STEP 7: docs ---
OPS.md env table (~lines 96-115): document PT_SANDBOX_PROXY_CONNECT_TIMEOUT_MS, PT_SANDBOX_PROXY_HEADER_TIMEOUT_MS, PT_SANDBOX_PROXY_IDLE_TIMEOUT_MS with their defaults, the "0 disables" semantics, and the rollback (set to 0, restart). Add the currently-undocumented PT_SANDBOX_PROXY_MAX_HEADERS_BYTES while you are in that table.

--- EXPLICITLY OUT OF SCOPE (state in the PR body so nobody assumes the gateway is now bounded) ---
- No total-request deadline and no 504 on a healthy streaming response. The audit prescribed that; it would truncate SSE, long polls, and large downloads on preview URLs and on the vendor-compat service URLs (server.ts:1452-1483).
- handleEnvdRequest (apps/api/src/compat/e2b/envd.ts) and the terminal Bun.connect (server.ts:~1593) are other CP-to-host paths not covered here. Worth a follow-up grep for the same unbounded pattern.
- req.arrayBuffer() at :503 buffers the whole request body (MAX_REQUEST_BODY_BYTES, 128 MiB default) before any of this applies. Slowloris uploads remain bounded only by Bun.serve idleTimeout:60.

### Test plan
All of this runs on macOS. Only the control plane is involved: no KVM, no Linux, no live host, no Postgres (forwardOverTcp is pure).

New file apps/api/src/sandboxProxy.abort.test.ts, driven against local `Bun.listen` fixtures on 127.0.0.1:0, calling forwardOverTcp with explicit `timeouts` options (never process.env, which is frozen-at-import in the module-scope pattern this file uses):

1. ABORT (the root-cause regression test). Fixture accepts and never writes. Call forwardOverTcp with an AbortController aborted after 100ms and timeouts all 0. Assert: the promise settles, AND the fixture's own `close` handler fires (proves the upstream socket was ended, not leaked).
2. ALREADY-ABORTED. Same fixture, signal already aborted at call time. Assert it settles without the fixture ever seeing a connection (or, if connect already started, that close fires promptly). Covers the :449/:489/:503 await window.
3. HEADER TIMEOUT. Black-hole fixture, timeouts.headerMs = 300. Assert 504 within 2s and fixture close fires.
4. IDLE RESET, non-regression. Fixture emits headers then one chunk every 150ms for 2s, timeouts.idleMs = 500. Assert the full body arrives with no chunk lost. This proves the idle timer is a reset, not a deadline.
5. IDLE FIRE. Fixture emits chunked headers, one chunk, then silence, timeouts.idleMs = 300. Assert the response body stream errors and fixture close fires.
6. SLOW-BUT-LEGIT, non-regression. Fixture sleeps 1200ms then sends a complete 200 with Content-Length, all timeouts 0. Assert 200 and byte-exact body. Guards the 7396f54 false-negative class.
7. LEAK COUNTER. 50 concurrent requests at the black-hole fixture with headerMs = 200. Assert (a) fixture accepted-minus-closed === 0 AND (b) `await Promise.all(...)` over all 50 settles within 5s. (b) is the one that proves the PENDING PROMISE (which pins the Request and reqBodyBytes) is gone, which is the actual RAM leak; (a) alone only proves the FD closed.
8. TIMER HYGIENE. Fixture serves a normal complete 200 with idleMs = 200; wait 1s after the response fully drains and assert no unhandled error and no late log. Guards a timer left armed past completion firing bodyController.error() on a closed controller.
9. INTEGRATION, real Bun.serve. Stand up a Bun.serve on 127.0.0.1:0 whose handler calls forwardOverTcp against a fixture that streams for 3s; have the client read the whole body normally. Assert the body is complete and NOT truncated. This is the guard against Bun firing abort spuriously at response completion, which the new sock.end() would turn into silent truncation. Same harness carries STEP 0's (a)/(b)/(c) probes.

CONNECT-TIMEOUT test: do NOT use 198.51.100.1 as the plan proposed. Both reviewers flagged it and they are right: this machine runs Tailscale and CI egress commonly returns EHOSTUNREACH instantly, so the test passes for the wrong reason or fails spuriously. Instead make the connect function injectable (`opts.connect ?? Bun.connect`) and pass a stub returning a never-resolving Promise. Assert 504 'upstream-connect-timeout' with connectMs = 200, and additionally assert that when the stub's promise later resolves with a fake socket, `end()` IS called on it (the STEP 2 `if (settled)` clause).

Commands (per-file only; full-suite `bun test` is broken by mock.module leakage):
  cd apps/api && bun test src/sandboxProxy.abort.test.ts
  cd apps/api && bunx tsc --noEmit
  cd apps/api && ls src/*.test.ts | xargs -n1 bun test    # the STEP 6 extraction could touch neighbours
  cd apps/edge && bunx tsc --noEmit                        # untouched, but cheap confirmation

### Live verification (human hand-off)
Human-run on the Scaleway dev box. None of it is required for the fix to be correct.
1. Hold the host edge port open with a black-hole listener (stop platinum-edge, then `sudo nc -l 80`), hit a sandbox preview URL with curl, and Ctrl-C the curl after 5s. Confirm in the CP log that the request tears down on client abort rather than sitting pending, and that the nc session drops.
2. Same setup, this time leave curl running. With all timeouts at their shipped defaults, confirm the behaviour matches what STEP 0 predicted (either it hangs until curl gives up, which is the intended honest-bound design, or the header backstop fires at 15 min).
3. FD/RSS flatness: `ls /proc/$(pgrep -f 'bun src/server.ts')/fd | wc -l` before and after ~100 aborted requests at the black-hole listener. Must return to baseline.
4. Non-regression on a genuinely long stream: run an SSE endpoint or a multi-hundred-MB download through a preview URL for several minutes and confirm no truncation.
5. Non-regression on WS: open a terminal preview tunnel, leave it idle 5+ minutes, confirm it stays up (STEP 4 was cut, so nothing should have changed here).
Rollout is safe: SO_REUSEPORT blue-green (server.ts:1400-1402) keeps in-flight requests on the old process, no migration, fully reversible by revert or by setting the three knobs to 0.

### Surviving objections (6)
- STEP 0 is a genuine open question, not a formality. Nobody has measured whether Bun.serve fires req.signal abort on a mid-stream client disconnect, or when it reaps a connection at idleTimeout:60 (server.ts:1408). If it does not fire on the idle-reap path, the AbortSignal alone does NOT fully close the leak and PT_SANDBOX_PROXY_HEADER_TIMEOUT_MS must ship enabled at 900000. Do not skip the measurement and do not assume the edge's behaviour transfers: the edge returns via a different path.
- The plan ships all three timers default-0 (opt-in), which is deliberately conservative given commit 7396f54's documented incident. The cost is that a wedged host plus a patient client still hangs that one request indefinitely, exactly as the edge does today. If an operator ever needs the backstop they must set the env var and restart. Some will consider this under-fixing; the counter-argument is that this repo has already been burned once by an invented deadline and the client's own deadline is the honest bound.
- The audit's literal prescription (an overall deadline returning 504) is REFUSED, and the plan's own WS handshake watchdog is CUT. If someone re-reads the original audit later they will see two of its five recommendations missing. The justification is commit 7396f54, which removed exactly those mechanisms after a user-visible incident; that reasoning must survive into the PR body or a future audit will re-raise this.
- forwardOverTcp's extraction moves the chunked/identity body state machine (sandboxProxy.ts:532-584), the most delicate code in the file. Failure mode there is corrupted responses, not loud errors. Reviewer guidance: keep it a byte-for-byte move and diff against apps/edge/src/server.ts:356-560. If the reviewer has any doubt, land STEPs 1-2 (the actual fix) alone and do the extraction plus tests as a follow-up PR.
- Two sibling CP-to-host paths share the unbounded pattern and are NOT fixed here: handleEnvdRequest (apps/api/src/compat/e2b/envd.ts, reached at server.ts:1449) and the terminal Bun.connect around server.ts:1593. Declared out of scope; someone should grep them for the same shape.
- The connect-timeout path is the least-tested branch even after the injectable-connect stub, because no test exercises a real slow TCP handshake. It ships default-disabled, which limits the exposure, but the `if (settled) s.end()` late-resolution clause in STEP 2 is only covered by a stub.

### Files
`apps/api/src/sandboxProxy.ts`, `apps/api/src/server.ts`, `apps/api/src/sandboxProxy.abort.test.ts (new)`, `OPS.md (env knob table)`

### Commit
```
fix(proxy): propagate client abort through the sandbox preview forward

The CP's HTTP preview proxy dials the host edge over a raw socket and
resolves its Promise<Response> only from socket callbacks. A host that
completes the TCP handshake and then goes silent fires none of them, so
the socket and the pending promise (holding the Request and its buffered
body) leak for as long as the process lives.

7396f54 removed the arbitrary dial timers from this chain and replaced
them with the client's own AbortSignal, but only wired that signal into
apps/edge. The CP's HTTP leg was left with neither. This finishes that
change: the signal is threaded from Bun.serve through to the socket, an
already-aborted request short-circuits before we dial, and a connect that
resolves after teardown now has its socket closed instead of orphaned.

Three operator backstops (connect / pre-header / idle-read) are added
behind PT_SANDBOX_PROXY_*_TIMEOUT_MS, all defaulting to 0 (disabled).
The idle one is a per-packet reset, never a deadline, so streaming
responses and large downloads are unaffected. No total-request deadline
is introduced, and the WS leg is untouched: client close already cascades
upstream there.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
```

---

## 6. HOST-C1 — P1-latent
**Decision:** FIX · **Effort:** M · **Migration:** no

### Severity call
P1-latent. Real defect, correctly located. Latent because detectGPUs (gpu.go:102-124) returns nil with no /sys/bus/pci/drivers/vfio-pci and no GPU_PCIS, so gpuPool is empty on every host in service and startVM's `if gpus > 0` (main.go:3175) never fires. Becomes live the day a GPU host exists. Reviewer 1's P2 argument (the CP's gpu_allocated ledger blocks the second placement) holds ONLY on a 1-GPU host: the CP never names a BDF, claimGPUs picks the first BDF not in the empty gpuInUse, so on a >=2-GPU host the CP correctly says "1 free" and the host re-hands gpuPool[0]. Keeping P1.

### Why (what the decider verified)
REAL BUG, verified in code at 8f01acd, not already fixed.

Proof of the defect: gpuInUse/vmGpuAssignments (gpu.go:26-30) are process-memory only. The ONLY writer is startVM (main.go:3176-3189). entryFromDisk (main.go:3445-3506) parses config.net / config.cpus.boot_vcpus / config.memory.size and nothing else; there is no `devices` field. trackVM (main.go:3510-3520) re-reserves only the IP octet into usedIPs. The systemd unit uses KillMode=process so CH children outlive the agent (that is why recoverRunningVMs exists at all). So after a restart with live GPU VMs both maps are empty and claimGPUs (gpu.go:35-47, which excludes purely on gpuInUse membership) re-offers held BDFs.

Where the audit overstates: the dominant outcome is DoS, not tenant-data exposure. A live CH holds the /dev/vfio group fd, so the second open is EBUSY and the spawn fails. The literal "second tenant gets the device" case needs the PAUSED path, and that is where I am diverging from the proposed plan.

PLAN CORRECTION 1 (accepted from reviewer 1, load-bearing). The plan proposed recovering BDFs by parsing `ch-remote info`'s config.devices. That source cannot see the only case that is actually dangerous. teardownVM keepDisk=true returns at main.go:3623 BEFORE the releaseGPUs block at 3627-3632, so a pause keeps the reservation AND skips rebindVfioPci (gpu.go:63-78) — the device is free at the kernel level but was never reset. After an agent restart that jaildir has no live CH; recoverRunningVMs' cheap pre-check (main.go:3547-3550) skips it entirely, so no ch-remote-based adoption is even attempted. Same fail-open for a wedged GPU VM: entryFromDisk's 2 s timeout errors, main.go:3562-3565 deletes api.sock, no trackVM, BDF silently re-offered. And rewriteSnapConfigForRestore (share.go:50-76) deletes only `fs` and flips mergeable — it does NOT delete `devices` — so a later resume of the paused box re-attaches the SAME BDF a new tenant may now hold. I am therefore replacing the ch-remote parse with a durable per-jaildir marker written at claim time. This covers running, wedged AND paused, needs zero guesswork about CH's VmConfig JSON (which is unverifiable on macOS), and requires NO change to entryFromDisk — which deletes the plan's single highest-risk edit and its fleet-wide blast radius.

PLAN CORRECTION 2 (accepted from reviewer 2). The plan's "gap 1" is factually wrong: loadAndResume does not cause a double-hand-out absent a restart, because pause never released the reservation. Verified at main.go:3619-3632. The resume hole is restart-scoped only, and the boot sweep below closes it; the loadAndResume call is defence in depth.

PLAN CORRECTION 3 (accepted from reviewer 2). Moving initGPUPool from main.go:837 to before recoverRunningVMs at main.go:688 is unnecessary. claimGPUs iterates gpuPool but excludes on gpuInUse membership (gpu.go:39-41), and adoption writes gpuInUse regardless of pool membership, so adoption is order-independent by construction. The plan asserted both "adoption records BDFs absent from the pool" and "without the move the fix silently does nothing", which cannot both be true. Do NOT move it; document the invariant instead.

PLAN CORRECTION 4 (accepted from reviewer 2). Permanent quarantine on a transient race self-bricks capacity: recoverOneFromDisk (main.go:3579, called from pause.go:272 at arbitrary time, concurrently with spawns) can adopt after a racing spawn took the BDF; that spawn then dies on EBUSY and releaseDeadVM (main.go:3363-3368) cleanly frees it, yet the BDF would stay blacklisted forever. The conflict record is therefore refcounted by owner and self-heals when it drops below two claimants.

PLAN CORRECTION 5 (accepted from reviewer 2). Adoption must be idempotent per (sandbox, BDF): recoverOneFromDisk can run repeatedly for the same sandbox, and a duplicated entry in vmGpuAssignments makes releaseGPUs spawn two rebindVfioPci goroutines per device (gpu.go:76-78), interleaving an unbind against the other's bind.

CONFIRMED, keep from the plan: the audit's stale-comment suspicion is a FALSE ALARM. main.go:166 sits inside the resumedOndemand field doc (main.go:154-166) and entryFromDisk:3477-3480/3502 genuinely repopulates that field from the on-disk marker. It makes no GPU claim. Do not touch it.

CONFIRMED, keep from the plan: claimGPUs writes the literal "<reserving>" (gpu.go:58) and nothing ever replaces it with the owner, so a conflict is undiagnosable from process state today. Single call site (main.go:3176) makes the signature change safe.

Also verified so nobody re-litigates: startVM writes vms[sandboxID] directly at main.go:3229 and does NOT call trackVM, so hooking adoption into trackVM affects only the two recovery paths (main.go:3568, 3584) and cannot double-fire on the spawn hot path. No test file anywhere in cmd/host-agent references claimGPUs/gpuInUse/vmGpuAssignments, so no existing test breaks. `GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build ./...` is the only local signal (disk_reclaim.go:153 uses syscall.Stat_t.Atim, Linux-only).

### Final plan
All changes in hosts/host-agent/cmd/host-agent. No schema change, no CP change, no entryFromDisk change.

DESIGN: the GPU reservation gets a durable per-sandbox marker on disk, written at claim time, deleted at release time. Recovery re-derives reservations from the marker, not from ch-remote. The marker lives inside the jaildir, so the delete path's os.RemoveAll(v.jailDir) (main.go:3634, 3661) reclaims it for free, and the pause path's keepDisk=true keeps it, which exactly matches the existing "pause keeps the VFIO binding" policy (main.go:3625-3626).

--- STEP 1: gpu.go — marker helpers ---
Add near the top, after the var block:

    // gpuMarkerPath is the durable record of which BDFs a sandbox holds.
    // Lives in the jaildir so the delete path (os.RemoveAll of jailDir)
    // reclaims it and the pause path (keepDisk=true) keeps it, matching
    // teardownVM's "pause keeps the VFIO binding" policy (main.go:3625).
    func gpuMarkerPath(sandboxID string) string {
        return filepath.Join(dataRoot, "vms", sandboxID, "gpus.json")
    }
    func writeGPUMarker(sandboxID string, bdfs []string) { ... json.Marshal + os.WriteFile 0644, log on error, never fatal ... }
    func readGPUMarker(sandboxID string) []string { ... os.ReadFile; on any error or unmarshal failure return nil, no log for os.IsNotExist ... }

Guard sandboxID exactly as removeSandboxLocalArtifacts does (main.go:3657): return early if it is empty or contains "/" or "\\".

--- STEP 2: gpu.go — claimGPUs records the real owner ---
Change `func claimGPUs(n int) []string` to `func claimGPUs(sandboxID string, n int) []string`. Replace `gpuInUse[bdf] = "<reserving>"` (gpu.go:58) with `gpuInUse[bdf] = sandboxID`. Also skip any BDF present in gpuConflicts (step 4) in the loop at gpu.go:39-41. Update the sole call site, main.go:3176, to `claimGPUs(sandboxID, gpus)`. Update the stale "<reserving>" wording in the comment at gpu.go:49.

--- STEP 3: gpu.go — adoptGPUs ---
    // adoptGPUs re-reserves BDFs a sandbox is already holding, for recovery
    // paths where the in-memory ledger was lost (host-agent restart) or was
    // never populated (paused boxes, resumed boxes). Idempotent per
    // (sandbox, BDF). Order-independent w.r.t. initGPUPool: exclusion in
    // claimGPUs is by gpuInUse membership, not gpuPool membership, so
    // adopting before the pool is detected is safe.
    func adoptGPUs(sandboxID string, bdfs []string)

Implementation, in this exact lock discipline (never nest, mirroring every existing site which takes vmGpuAssignmentsMu, releases, then calls releaseGPUs which takes gpuPoolMu):
  a. Take gpuPoolMu. For each bdf: read owner := gpuInUse[bdf].
     - owner == "" : gpuInUse[bdf] = sandboxID; append bdf to a local `adopted`.
     - owner == sandboxID : already ours, append to `adopted` anyway (the assignments dedupe in (b) makes this a no-op).
     - owner != sandboxID : CONFLICT. Do NOT steal. Record in gpuConflicts (step 4), collect for the post-unlock log.
  b. Release gpuPoolMu. Take vmGpuAssignmentsMu; merge `adopted` into vmGpuAssignments[sandboxID] DEDUPED (build a set from the existing slice first). Release.
  c. Log `[gpu] adopted %v for %s` when len(adopted) > 0, and for each conflict emit BOTH log.Printf("[gpu] CONFLICT: %s claimed by %s and %s — removed from schedulable pool", bdf, owner, sandboxID) and captureErr(fmt.Errorf(...), "gpu-adopt-conflict", map[string]string{"bdf": bdf, "owners": ...}) using the existing Sentry hook (observability.go:127). Never call rebindVfioPci on a conflicted BDF: that would reset a device a live tenant is using.

--- STEP 4: gpu.go — self-healing conflict quarantine ---
Add to the var block, guarded by gpuPoolMu:

    gpuConflicts = map[string]map[string]bool{} // BDF -> set of sandbox ids claiming it

adoptGPUs adds both the incumbent owner and the new claimant to the set. claimGPUs skips any BDF with a non-empty gpuConflicts entry. releaseVMGPUs (step 5) removes the releasing sandbox from every conflict set it appears in; when a set drops below 2 members, delete the entry and log `[gpu] conflict on %s resolved (sole owner %s); returning to pool`. This is the fix for the transient-race case: recoverOneFromDisk can adopt a BDF a racing spawn just took, that spawn dies on VFIO EBUSY, releaseDeadVM frees it cleanly (main.go:3363-3368), and the device must return to service rather than being blacklisted for the process lifetime.

--- STEP 5: gpu.go — releaseVMGPUs, and collapse the four duplicated release blocks ---
    // releaseVMGPUs is the single release path: drops the assignment, frees
    // the pool entry (which triggers the vfio-pci rebind reset), clears any
    // conflict claim, and removes the durable marker. Idempotent.
    func releaseVMGPUs(sandboxID string) {
        vmGpuAssignmentsMu.Lock()
        bdfs, ok := vmGpuAssignments[sandboxID]
        if ok { delete(vmGpuAssignments, sandboxID) }
        vmGpuAssignmentsMu.Unlock()
        if ok { releaseGPUs(bdfs) }
        clearGPUConflicts(sandboxID)          // takes gpuPoolMu internally
        _ = os.Remove(gpuMarkerPath(sandboxID))
    }

Replace all four identical inline blocks with `releaseVMGPUs(sandboxID)`:
  - main.go:1433-1440 (reapStaleVM)
  - main.go:3200-3205 (startVM failed-start cleanup)
  - main.go:3363-3368 (releaseDeadVM)
  - main.go:3627-3632 (teardownVM, keepDisk=false branch only — do NOT move it above the keepDisk early-return at 3623; the pause-keeps-the-GPU policy is deliberate and out of scope)
Add one new call: `releaseVMGPUs(sandboxID)` as the FIRST statement of removeSandboxLocalArtifacts (main.go:3656, before the RemoveAll loop). Without it, deleting a sandbox that was PAUSED while holding a GPU leaks the reservation forever with no rebind, because there is no vmEntry and teardownVM never runs. Verified: that path currently only RemoveAll's directories.

--- STEP 6: main.go — write the marker at claim time ---
In startVM's `if gpus > 0` block (main.go:3175-3190), immediately after `vmGpuAssignments[sandboxID] = assigned` and the mutex unlock, add `writeGPUMarker(sandboxID, assigned)`. It must be written BEFORE cmd.Start() (main.go:3193) so a crash in that window still leaves a recoverable record; the failed-start path at 3200-3205, now releaseVMGPUs, removes it. The jaildir already exists at this point (rootfs/tap setup precede it).

--- STEP 7: main.go — adopt on recovery ---
In trackVM (main.go:3510-3520), after the usedIPs re-reservation block, add:

    // Re-reserve any VFIO GPUs this VM is still holding. The in-memory
    // ledger (gpuInUse) does not survive a host-agent restart, so without
    // this a recovered GPU VM's BDFs get handed to the next tenant — either
    // VFIO EBUSY on spawn, or a device whose BAR/CUDA state was never reset.
    if bdfs := readGPUMarker(sandboxID); len(bdfs) > 0 {
        adoptGPUs(sandboxID, bdfs)
    }

Read the marker by sandboxID, NOT off the vmEntry: that keeps the read outside vmsMu and avoids touching a vmEntry already published to other goroutines at line 3512 (vmEntry fields are documented as vmsMu-guarded, main.go:139/178). This one hook covers both recovery paths, recoverRunningVMs:3568 and recoverOneFromDisk:3584, and cannot fire on the spawn hot path because startVM writes vms[sandboxID] directly at main.go:3229 and never calls trackVM.

--- STEP 8: main.go — boot sweep for paused/stopped-with-disk boxes ---
New func in gpu.go:

    // adoptPausedGPUs re-reserves GPUs for jaildirs that have a marker but no
    // live CH: paused boxes (teardownVM keepDisk=true keeps both the jaildir
    // and, by policy, the reservation) and wedged boxes whose api.sock probe
    // failed during recovery. recoverRunningVMs cannot see these — its
    // pre-check at main.go:3547 skips any jaildir without an api.sock.
    func adoptPausedGPUs()
Scan dataRoot/vms/*, skip non-dirs and names without the "sbx_" prefix (mirror main.go:3541), skip any id already present in vms (read under vmsMu), read the marker, adopt when non-empty.

Call it in main() on the line immediately after `recoverRunningVMs()` (main.go:688), BEFORE reconcileOrphanedCommands(). It must run after recoverRunningVMs so live VMs adopt first and the sweep's vms-membership check is meaningful. Do NOT move initGPUPool() from main.go:837 (see rationale, correction 3); instead add a one-line comment at main.go:837 stating that adoption is order-independent because exclusion is by gpuInUse, not gpuPool.

--- STEP 9: pause.go — adopt on resume (defence in depth) ---
In loadAndResume's memory-restore branch, after the restore succeeds and waitForGuestReady passes (same place the ondemand marker is written), add `adoptGPUs(sandboxID, readGPUMarker(sandboxID))`. The restored CH re-attaches the devices from the snapshot config, which rewriteSnapConfigForRestore (share.go:50-76) does NOT strip, so the reservation must exist. Idempotent, so it is a no-op when the boot sweep already adopted.
Do NOT add it to the DiskOnly branch: that path calls startVM(..., gpus=0, ...) at pause.go:621, so the resumed VM holds no device at all. Leaving the marker in place there keeps the BDF reserved to that tenant, which is the conservative choice, but note the divergence in the commit body (see openObjections).

--- OUT OF SCOPE, do not touch ---
The pause-keeps-the-GPU policy (main.go:3619-3632). The resumedOndemand comment at main.go:166 (it is accurate and about the on-disk ondemand marker, not GPUs). entryFromDisk (main.go:3445-3506) — no edit at all; the ch-remote config.devices parse the original plan proposed is deliberately dropped.

### Test plan
LOCAL (macOS) — compile only. The package does not build for darwin: disk_reclaim.go:153 uses syscall.Stat_t.Atim, so a plain `go build` fails with an unrelated error and is not a signal. Verified rc=0 today for the cross-compile.

    cd /Users/allenabraham999/platinum-fixes/hosts/host-agent
    TMPDIR=<scratchpad> GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build ./...
    TMPDIR=<scratchpad> GOOS=linux GOARCH=amd64 go vet ./cmd/host-agent/

Corollary the engineer must budget for: cross-compiled `go test` cannot RUN on this Mac, so the new unit tests get zero local execution. CI (.github/workflows/tests.yml:240-259, `go test -race ./...` per Go module on ubuntu) is the first place they ever run. Expect a red-CI iteration loop.

NEW FILE gpu_recover_test.go — all pure-Go, hermetic, no KVM, no sysfs, no ch-remote. Every test overrides the package-level `dataRoot` to t.TempDir() and restores the four globals (gpuPool, gpuInUse, vmGpuAssignments, gpuConflicts) plus dataRoot in a t.Cleanup. These are package globals under `go test -race`, so do NOT call t.Parallel().

  1. TestMarkerRoundTrip — writeGPUMarker then readGPUMarker returns the same BDFs; readGPUMarker on a missing file, an empty file, and a corrupt-JSON file all return nil with no panic.
  2. TestTrackVMAdoptsMarkedGPUs — THE test that proves the wiring, which the original plan's test list omitted entirely. Seed gpuPool with two BDFs, write a marker for sbx_A holding gpuPool[0], call trackVM("sbx_A", &vmEntry{ip:"10.42.0.5", jailDir:...}), then assert claimGPUs("sbx_B", 2) returns nil and claimGPUs("sbx_B", 1) returns exactly gpuPool[1]. Without this, someone deleting the trackVM hook regresses the fix to a no-op with a green suite.
  3. TestAdoptPausedGPUs — create sbx_P's jaildir with a marker and NO api.sock, leave vms empty, run adoptPausedGPUs, assert the BDF is excluded from a later claim. This is the paused-box case the ch-remote design could not reach.
  4. TestAdoptGPUsIdempotent — adopt the same BDF twice for the same sandbox; assert len(vmGpuAssignments["sbx_A"]) == 1 (a duplicate would make releaseGPUs fire two concurrent rebindVfioPci goroutines per device).
  5. TestAdoptGPUsConflictQuarantinesAndSelfHeals — adopt bdf for sbx_A, then for sbx_B; assert gpuInUse[bdf] still names sbx_A (no stealing), that claimGPUs never offers it, then releaseVMGPUs("sbx_B") and assert the conflict clears and claimGPUs offers it again only after releaseVMGPUs("sbx_A").
  6. TestClaimGPUsRecordsOwner — assert gpuInUse value is the sandbox id, not "<reserving>".
  7. TestReleaseVMGPUsRemovesMarker — after releaseVMGPUs the marker file is gone and a fresh readGPUMarker returns nil.
  Note for tests 4/5/7: releaseGPUs spawns `go rebindVfioPci(bdf)` which writes to /sys/bus/pci/drivers/vfio-pci/{unbind,bind}. On the CI ubuntu runner those paths do not exist, so os.WriteFile fails and the goroutine just logs (gpu.go:82-88). Harmless, but the goroutine sleeps 300 ms, so do not assert on rebind side effects and do not use a short test deadline.

Do NOT run `bun test`: nothing in apps/api changes.

### Live verification (human hand-off)
All of this is for the human to run; the fix does not depend on it to be correct. Most of it works on the GPU-less Scaleway dev box via the GPU_PCIS override (gpu.go:103-113), which accepts arbitrary comma-separated strings with no shape validation.

1. Restart adoption (running box). On the dev host set GPU_PCIS to two BDF-shaped strings in /etc/platinum/host.env and restart platinum-host-agent. A gpus=1 spawn will not actually boot without real silicon, so verify at the ledger level: confirm <dataRoot>/vms/<sbx>/gpus.json is written at claim time, `systemctl restart platinum-host-agent`, then confirm the journal shows `[gpu] adopted [...] for <sbx>` and that a second gpus=2 request is refused with "requested 2 GPUs but only 1 free" (main.go:3181) instead of being handed the same BDF.
2. Paused-box adoption. Pause a GPU-marked sandbox, restart the agent, and confirm `[gpu] adopted` fires from the boot sweep for a jaildir that has NO api.sock. This is the case the original design could not reach.
3. Conflict signal. Hand-write two jaildirs' gpus.json pointing at the same BDF, restart, and confirm the `[gpu] CONFLICT` log AND the Sentry event fire, that the BDF is not offered to a new spawn, and that deleting one of the two sandboxes clears the conflict and returns the device to the pool.
4. Resume path. Pause, restart the agent, resume, confirm the BDF stays in the in-use set.
5. FIRST GPU-HOST ROLL ONLY, watch for this. Once adoption populates vmGpuAssignments for recovered VMs, releaseDeadVM (main.go:3363), reapStaleVM (main.go:1433) and teardownVM (main.go:3627) will, for the first time ever in production, call rebindVfioPci for a recovered-then-stopped VM, writing to /sys/bus/pci/drivers/vfio-pci/unbind and bind. That is the intended device reset, but it is the one part of this change that touches hardware state rather than a map. Watch the journal for `[gpu-rebind]` lines on the first roll of a real GPU host.
Rollout is host-by-host and fully reversible: all new state is in-process plus one file inside the jaildir, no schema, no CP coupling, and /register (main.go:1002-1015) still reports gpuTotal from a fresh detectGPUs(). Rollback is redeploying the previous binary; a stale gpus.json left behind is inert to the old code.

### Surviving objections (5)
- Marker-vs-reality drift: the durable marker records what we CLAIMED, not what CH actually attached. If a host is re-cabled or a GPU is unbound from vfio-pci between restarts, adoption reserves a BDF that no longer exists in the pool. That is conservative (it can only shrink capacity, never double-hand-out) but it means a stale marker in a jaildir that was never cleaned up silently costs a device until the jaildir is removed. Accepted deliberately in exchange for dropping the unverifiable ch-remote JSON parse.
- Disk-only resume drops GPU passthrough entirely and this fix does not address it: pause.go:621 calls startVM(sandboxID, meta.Cpu, meta.RamMb, 0, 0, ...) with gpus hardcoded to 0, so a GPU sandbox that stopped via any of the four disk-only degrade paths (warm-fork origin, unconfirmed ondemand prefault, wedged guest, pause.go:334/365/380) comes back with no --device while the CP still counts gpu_allocated for it. Pre-existing, separate finding, worth its own ticket. Mention it in the commit body so the next person does not chase it as a regression of this change.
- CP-side accounting still diverges and is deliberately not touched: apps/api/src/scheduler.ts:34-46 excludes 'stopped' sandboxes from gpu_allocated, while teardownVM keepDisk=true (main.go:3623) keeps a paused box's GPU reserved. This fix makes that reservation SURVIVE restarts, which makes the divergence more durable, not less. The CP can therefore schedule a GPU sandbox the host refuses with 'requested N GPUs but only M free'. Resolving it is a policy decision (release-and-reclaim on pause, or count stopped GPU sandboxes in the CP) and should not be bundled here.
- register() (main.go:1002-1015) reports gpuTotal from a fresh detectGPUs() and is never re-reported, so a quarantined BDF is invisible to the CP: gpu_total stays N while the host can only serve N-1, producing repeated failed-starts with no CP-visible cause. The Sentry capture in adoptGPUs is the only operator signal. A periodic re-report of usable GPU count is a follow-up.
- Reviewer 1 argued this is P2 rather than P1, on the grounds that gpus>0 is additionally gated behind an org gpuEnabled flag or the admin token (apps/api/src/api/sandboxes.ts:797-805) and that the CP ledger blocks the 1-GPU case. I kept P1 because the ledger demonstrably does not cover a host with >=2 devices, but the human should know the exploitable window is narrower than the audit implied and that no host in service today has vfio-pci devices at all.

### Files
`hosts/host-agent/cmd/host-agent/gpu.go`, `hosts/host-agent/cmd/host-agent/main.go`, `hosts/host-agent/cmd/host-agent/pause.go`, `hosts/host-agent/cmd/host-agent/gpu_recover_test.go`

### Commit
```
fix(host-agent): persist GPU passthrough reservations so a restart never re-hands a live BDF

The VFIO ledger (gpuInUse/vmGpuAssignments) lived only in process memory, and
neither recovery path rebuilt it: entryFromDisk re-derives net/cpu/memory from
ch-remote but nothing re-reserved the GPUs, so a restarted agent re-offered BDFs
that live VMs were still holding. Second claimant either dies on VFIO EBUSY or,
for a paused box (whose reservation is kept by policy and whose device therefore
never went through the vfio-pci rebind reset), gets silicon carrying the previous
tenant's BAR state.

Reservations now have a durable per-jaildir marker written at claim time:
- trackVM re-adopts from the marker, covering both recovery paths
- a boot sweep adopts paused/wedged boxes, which have no api.sock and are
  invisible to the ch-remote-based recovery scan
- loadAndResume re-adopts after a memory restore (the snapshot config keeps its
  device entries)
- a duplicate claim quarantines the BDF out of the schedulable pool with a log +
  Sentry event, and un-quarantines when only one claimant is left
- claimGPUs records the owning sandbox instead of a "<reserving>" placeholder,
  and the four copies of the release block collapse into releaseVMGPUs, which
  also runs on sandbox delete (previously leaked a paused box's GPU)

Marker lives inside the jaildir, so the delete path reclaims it and the pause
path keeps it, matching the existing pause-keeps-the-VFIO-binding policy.
Note: disk-only resume still cold-boots with gpus=0 (pause.go); unchanged here.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
```

---

## 7. HOST-C2 — P1 (not P0)
**Decision:** FIX · **Effort:** M (about half a day: ~40 lines of TS across 4 files, 2 test files, plus an optional ~30-line Go/TS heartbeat addition) · **Migration:** no

### Severity call
P1 (not P0). Real and open, but the blast radius is already confined by pt-vms.slice MemoryMax=90% (a memcg OOM inside the tenant slice kills one CH, it does not take down host-agent/sshd), and hostHealthGate()'s cpu_used_pct>=85 refuse usually stops placement before RAM reaches 100% in practice. The audit's "kernel OOM-kills a random tenant, statistically your largest paying tenant" framing is overstated on the "kernel"/"host-wide" part; the accurate statement is narrower and still worth fixing.

### Why (what the decider verified)
I tried to refute the finding and could not. Verified in /Users/allenabraham999/platinum-fixes: hostCapacity() at hosts/host-agent/cmd/host-agent/main.go:4073-4109 returns raw /proc/meminfo MemTotal/1024 with zero discount; main.go:1001 is its ONLY caller (register(), once at startup, not on heartbeat); apps/api/src/api/hosts.ts stores it verbatim in hosts.ram_total_mb; and every placement gate (scheduler.ts:178, :270, :349, :382, server.ts:1025, status.ts:45, sandboxes.ts:2713, :2749) is a strict `>= ` against raw MemTotal. hostHealthGate() (scheduler.ts:90-96) has NO memory term at all and HeartbeatBody (hosts.ts:58-88) ships no memory field. So RAM is the one resource with neither a predictive discount (unlike disk's DISK_OVERCOMMIT_SAFE_FRAC=0.85 + diskOverProvisionGate, scheduler.ts:105-150) nor a reactive gate (unlike CPU's cpu_used_pct refuse). A host can legitimately be packed to 100% of physical RAM while CH RSS, page tables, and virtiofsd (deliberately placed INSIDE pt-vms.slice, cgroup.go launchVirtiofsd) all charge to the same slice. That is the bug, and it is exactly the headroom pt-vms.slice's own comment ("Leaves headroom for kernel, host-agent, virtiofsd, control-plane RPC") claims to provide.

I am REVERSING the original plan's implementation layer. Both reviewers argued for a control-plane config ratio instead of shrinking the host-agent's advertised ram_total_mb, and the code supports them decisively:
1. The repo's own precedent for exactly this class of bug is CP-side and does NOT shrink the advertised total: DISK_OVERCOMMIT_SAFE_FRAC (scheduler.ts:115) plus diskOverProvisionGate, explicitly commented "NEW placement only" (scheduler.ts:204). cpuAllocRatio() -> K.CPU_ALLOC_RATIO (config.ts:60, scheduler.ts:153) is the same shape, live-tunable, no host restart.
2. Shrinking ram_total_mb corrupts a field that is also the operator-facing physical-capacity number: admin.ts:255, :276 (ram_gib), :308, :354-365 (ram_pct), :395-399 (>85% "buy_now" recommendation), server.ts:1088-1111 (/v1/capacity). Every one would under-report physical RAM by 20% and the 85% alert would fire at a real 68%. The original plan's step 7 then deliberately left apps/api/src/server.ts:446 detect_ram_total_mb() reporting RAW MemTotal, i.e. it shipped two definitions of ram_total_mb by design.
3. The original plan's core safety claim ("only stops it from being handed MORE work; nothing force-stops running sandboxes") is FALSE and I verified all three counterexamples: sandboxes.ts:2074-2081 (/start of an existing stopped box calls reserveCapacity on the pinned host, rolls back to 'stopped' and 503s "host saturated", no migrate fallback); sandboxes.ts:2709-2717 (/resume's cantStartHere on raw ramTotalMb-ramAllocatedMb triggers an ASYNC CROSS-HOST MIGRATE, multi-GB transfer, i.e. a fleet-wide migration storm during a rolling restart); sandboxes.ts:2444/:2526 (clone/fork, 503 code 'capacity'). A host-side shrink hits all of these; a CP-side ratio applied to new-placement gates only hits none of them, because reserveCapacity/resume keep the raw ceiling.
4. Because ram_total_mb stays honest, negative headroom never arises at all, which also deletes the whole class of downstream problems the reviewers found: server.ts:1111 negative maxOneHost, status.ts:45 placeable dropping to zero from arithmetic rather than reality, admin.ts:399 mass "buy_now", and the region disappearing from server.ts:1025.
5. Revert is a single admin config write instead of a fleet-wide /etc/platinum/host.env edit + host-agent restart.

On the number: 0.80, not 0.85, but derived honestly rather than by matching MemoryHigh numerology (reviewer 1 is right that the original derivation was numerology). Accounted RAM (sum of declared guest ram_mb) is NOT the whole slice charge: CH RSS ~30-50 MiB/VM, page tables, and virtiofsd (inside the slice) add roughly 5-10% on top. 0.85 x ~1.08 = ~0.92 of MemTotal, i.e. past MemoryMax=90% -> memcg OOM. 0.80 x ~1.08 = ~0.86, i.e. inside the MemoryHigh(80%)-MemoryMax(90%) throttle band with margin below the kill line. Concurrent UFFD restores (cgroup.go:143-147, per-VM MemoryMax = ram*2+256) can still transiently push into throttling; that is accepted and stated, not papered over.

I am also adopting reviewer 1's "missed the higher-value half" point as an optional step 7: a fail-open memory term in the heartbeat + hostHealthGate. It is the reactive half of the predictive/reactive pairing the disk gate's own comment block (scheduler.ts:117-121) prescribes, and unlike the ratio it costs zero capacity on already-packed hosts.

Rejected reviewer points: the original plan's rollout-mechanics analysis (item 5, ramTotalMb only written at register(), not heartbeat) was CORRECT and I verified it, but it is now moot. Reviewer 2's PT_RAM_RESERVE_PCT naming objection is also moot. Reviewer 2's demand for a "drift guard test parsing MemoryHigh out of pt-vms.slice and asserting it equals the Go constant" is dropped: with no Go constant, there is nothing to drift; a comment cross-reference is enough.

### Final plan
GOAL: stop the scheduler from packing a host's DB-accounted RAM to 100% of physical MemTotal, without corrupting the operator-facing ram_total_mb field and without breaking start/resume/clone/fork of sandboxes that already exist on an over-packed host.

APPROACH: a control-plane, runtime-tunable RAM allocation ratio applied to NEW-PLACEMENT gates only. This mirrors the repo's existing precedent for the identical disk bug (DISK_OVERCOMMIT_SAFE_FRAC + diskOverProvisionGate, "NEW placement only", scheduler.ts:105-150 and :204). hostCapacity() keeps reporting raw physical MemTotal; ram_total_mb stays an honest physical number.

STEP 1 - config key (apps/api/src/config.ts)
Add, immediately after the 'overcommit.cpu_alloc_ratio' entry at line 60:
  'overcommit.ram_alloc_ratio': { type: 'number', default: 0.8, min: 0.5, max: 1.0, category: 'overcommit', description: 'Fraction of a host physical RAM the scheduler may commit to NEW placements. Host reports raw MemTotal; this reserves headroom for CH process RSS, page tables, virtiofsd (charged to the same pt-vms.slice) and the host OS. 1.0 = legacy behaviour (commit 100% of MemTotal).' }
Update the comment block at config.ts:59 which currently reads "RAM/disk stay strict (overcommitting them risks OOM / ENOSPC)": it is now stale. Replace with a note that RAM/disk are never OVER-committed and are in fact UNDER-committed by ram_alloc_ratio / DISK_OVERCOMMIT_SAFE_FRAC to leave headroom.
Add to the K map (config.ts, next to CPU_ALLOC_RATIO at line 205):
  RAM_ALLOC_RATIO:  'overcommit.ram_alloc_ratio',

STEP 2 - the helper (apps/api/src/scheduler.ts)
Directly under cpuAllocRatio() at line 152-153 add:
  // RAM allocation ratio - a host allocatable RAM for NEW placements =
  // ram_total_mb x this. Hosts advertise raw /proc/meminfo MemTotal
  // (hosts/host-agent/cmd/host-agent/main.go hostCapacity), which counts zero
  // headroom for: Cloud Hypervisor process RSS (~30-50 MiB/VM), guest page
  // tables, and virtiofsd - all of which are charged to pt-vms.slice alongside
  // the guest RAM itself (see cgroup.go launchVirtiofsd). infra/systemd/
  // pt-vms.slice caps that whole slice at MemoryHigh=80% / MemoryMax=90%, so
  // committing 100% of MemTotal walks the slice into a memcg OOM that kills a
  // tenant CH. 0.8 x ~1.08 real-to-declared overhead lands ~86% of MemTotal:
  // inside the MemoryHigh throttle band, below the MemoryMax kill line.
  // PREDICTIVE guard on NEW placement only - deliberately NOT applied to
  // reserveCapacity / resume, which restart sandboxes that already exist on
  // their pinned host (same split as diskOverProvisionGate above).
  export const ramAllocRatio = (): number => cfgNumber(K.RAM_ALLOC_RATIO);
Import K/cfgNumber is already present (cpuAllocRatio uses both).

STEP 3 - apply the ratio at NEW-PLACEMENT sites ONLY. Change each `(ram_total_mb - ram_allocated_mb) >= X` to `(ram_total_mb * ${ramAllocRatio()} - ram_allocated_mb) >= X` at exactly these five places:
  a) apps/api/src/scheduler.ts:178   - tryAllocateOnAnyHost candidate WHERE
  b) apps/api/src/scheduler.ts:270   - the same function's UPDATE re-check (must match (a) or the CTE picks a host the UPDATE then rejects)
  c) apps/api/src/scheduler.ts:349   - scheduleOnHost (fresh placement onto a named host: warm-pool, migrate target)
  d) apps/api/src/server.ts:1025     - public region picker; its own comment says it "Mirrors the scheduler's cand WHERE so the picker never offers a region we'd then 503 on", so it MUST track (a)
  e) apps/api/src/api/sandboxes.ts:2749 - /resume replica-aware target query. This selects a DIFFERENT host to migrate onto, so it is a new placement; it must agree with scheduleOnHost at :2760-ish which it calls right after, otherwise the replica is picked and then refused.
Also apply at apps/api/src/status.ts:45 (public status `placeable` counter) so the status page reflects real new-placement capacity rather than arithmetic that no longer matches the scheduler. See openObjections for the rollout caveat this creates.

STEP 4 - explicitly DO NOT apply the ratio at these sites. Add a one-line comment at each saying why, so a future reader does not "complete" the change and break existing workloads:
  - apps/api/src/scheduler.ts:382 (reserveCapacity): used by /start, /clone, /fork on the sandbox's ALREADY-PINNED host (sandboxes.ts:2074, :2444, :2526). Applying the ratio here turns a rollout into immediate 503 "host saturated" on customers' existing stopped boxes, with no migrate fallback on the /start branch (sandboxes.ts:2079-2081 rolls back to 'stopped' and 503s).
  - apps/api/src/api/sandboxes.ts:2713 (/resume cantStartHere ramTotalMb term): applying the ratio here converts routine resumes on packed hosts into async cross-host MIGRATES (multi-GB rootfs/CAS transfer, state='migrating', sandboxes.ts:2720+), i.e. a fleet-wide migration storm on exactly the hosts already under pressure.
  - apps/api/src/scheduler.ts:257 (placement weight ORDER BY): relative weighting only, already GREATEST-clamped before the divide; leaving it raw keeps the lottery arithmetic untouched.
  - apps/api/src/api/admin.ts (:255, :276, :308, :354-365, :395-399) and apps/api/src/server.ts:1088-1111 (/v1/capacity): these report PHYSICAL capacity. ram_total_mb is unchanged by this fix, so they stay correct with no edit. Do not "apply the ratio for consistency" here.
  - apps/api/src/server.ts:446 detect_ram_total_mb() in the install.sh template: leave raw. It feeds only the transient state='installing' pre-announce row and is overwritten by the real register() moments later; because we no longer change the meaning of ram_total_mb there is now zero inconsistency.

STEP 5 - documentation-only edits (no behaviour):
  - hosts/host-agent/cmd/host-agent/main.go, in hostCapacity()'s ramMb closure (around line 4095-4108): add a comment stating that this deliberately reports RAW physical MemTotal and that headroom is applied control-plane side via the overcommit.ram_alloc_ratio config key, so nobody "fixes" it here and creates a second discount that silently compounds with the CP ratio.
  - infra/systemd/pt-vms.slice, next to MemoryHigh=80%/MemoryMax=90% (lines 19-21): add a comment that this is the HARD kernel backstop and that the SOFT accounting policy is overcommit.ram_alloc_ratio in the control plane; drift between the two is a tuning question, not a correctness bug.

STEP 6 - tests (see testPlan for exact commands).

STEP 7 - OPTIONAL, recommended as a SEPARATE follow-up commit (the reactive half; safe to defer, costs no capacity on packed hosts): RAM currently has no reactive gate at all. In hosts/host-agent/cmd/host-agent/main.go near line 1142 (where the heartbeat body already sets body["cpuUsedPct"] and body["loadAvg1"]) add body["memAvailablePct"] computed from /proc/meminfo MemAvailable/MemTotal. Add `memAvailablePct: z.number().min(0).max(100).optional()` to HeartbeatBody in apps/api/src/api/hosts.ts (~line 79, next to cpuStealPct) and persist it into hosts.metadata the same way cpu_used_pct is. Then add a FAIL-OPEN clause to hostHealthGate() (apps/api/src/scheduler.ts:90-96), exactly the shape of the existing diskUsage clause:
  AND COALESCE((metadata->>'mem_available_pct')::float, 100) >= 10
Fail-open (COALESCE default 100) so older agents that do not ship the field are never excluded. This is the pairing the disk gate's own comment block (scheduler.ts:117-121) prescribes: predictive guard stops committing future fill, reactive gate stops placing once actually full.

ROLLOUT (do this, it is the whole point of picking the CP-side knob):
  1. Before deploying the code, write an admin config override setting overcommit.ram_alloc_ratio = 1.0. The deployed default is 0.8, so this makes the deploy a strict no-op.
  2. Deploy. Confirm placement behaviour is unchanged (creates still land where they did).
  3. Lower to 0.9, watch create 503 rate + admin cluster ram_pct + the public status page for one traffic peak.
  4. Lower to 0.8 (the intended default) and delete the override so code default and live value agree.
  Revert at any point = one admin config write back to 1.0. No host restart, no redeploy, fleet-wide instantly.

### Test plan
All of this runs on macOS (control plane only). Per CLAUDE.md, run apps/api tests PER FILE, never a full-suite `bun test`.

1) Update the existing source guard. apps/api/src/scheduler.placement.int.test.ts:31 asserts the literal regex /\(ram_total_mb - ram_allocated_mb\)\s*>=/ with the label 'strict free-RAM ceiling (no RAM overcommit)'. That SQL text no longer exists at the candidate gate, so this test WILL fail and must be changed deliberately (do not delete it):
   [/\(ram_total_mb \* \$\{ramAllocRatio\(\)\} - ram_allocated_mb\)\s*>=/, 'RAM ceiling discounted by ram_alloc_ratio (no RAM overcommit, plus reserved headroom)'],
   Also update the behavioural replica: line 45's `const RATIO = 1.0` comment block and line 75's replicated WHERE must mirror the new predicate. Add `const RAM_RATIO = 0.8` and change line 75 to `AND (ram_total_mb * ${RAM_RATIO} - ram_allocated_mb) >= ${REQ.ramMb}`. The baseline fixture at line 88 (ram_total_mb 386303, ram_allocated_mb 0) still passes; add one extra fixture host with ram_allocated_mb = 320000 (83% packed) and assert it is NOT placeable under the new predicate but WOULD have been under the old one.
   Run: cd apps/api && bun test src/scheduler.placement.int.test.ts

2) New file apps/api/src/scheduler.ramratio.int.test.ts - the test that actually proves the fix's central design claim (new placement refused, existing workload unaffected). DB-gated with the same dbTest/intPg helpers and throwaway `_pt_*` table pattern as scheduler.placement.int.test.ts (never touch the live hosts table). Assert, against a host at ram_total_mb=100000 / ram_allocated_mb=85000 (85% packed, i.e. above the 0.8 line, below the raw line) for a req of ramMb=8000:
   a) the tryAllocateOnAnyHost predicate (ratio applied) yields NO candidate;
   b) the reserveCapacity predicate (ratio NOT applied) DOES succeed - this is the "existing sandbox can still /start" guarantee;
   c) the /resume cantStartHere predicate (ratio NOT applied) is false - i.e. no migration is triggered;
   d) ram_total_mb - ram_allocated_mb is never negative under any of these, so server.ts:1099 maxOneHost and status.ts:45 placeable arithmetic stay sane.
   Also a plain non-DB unit assertion that cfgNumber(K.RAM_ALLOC_RATIO) returns 0.8 by default and that the config schema rejects 0.4 and 1.5 (min 0.5 / max 1.0).
   Run: cd apps/api && bun test src/scheduler.ramratio.int.test.ts

3) Compile check for the doc-only Go edit (and for step 7 if you do it):
   cd hosts/host-agent && go build ./... && go vet ./...

4) Grep guard before opening the PR - confirm exactly the intended split:
   grep -rn "ram_total_mb \* " apps/api/src   -> must hit scheduler.ts:178, :270, :349, server.ts:1025, sandboxes.ts:2749, status.ts:45 and nothing else
   grep -rn "ram_total_mb - ram_allocated_mb" apps/api/src -> must still hit scheduler.ts:257 (weight), scheduler.ts:382 (reserveCapacity), admin.ts:382, server.ts:1099/1111 and sandboxes.ts:2713 (as ramTotalMb - ramAllocatedMb)

5) NOT verifiable here, hand-off only (see handOffVerification): anything involving actual VM memory pressure, pt-vms.slice enforcement, or nftables. No claim in this plan depends on live verification to be correct.

### Live verification (human hand-off)
On the Scaleway dev host / prod CP, after deploy with the override still at 1.0:
1. curl the admin cluster view and confirm ram_total_mb per host still equals `free -m` MemTotal (the fix must NOT have changed the reported physical number). This is the single check that distinguishes this implementation from the rejected host-side one.
2. Set overcommit.ram_alloc_ratio to 0.8 via the admin config API. No host-agent restart, no redeploy.
3. On a host packed between 80% and 100% of ram_total_mb: (a) POST /v1/sandboxes targeting that region and confirm it lands elsewhere or 503s with code 'capacity' rather than landing on the packed host; (b) POST /v1/sandboxes/<id>/start for an EXISTING stopped sandbox pinned to that packed host and confirm it still starts (does NOT 503 "host saturated"); (c) POST /v1/sandboxes/<id>/resume on that host and confirm state goes straight to 'starting', never 'migrating'. (b) and (c) are the regression the rejected host-side approach would have caused.
4. Watch the public status page (status.ts placeable) and admin.ts:399 'buy_now' recommendation for one traffic peak after the ratio drop; both are expected to move, neither should flip to outage unless the fleet genuinely cannot take new sandboxes.
5. On the host itself: `systemctl show pt-vms.slice -p MemoryHigh -p MemoryMax` to confirm the slice caps are actually applied (they are the hard backstop this fix is tuned against), and `cat /sys/fs/cgroup/pt-vms.slice/memory.current` vs MemTotal to see where steady state actually sits. If real slice usage at full accounted packing lands materially above 86% of MemTotal, lower the ratio further; that measurement is the empirical input the 0.8 default is only an estimate of.
Revert at any time: set overcommit.ram_alloc_ratio back to 1.0 (single admin config write, fleet-wide, instant).

### Surviving objections (7)
- Applying the ratio at status.ts:45 (public status page `placeable` counter) means a fleet where every host is >80% packed will paint the public status page degraded, even though every EXISTING sandbox keeps working fine. I judged this correct-and-honest (creates would genuinely 503 there) rather than cosmetic, but it is a self-inflictable public incident banner if the ratio is dropped during a busy period. This is the single reason the staged 1.0 -> 0.9 -> 0.8 rollout is mandatory, not optional. If ops disagrees, dropping status.ts from step 3 is a safe, isolated change.
- The fix is deliberately asymmetric: new placements respect the 80% line, but /start, /clone, /fork and same-host /resume of already-pinned sandboxes can still push a host to 100% of accounted RAM. That is the intentional trade (the alternative breaks existing customer workloads on rollout day, verified at sandboxes.ts:2074-2081 and :2709-2717), but it means the OOM scenario is REDUCED, not eliminated, on a host with many stopped boxes that all come back at once. The optional step 7 reactive memory gate is the thing that would actually close that residual hole; if you only have budget for one more change after this, make it step 7.
- 0.8 is an estimate, not a proof. The real-to-declared overhead factor (~1.08) covering CH RSS, page tables and in-slice virtiofsd is my inference from cgroup.go's launchVirtiofsd placement, not a measurement. Concurrent UFFD restores can still transiently double several VMs' slice charge (cgroup.go:143-147 sets per-VM MemoryMax = ram*2+256 precisely because of this), so bursty restore traffic is still expected to reach MemoryHigh throttling even at 0.8. Hand-off item 5 is how you replace the estimate with a number.
- infra/systemd/pt-builds.slice has NO Memory* directive at all (verified: only pt-vms.slice matches `grep Memory infra/systemd/*.slice`), so podman/template builds consume the 10-20% band outside pt-vms.slice with no cap. That is a separate, real gap that this fix does not address and that partially eats the headroom this fix reserves. Worth its own finding.
- Small-host edge case: a pure percentage means a 16 GB dev/edge host reserves only 3.2 GB for host OS + host-agent + every virtiofsd + uncapped builds. If any host in the fleet is that small, consider a follow-up that takes max(ratio-based, ram_total_mb - fixed_floor_mb). Not implemented here because every host in the current fleet is large (the test fixture host is 386 GB).
- sandboxes.ts:2713's cantStartHere uses `cpuTotal - cpuAllocated` with NO cpuAllocRatio, unlike scheduler.ts:177 which does apply it. That is a PRE-EXISTING inconsistency I found while verifying this finding and deliberately did not touch (changing it is a behaviour change unrelated to HOST-C2). It means /resume's capacity test is stricter on CPU than the scheduler's. Worth logging as its own item.
- No alerting is wired up for 'this host is above the new placement line'. Ops will discover a soft-cordoned host only when creates stop landing there. A follow-up should surface allocated/(total*ratio) in the admin topology view alongside the existing ram_pct.

### Files
`apps/api/src/config.ts`, `apps/api/src/scheduler.ts`, `apps/api/src/server.ts`, `apps/api/src/api/sandboxes.ts`, `apps/api/src/status.ts`, `apps/api/src/scheduler.placement.int.test.ts`, `apps/api/src/scheduler.ramratio.int.test.ts`, `infra/systemd/pt-vms.slice`, `hosts/host-agent/cmd/host-agent/main.go`

### Commit
```
fix(scheduler): reserve host RAM headroom for new placements via overcommit.ram_alloc_ratio

Hosts advertise raw /proc/meminfo MemTotal, and every placement gate committed
against that raw number, so a host could be packed to 100% of physical RAM with
zero allowance for Cloud Hypervisor process RSS, guest page tables, or virtiofsd
(all charged to the same pt-vms.slice as the guest RAM). The slice caps that
workload at MemoryHigh=80%/MemoryMax=90%, so full packing walked the tenant
cgroup into a memcg OOM that kills a running sandbox. RAM was the only resource
with neither a predictive discount (disk has DISK_OVERCOMMIT_SAFE_FRAC) nor a
reactive gate (CPU has the measured cpu_used_pct refuse).

Adds overcommit.ram_alloc_ratio (default 0.8, runtime-tunable, min 0.5 max 1.0)
and applies it to NEW-placement gates only: tryAllocateOnAnyHost, scheduleOnHost,
the region picker, the resume replica-target query, and the status placeable
count. Deliberately NOT applied to reserveCapacity or resume's same-host check,
so start/clone/fork/resume of sandboxes already pinned to a packed host keep
working instead of 503ing or triggering cross-host migrations. Same predictive
vs reactive split as diskOverProvisionGate.

Host-agent keeps reporting raw physical MemTotal, so ram_total_mb stays an honest
capacity number for the admin and /v1/capacity views and headroom can never go
negative. Revert is a single config write, no host restart.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
```

---

## 8. CP-B1 — P2 (MEDIUM)
**Decision:** FIX · **Effort:** M · **Migration:** no

### Severity call
P2 (MEDIUM). Real, structural metering defect at any scale, but NOT a live revenue hemorrhage at today's pilot fleet, and the dominant error today points the OTHER way (over-bill of short-lived boxes). Fix it deliberately, not as an emergency: a wrong rewrite of this path is worse than the current drift.

### Why (what the decider verified)
Verified against the code at 8f01acd, not the audit text.

REAL BUG, confirmed. billing.ts:214-230 selects billable sandboxes then sequentially awaits emitUptimeRow(..., 60) / emitStorageRow(..., 60) with a hard-coded 60s quantum, while the driver at billing.ts:38-45 does `work; await Bun.sleep(60_000)`. Cadence is 60s PLUS cycle duration, billed time is always exactly 60. Error in BOTH directions: (a) under-bill of long-lived boxes by cycle_secs/(60+cycle_secs), which grows with fleet size; (b) OVER-bill of short-lived boxes, which is larger and live TODAY (a box created 2s before a cycle is billed 60 cpu-seconds, then emitDelete bills the tail from MAX(ts) on top: a 30s sandbox pays ~89s, ~3x over). So the PR framing is "meter real elapsed time", not "silent under-billing".

AUDIT/PLAN CLAIM REFUTED (both reviewers right, I verified): the plan's "second real defect" (blue-green runs two samplers, double-billing) is FALSE. server.ts:1387-1392 is `globalLeader.runAsLeader(() => { startBillingSampler(); ... })`, and leader.ts is a renewable DB-lease election (TTL 30s / renew 10s) whose header comment names double-billing as the reason it exists; a leader that stalls past TTL calls process.exit(1) (leader.ts:118-124) instead of double-running. Strike this from the PR body.

AUDIT SEVERITY OVERSTATED: "3-5x under-charge" needs a 120-240s cycle, i.e. tens of thousands of concurrent micro-VMs. Under-bill is asymptotically capped below 1x. At today's fleet it is sub-1%.

PLAN REDESIGNED, and this is the main decision: I REJECT the plan's `sandboxes.last_sampled_at` column. Reviewer 1 was right that the anchor already exists in the data (emitDelete, billing.ts:88-97, already computes elapsed from MAX(billing_events.ts) riding bill_sbx_ts_idx). Using that anchor is strictly better: zero migration (no shared-branch drizzle-kit generate hazard, no backfill, no rollback story), zero write amplification on the hot `sandboxes` table (8+ indexes at schema.ts:412-437), ONE cursor so it cannot desync from emitDelete, the insert IS the cursor advance so claim+bill is atomic by construction with no EvalPlanQual trap (reviewer 2's objection 2 was correct and kills the plan's UPDATE...FROM self-join guard), and a failed or skipped cycle SELF-HEALS: the next cycle bills the real elapsed time. It also fixes the short-box over-bill for free, because emitCreate (sandboxes.ts:1170) already writes a row at ts=create so a fresh box's first sample bills from creation, not a flat 60.

Surviving reviewer objections I ACCEPTED and folded in: explicit `state = 'running'` on the cpu/ram inserts (real over-bill regression the plan would have shipped, since bill_storage widens the set to 'stopped' at billing.ts:222); ROUND(...)::bigint on every price (cfgNumber(K.CPU_PRICE) at billing.ts:120 is NOT rounded today and the column is bigint NOT NULL, schema.ts:603-604); chunking against the server-side 30s statement_timeout (db/client.ts:22-25); summing ACTUAL inserted values via RETURNING rather than re-deriving money in JS; *.int.test.ts naming (tests.yml:141-148 routes DB tests by filename only); exporting sampleUptime; per-cycle log line so a wedged sampler is visible.

Reviewer objection REFUTED by the code: "EXTRACT(EPOCH ...)::int TRUNCATES, baking in a ~0.8% permanent under-bill". It does not. EXTRACT returns numeric in PG14+ and numeric->int rounds half-away-from-zero. Verified live on the local Postgres: `extract(epoch from interval '60.6 seconds')::int` = 61, `'60.4 seconds'` = 60. Sub-second remainders average to zero. Requirement carried into the plan: use `::int`, never floor()/trunc().

### Final plan
GOAL: bill real elapsed wall-clock time per sandbox, set-based and chunked, with NO schema change. Anchor = the sandbox's own last billing row.

FILE 1 — apps/api/src/billing.ts

Step 1. Change `async function sampleUptime()` (line 214) to `export async function sampleUptime()` (needed by the int test; also add a named export if you prefer a `__test` alias).

Step 2. Replace the body of sampleUptime entirely. Keep emitUptimeRow, emitStorageRow, emitCreate, emitDelete, debitCredits, orgEnforced and ALL readers untouched (emitDelete still calls emitUptimeRow at billing.ts:115 and its MAX(ts) anchor keeps working, because the new sampler still writes rows at ts=now()).

New body, literal shape:

```ts
const CHUNK = 2000;
const CAP_SECS = 900; // bound retro-bill blast radius after CP downtime / flag flips

export async function sampleUptime(): Promise<void> {
  const billStorage = cfgBool(K.BILL_STORAGE);
  const cpuPrice  = Math.round(cfgNumber(K.CPU_PRICE));     // NOTE: emitUptimeRow:120 forgot this round
  const ramPrice  = Math.round(cfgNumber(K.RAM_PRICE));
  const storPrice = Math.round(cfgNumber(K.STORAGE_PRICE));
  const owed = new Map<string, number>();                   // orgId -> micros
  let cursor = '';                                          // keyset on sandboxes.id
  let boxes = 0, chunks = 0;
  const t0 = Date.now();

  for (;;) {
    const rows = await db.execute(sql`
      WITH pick AS (
        SELECT s.id, s.org_id, s.created_by, s.cpu, s.ram_mb, s.disk_gb, s.state, s.started_at,
               GREATEST(
                 COALESCE(
                   (SELECT MAX(b.ts) FROM ${billingEvents} b
                     WHERE b.sandbox_id = s.id
                       AND b.event_type IN ('sandbox.uptime','sandbox.create')),
                   now() - interval '60 seconds'),
                 now() - ${`${CAP_SECS} seconds`}::interval
               ) AS base
          FROM ${sandboxes} s
         WHERE s.state ${billStorage ? sql`IN ('running', 'stopped')` : sql`= 'running'`}
           AND s.deleted_at IS NULL
           AND (s.metadata->>'pool')::text IS DISTINCT FROM 'true'
           AND s.id > ${cursor}
         ORDER BY s.id
         LIMIT ${CHUNK}
      ),
      calc AS (
        SELECT p.*,
               EXTRACT(EPOCH FROM now() - GREATEST(p.base, COALESCE(p.started_at, p.base)))::int AS run_secs,
               EXTRACT(EPOCH FROM now() - p.base)::int AS stor_secs
          FROM pick p
      ),
      ins_cpu AS (
        INSERT INTO ${billingEvents} (id, org_id, sandbox_id, user_id, event_type, size_class, storage_tier, quantity, unit_price_micros, ts)
        SELECT 'bill_' || replace(gen_random_uuid()::text,'-',''), org_id, id, created_by,
               'sandbox.uptime', 'cpu', NULL, (run_secs * cpu)::bigint, ${cpuPrice}::bigint, now()
          FROM calc WHERE state = 'running' AND run_secs > 0 AND cpu > 0
        RETURNING org_id, quantity, unit_price_micros
      ),
      ins_ram AS (
        INSERT INTO ${billingEvents} (id, org_id, sandbox_id, user_id, event_type, size_class, storage_tier, quantity, unit_price_micros, ts)
        SELECT 'bill_' || replace(gen_random_uuid()::text,'-',''), org_id, id, created_by,
               'sandbox.uptime', 'ram_gib', NULL, ROUND(run_secs * ram_mb / 1024.0)::bigint, ${ramPrice}::bigint, now()
          FROM calc WHERE state = 'running' AND run_secs > 0 AND ROUND(run_secs * ram_mb / 1024.0) > 0
        RETURNING org_id, quantity, unit_price_micros
      ),
      ins_stor AS (
        INSERT INTO ${billingEvents} (id, org_id, sandbox_id, user_id, event_type, size_class, storage_tier, quantity, unit_price_micros, ts)
        SELECT 'bill_' || replace(gen_random_uuid()::text,'-',''), org_id, id, created_by,
               'sandbox.uptime', 'storage', 'local-nvme', (stor_secs * disk_gb)::bigint, ${storPrice}::bigint, now()
          FROM calc WHERE ${billStorage ? sql`TRUE` : sql`FALSE`} AND stor_secs > 0 AND disk_gb > 0
        RETURNING org_id, quantity, unit_price_micros
      )
      SELECT 'debit'::text AS kind, org_id, SUM(quantity * unit_price_micros)::numeric AS micros FROM ins_cpu  GROUP BY org_id
      UNION ALL
      SELECT 'debit', org_id, SUM(quantity * unit_price_micros)::numeric FROM ins_ram  GROUP BY org_id
      UNION ALL
      SELECT 'debit', org_id, (SUM(quantity * unit_price_micros) / 3600.0)::numeric FROM ins_stor GROUP BY org_id
      UNION ALL
      SELECT 'cursor', (SELECT MAX(id) FROM pick), (SELECT COUNT(*) FROM pick)::numeric
    `);
    let n = 0, last: string | null = null;
    for (const r of (rows as any[])) {
      if (r.kind === 'cursor') { last = r.org_id; n = Number(r.micros ?? 0); continue; }
      owed.set(r.org_id, (owed.get(r.org_id) ?? 0) + Number(r.micros ?? 0));
    }
    boxes += n; chunks++;
    if (n < CHUNK || !last) break;
    cursor = last;
  }

  for (const [orgId, micros] of owed) {
    await debitCredits(orgId, micros, '');   // see step 3
  }
  console.log(`[billing] cycle: ${boxes} sandboxes, ${chunks} chunk(s), ${owed.size} org(s), ${Math.round(Date.now()-t0)}ms`);
}
```

Step 3. debitCredits (billing.ts:174-184) currently takes a sandboxId and puts it in `metadata: { sandboxId }`. Widen the signature to `debitCredits(orgId, micros, meta: Record<string, unknown>)`; the sampler passes `{ sampledSandboxes: n }`, emitUptimeRow/emitStorageRow keep passing `{ sandboxId }`. Per-sandbox attribution is unaffected: it lives in billing_events.user_id / sandbox_id, which is what spendLimits.ts and userSpendLimits.ts read. Keep using useCredits (credits.ts:95-107) so the ledger row + balance bump stay in one transaction; never hand-roll a grouped balance UPDATE.

Step 4. Update the stale file-header comment at billing.ts:89 ("sandbox.uptime one event per minute per running sandbox (quantity = 60s)") to say the quantity is the real elapsed seconds since the sandbox's last billing row, capped at 900s. Then `grep -rn "quantity = 60\|60s\b" docs/ apps/web apps/web-next` and fix any copy repeating the 60s quantum.

Step 5. Explicit NON-goals, state them in the PR so the next auditor does not re-file them: (a) sampleHostSpend (billing.ts:55-61) has the identical flat 1/60-of-an-hour quantum drift; it is admin-informational pennies into hosts.lifetime_cost_cents, left alone on purpose. (b) DATA-B2 (billing_events never purged; reconciler deliberately keeps billing rows past sandbox hard-delete) is a separate PR: purging money records safely needs a billing_events_daily rollup first, and today's readers are 30d-windowed on bill_org_ts_idx, so growth is a cost problem, not a correctness one.

SEMANTICS THIS LOCKS IN (put these in the PR body):
- base = last sandbox.uptime/sandbox.create ts for that sandbox, floored at now()-900s.
- No prior row (shouldn't happen; emitCreate is fireForget at sandboxes.ts:1170 and could have failed) -> now()-60s, i.e. exactly today's behavior for one cycle. No lifetime retro-bill possible.
- cpu/ram additionally clamped by GREATEST(started_at, base) so a stopped-then-resumed gap is not billed as compute.
- storage is NOT started_at-clamped: standby disk is billable while stopped.
- A skipped/failed cycle or chunk advances nothing and self-heals next cycle (up to the 900s cap).
- The 900s cap under-bills CP outages longer than 15 minutes. Today they under-bill 100%, so this is strictly better and customer-favorable.

FIRST DEPLOY: every running box's anchor is its last flat-60 row from ~60s earlier, so the first post-deploy cycle bills a normal ~60-120s interval. Nothing retroactive, nothing skipped, nothing doubled.

### Test plan
All of this runs on macOS: the sampler is pure control-plane + Postgres. Run tests PER FILE (full-suite bun test is broken by mock.module leakage).

1) Existing fences must pass unchanged, each individually:
   cd apps/api && bun test src/billing.storage.test.ts
   billing.storage.test.ts:35-39 is a SOURCE-REGEX fence matching the literal
   `billStorage ? sql`IN ('running', 'stopped')` : sql`= 'running'`` and :29-31 matching the /3600 readers. The new pick CTE keeps that exact expression and does not touch the readers, so it should pass verbatim. If it fails, fix the query text, do not weaken the test.
   Also: bun test src/billing.emitdelete.test.ts ; src/billingGate.int.test.ts ; src/billingGuard.test.ts ; src/spendLimits.test.ts ; src/userSpendLimits*.test.ts (each on its own line).

2) NEW apps/api/src/billing.sampler.int.test.ts — MUST be *.int.test.ts or CI never runs it (tests.yml:141-148 selects DB tests by filename; a non-int file lands in the DB-less unit lane). Use dbTest/intPg from src/test/integration.ts and makeOrg/makeHost/makeSandbox from src/test/factories.ts. No real sleeps: control the anchor by INSERTing a backdated billing_events row for the fixture sandbox.
   a) real-elapsed: sandbox running, cpu=2, seed a sandbox.uptime row at now()-'90 seconds', started_at = now()-'1 hour'. Run sampleUptime(). Assert the new cpu row quantity is 90*2 = 180 (tolerance +/-2s), NOT 120.
   b) short box: no prior uptime row, emitCreate-style sandbox.create row at now()-'12 seconds'. Assert cpu quantity ~= 12*cpu, not 60*cpu. This is the over-bill fix.
   c) no anchor at all: zero billing rows, started_at = now()-'30 days'. Assert billed seconds <= 61 (NULL fallback, no lifetime retro-bill).
   d) 900s cap: anchor at now()-'6 hours', started_at older. Assert billed seconds == 900 (+/-2).
   e) stopped-gap clamp: anchor now()-'1 hour', started_at now()-'20 seconds', state running. Assert billed seconds ~= 20.
   f) REGRESSION GUARD for the bug this rewrite nearly shipped: set flags.bill_storage on for the test, create a state='stopped' sandbox with an old anchor. Assert exactly ONE row is written for it, size_class='storage', and ZERO rows with size_class in ('cpu','ram_gib').
   g) idempotence/self-heal: call sampleUptime() twice back-to-back. Second call must bill ~0 seconds (anchor is now()), i.e. no rows or run_secs=0 rows filtered out. Then assert total billed seconds across both calls equals the real elapsed span, no double-count.
   h) chunking: seed CHUNK+5 sandboxes (or temporarily lower CHUNK via an exported const) and assert every one got a row and the loop terminated.
   i) debit: with flags.billing_enforced on and the org in scope, assert exactly ONE credit_ledger 'usage' row per org per cycle and that its amount equals SUM over the inserted rows (cpu+ram at face value, storage /3600), not a re-derived JS figure.

3) Sanity: `cd apps/api && bunx tsc --noEmit` (or the repo's typecheck script) — the raw SQL is untyped, so the compiler will not catch a column typo. The int test is the only real proof.

### Live verification (human hand-off)
No migration, so no migrate-before-swap ordering constraint (deploy is code-only, and rollback to the old build is safe and cannot double-bill because the old sampler ignores the anchor and just writes flat-60 rows again).

On the prod CP after deploy, the human runs:
1) `journalctl`/log tail for one cycle and confirm the new line `[billing] cycle: N sandboxes, C chunk(s), O org(s), Xms`. X must be well under 30000 (the server-side statement_timeout is per statement, but a slow cycle is the early warning). If N ever goes to 0 while sandboxes are running, the sampler is wedged — that is the new failure mode and it is now visible.
2) Spot-check quantities for one running box:
   SELECT size_class, quantity, unit_price_micros, ts FROM billing_events
    WHERE sandbox_id='<id>' AND event_type='sandbox.uptime' ORDER BY ts DESC LIMIT 6;
   Consecutive cpu quantities should be ~ (ts delta in seconds) * cpu, i.e. slightly ABOVE 60*cpu (the cycle is 60s + work), not exactly 60*cpu.
3) Confirm no box shows a first-cycle spike (anything above 900*cpu is a bug, the cap should make that impossible).
4) Create and immediately delete a ~20s sandbox; total billed cpu-seconds should be ~20*cpu, not ~80*cpu. This is the customer-visible over-bill fix.
5) For an enforced org, compare credit_ledger 'usage' drain rate before/after: it should rise by roughly the cycle-duration fraction, not jump discontinuously.

### Surviving objections (9)
- The audit's and the original plan's 'blue-green runs two samplers, double-billing' claim is FALSE and must NOT appear in the PR. server.ts:1387 wraps startBillingSampler() in globalLeader.runAsLeader(); leader.ts is a renewable DB-lease election that exits(1) rather than double-run.
- Severity downgraded to P2. The audit's '3-5x silent under-charge' needs a 120-240s cycle (tens of thousands of concurrent micro-VMs). At today's pilot fleet the drift is sub-1%, and the LARGER live error is the opposite sign: short-lived sandboxes are over-billed by the flat-60 quantum plus emitDelete's tail (a 30s box pays ~89s).
- I rejected the plan's sandboxes.last_sampled_at column in favour of the existing MAX(billing_events.ts) anchor. Cost: one extra index probe per sandbox per cycle on bill_sbx_ts_idx (cheap, ~30k probes/min at 30k boxes). Benefit: no migration on a branch shared with other agents, no 43M dead tuples/day on the 8-index hot sandboxes table, no second cursor that can desync from emitDelete, and atomic bill-and-advance. If the anchor subquery ever shows up in pg_stat_statements as hot, the column is the escape hatch, but measure first.
- GREATEST(started_at, base) deliberately discards up to one interval of genuinely-running compute whenever started_at is bumped by a non-user event: live migration, auto-resume-on-preview probe, CP-restart re-start (reconciler.ts:1545-1560), and hosts.ts:1201 which sets startedAt on ANY command completion reporting state 'running'. This is a systematic, customer-favorable under-bill, not a rare edge. It should be measured (count started_at bumps per box per day) rather than assumed negligible.
- Flipping flags.bill_storage ON now retro-charges each stopped box up to 900s of storage in one go, because their anchors are stale. At 4 GiB and 90 microdollars/GiB-hour that is ~90 microdollars per box, i.e. financially trivial, but it is a one-time step change. Flip the flag knowing this.
- The credit debit is still a SEPARATE statement after the inserts commit. A CP crash between them now loses a whole cycle of debits for the fleet instead of one sandbox's, and there is no reconciliation path from billing_events back to credit_ledger. Bounded by flags.billing_enforced scoping (metering rows are always written; balances only move for enforced orgs). A backfill reconciler is a follow-up, not this PR.
- New failure mode: a malformed cycle now costs the whole fleet a cycle instead of one sandbox, and because evaluateSpendLimits runs downstream in the same loop (billing.ts:43) a wedged sampler also delays spend-cap enforcement. Mitigated by chunking, by ROUND(...)::bigint on every price (the current unrounded cfgNumber(K.CPU_PRICE) at billing.ts:120 into a bigint NOT NULL column is a latent poison-pill), and by the new per-cycle log line. It is still worth wiring that line to an alert.
- DATA-B2 (billing_events never purged) is CONFIRMED but deliberately out of scope. Do not purge money rows before a billing_events_daily rollup exists.
- REFUTED reviewer objection, do not act on it: 'EXTRACT(EPOCH ...)::int truncates and bakes in a permanent ~0.8% under-bill'. Verified on the local Postgres: extract(epoch from interval '60.6 seconds')::int = 61 and '60.4 seconds' = 60. numeric->int rounds. Requirement: use ::int, never floor() or trunc().

### Files
`apps/api/src/billing.ts`, `apps/api/src/billing.sampler.int.test.ts (new)`, `apps/api/src/billing.storage.test.ts (only if the source-regex fence needs the new query text)`

### Commit
```
fix(billing): meter real elapsed time per sandbox instead of a flat 60s quantum

The uptime sampler looped over every billable sandbox and billed a hard-coded
60 seconds each, while the driving loop slept 60s AFTER the work finished. Real
cadence is 60s plus cycle duration, so long-lived sandboxes were progressively
under-metered as the fleet grew, and short-lived ones were over-metered (a 30s
sandbox paid ~89s once the delete fragment landed on top).

Replaces the per-sandbox loop with a chunked, set-based statement that derives
elapsed time from each sandbox's own last billing row (the anchor emitDelete
already uses), so the insert IS the cursor advance: a skipped or failed cycle
self-heals instead of losing or duplicating an interval. cpu and ram stay
clamped to started_at so a stopped gap is never billed as compute; storage is
not, since standby disk is billable. Elapsed is capped at 900s to bound the
blast radius of a control-plane outage. Prices are rounded to bigint before
insert, closing a latent per-row failure. Credits are debited once per org per
cycle from the actually-inserted quantities. No schema change; readers,
emitCreate and emitDelete are untouched.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
```

---

## 9. HOST-N2 — MEDIUM (real, still open, but it is a lost guard-rail plus an observability hole, not a live uncapped fleet)
**Decision:** FIX · **Effort:** M · **Migration:** no

### Severity call
MEDIUM (real, still open, but it is a lost guard-rail plus an observability hole, not a live uncapped fleet)

### Why (what the decider verified)
REAL BUG, PARTIALLY. Verified by reading the code, not the audit.

Still open: hosts/host-agent/cmd/host-agent/cgroup.go:45-70 `initLaunchMode()` probes `systemd-run` on PATH then `systemctl show pt-vms.slice --property=LoadState`; on either miss it only `log.Printf`s DISABLED and returns with useSystemdRun=false. launchCH (cgroup.go:81-83) and launchVirtiofsd (cgroup.go:187-189) then return a bare exec.Command. Nothing else in the process ever looks at that flag: runSelfTestAndMarkReady (main.go:888-999) checks kvm/tun/data/CH/virtiofsd/invm-agent/vmlinux/kmods/podman/zstd and never the slice, and the heartbeat body (main.go:1090-1150) carries ownedSandboxes/family/cpuModel/s3Configured/cpu stats and nothing about isolation. So the degraded mode is invisible from the control plane. Confirmed the concrete harm: infra/systemd/platinum-host-agent.service has NO `Slice=` (grep: the only Slice= in infra/systemd is inside pt-vms.slice itself), so in fallback every CH lands in system.slice/platinum-host-agent.service and the aggregate MemoryHigh=80%/MemoryMax=90% shield (pt-vms.slice:18-22) is gone, making the host-agent itself an OOM-kill candidate. Second-order: cgroupResStatsFor (main.go:4014-4022) globs pt.slice/pt-vms.slice/pt-vm-*.scope, so per-VM cpu/mem telemetry silently vanishes too.

Audit premises that are WRONG (plan already caught these, I re-confirmed):
- PT_PRODUCTION is not a host-agent signal. Zero hits under hosts/; every use is CP/edge (auth.ts:37, hmac.ts:7, db/client.ts:7, snapshotSig.ts:84,158, auth/index.ts:24, api/auth.ts:54, edge/server.ts:212). It is also not written into /etc/platinum/host.env by host-install.sh:202-247 or scaleway-gpu-host-install.sh:59-65, and deploy-hosts.sh never rewrites host.env.
- "freshly-provisioned host runs uncapped" is false: host-install.sh:294-303, deploy-hosts.sh:147-155 and scaleway-gpu-host-install.sh:68-71 all install both slices + daemon-reload before the agent starts/restarts.

Reviewer objection I UPHELD, and it kills the original plan's core mechanism: "refuse ready by returning an error from runSelfTestAndMarkReady" is a NO-OP on exactly the hosts at risk. apps/api/src/api/hosts.ts:378 upserts `state = CASE WHEN state='installing' THEN initialState ELSE state END`, explicitly preserving ready/draining/quarantined across an agent restart. A host already `ready` that loses pt-vms.slice and restarts stays `ready` and keeps taking work. And POST /:id/state (hosts.ts:504-506) whitelists only ready|draining|quarantined|gone, so the agent literally cannot put itself back to 'verifying'. Both reviewers found this independently; the code confirms it. The plan's headline layer was dead on arrival.

Reviewer objection I UPHELD #2: quarantining is too blunt. scheduleOnHost (scheduler.ts:346) and reserveCapacity (scheduler.ts:379) both require `state='ready'`, so a non-ready host cannot start/clone/fork its OWN existing pinned sandboxes. Trading a fairness/OOM-shield regression for a customer-visible 503 is a bad trade.

Reviewer proposal I ACCEPTED with a correction: metadata.cordoned is the right lever (hostHealthGate, scheduler.ts:90-96, is applied only at tryAllocateOnAnyHost, scheduler.ts:199, so cordon blocks NEW placement while reserveCapacity/scheduleOnHost still let existing boxes restart). But neither reviewer noticed that the reconciler auto-UNCORDONS: reconciler.ts:1318-1336 strips 'cordoned'/'cordonReason'/'cordonedAt' from any ready host with stuck_boots=0, disk<82 and no recent failed_start, regardless of why it was cordoned. Using cordon without guarding that query means the isolation cordon is silently cleared on the next reconciler tick. The plan below adds that guard.

Reviewer claim I REJECTED: "use INVOCATION_ID / kvm-presence as the prod signal." Unnecessary. Moving the decision to the CP removes the need for any host-side prod flag: one CP env var (PT_REQUIRE_CGROUP_ISOLATION) is flippable in one place, reaches the whole fleet instantly, and cannot ship dead in host.env.

Reviewer claim I PARTLY REJECTED: "CPUQuota is folklore." The comment at cgroup.go:87-92 does overclaim, and I am not selling the fix on CPU. But the objection overreaches: CPUQuota also bounds CH's non-vCPU threads (virtio/IO workers) and TasksMax is a real vmexit-storm guard. Immaterial either way, the memory shield and the observability carry the fix.

Reviewer claim I REJECTED: re-running runSelfTestAndMarkReady from capabilityWatcher is too heavy (it shells `file`, `podman --version`, and ensureGuestModules can apt-get). Agreed, and the revised plan drops it entirely: the CP re-evaluates every heartbeat, so healing is automatic with no agent-side state machine at all.

Net: keep the finding, throw away the enforcement design. The agent reports; the CP decides.

### Final plan
Principle: the host-agent REPORTS isolation state truthfully; the CONTROL PLANE decides what to do about it. No PT_PRODUCTION on hosts, no host.env change, no readiness refusal, no self-quarantine. Enforcement is a cordon (blocks new placement, still allows existing pinned boxes to start/resume), gated by one CP env var, self-healing on the next heartbeat.

Ship in three layers, in this order. Layer 1+2a (report) are safe to land alone; layer 2b (enforce) is off by default.

── LAYER 1: host-agent reports (hosts/host-agent/cmd/host-agent/cgroup.go)

1.1 Replace the body of initLaunchMode() (cgroup.go:45-70) with a pure, injectable probe:

    type launchMode struct {
        SystemdRun bool
        VMSlice    bool
        BuildSlice bool
        Reason     string // "" when healthy
    }

    // probeLaunchMode is pure w.r.t. the OS: both callbacks are injected so it
    // is testable on macOS, which has no systemd at all.
    func probeLaunchMode(lookPath func(string) (string, error),
                         loadState func(string) (string, error)) launchMode

    Semantics must be IDENTICAL to today: LookPath("systemd-run") miss -> {}, Reason
    "systemd-run not on PATH". Then loadState("pt-vms.slice"); !strings.Contains(out,
    "LoadState=loaded") -> VMSlice=false, BuildSlice=false (never probed), Reason
    "pt-vms.slice not loaded" (if the call errored, Reason "systemctl failed: <err>" —
    today both cases collapse into one message; split them). Only if VMSlice is true,
    probe pt-builds.slice independently -> BuildSlice.

    Do NOT collapse VMSlice and BuildSlice into one flag. cgroup.go:34-42 documents why:
    wrapping builds in --slice=pt-builds.slice when the unit is absent makes systemd
    synthesise an EMPTY slice that looks protected and has no caps.

1.2 The real loadState wrapper must use exec.CommandContext with a 5s timeout (today
    cgroup.go:49 and :61 call .Output() with no timeout; a wedged systemctl during early
    boot currently costs caps and, once anything gates on it, must not cost more), and
    retry 3x over ~15s before concluding "not loaded".

1.3 Concurrency. The watcher (1.5) writes the mode, launchCH reads it. Convert the two
    globals to atomics and add accessors:

        var useSystemdRunV, useBuildSliceV atomic.Bool
        func useSystemdRun() bool ; func useBuildSlice() bool
        func setLaunchMode(m launchMode)

    This touches EVERY read site (cgroup.go:82, :188, the build path) and the four
    existing test assignment sites that currently write the bare bools:
    vfsd_supervisor_test.go:63-65, :111-113, :217-219 and build_cgroup_parent_test.go:23-26,
    :48-50 — change them to setLaunchMode(...)/useSystemdRunV.Store(...). Budget for it;
    the original plan's filesToChange missed these.

1.4 Sticky degraded accounting. Add, guarded by a mutex:

        launchModeState struct { cur launchMode; everDegraded bool; uncappedVMs int }

    launchCH increments uncappedVMs whenever it takes the bare-exec path. This matters:
    cgroup scopes are assigned at spawn (cgroup.go:106-150) and never re-parented, so VMs
    launched during a degraded window stay uncapped for their whole life even after the
    slice is installed. Reporting only the current flag would let the dashboard claim
    "healthy" while uncapped VMs are still running.

1.5 initLaunchMode() becomes a thin wrapper: probe with the real functions, setLaunchMode,
    keep the existing ENABLED/DISABLED log lines verbatim, and on the degraded path add
    exactly one unmistakable line plus a Sentry event:

        log.Printf("[host-agent] DEGRADED: per-VM cgroup isolation OFF (%s) — VMs run with NO MemoryMax/CPUQuota and CH inherits system.slice/platinum-host-agent.service, so an OOM can kill the host-agent itself", reason)
        captureErr(fmt.Errorf("cgroup isolation degraded: %s", reason), "launch-mode", map[string]string{"host": hostID})

    (captureErr is observability.go:127, already used at capabilities.go:~496.)

1.6 Re-probe on the existing 30s ticker in capabilityWatcher (capabilities.go:487-530).
    Add ONE call at the top of each tick: m := probeLaunchMode(...); if it differs from the
    stored mode, setLaunchMode + log the transition. Do NOT re-run runSelfTestAndMarkReady
    (it shells `file`, `podman --version`, and ensureGuestModules can apt-get install
    kernel modules — main.go:975-980). Do NOT self-quarantine on a slice loss; leave
    capSelfQuarantine (capabilities.go:465-471) strictly for genuine runtime capability
    loss. Comment that asymmetry: quarantining a host that already has live uncapped VMs
    strands them without fixing anything, and the CP handles the policy.

── LAYER 2a: the wire + the CP record (main.go, apps/api/src/api/hosts.ts)

2a.1 main.go heartbeatLoop: put this on the tick%6 (30s) branch alongside templatePresence
     (main.go ~1145), NOT the every-5s path — the value is near-immutable:

        body["cgroupIsolation"] = map[string]any{
            "vmSlice": useSystemdRun(), "buildSlice": useBuildSlice(),
            "reason": <current reason>, "everDegraded": <sticky>, "uncappedVMs": <count>,
        }

2a.2 hosts.ts HeartbeatBody (next to s3Configured, hosts.ts:190-195):

        cgroupIsolation: z.object({
          vmSlice: z.boolean(), buildSlice: z.boolean(),
          reason: z.string().max(200),
          everDegraded: z.boolean().optional(),
          uncappedVMs: z.number().int().nonnegative().optional(),
        }).optional(),

     Add `|| body.cgroupIsolation !== undefined` to the metadata-write condition at
     hosts.ts:550 and `if (body.cgroupIsolation !== undefined) md.cgroupIsolation = body.cgroupIsolation;`
     beside hosts.ts:553. hosts.metadata is jsonb and the write is a read-modify-write that
     preserves siblings — NO MIGRATION, exactly the s3Configured pattern.

2a.3 TRI-STATE discipline, state it in the code comment and honour it everywhere: an old
     agent sends nothing, so metadata.cgroupIsolation is ABSENT = UNKNOWN, not false. Any
     dashboard badge or alert that renders falsy-as-degraded lights the whole fleet red
     during a roll. Same rule the codebase already documents for runtimeReady (hosts.ts:180-188).

── LAYER 2b: enforcement, CP-side, default OFF (hosts.ts, reconciler.ts, hostEvents.ts)

2b.1 Extract the decision as a PURE function in apps/api/src/api/hosts.ts (or a small
     sibling module) so it is unit-testable with no DB:

        export function cgroupIsolationCordon(
          md: any, iso: {vmSlice: boolean; reason: string} | undefined, required: boolean
        ): { patch: Record<string, unknown>; strip: string[]; event: 'cordon'|'uncordon'|null }

     Rules:
      - iso === undefined -> no-op (UNKNOWN).
      - required && iso.vmSlice === false && md.cordoned !== 'true'
          -> patch { cordoned:'true', cordonReason:'cgroup_isolation', cordonedAt: now }, event 'cordon'
      - iso.vmSlice === true && md.cordonReason === 'cgroup_isolation'
          -> strip ['cordoned','cordonReason','cordonedAt'], event 'uncordon'
      - md.cordoned === 'true' with a DIFFERENT cordonReason -> never touch it (do not
        steal another subsystem's cordon, do not clear it).
     `required` = process.env.PT_REQUIRE_CGROUP_ISOLATION === '1'.

2b.2 Apply it inside the existing heartbeat metadata block (hosts.ts:550-556), in the same
     read-modify-write, so there is no extra query. On event 'cordon', fire (fire-and-forget)
     recordHostEvent({ hostId, kind:'cgroup_isolation_degraded', severity:'error',
     message:`per-VM cgroup isolation unavailable (${iso.reason}) — cordoned: no new placement`,
     context:{reason, uncappedVMs}, dedupeWithinMinutes: 60 }) plus captureException. On
     'uncordon', kind:'host_uncordoned', severity:'info'.

2b.3 Add 'cgroup_isolation_degraded' to the HostEventKind union in apps/api/src/hostEvents.ts
     (the union ends at :50, idle_hard_cap_stop). Deliberately a NEW kind, not self_test_fail:
     reconciler.ts:1172 auto-DRAINS a ready host after 10 error events of kind
     self_test_fail/host_lost/proxy_unreachable in 5 min, and draining triggers cold-migration.
     A new kind is outside that allow-list, so it cannot auto-drain. Do not reuse self_test_fail.

2b.4 CRITICAL, missed by both reviewers: guard the reconciler's auto-uncordon. reconciler.ts
     :1318-1336 strips cordoned/cordonReason/cordonedAt from ANY ready cordoned host with
     stuck_boots=0, disk_pct<82 and recent_fails=0, regardless of reason — it would clear our
     isolation cordon within a minute. Add to that UPDATE's WHERE:

        AND COALESCE(h.metadata->>'cordonReason', '') <> 'cgroup_isolation'

     with a comment: this cordon is cleared only by the host reporting vmSlice=true on a
     heartbeat (hosts.ts), because disk/boot health says nothing about cgroup isolation.

2b.5 Document PT_REQUIRE_CGROUP_ISOLATION in DEPLOY.md (near the CP env table) and docs/FEATURES.md:194.
     Rollout: land layers 1+2a, watch hosts.metadata.cgroupIsolation across the fleet for a day,
     then flip the CP env var. Flipping it back is instant and needs no host touch.

── LAYER 3: infra verification (infra/02-verify.sh)

3.1 Add check 12 after the nftables check (:98), ROLE-SCOPED — the script runs with
    PT_VERIFY_ROLE in {host,sandbox,cp} (:13) and exits 1 on any err (:104); a CP-only box
    has no pt-vms.slice and must not fail:

        if [ "$ROLE" != "cp" ]; then
          command -v systemd-run >/dev/null 2>&1 && ok "systemd-run present" \
            || err "systemd-run missing — host-agent runs VMs with NO cgroup caps"
          systemctl show pt-vms.slice --property=LoadState 2>/dev/null | grep -q 'LoadState=loaded' \
            && ok "pt-vms.slice loaded" || err "pt-vms.slice NOT loaded — VMs run uncapped (install infra/systemd/pt-vms.slice + systemctl daemon-reload)"
          systemctl show pt-builds.slice --property=LoadState 2>/dev/null | grep -q 'LoadState=loaded' \
            && ok "pt-builds.slice loaded" || warn "pt-builds.slice not loaded — builds keep nice/ionice only"
        else
          ok "cgroup slice checks skipped (PT_VERIFY_ROLE=cp)"
        fi

    Note in a comment: the generated installer calls this LENIENT (apps/api/src/server.ts:594)
    at a stage BEFORE host-install.sh:294 installs the slices, so it will warn there by design.
    platinum-host-agent.service has no ExecStartPre calling 02-verify.sh, so a failing verify
    can never block the agent.

3.2 Do NOT add PT_PRODUCTION to host-install.sh / scaleway-gpu-host-install.sh. It is not
    used under hosts/ and the enforcement no longer needs a host-side flag.

── EXPLICITLY OUT OF SCOPE
- Any readiness refusal / state='verifying' / self-quarantine on the agent (proven no-op or
  proven customer-breaking above).
- Blocking on pt-builds.slice: it costs build CPU fairness, not VM memory caps, and would
  brick hosts running the older slice set (cgroup.go:34-42).

### Test plan
Everything below runs on macOS. Nothing needs KVM, systemd or nftables. Test BEHAVIOUR, not source strings: the original plan's grep-the-source fences would have gone 100% green while the fix was a no-op.

Go (cd hosts/host-agent; go build ./... && go test ./...; buildio_linux.go/buildio_other.go are build-tagged so the package compiles on darwin):
1. cgroup_test.go, table test on probeLaunchMode with injected lookPath/loadState:
   - lookPath errors -> {false,false,false}, Reason mentions PATH.
   - lookPath ok, loadState("pt-vms.slice")="LoadState=not-found" -> VMSlice=false, BuildSlice=false, and assert loadState was NEVER called for pt-builds.slice (record calls in the fake).
   - vms loaded, builds not loaded -> VMSlice=true, BuildSlice=false (locks the deliberate split at cgroup.go:34-42).
   - both loaded -> both true, Reason=="".
   - loadState returns an error -> VMSlice=false and Reason distinguishes "systemctl failed" from "not loaded".
2. launchCH argv table test with setLaunchMode enabled/disabled: enabled -> argv contains MemoryMax=, CPUQuota=, --slice=pt-vms.slice; disabled -> argv[0] is chBinary with the raw chArgs and no systemd-run. Assert the disabled path increments uncappedVMs and sets everDegraded sticky, and that a later promote-to-enabled leaves everDegraded true.
3. Re-run the existing vfsd_supervisor_test.go and build_cgroup_parent_test.go after the atomics conversion; also run `go test -race ./...` on the package, which is the point of the conversion.

Control plane (per-file only; full-suite bun test is broken by mock.module leakage):
4. New apps/api/src/api/hosts.cgroup-isolation.test.ts, run with
   `cd apps/api && bun test src/api/hosts.cgroup-isolation.test.ts`:
   - HeartbeatBody.parse accepts a well-formed cgroupIsolation, strips unknown keys, rejects a malformed one (vmSlice: "no").
   - cgroupIsolationCordon pure-function table: undefined iso -> no-op; required=false + vmSlice=false -> no-op; required=true + vmSlice=false -> cordoned/cordonReason='cgroup_isolation'; vmSlice=true with our reason -> strip; vmSlice=true with cordonReason='disk_pressure' -> UNTOUCHED; already cordoned by us + still degraded -> idempotent no-op (no duplicate event).
   - metadata merge: applying the patch to a md that already has cpu_used_pct/s3Configured preserves both.
5. Reconciler guard, in the render() style of apps/api/src/hostHealthGate.test.ts: assert the uncordon SQL string contains `cordonReason` and `cgroup_isolation`, and that the cordon SQL is unchanged. Cheap regression pin for the exact clause that would otherwise silently undo the fix.
6. bash -n infra/02-verify.sh + shellcheck. Also run it with PT_VERIFY_ROLE=cp on macOS to confirm the new block is skipped and does not exit 1 (the `systemctl`/`nft` lines around it already tolerate absence).

### Live verification (human hand-off)
Linux-only, run by a human on the Scaleway dev box. None of the fix's correctness depends on these.
0. CHECK ZERO, before enabling any enforcement: on a host WITHOUT the unit file, run `systemctl show pt-vms.slice --property=LoadState`. Confirm it does not say `LoadState=loaded`. If it does, the probe is unreliable and layer 2b must stay off.
1. Fleet sweep: per host, `command -v systemd-run` and `systemctl show pt-vms.slice pt-builds.slice --property=LoadState`. Fix any miss with `sudo install -m 0644 /opt/platinum/infra/systemd/pt-vms.slice /opt/platinum/infra/systemd/pt-builds.slice /etc/systemd/system/ && sudo systemctl daemon-reload` (then the agent picks it up within 30s via the new re-probe, no restart needed).
2. Prove caps are real on a healthy host: with a sandbox running, `systemctl list-units --slice=pt-vms.slice` shows pt-vm-<id>-<nanos>.scope, and `cat /sys/fs/cgroup/pt.slice/pt-vms.slice/pt-vm-<id>-*.scope/memory.max` equals ram_mb*2+256 MiB (cgroup.go:130-140).
3. Report path: confirm hosts.metadata.cgroupIsolation appears in the CP within ~30s of an agent restart, with vmSlice=true on a healthy host.
4. Negative test, DEV BOX ONLY: move /etc/systemd/system/pt-vms.slice aside, `systemctl daemon-reload`, restart platinum-host-agent. Expect the DEGRADED journal line, a Sentry event, and metadata.cgroupIsolation.vmSlice=false. With PT_REQUIRE_CGROUP_ISOLATION=1 on the CP, confirm the host gains metadata.cordoned/cordonReason='cgroup_isolation', that a cgroup_isolation_degraded host event lands, that NEW sandbox creates skip it, and that starting an EXISTING stopped sandbox pinned to it still works. Then confirm the reconciler does NOT clear the cordon over several minutes (that is the reconciler.ts:1318 guard). Restore the slice, daemon-reload, and confirm the cordon clears on the next heartbeat with no restart.
5. `sudo PT_VERIFY_ROLE=sandbox bash infra/02-verify.sh` reports the three new checks; `PT_VERIFY_ROLE=cp` skips them.

### Surviving objections (5)
- Enforcement is now a CORDON, not a refusal: a degraded host keeps running its existing uncapped VMs and can still start/resume its own pinned sandboxes (reserveCapacity, scheduler.ts:379, has no cordon check). This is deliberate — uncapped is a fairness/OOM-shield regression, not a correctness one, and blocking restarts would 503 real customers — but it means the fix stops the bleeding on NEW placement only. Existing uncapped VMs stay uncapped until they are stopped or migrated; the uncappedVMs counter in the heartbeat is what tells an operator how many there are.
- PT_REQUIRE_CGROUP_ISOLATION defaults OFF, so on merge day nothing is enforced. That is intentional (report first, flip after a day of fleet data) but it does mean the guard-rail is inert until a human sets the CP env var. Put the flip on the deploy checklist or it will be forgotten.
- The whole finding rests on one unverifiable-on-macOS assumption: that `systemctl show pt-vms.slice --property=LoadState` reports something other than `loaded` when the unit file is absent (systemd can implicitly create slices). The only in-repo evidence is the #73 anecdote in the host-install.sh:294 comment. Confirm this on the Linux dev box as hand-off check zero — if systemd reports loaded for an implicit slice, the probe is a false-negative machine and layer 2b must not be enabled.
- infra/deploy-hosts.sh re-installs both slices on every roll but deliberately does NOT restart the host-agent (it bears live VMs), so a newly-installed slice does not take effect until some later restart. The 30s re-probe in layer 1.6 narrows the reporting window but cannot re-parent already-running VMs.
- Reviewer 1 argued CPUQuota's justification comment (cgroup.go:87-92) overclaims, and I agree the comment is sloppy — a CH process is roughly bounded by its sold vCPU thread count. I did not change or delete that comment; the fix is justified by the lost aggregate memory shield (pt-vms.slice MemoryHigh=80%/MemoryMax=90%, with platinum-host-agent.service carrying no Slice= of its own) and by observability, not by CPU.

### Files
`hosts/host-agent/cmd/host-agent/cgroup.go`, `hosts/host-agent/cmd/host-agent/main.go`, `hosts/host-agent/cmd/host-agent/capabilities.go`, `hosts/host-agent/cmd/host-agent/cgroup_test.go`, `hosts/host-agent/cmd/host-agent/vfsd_supervisor_test.go`, `hosts/host-agent/cmd/host-agent/build_cgroup_parent_test.go`, `apps/api/src/api/hosts.ts`, `apps/api/src/hostEvents.ts`, `apps/api/src/reconciler.ts`, `apps/api/src/api/hosts.cgroup-isolation.test.ts`, `infra/02-verify.sh`, `DEPLOY.md`, `docs/FEATURES.md`

### Commit
```
fix(host-agent): report degraded cgroup isolation and cordon uncapped hosts

The host-agent falls back to a bare exec when systemd-run is absent or
pt-vms.slice is not loaded, so CH runs with no MemoryMax/CPUQuota/TasksMax
and inherits system.slice/platinum-host-agent.service, making the agent
itself an OOM-kill candidate. That fallback was invisible past one log line
at startup, and per-VM cgroup telemetry silently vanished with it.

- host-agent: extract a pure, injectable probe with a timeout and retries;
  track degraded state stickily (VM scopes are never re-parented) and count
  VMs launched uncapped; re-probe on the existing 30s watcher; log loudly
  and report to Sentry once.
- heartbeat: advertise cgroupIsolation in hosts.metadata (jsonb, no migration).
  Absent means unknown, not false.
- control plane: behind PT_REQUIRE_CGROUP_ISOLATION, cordon a host reporting
  no VM slice so it takes no new placement while its existing sandboxes can
  still start; clears itself on the next healthy heartbeat. The reconciler's
  auto-uncordon now leaves this cordon alone.
- infra/02-verify.sh: role-scoped checks for systemd-run and both slices.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
```

---

## 10. CP-M1 — Medium as a defense-in-depth gap, and Medium-High for one case the original audit missed: every header-less internal create (vendor-compat dispatch and app rollouts) collapses into a single shared global bucket today
**Decision:** FIX · **Effort:** S-M (about half a day: ~120 lines in 3 files, one new test file, no migration) · **Migration:** no

### Severity call
Medium as a defense-in-depth gap, and Medium-High for one case the original audit missed: every header-less internal create (vendor-compat dispatch and app rollouts) collapses into a single shared global bucket today.

### Why (what the decider verified)
Real bug, not fixed, not misread. Verified at 8f01acd: apps/api/src/api/sandboxes.ts:665-680 is the only rateAllow() call on the create path and its key is `spawn:${ip}` (line 668). `grep -rn spawn-org` hits only reports/*.md, zero source matches. So the org axis is genuinely unprotected.

I downgrade the audit's framing but upgrade one part. Bounded blast radius: the per-org in-flight cap at sandboxes.ts:861-884 (pg_advisory_xact_lock + two count queries, orgLimits().sandboxes/.inflight) is real and transactional, so a rotating-IP attacker still tops out around 10 concurrent provisioning boxes. They cannot mint unbounded VMs. What they can do is force an advisory-lock acquire plus two count queries per request at whatever rate they rotate. That is a cost/pool-pressure problem, not an unbounded-resource one.

The part that is worse than the audit said: clientIpFromHeaders (rateLimit.ts:~150) returns 'unknown' when no peer/forwarded headers exist, and both internal loopback create paths build header-less requests: compat/core/dispatch.ts:117 (dispatcher.request(path, init) with only content-type) and apps/rollout.ts:40/149 (app.request). So today EVERY vendor-compat create and EVERY app-rollout boot from EVERY org shares one `spawn:unknown` bucket at 5/s burst 20. That is a live cross-tenant DoS surface and a bypass. The org bucket fixes it as a side effect; it is the strongest argument for shipping this.

Where I overrule the plan (reviewers were right, code confirms):
- Tier-awareness as designed is a near no-op. orgLimits() at config.ts:311-313 does `const o = map?.[orgId]; if (!o) return def;` so limits.tiers is NEVER consulted for an org with no limits.org_overrides entry. Setting "free tier = 5/s" would apply to almost nobody. Ship global REGISTRY number keys as the primary knob.
- No runtime kill switch. PT_SPAWN_RATE_PER_S is read once at module load (sandboxes.ts:627-628) and grep shows it is set NOWHERE in the repo (only those two lines), so prod runs the code default and disabling requires a deploy. Fixed by moving both knobs into the config REGISTRY (hot, 20s refresh via loadConfig/startConfigRefresh).
- "5/s burst 20 = today's behavior unchanged" is false and dangerous. Today's numbers are per IP; the same numbers per ORG are strictly tighter for any distributed tenant. The RC-1 comment at sandboxes.ts:864-869 documents exactly the fan-out customer this would break, and neither SDK retries 429 (packages/sdk-ts/src/errors.ts, packages/sdk-py/platinum/__init__.py). Defaults must be a multiple, and the bucket ships in shadow mode.
- NaN fail-open is real: isValid at config.ts:246 checks only `typeof v === 'object'` for json keys. Using typed `number` REGISTRY keys (validated with min/max at config.ts:245) sidesteps it entirely, and the resolver clamps anyway.
- Ordering is not cosmetic: rateAllow deducts a token on success (rateLimit.ts:49), so org-first vs ip-first changes which bucket is charged on a denial. Org-first is correct; the plan's stated reason was wrong.

Where I overrule a reviewer: reviewer 2's "check limits.tiers on prod and hand the human merged JSON" rollout step disappears, because we are not extending the json key as the primary mechanism. And "the fix is decorative because clone/fork are open" is a reason to also cover clone/fork (I do), not a reason to skip.

### Final plan
GOAL: add a per-ORG spawn rate bucket that cannot be rotated away, make BOTH spawn buckets hot-flippable without a deploy, and ship the org bucket in shadow (log-only) mode so day one cannot 429 a real tenant.

STEP 1 - config.ts: three new REGISTRY keys (hot-reloadable, typed, validated)
In apps/api/src/config.ts, in the `limits` block right after 'limits.org_max_apps' (line ~116), add:

  'limits.spawn_rate_per_s': { type: 'number', default: parseFloat(process.env.PT_SPAWN_RATE_PER_S ?? '5'), min: 0, max: 10_000, category: 'limits', description: 'Per-IP spawn token-bucket refill rate (req/s) on create/clone/fork. 0 disables ALL spawn rate limiting (master kill-switch).' },
  'limits.spawn_burst': { type: 'number', default: parseInt(process.env.PT_SPAWN_BURST ?? '20'), min: 1, max: 100_000, category: 'limits', description: 'Per-IP spawn token-bucket burst size.' },
  'limits.org_spawn_rate_per_s': { type: 'number', default: parseFloat(process.env.PT_SPAWN_ORG_RATE_PER_S ?? '25'), min: 0, max: 10_000, category: 'limits', description: 'Per-ORG spawn token-bucket refill rate (req/s). Cannot be defeated by rotating source IPs. 0 disables the org bucket only. Per-org override via limits.org_overrides[orgId].spawnRatePerS or its tier.' },
  'limits.org_spawn_burst': { type: 'number', default: parseInt(process.env.PT_SPAWN_ORG_BURST ?? '100'), min: 1, max: 100_000, category: 'limits', description: 'Per-ORG spawn token-bucket burst size. Sized for agent fan-out (one org, many worker IPs).' },
  'limits.org_spawn_enforce': { type: 'boolean', default: false, category: 'limits', description: 'ON = the per-org spawn bucket returns 429. OFF (default) = shadow mode: the bucket is evaluated and would-be rejections are audited, but the request proceeds. Ship OFF, read the audit leaderboard, then flip ON.' },

Add matching entries to the K map (config.ts ~line 221-229):
  SPAWN_RATE_PER_S: 'limits.spawn_rate_per_s',
  SPAWN_BURST: 'limits.spawn_burst',
  ORG_SPAWN_RATE_PER_S: 'limits.org_spawn_rate_per_s',
  ORG_SPAWN_BURST: 'limits.org_spawn_burst',
  ORG_SPAWN_ENFORCE: 'limits.org_spawn_enforce',

WHY number keys and not an extension of the 'limits.tiers' json: isValid (config.ts:246) validates json keys only as `v !== null && typeof v === 'object'`, so a typo'd or string-valued field inside tiers would flow through Number() as NaN, and rateAllow with NaN returns true forever (rateLimit.ts:45-51: Math.min(NaN, ...) = NaN, `NaN < 1` is false). Number keys go through the min/max branch at config.ts:245 and any bad DB row is rejected with a console.warn, falling back to the default.

STEP 2 - config.ts: orgSpawnLimit() resolver
Immediately after orgLimits() (ends config.ts:332), add:

  export function orgSpawnLimit(orgId: string): { ratePerS: number; burst: number } {
    const def = { ratePerS: cfgNumber(K.ORG_SPAWN_RATE_PER_S), burst: cfgNumber(K.ORG_SPAWN_BURST) };
    try {
      type OvEntry = { tier?: string; spawnRatePerS?: number; spawnBurst?: number };
      const map = cfgJson<Record<string, OvEntry>>(K.ORG_OVERRIDES) || {};
      const o = map?.[orgId];
      if (!o) return def;
      const tiers = cfgJson<Record<string, OvEntry>>(K.TIERS) || {};
      const base = (o.tier && tiers[o.tier]) ? tiers[o.tier] : {};
      const pick = (k: 'spawnRatePerS' | 'spawnBurst', d: number): number => {
        const explicit = Number(o[k]);   if (Number.isFinite(explicit) && explicit > 0) return explicit;
        const fromTier = Number(base[k]); if (Number.isFinite(fromTier) && fromTier > 0) return fromTier;
        return d;
      };
      return { ratePerS: pick('spawnRatePerS', def.ratePerS), burst: pick('spawnBurst', def.burst) };
    } catch { return def; }
  }

This mirrors orgLimits()'s precedence exactly (explicit > tier > global) and its non-finite/<=0 guard, so a malformed override can only fall back to the global default, never to NaN. Be explicit in the code comment that, like orgLimits, this consults the tier map ONLY for orgs that have a limits.org_overrides entry (config.ts:311-313); the global keys are the real knob.

STEP 3 - rateLimit.ts: test seam only
Add at the bottom of apps/api/src/rateLimit.ts:
  /** Test-only: drop all buckets. The Map is module-global, so tests in one file
   *  cross-contaminate without this. Never called in prod. */
  export function __resetBucketsForTest(): void { buckets.clear(); }
No other change to rateLimit.ts. rateAllow already takes an injectable `now` (line 38) which the tests use.

STEP 4 - sandboxes.ts: one shared spawn-gate helper, org bucket first
Delete the two module consts at sandboxes.ts:627-628 (SPAWN_RATE_PER_S / SPAWN_BURST) and their now-stale comment at 623-626, and replace with a helper placed next to execFlood (~line 634):

  // Spawn rate limiting. TWO buckets, both must pass:
  //   spawn-org:<orgId>  - cannot be defeated by rotating source IPs, and is the
  //                        only bucket that works for header-less internal creates
  //                        (compat dispatch, app rollouts) which all resolve to
  //                        clientIpFromHeaders() === 'unknown'.
  //   spawn:<ip>         - per-source-IP, the classic stolen-token script guard.
  // Rate/burst are live config keys (limits.spawn_* / limits.org_spawn_*), so an
  // operator can loosen or kill either without a deploy. limits.spawn_rate_per_s = 0
  // is the master kill-switch for both. The org bucket is SHADOW by default
  // (limits.org_spawn_enforce = false): evaluated + audited, never rejected.
  // Order matters: rateAllow() DEDUCTS on success, so checking the org bucket first
  // means an org-denied request does not also burn an IP token.
  export function spawnRateBlocked(c: Context, auth: AuthCtx, action: string): Response | null

Implementation inside the helper:
  1. const rate = cfgNumber(K.SPAWN_RATE_PER_S); if (rate <= 0 || auth.role === 'admin' || auth.role === 'host') return null;
     (role 'host' is added deliberately: host creds resolve to the admin org (auth.ts:145) and would otherwise poison a single shared org bucket. They are already blocked from /v1 by host confinement, so this is belt-and-braces, and it is written down so a future confinement relaxation does not silently throttle the data plane.)
  2. const burst = cfgNumber(K.SPAWN_BURST);
  3. const { rateAllow, clientIpFromHeaders } = await import('../rateLimit');
  4. ORG bucket: const org = auth.orgId; if (org) { const { ratePerS: orate, burst: oburst } = orgSpawnLimit(org); if (orate > 0 && !rateAllow(`spawn-org:${org}`, orate, oburst)) { ... } }
     On org-bucket rejection:
       - const enforce = cfgBool(K.ORG_SPAWN_ENFORCE);
       - sample the audit write so a throttle storm in one org cannot evict other orgs' buffered rows (audit.ts BUFFER_CAP 10_000 sheds oldest): `if (rateAllow('spawn-org-audit:' + org, 1/30, 2)) fireForget(...)` -> at most ~2 rows/min/org.
       - audit action: `${action}.rate_limited` with status enforce ? 'denied' : 'allowed', metadata { bucket: 'org', limit_per_s: orate, burst: oburst, shadow: !enforce }.
       - if (!enforce) fall through to the IP bucket (shadow); else return the 429 (below).
  5. IP bucket, unchanged semantics: const ip = clientIpFromHeaders(c.req.raw.headers); if (!rateAllow(`spawn:${ip}`, rate, burst)) -> unsampled fireForget audit `${action}.rate_limited`, status 'denied', metadata { bucket: 'ip', limit_per_s: rate, burst } -> return the 429.
  6. return null.

429 body, identical for both buckets so clients need one branch:
  c.json({ error: 'spawn rate limit exceeded', code: 'rate_limited', bucket, limit_per_s, burst }, 429, { 'Retry-After': '1' })
The `code` field and Retry-After are ADDITIVE to the existing body (which had neither) and are what packages/sdk-ts/src/errors.ts and packages/sdk-py/platinum/__init__.py already parse. Do not remove the existing error/limit_per_s/burst fields.

STEP 5 - call sites
  a) POST '/' (sandboxes.ts ~665): replace the whole `if (SPAWN_RATE_PER_S > 0 && auth.role !== 'admin') { ... }` block with:
       const rl = await spawnRateBlocked(c, auth, 'sandbox.create'); if (rl) return rl;
     Keep it exactly where it is: after the cfgBool(K.SANDBOX_CREATE) kill-switch and the 256 KiB content-length check, BEFORE CreateBody.parse and before any DB work. That placement is the whole point (it stops paying the advisory-lock + two count queries per rotated-IP request).
  b) POST '/:id/clone' (sandboxes.ts:2416): insert `const rl = await spawnRateBlocked(c, auth, 'sandbox.clone'); if (rl) return rl;` immediately after `const id = c.req.param('id');`, BEFORE the body parse and loadSbx. Clone INSERTs a brand-new billed sandbox (2445-2457) with no advisory lock and no orgLimits cap at all, so it is currently a cheaper spawn primitive than POST '/'.
  c) POST '/:id/fork' (sandboxes.ts:2476): same insertion right after `const id = c.req.param('id');`, action 'sandbox.fork'. Fork is even more expensive per request (enqueues a host snapshot and waits up to 180s).
  Clone/fork intentionally share the SAME `spawn:<ip>` and `spawn-org:<org>` keys as create: one spawn budget per identity, not three.

STEP 6 - do NOT touch
  - The per-org in-flight CAP at sandboxes.ts:861-884 stays byte-identical. The two mechanisms are orthogonal and compose: the bucket is a lock-free REQUEST-RATE throttle evaluated pre-parse/pre-DB; the cap is a transactionally-enforced CONCURRENCY ceiling on simultaneously provisioning/starting VMs, enforced under pg_advisory_xact_lock. A loose rate does not weaken the cap (bursts still serialize on the advisory lock and get capped at orgLimits().inflight); a tight rate does not make the cap redundant (rate bounds burst request cost, cap bounds steady-state live VM count). No redundancy, no contradiction.
  - No schema change, no drizzle-kit generate, no file in apps/api/migrations/. All three new keys are REGISTRY entries with code defaults; a deployment with no app_config row for them simply gets the defaults via effective() (config.ts:277). This is why we did NOT extend the 'limits.tiers' json default: a deployment that already PUT that object through the admin UI would never see new fields added to the code default, and would need a manual merged-JSON rollout step. Number keys have no such trap.

STEP 7 - defaults, and why
  Per-IP stays 5/s burst 20 (exactly today's code default, now hot-flippable).
  Per-org ships 25/s burst 100 = 5x the per-IP numbers, because the org bucket aggregates a whole tenant across all its worker machines while the IP bucket is per-source. 100 burst comfortably clears the documented RC-1 fan-out pattern (one org, tens of concurrent spawns from many workers) and sits well above the default inflight cap of 10, so in steady state the cap, not the bucket, is what a legitimate tenant feels.
  And it ships in SHADOW (limits.org_spawn_enforce = false) so even if those numbers are wrong, day one is a log line, not a customer 429.

STEP 8 - tests: apps/api/src/api/sandboxes.spawn-rate.test.ts
Test the bucket semantics directly against rateAllow with injected `now` plus __resetBucketsForTest(), and the resolver against orgSpawnLimit. Cases:
  (1) rotating-IP defeat, the actual finding: same orgId, a fresh IP per request; the per-IP buckets each stay under threshold but `spawn-org:<org>` exhausts its burst and denies. This test fails against the current code path by construction (there is no org key today).
  (2) header-less internal create: clientIpFromHeaders(new Headers({'content-type':'application/json'})) === 'unknown', proving compat/rollout traffic all lands in one IP bucket, and that two different orgIds get two distinct org buckets. This is the cross-tenant case the audit missed.
  (3) cross-org isolation: one IP fanning across many orgIds is not cross-throttled by the org bucket (use a unique IP per test to avoid the shared `spawn:<ip>` key polluting case 1).
  (4) admin and host roles bypass both buckets.
  (5) limits.spawn_rate_per_s = 0 disables everything including the org bucket (one master switch, no second undocumented one); limits.org_spawn_rate_per_s = 0 disables only the org bucket.
  (6) LEGITIMATE-BURST REGRESSION GUARD, the test that actually protects prod: with the shipped defaults, 40 concurrent creates from one org all pass. If someone later lowers the default to 5/20 this test goes red.
  (7) orgSpawnLimit precedence: no override entry -> global default; {tier:'pro'} with spawnRatePerS in the tier -> tier value; explicit number on the entry -> wins over tier; a string/negative/NaN value in either -> falls back to the default, never NaN.
  Every case must use a unique org id and IP AND call __resetBucketsForTest() in beforeEach; the buckets Map is module-global.
Defensively set PT_SPAWN_RATE_PER_S=0 (or the config key) in the existing create-looping harnesses apps/api/src/api/sandboxes.naming.test.ts:43-53 and sandboxes.clone-collision.test.ts:60-70 so a future loop there does not start tripping the org bucket.

STEP 9 - rollout
Deploy with limits.org_spawn_enforce = false. Watch the admin audit leaderboard for `*.rate_limited` rows with metadata.shadow = true for about a week. If no legitimate tenant shows up, flip limits.org_spawn_enforce = true via /internal/admin/config (no deploy, picked up within the 20s config refresh). If a tenant does show up, raise limits.org_spawn_rate_per_s / limits.org_spawn_burst, or give that org a limits.org_overrides entry, before flipping.

### Test plan
All local, macOS control plane only. No Linux, no /dev/kvm, no host agent: this is request-admission logic that runs before anything reaches the scheduler.

1. Per-file only (full-suite bun test is broken by mock.module leakage):
   cd apps/api && bun test src/api/sandboxes.spawn-rate.test.ts
   bun test src/rateLimit.test.ts
   bun test src/api/sandboxes.naming.test.ts
   bun test src/api/sandboxes.clone-collision.test.ts
   bun test src/config.test.ts   (if present; otherwise the resolver cases live in the new file)
2. Typecheck: cd apps/api && bunx tsc --noEmit (or the repo's existing check script).
3. Manual smoke against a local CP (PORT=3002 bun src/server.ts from apps/api, after bun run db:migrate):
   - Fixed bearer token, rotate X-Real-IP / cf-connecting-ip per request, fire ~150 POST /v1/sandboxes. Before this change every request clears the gate; after it, with limits.org_spawn_enforce temporarily set to true, the org bucket starts returning 429 {"code":"rate_limited","bucket":"org"} with Retry-After once burst 100 is spent.
   - With enforce back to false (the shipped default), the same script gets 201/402 as before and the shadow rows appear in the audit log with metadata.shadow = true. This is the ship-state assertion.
   - Flip limits.spawn_rate_per_s to 0 through /internal/admin/config and confirm within ~20s that both buckets stop rejecting, with no restart. That proves the runtime kill switch, which is the single biggest 3am-risk reducer here.
4. git diff --stat to confirm sandboxes.ts:861-884 (the advisory-lock in-flight cap) is untouched. This is a sanity check, not a test.

### Live verification (human hand-off)
For the human to run on the live dev box or prod, none of which the fix's correctness depends on:
1. Confirm no pre-existing rows shadow the new keys (there should be none, they are brand new):
   psql "$DATABASE_URL" -c "select key, value from app_config where key like 'limits.spawn%' or key like 'limits.org_spawn%';"
   Expect zero rows -> code defaults apply. No JSON merge step is needed anywhere, which is the payoff for using number keys instead of extending limits.tiers.
2. After deploy, watch shadow hits for a week:
   select org_id, count(*) from audit_logs where action like '%.rate_limited' and metadata->>'shadow' = 'true' and created_at > now() - interval '7 days' group by 1 order by 2 desc;
   Any org appearing here would have been 429'd. Raise its limit or the global default BEFORE flipping enforce.
3. Flip enforcement when the leaderboard is clean: PUT limits.org_spawn_enforce = true via /internal/admin/config. Rollback is the same PUT set back to false, no deploy, effective within one 20s config refresh.
4. Optional, separate from this fix: decide whether cf-connecting-ip should still be trusted. Caddy (infra/caddy/Caddyfile) proxies to 127.0.0.1, so x-pt-peer-ip is loopback and clientIpFromHeaders falls through to cf-connecting-ip first. Caddy sets X-Real-IP but does not strip cf-connecting-ip, so a client can mint a fresh per-request IP bucket with one header. That makes the IP bucket largely decorative and is why the org bucket is the one that matters. Fix belongs in the proxy config, not here.

### Surviving objections (7)
- The IP bucket is likely already spoofable and this fix does not close that. infra/caddy proxies to 127.0.0.1 so x-pt-peer-ip is loopback, and clientIpFromHeaders falls back to cf-connecting-ip ?? x-real-ip ?? x-forwarded-for[0]. Caddy overwrites X-Real-IP but does not strip cf-connecting-ip, so a single-IP attacker can mint a fresh bucket per request with one spoofed header, no IP rotation required. Closing that means stripping cf-connecting-ip at the proxy (or dropping it from the fallback chain when not actually behind Cloudflare). Separate change, separate PR.
- Shadow mode means ZERO enforcement until a human flips limits.org_spawn_enforce. That is deliberate (SDKs never retry 429, and we have no real burst data), but it means merging this PR does not by itself close the finding. If nobody flips the flag, nothing is protected.
- POST /:id/start (sandboxes.ts:1967) and POST /:id/resume (sandboxes.ts:2643) bring stopped VMs back to life and remain in NO spawn bucket after this change. 'stopped' is deliberately excluded from the sandboxes cap count (sandboxes.ts:872-875), so a large stopped fleet can still be mass-resumed unthrottled. Left out on purpose: resume is a normal high-frequency user action and throttling it needs its own numbers. Deserves its own finding.
- Clone and fork still have NO per-org concurrency cap and NO advisory lock. This PR gives them a rate bucket only; clone still goes creditGateBlocked -> reserveCapacity -> db.insert(sandboxes) at sandboxes.ts:2444-2457 with no orgLimits().sandboxes / .inflight check. reserveCapacity bounds the host, not the tenant. Adding the cap to clone/fork is a real follow-up.
- Adding the IP bucket to clone/fork is a behavior change: those endpoints are unlimited today. At 5/s burst 20 shared with create it should be invisible (a fork alone waits up to 180s on a host snapshot), but it is new 429 surface and it is enforced immediately, not shadowed, because it rides the existing IP bucket.
- Multi-CP HA caveat is unchanged and now applies to the org bucket too: buckets is a per-process in-memory Map (rateLimit.ts:19), so with N control planes the effective org rate is N x configured. Pre-existing, documented in rateLimit.ts, not introduced here.
- Audit sampling on org-bucket rejections (about 2 rows/min/org) is a deliberate trade: during a genuine storm you get a rate-limited sample, not a full record. Without it, one throttled org's 429 flood evicts other orgs' un-flushed rows from the shared audit buffer (audit.ts BUFFER_CAP 10_000, shed-oldest), which is worse. If per-request forensics on this path ever matter, the right answer is a counter/metric, not an unsampled audit write.

### Files
`apps/api/src/config.ts`, `apps/api/src/api/sandboxes.ts`, `apps/api/src/rateLimit.ts`, `apps/api/src/api/sandboxes.spawn-rate.test.ts`, `apps/api/src/api/sandboxes.naming.test.ts`, `apps/api/src/api/sandboxes.clone-collision.test.ts`

### Commit
```
fix(api): add a per-org spawn rate bucket and make both spawn limits hot-flippable

The spawn token bucket was keyed on client IP only, so a caller holding one
valid token could rotate source IPs and never hit it. Worse, every header-less
internal create (vendor-compat dispatch, app rollouts) resolves to an
"unknown" IP, so all of them shared a single global bucket across tenants.

- add a spawn-org:<orgId> bucket, checked before the IP bucket (rateAllow
  deducts on success, so org-first avoids charging IP tokens for org denials)
- move rate/burst for both buckets into config REGISTRY number keys
  (limits.spawn_* / limits.org_spawn_*) so they are tunable and killable at
  runtime; the env vars were read once at module load and set nowhere
- ship the org bucket in shadow mode (limits.org_spawn_enforce, default off):
  evaluated and audited, never rejected, until real burst data says otherwise
- apply the same gate to clone and fork, which create billed sandboxes and
  previously passed through no rate limit at all
- add code:'rate_limited' and Retry-After to the 429, which both SDKs parse
- org rate defaults to 5x the per-IP rate: the org bucket aggregates a whole
  tenant across many worker IPs, so reusing the per-IP numbers would have been
  a hard tightening for fan-out workloads

The per-org in-flight cap is untouched and orthogonal: the bucket throttles
request rate before any DB work, the cap bounds concurrent live VMs inside the
transaction. No schema change.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
```

---

## 11. SEC-N3 — MEDIUM (latent-security / correctness)
**Decision:** FIX · **Effort:** M · **Migration:** YES

### Severity call
MEDIUM (latent-security / correctness). Not MAJOR on an established deployment; MAJOR only on a fresh DB where signup precedes the first ADMIN_TOKEN/host-bootstrap call. The companion gap (no orgRole gate on GET/DELETE /v1/auth/api-keys) is what makes this severe and must be filed separately.

### Why (what the decider verified)
REAL BUG, still open, verified in the worktree at 8f01acd. apps/api/src/auth.ts:47-50 is literally `db.select({id}).from(bauthOrganization).where(eq(bauthOrganization.name,'admin')).limit(1)` with no ORDER BY and no metadata predicate, while the comment at auth.ts:41-44 claims metadata.system='admin' is preferred with a created_at fallback. Nothing anywhere writes metadata.system (grep over apps/api/src returns only that comment). bauth_organization.name has no unique constraint (0000_baseline.sql:303-311 uniques slug only), and POST /v1/auth/orgs (api/auth.ts:242) takes `z.string().min(2).max(80)` verbatim.

Severity, honestly: winning the lookup grants NO role. getAdminOrgId only fills AuthCtx.orgId; role is set independently ('host' at auth.ts:145, 'admin' at auth.ts:148). Not a privilege escalation. What it does grant, if won: host-key revocation DoS (hosts.ts:431 mints the host-agent pt_live_ key with orgId=getAdminOrgId(); api/auth.ts:609-617 lists and 687-693 revokes scoped by auth.orgId ALONE with no orgRole gate, so any member of the winning org can 401 the whole data plane), capture of ADMIN_TOKEN-created resources, and operator-activity disclosure via auth.admin_token_used rows (auth.ts:260-272) readable by any owner/admin of that org (audit.ts:36,62).

Reviewer 1 is right that the plan oversold exploitability. On an established DB the lookup is an unordered seq scan cached per process boot (auth.ts:44-45,60-61), so the winner is heap order, re-rolled only on CP restart and shuffled by unrelated writes (admin.ts:551/584 UPDATE bauth_organization.metadata). Nondeterministic, not attacker-timed. The genuinely deterministic path is a fresh deployment where a signup lands before the first ADMIN_TOKEN/host-register call. That window is narrower than the plan claimed but real for self-hosted installs.

Also confirmed and worth fixing on its own: the create-on-demand at auth.ts:52-59 is unserialized, so two CP processes booting against a fresh DB can each insert an 'admin' org and permanently disagree (SO_REUSEPORT blue-green makes two CPs normal here).

Where I overrode the reviewers:
- Reviewer 2's "BLOCKER: metadata is user-writable so the fix creates a cleaner attack surface" is WRONG in this codebase. better-auth's drizzle adapter JSON.stringify's org metadata (better-auth/dist/plugins/organization/adapter.mjs:28 on create, :237 on update) and drizzle's jsonb column stringifies again (drizzle-orm/pg-core/columns/jsonb.js:21-23), so metadata arriving through /api/auth/organization/* is stored as a double-encoded JSON scalar and `metadata->>'system'` reads NULL on it. That is also why the existing internal/gpuEnabled flags only work when written by raw SQL (admin.ts:551,584). I still reject metadata.system in the hooks, because relying on an undocumented double-encode is brittle, and the partial unique index is the second, independent backstop.
- Reviewer 2's hook-signature BLOCKER is CORRECT and I verified it: crud-org.mjs:64-67 calls beforeCreateOrganization({organization: orgData, user}) and :216-221 calls beforeUpdateOrganization({organization: ctx.body.data, user, member}). The plan's `({ data })` destructure yields undefined and fails OPEN.
- Reviewer 2's "never return {data} from the create hook" is CORRECT: crud-org.mjs:66-71 merges `{...ctx.body, ...response.data}`, re-adding the userId and keepCurrentActiveOrganization that line 64 had just destructured out, straight into adapter.createOrganization. Throw APIError instead.
- BOTH reviewers are right that Part A step 3's automatic self-heal UPDATE contradicts Part C's own mandatory human pre-flight, and would tag a squatter unattended on exactly the deployment the plan says must never be tagged blind. Removed entirely. The ordered name fallback is already deterministic and needs no write, which also keeps the auth path read-only.
- Both reviewers are right that the reserved-name list is scope creep. Narrowed to {'admin','system'}, and split into a second PR.
- Reviewer 1's suggested app_config home: I checked it (db/schema.ts:734, config.ts REGISTRY). It is a bounds-checked registry cache with a refresh loop and super-admin write API. Wrong shape for an identity pointer, and it does not remove any trust boundary a super-admin does not already have. Rejected; PT_ADMIN_ORG_ID env is the escape hatch instead.

### Final plan
Ship as TWO PRs. PR1 is the entire security fix. PR2 is cosmetic hardening. Do not mix them.

=====================================================================
PR1 — deterministic admin-org resolution
=====================================================================

STEP 1 (must land and be applied BEFORE the code) — new hand-written migration
File: apps/api/migrations/2026-07-23-admin-org-system-tag.sql
(that dir is NOT run by `bun run db:migrate`; applied manually with psql -f. Date-prefixed naming matches the existing files, e.g. 2026-06-13-template-last-used.sql. Do NOT put this in apps/api/drizzle/migrations — no schema change is needed, bauth_organization.metadata jsonb already exists at auth/schema.ts:118 and 0000_baseline.sql:307.)

Header comment must carry the MANDATORY pre-flight verbatim:

  -- PRE-FLIGHT. Run this and read it before executing anything below.
  --   SELECT o.id, o.name, o.slug, o.created_at, o.metadata,
  --          (SELECT count(*) FROM api_keys k WHERE k.org_id = o.id AND k.name LIKE 'host:%') AS host_keys,
  --          (SELECT count(*) FROM bauth_member m WHERE m.organization_id = o.id) AS members
  --     FROM bauth_organization o WHERE lower(o.name) = 'admin' ORDER BY o.created_at;
  -- If MORE THAN ONE row comes back, or the oldest row has members > 0, or the
  -- oldest row has host_keys = 0 while another row has host_keys > 0: DO NOT run
  -- statement 1. Tag the correct id by hand, or set PT_ADMIN_ORG_ID and skip the
  -- heuristic entirely. The row that owns the host:* api_keys is the real admin org.
  -- Run with psql -f (autocommit). Do NOT wrap in a transaction: statement 2
  -- is CONCURRENTLY. Statement 2 must run on a DIRECT connection, not the
  -- PgBouncer transaction pooler (see apps/api/src/db/client.ts:33-47).

Statement 1 (idempotent, no-op once anything is tagged):
  UPDATE bauth_organization
     SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"system":"admin"}'::jsonb
   WHERE id = (SELECT id FROM bauth_organization
                WHERE name = 'admin' ORDER BY created_at ASC, id ASC LIMIT 1)
     AND NOT EXISTS (SELECT 1 FROM bauth_organization WHERE metadata->>'system' = 'admin');

Statement 2:
  CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS bauth_organization_system_admin_uniq
      ON bauth_organization ((metadata->>'system'))
   WHERE metadata->>'system' = 'admin';

Statement 3 (verification, must be in the file as a comment):
  -- SELECT count(*) FROM bauth_organization WHERE metadata->>'system'='admin';  -- expect exactly 1
  -- SELECT indisvalid FROM pg_index WHERE indexrelid = 'bauth_organization_system_admin_uniq'::regclass;  -- expect t
  -- `CREATE INDEX CONCURRENTLY IF NOT EXISTS` after a FAILED attempt is a NO-OP:
  -- it sees the INVALID index and returns success. If indisvalid = f:
  --   DROP INDEX bauth_organization_system_admin_uniq;  then fix the duplicate tag and retry.

Expand-only and rollback-safe: the pre-PR1 code reads only `name`, which this migration never touches.

STEP 2 — rewrite getAdminOrgId (apps/api/src/auth.ts:41-62)
Replace the comment block at 41-44 AND the function body. The function must be READ-ONLY except on the create path (no self-heal UPDATE — dropped deliberately; see openObjections).

Precedence, in order:
  0. `if (cachedAdminOrgId) return cachedAdminOrgId;` (keep the memo; never cache on error).
  1. PT_ADMIN_ORG_ID. If set: `select id from bauth_organization where id = <env>`. If found, cache and return. If NOT found, `throw new Error("PT_ADMIN_ORG_ID=<id> is set but no bauth_organization row has that id — fix the env var in the CP unit or unset it")`. Loud and named, on purpose.
  2. Tagged row:
       SELECT id FROM bauth_organization
        WHERE metadata->>'system' = 'admin'
        ORDER BY created_at ASC, id ASC LIMIT 1
     Write it as a drizzle `sql` fragment (`sql\`${bauthOrganization.metadata}->>'system' = 'admin'\``) or db.execute of raw SQL. The `id ASC` tiebreak is load-bearing: created_at defaults to now() and can collide.
  3. Legacy fallback, READ ONLY:
       SELECT id FROM bauth_organization WHERE name = 'admin' ORDER BY created_at ASC, id ASC LIMIT 1
     If found: cache, return, and `console.warn('[auth] admin org resolved by legacy name lookup — apply apps/api/migrations/2026-07-23-admin-org-system-tag.sql to make this deterministic')` once. Do NOT write the tag here.
  4. Create-on-demand, SERIALIZED:
       await db.transaction(async (tx) => {
         await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('pt:admin_org'))`);
         re-run 2 then 3 inside tx; if either hits, return that id;
         otherwise insert { id: `org_${ulid()}`, name: 'admin', slug: `admin-${ulid().slice(-6).toLowerCase()}`, metadata: { system: 'admin' } }
       })
     Must be pg_advisory_XACT_lock, not the session variant (leaderLease's comment at db/schema.ts:746 records why session locks are wrong behind the pooler).
     NOTE on the insert: drizzle's jsonb column JSON.stringify's the value once (drizzle-orm/pg-core/columns/jsonb.js:21-23), producing a real jsonb OBJECT here. That is correct and matches admin.ts:551. This is NOT the double-encode path.

New comment above the function must state: the tag is authoritative, `name` is a user-writable non-unique column and is only a legacy fallback, PT_ADMIN_ORG_ID overrides everything, and the answer is cached for the life of the process.

STEP 3 — reject metadata.system through better-auth's org routes
File: apps/api/src/auth/index.ts, inside `organization({...})` at lines 485-493 (replace the dead `organizationCreation` comment block at 486-491; that comment is accurate, 1.6.11 has no such key).

Add, importing `APIError` from 'better-auth/api':

  organizationHooks: {
    beforeCreateOrganization: async ({ organization }) => {
      assertNoSystemTag(organization?.metadata);
    },
    beforeUpdateOrganization: async ({ organization }) => {
      assertNoSystemTag(organization?.metadata);
    },
  },

THE PARAMETER IS `organization` ON BOTH HOOKS. Verified: better-auth/dist/plugins/organization/routes/crud-org.mjs:64-67 calls beforeCreateOrganization({organization: orgData, user}); :216-221 calls beforeUpdateOrganization({organization: ctx.body.data, user, member}). A `({ data })` destructure is `undefined` and fails OPEN.

NEVER return `{ data }` from these hooks. crud-org.mjs:66-71 merges `{...ctx.body, ...response.data}`, which re-adds `userId` and `keepCurrentActiveOrganization` that line 64 destructured out, straight into adapter.createOrganization. Throw instead.

assertNoSystemTag (put it next to the plugin config or in the new shared module):
  function assertNoSystemTag(md: unknown) {
    let o: any = md;
    if (typeof o === 'string') { try { o = JSON.parse(o); } catch { return; } }
    if (o && typeof o === 'object' && 'system' in o) {
      throw new APIError('BAD_REQUEST', { message: 'organization metadata key "system" is reserved' });
    }
  }
The string branch matters: better-auth 1.6.11 types metadata as record|string (organization/schema.d.mts:241).

Why this is belt-and-braces, not the load-bearing control (put this in the PR body): better-auth's drizzle adapter JSON.stringify's metadata before handing it to drizzle (adapter.mjs:28 create, :237 update), and drizzle's jsonb column stringifies again, so metadata supplied through /api/auth/organization/* is persisted as a double-encoded JSON scalar on which `metadata->>'system'` reads NULL. Either the encoding holds and the tag is unforgeable through that route, or the encoding changes and the partial unique index refuses the second tag. Both have to fail for a squat to land.

STEP 4 — delete the lying comment
apps/api/src/auth.ts:41-44 is replaced by STEP 2's comment. Nothing else references the name 'admin' as load-bearing (grep-verified across apps/api/src).

STEP 5 — ops docs, same PR
PT_ADMIN_ORG_ID currently has no home (zero hits for an admin org in docs/, OPS.md, DEPLOY.md, infra/). Add:
  - one line in OPS.md under CP configuration: what it is, when to set it, that a bad value crashes admin auth loudly;
  - the commented-out var in the CP systemd env template under infra/;
  - an explicit warning: do NOT export PT_ADMIN_ORG_ID in a shell that runs `bun test`, it changes resolver precedence in every per-file test run.

=====================================================================
PR2 — reserved org names (defence in depth, separate PR)
=====================================================================
Only after PR1 is deployed. New file apps/api/src/auth/reservedOrgNames.ts:

  export const RESERVED_ORG_NAMES = new Set(['admin', 'system']);   // exactly these two
  export function normalizeOrgName(s: string): string {
    return s.normalize('NFKC').replace(/[​-‏⁠﻿]/g, '').trim().replace(/\s+/g, ' ').toLowerCase();
  }
  export function isReservedOrgName(s: string): boolean {
    return RESERVED_ORG_NAMES.has(normalizeOrgName(s));
  }

Do NOT strip non-alphanumerics (that is what made 'Platinum Inc' vs 'P-L-A-T-I-N-U-M' incoherent). Do NOT add platinum/support/root/internal: they are real customer names and buy nothing once the tag is authoritative.

Wire in at:
  - apps/api/src/api/auth.ts:242 POST /orgs — after the zod parse: `if (isReservedOrgName(body.name)) return c.json({ error: 'that organization name is reserved', code: 'reserved_org_name' }, 400)`.
  - apps/api/src/auth/index.ts organizationHooks (extend PR1's hooks): in beforeCreateOrganization check `organization.name`; in beforeUpdateOrganization check `organization.name` ONLY IF PRESENT in the payload (better-auth passes ctx.body.data, a partial), so an unrelated logo/slug save on a grandfathered org named 'admin' still succeeds. Throw APIError('BAD_REQUEST').
  - apps/api/src/api/admin.ts:1147 invite-create — same 400, message points the operator at PT_ADMIN_ORG_ID. Admin-only, hygiene not a boundary.
  - NOT apps/api/src/auth/index.ts:198 (signup personal org). Verified: the name is `${user.name}'s Workspace`, which cannot normalize to 'admin', and 400ing a signup over a name is a worse failure than the thing prevented.

Grandfathering: rename nothing. Once resolution keys off the tag, an org named 'admin' is inert.

=====================================================================
FILE SEPARATELY (do not fold in)
=====================================================================
GET /v1/auth/api-keys (api/auth.ts:609-617) and DELETE /v1/auth/api-keys/:id (api/auth.ts:687-693) are scoped by `auth.orgId` alone with no orgRole gate, so a plain `member` can enumerate and revoke every key in their org including host:* keys. That is the mechanism that turns SEC-N3 into a data-plane DoS and it is strictly more severe than SEC-N3 itself.

### Test plan
The worktree /Users/allenabraham999/platinum-fixes has NO node_modules (verified: apps/api/node_modules does not exist there; only the main /Users/allenabraham999/platinum checkout has it). Run `bun install` in apps/api of the worktree first. Run tests PER FILE, never the full suite (mock.module leakage).

Behaviour first, source-regex guards last. The reviewers were right that the original plan proved text rather than behaviour.

1. Real-Postgres resolver test (the one that actually catches a dropped ORDER BY; the CP runs on macOS so this is local). apps/api/src/auth.adminorg.test.ts against a scratch DB:
   a. two rows named 'admin', inserted newest-first, neither tagged -> getAdminOrgId returns the OLDER id, and returns the same id on a second call in a fresh process.
   b. add a tagged row that is NEWER than an untagged 'admin' row -> the TAGGED row wins.
   c. two tagged rows (insert the second with the index dropped) -> the older created_at wins.
   d. PT_ADMIN_ORG_ID set to a third org -> that id wins over both. Set to a nonexistent id -> throws, and the message contains 'PT_ADMIN_ORG_ID'.
   e. empty table -> creates a row whose metadata is a jsonb OBJECT: assert `SELECT metadata->>'system' FROM bauth_organization` = 'admin' (not a JSON scalar).
   f. with the partial unique index applied, a second raw-SQL tag INSERT/UPDATE fails with a unique violation.
   Reset the module-level cachedAdminOrgId between cases (export a test-only reset, or re-import with a fresh module registry).

2. better-auth hook tests (these catch the wrong destructure, which is the highest-risk line in the PR). Drive the mounted handler at server.ts:810:
   - POST /api/auth/organization/create with metadata:{system:'admin'} -> 400.
   - Same with metadata passed as the STRING '{"system":"admin"}' -> 400.
   - POST /api/auth/organization/update with data.metadata.system -> 400. THIS IS THE TEST THAT PROVES THE PARAM NAME; if the hook destructures wrong it silently passes through and this test fails.
   - PR2 only: create with name 'Admin' -> 400; update renaming an owned org to ' admin ' -> 400; update sending only {logo} on an org already named 'admin' -> 200 (grandfathering).

3. Mock-shape repair: apps/api/src/auth.hostrole.test.ts:27-38 exposes only select/update/insert/execute on its db mock, no `transaction`. Adding the advisory-lock txn means any test touching the ADMIN_TOKEN/htok path dies on `db.transaction is not a function`. Extend that mock in the same PR.

4. `cd apps/api && bunx tsc --noEmit` — catches the APIError import and the organizationHooks shape against the installed better-auth 1.6.11 types.

5. Source guard (small, in the style of src/api/templates.global-scope-guard.test.ts:11-45): assert src/auth.ts no longer contains `eq(bauthOrganization.name, 'admin')` as the primary select and does contain both a metadata predicate and an ORDER BY. Drop the proposed "every insert site imports isReservedOrgName" guard: it is vacuous (auth/index.ts imports the helper for the hooks while being deliberately exempt from the check) and it contradicts PR2's own exemption.

6. `cd hosts/host-agent && go build ./...` is untouched by this change; no data-plane verification is possible or needed on macOS.

### Live verification (human hand-off)
Human, on the live CP host. None of this is required for the fix to be correct.

1. PRE-FLIGHT, before applying anything. Run the diagnostic SELECT from the migration header (bauth_organization where lower(name)='admin', with host:* api_keys count and member count). Paste the output. Proceed only if exactly one row comes back AND it owns the host:* keys AND it has zero members. Otherwise stop and set PT_ADMIN_ORG_ID to the id that owns the host keys, skipping statements 1 and 2 entirely.
2. Record the baseline: `SELECT org_id, count(*) FROM api_keys WHERE name LIKE 'host:%' GROUP BY 1;`
3. Apply apps/api/migrations/2026-07-23-admin-org-system-tag.sql with `psql -f` on a DIRECT connection (NOT the PgBouncer transaction pooler). Then verify: `SELECT count(*) FROM bauth_organization WHERE metadata->>'system'='admin'` = 1, and `SELECT indisvalid FROM pg_index WHERE indexrelid='bauth_organization_system_admin_uniq'::regclass` = t. If indisvalid is f, DROP INDEX and retry; IF NOT EXISTS will silently no-op over an INVALID index.
4. Deploy PR1 and restart the CP. Prod runs two CPs under SO_REUSEPORT and cachedAdminOrgId is per process (auth.ts:44), so during the overlap the old process still serves the old answer. Do not register a host until both are on the new build.
5. Confirm the data plane is untouched: `sudo systemctl status platinum-host-agent` on the Scaleway box, and no new 401s in the CP log. The steady-state host-agent poll authenticates via its pt_live_ key at auth.ts:150+ and never calls getAdminOrgId, so this change cannot break a running host. Only htok bootstrap (auth.ts:145), bare ADMIN_TOKEN (auth.ts:148) and the already-.catch()'d audit write (auth.ts:260) go through the resolver.
6. Re-run step 2's group-by. It must be unchanged. If the resolver picked a DIFFERENT org than before, previously-minted host:* keys are still in the old org and the revocation exposure remains for exactly those keys: decide explicitly whether to `UPDATE api_keys SET org_id = '<admin_org>' WHERE name LIKE 'host:%'` (plus the same for sandboxes/templates/volumes created under ADMIN_TOKEN), or to leave them and rotate.
7. Recommended: set PT_ADMIN_ORG_ID=<that id> in the CP systemd unit so the heuristic is never consulted again.

MISTAG ROLLBACK (the partial unique index blocks the naive fix): one transaction —
  BEGIN;
  UPDATE bauth_organization SET metadata = metadata - 'system' WHERE metadata->>'system'='admin';
  UPDATE bauth_organization SET metadata = COALESCE(metadata,'{}'::jsonb) || '{"system":"admin"}'::jsonb WHERE id = '<correct_id>';
  COMMIT;
then restart BOTH CP processes to drop cachedAdminOrgId.

### Surviving objections (7)
- The self-heal UPDATE was REMOVED from the resolver on both reviewers' objection. Consequence the human must accept: on a deployment where the hand migration is never applied (self-hosted installs run psql by hand), the admin org is resolved by the ordered legacy name fallback forever. That is deterministic and picks the oldest row, which is correct, but it is not squat-proof: an org created before the legit admin org still wins. PT_ADMIN_ORG_ID is the only hard guarantee for those deployments, hence the OPS.md line.
- The migration's statement 1 picks 'oldest row named admin'. If a squatter row is older than the legit one, it permanently tags the wrong org and converts an intermittent bug into a stable one, and the unique index then freezes it. Mitigated ONLY by the human running the pre-flight SELECT. Never automate this in a deploy script.
- This does NOT fix the missing orgRole gate on GET/DELETE /v1/auth/api-keys (api/auth.ts:609-617, 687-693). That gap is what makes SEC-N3 severe and is arguably the higher-priority finding. It must be filed separately or the exposure stays open regardless of which org wins.
- Org deletion is live: disableOrganizationDeletion is not set in the plugin config (auth/index.ts:485-493), so /organization/delete works. If the tagged admin org ever gains an owner and is deleted, cachedAdminOrgId holds a dangling id for the life of the process and every subsequent admin-token insert hits an FK violation. This hazard exists TODAY, unchanged by the fix, and is out of scope. Worth a follow-up that refuses delete on the tagged org.
- No remediation is offered for rows already misfiled into a wrong org on a deployment where a squatter has already won (sandboxes, templates, volumes, api_keys, audit_events, billing_events carrying the wrong org_id). Hand-off step 6 surfaces the divergence and forces a decision, but the plan takes no position on moving them.
- The metadata guard is defence in depth, not a chokepoint. Three direct inserts bypass better-auth's hooks entirely and always will: auth/index.ts:199 (signup personal org), api/auth.ts:245 (POST /v1/auth/orgs), api/admin.ts:1147 (invite-create). None set metadata today, which is why the guard holds. If any future code path starts threading caller metadata into those inserts, the fix reopens.
- The safety of the metadata tag partly rests on undocumented library behaviour: better-auth's drizzle adapter stringifies org metadata (adapter.mjs:28, 237) and drizzle's jsonb stringifies again, so user-supplied metadata cannot produce a readable metadata->>'system'. A better-auth upgrade could change that. The partial unique index is the independent backstop and is the reason the migration must land before the resolver ships.

### Files
`apps/api/migrations/2026-07-23-admin-org-system-tag.sql (new, PR1)`, `apps/api/src/auth.ts (PR1: getAdminOrgId rewrite + comment at 41-62)`, `apps/api/src/auth/index.ts (PR1: organizationHooks at 485-493; PR2: name checks)`, `apps/api/src/auth.adminorg.test.ts (new, PR1)`, `apps/api/src/auth.hostrole.test.ts (PR1: extend the db mock with transaction/execute)`, `OPS.md (PR1: PT_ADMIN_ORG_ID)`, `infra/ CP systemd env template (PR1: commented PT_ADMIN_ORG_ID)`, `apps/api/src/auth/reservedOrgNames.ts (new, PR2)`, `apps/api/src/auth/reservedOrgNames.test.ts (new, PR2)`, `apps/api/src/api/auth.ts (PR2: POST /orgs at line 242)`, `apps/api/src/api/admin.ts (PR2: invite-create at line 1147)`

### Commit
```
fix(auth): resolve the admin org by an immutable system tag instead of an unordered name lookup

getAdminOrgId picked the first bauth_organization row named 'admin' with no
ORDER BY and no metadata predicate, while the comment above it claimed a
metadata.system tag was preferred. bauth_organization.name is user-writable
and not unique, so the row that wins was heap order, cached per process boot,
and on a fresh database a user-created org could take it. That org receives
the host-agent's api key, ADMIN_TOKEN-created resources, and the admin-token
audit trail.

- resolve in order: PT_ADMIN_ORG_ID, metadata.system='admin' ordered by
  created_at, then the legacy name lookup ordered by created_at as a read-only
  fallback with a warning
- serialize create-on-demand behind pg_advisory_xact_lock so two control
  planes booting on an empty database cannot each create an admin org
- reject a caller-supplied metadata.system through the organization create and
  update hooks
- add an idempotent migration that tags the legacy admin org and adds a partial
  unique index so a second tag is impossible; it carries a mandatory pre-flight
  query and must be applied before this code

Nothing is renamed; organizations already named 'admin' become inert.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
```

---

## 12. DATA-C3 — P3 hardening (the lint is a fair P2 chore)
**Decision:** FIX · **Effort:** M · **Migration:** no

### Severity call
P3 hardening (the lint is a fair P2 chore). NOT a live defect, and the audit's CRITICAL framing is wrong on three counts I verified: (a) "ZERO use of CONCURRENTLY anywhere" is false — apps/api/migrations/2026-06-01-billing-events-sandbox-index.sql:13 and 2026-05-30-sbx-template-id-index.sql:15; (b) 0010 is ten migrations behind the 0020 tip and infra/deploy-bundle.sh:154 applies pending migrations every deploy, so that index built long ago everywhere; (c) a plain CREATE INDEX takes SHARE (blocks writers, allows readers), not ACCESS EXCLUSIVE — the original audit got this right and the draft plan regressed it. What survives is a real but bounded gap: no lock_timeout on the migrate connection (migrate.ts:33-46) and no enforcement of the existing CONCURRENTLY convention.

### Why (what the decider verified)
PARTIAL bug, downgraded to P3 hardening. I verified every contested claim in the source rather than splitting the difference.

The audit is wrong on its headline facts. CONCURRENTLY IS used in this repo (apps/api/migrations/2026-06-01-billing-events-sandbox-index.sql:13, 2026-05-30-sbx-template-id-index.sql:15), and the former's comment at :11 already states the exact rationale, so the convention and its reasoning are written down; only enforcement is missing. 0010 is ten migrations behind the 0020 tip and deploy-bundle.sh:154 applies pending migrations every deploy, so its index built long ago everywhere: nothing is pending, nothing can be reverted (immutability CI, db-migrations.yml:74-97), and there is nothing to compensate. And a plain CREATE INDEX takes SHARE, not ACCESS EXCLUSIVE — the original audit had this right and the draft plan regressed it, which matters because that wording would have been frozen into a README.

What survives is real but small: migrate.ts:33-46 sets no lock_timeout, and its comment at :30-32 shows the author considered timeouts and conflated statement_timeout (bounds the WORK, correctly left unset) with lock_timeout (bounds the WAIT). With neither set, a migrator that queues behind any pre-existing transaction on a hot table takes every writer down with it, unbounded. Reviewer 1 is right that no long read transaction currently exists to queue behind, which is exactly why this is P3 and not P0 — but the bound costs one line and the failure it prevents has no ceiling.

I revised the plan on four points where the reviewers were demonstrably right against the draft. (1) bill_sbx_ts_idx is in 0000_baseline.sql:504, so the draft's claim that split routing already exists is false and PART 3 was silently proposing a first-of-its-kind state; demoted to documentation with a mandatory operator hand-off. (2) 0007_noisy_catseye.sql:55 indexes credit_ledger, which is in the draft's own HOT_TABLES, is non-baseline and immutable — so whole-tree linting is red on main from day one; added-files-only scoping (reusing the immutability job's merge-base at :82-90) deletes the entire grandfather-exception problem. (3) migrator.cjs:36-63 reads files from meta/_journal.json, so the draft's throwaway-file lock test would have silently proven nothing; replaced with a standalone probe. (4) No retry meant lock_timeout converted "slow deploy" into "deploy never lands", with the override unreachable inside deploy-bundle.sh:154's ssh heredoc; both fixed, and the retry is genuinely safe because dialect.cjs:62 makes every attempt an atomic full replay.

I overruled reviewer 1's central objection after reading the guard it cites: db-client-guards.test.ts:26-33 defines POOLER_SAFE and it INCLUDES `options`, while naming lock_timeout as rejected only as a bare key. So `connection: { options: '-c lock_timeout=5s' }` is the repo's own sanctioned mechanism, not a repeat of the 2026-06-18 incident. I also rejected reviewer 1's ALTER ROLE alternative on reviewer 2's evidence: deploy-bundle.sh:151 resolves DATABASE_URL from the live CP process, so the migrator shares the app's role and a role default would impose a 5s lock ceiling on all production traffic. To close the gap that made reviewer 1's worry legitimate, I extended the guard test to cover migrate.ts, so the safe form cannot be "simplified" back into the incident form.

The fix is fail-open by design: if a pooler drops the parameter, warn loudly and proceed. A migrator that refuses to run on a pooler is a total deploy freeze, which is strictly worse than the status quo it replaces.

### Final plan
VERDICT: PARTIAL bug. Fix the two real gaps (unbounded lock wait, unenforced convention). Do NOT ship the draft plan as written — two of its parts were wrong and one was actively dangerous.

WHAT I OVERRULED FROM THE DRAFT AND WHY
- Draft said the split-routing divergence "is already true today for bill_sbx_ts_idx". FALSE, verified: 0000_baseline.sql:504 creates bill_sbx_ts_idx non-concurrently, so the hand file 2026-06-01 is a no-op on every baseline-built DB. There is currently NO index that lives only in the hand dir. PART 3 as drafted would create that state for the first time. Demoted to documentation, not a mandate.
- Draft said CREATE INDEX takes ACCESS EXCLUSIVE. Wrong (SHARE). Do not let that wording reach any comment or README.
- Draft's test step 3 (drop a throwaway file into drizzle/migrations) does not work: migrator.cjs:36-63 discovers files from meta/_journal.json, not by directory listing. It would apply nothing and read as "timeout did not fire". Replaced.
- Draft left the 0010 grandfather question open and missed 0007_noisy_catseye.sql:55 (CREATE INDEX on credit_ledger, which is in the draft's own HOT_TABLES, non-baseline, immutable). Whole-tree linting is therefore red on main from day one. Replaced with added-files-only scoping, which deletes the exception list entirely.
- Draft omitted retry. Without it, lock_timeout converts "slow deploy" into "deploy never lands". Added, and it is load-bearing.

WHAT I OVERRULED FROM THE REVIEWERS
- Reviewer 1: "the plan proposes the exact forbidden thing (2026-06-18 incident)". Half right. db-client-guards.test.ts:26-33 defines POOLER_SAFE and it INCLUDES `options` (with the inline comment "included because some setups route GUCs through it"), while explicitly naming lock_timeout as rejected AS A BARE KEY. So `connection: { options: '-c lock_timeout=…' }` is the repo's own sanctioned escape, not a repeat of the incident. Keep it, with fail-open + a guard test extension.
- Reviewer 1: "use ALTER ROLE … SET lock_timeout server-side instead". REJECTED, and reviewer 2 supplied the refutation: infra/deploy-bundle.sh:151 resolves DATABASE_URL from the LIVE CP process environ, so the migrator connects as the SAME role as the application. A role default would put a 5s lock ceiling on all app traffic. Not acceptable.
- Reviewer 1: "no long transaction exists to queue behind, so the trigger does not hold". Largely true today and it is why this is P3, not why it should be skipped: the cost of the bound is one line plus a retry loop, and the failure it prevents is unbounded.

=====================================================================
PART 1 — bound the lock wait, and make the bound safe (apps/api/src/db/migrate.ts)

1a. Factor the client construction into an exported helper so the guard test and the probe script can both reach it:

  export const LOCK_TIMEOUT = process.env.PT_MIGRATE_LOCK_TIMEOUT ?? '5s';
  export function isUnsupportedStartupParam(msg: string) {
    return /unsupported startup parameter/i.test(msg);
  }
  export function makeClient(url: string, withLockTimeout: boolean) {
    return postgres(url, {
      max: 1,
      idle_timeout: 5,
      prepare: false,
      onnotice: () => {},
      connection: withLockTimeout
        ? ({ application_name: 'platinum-migrate', options: `-c lock_timeout=${LOCK_TIMEOUT}` } as any)
        : ({ application_name: 'platinum-migrate' } as any),
    });
  }

  `options` is the ONLY safe carrier here — db-client-guards.test.ts:26-33 whitelists it and rejects a bare `lock_timeout:` key. Do not put lock_timeout in as its own key; that is the 2026-06-18 incident shape.
  A session-level `SET lock_timeout` is NOT an alternative, and not for the idle_timeout reason the draft gave: under transaction pooling the SET and drizzle's later transaction can land on different backends. Write that reason in the comment so nobody "simplifies" it back.

1b. Rewrite the comment at migrate.ts:30-32 to state the distinction precisely, and get the lock level right:
  statement_timeout stays UNSET on purpose so a legitimate long index build is not killed mid-flight. lock_timeout bounds only how long we WAIT for a lock before doing any work. They are opposite-facing knobs. A plain CREATE INDEX takes SHARE (blocks writers, allows readers); ALTER TABLE takes ACCESS EXCLUSIVE (blocks both). Either way, if the migrator's lock request queues behind a pre-existing transaction, every subsequent writer queues behind the migrator, and with no lock_timeout that wait is unbounded.

1c. `sql` becomes a `let` (it can be rebuilt by the fallback). The `.then()` at :82 and the `.catch()` at :83-88 must close whichever client is live — read the module-level binding at call time, not a captured copy. Keep both explicit process.exit calls; postgres-js holds the event loop open and removing them turns a fast failure into a hung deploy.

1d. Fail-open fallback. Wrap the FIRST query (the to_regclass sentinel at :52-53) in try/catch. If isUnsupportedStartupParam(msg): close the client, log
    '[migrate] WARNING: the pooler rejected the lock_timeout startup parameter; proceeding WITHOUT a lock bound. Migrations on hot tables can queue writers indefinitely on this environment.'
  rebuild with makeClient(url, false) and retry the sentinel once. Any other error rethrows. Policy decision, stated explicitly in the PR body: fail-OPEN, not fail-closed. A migrator that refuses to run on a pooler is a total deploy freeze, which is strictly worse than today's status quo. Accept that pooled environments are unprotected and say so out loud rather than pretending otherwise.
  Reviewer 1 is right that postgres-js connects lazily and can surface this at an arbitrary later query, including from inside drizzle's transaction. Mitigate by also catching isUnsupportedStartupParam in the outer .catch() and, if seen there, retrying the whole main() once on a no-options client before giving up. Two escape points, one predicate.

1e. Prove the setting landed, on every run. Immediately after the sentinel succeeds:
    const [{ lt }] = await sql`select current_setting('lock_timeout') as lt`;
    console.log(`[migrate] lock_timeout=${lt}`);
  This is the on-box proof the hand-off needs, and it also catches the postgres-js quirk that DATABASE_URL query-string params are merged AFTER o.connection (index.js:484-488), so a url carrying ?options=… silently wins. If it prints 0 the fix is inert and the log says so.

1f. Bounded retry — this is what makes 5s safe, and it is not optional.
  Wrap ONLY the `await migrate(db, { migrationsFolder })` call (not the baseline-adoption block, which is idempotent and does its own count check) in:
    3 attempts, sleeping 5s then 15s before attempts 2 and 3, retrying ONLY when the error is SQLSTATE 55P03 (err.code === '55P03'; do not match on message text). Log '[migrate] lock_not_available on attempt N/3, retrying in Xs'. Rethrow anything else immediately, and rethrow 55P03 after the last attempt.
  This is safe to retry precisely because dialect.cjs:62 wraps every pending file in ONE transaction: a 55P03 abort leaves drizzle.__drizzle_migrations untouched, so each attempt is a clean full replay. Note the cost honestly in the comment: a batch that spends minutes on a legitimate index build and then hits 55P03 on a later statement throws away that work on every attempt. That is the argument for shipping hot-table migrations one per deploy, and it belongs in the README from PART 3.
  Do NOT put the retry in the shell. apps/api/src/deploy-migrate.test.ts:25-30 asserts the migrate line contains no `|| true`-shaped swallow, and a shell retry loop risks tripping it.

1g. Value: keep 5s default, overridable via PT_MIGRATE_LOCK_TIMEOUT, with '0' meaning no limit (Postgres semantics). Argument for 5s: in the uncontended case (the overwhelming majority) the lock is granted instantly and the value never matters, so it is answering exactly one question — how long am I willing to freeze every writer queued behind me before giving up. 5s rides out an ordinary short transaction; under 3s you get flaky deploys from benign contention; over 10s you have re-created the unbounded stall with extra steps. With the 5s/15s retry ladder the effective patience is ~25s across three clean attempts, which covers a normal contention burst without ever holding the queue for more than 5s at a stretch.

PART 2 — close the guard gap (apps/api/src/db-client-guards.test.ts)

Add one test to the existing file mirroring the client.ts one, pointed at db/migrate.ts: parse every `connection: { … } as any` literal in that file and assert each key is in POOLER_SAFE. Reuse the same POOLER_SAFE set (hoist it to a module const in that test file). This is what stops a future engineer from "simplifying" 1a into a bare `lock_timeout:` key and re-running the 2026-06-18 incident. Without this, PART 1 is one careless refactor away from being the bug.

PART 3 — plumb the escape hatch to where it is needed (infra/deploy-bundle.sh, apps/api/src/deploy-migrate.test.ts)

Today the only prod invocation is deploy-bundle.sh:154:
  ( cd /opt/platinum/apps/api && DATABASE_URL="\$PT_DBURL" /root/.bun/bin/bun src/db/migrate.ts )
An operator facing a known-heavy migration has no way to raise the timeout without editing and redeploying the deploy script, i.e. exactly when they are already blocked. Fix: just above that line, read the override from the env file the script already greps at :150:
  PT_LOCKTO=\$(grep -m1 '^PT_MIGRATE_LOCK_TIMEOUT=' /etc/platinum.env 2>/dev/null | cut -d= -f2- | tr -d '"')
and pass it into the subshell: ( cd … && DATABASE_URL="\$PT_DBURL" PT_MIGRATE_LOCK_TIMEOUT="\$PT_LOCKTO" bun src/db/migrate.ts ). An empty value is fine: migrate.ts's `?? '5s'` must therefore treat empty-string as unset (use `|| '5s'`, not `?? '5s'`).
Add a case to deploy-migrate.test.ts asserting PT_MIGRATE_LOCK_TIMEOUT appears on the migrate invocation line, and re-run the existing 3 cases to confirm the `|| true` guard at :30 still passes.
Also mention infra/migrate.sh:39 and docs/prod-bringup-runbook.md:104 in the PR body as inheriting the new behaviour: both are interactive/cold-bring-up paths where a plain `PT_MIGRATE_LOCK_TIMEOUT=0 bun src/db/migrate.ts` is the documented override. No code change needed there.

PART 4 — the lint (apps/api/scripts/lint-migrations.ts + colocated .test.ts, package.json, workflow)

SCOPE IS ADDED-FILES-ONLY. This is the single most important design decision and it is what makes the lint shippable: it lints only migration files ADDED in the PR, computed the same way the immutability job already does at db-migrations.yml:82-90 (three-dot merge-base vs the PR base, `git diff --name-only --diff-filter=A <base>...HEAD`). Consequences, all good: 0007 and 0010 need no exception, there is no permanent grandfather list for anyone to cargo-cult, and adding a table to HOT_TABLES later can never retroactively red the repo on an immutable file (e.g. bauth_initial.sql:34).
CLI: `bun scripts/lint-migrations.ts [--base <ref>] [--all]`. Default base = `git merge-base HEAD origin/main` falling back to `main`. `--all` lints the whole tree for a manual audit and IS EXPECTED TO FAIL TODAY (0007:55 credit_ledger, 0010:20 billing_events) — say so in the script header so the output is not mistaken for a regression.
Structure: export a pure `lintMigrations(files: {path: string, sql: string}[]): Finding[]` that does no I/O, so the tests feed in-memory fixtures. The thin main() does git + fs and prints GitHub `::error file=…,line=…::` lines, exiting non-zero on any finding. No DB connection, so it runs on macOS.

HOT_TABLES — exported const, one evidence comment per entry, plus the written admission criterion so a reviewer can adjudicate additions without re-deriving this analysis: a table is hot if it is written on a recurring timer or on every host poll, AND its rows grow unbounded with fleet uptime (no retention reaper).
  billing_events  — 60s sampler (billing.ts:32-46, Bun.sleep(60_000) at :45), 2 rows per running sandbox per cycle (billing.ts:124), and reconciler.ts:853 explicitly notes it is NOT reaped. The one genuinely unbounded table; strongest entry.
  status_samples  — written every 60s (status.ts:6)
  audit_events    — 11 insert sites on request paths (schema.ts:565). Note in the comment that it DOES have retention (per-org rows/age caps, reconciler.ts ~830-850), so it is hot-by-write-rate, not by unbounded growth.
  host_events     — host state transitions (hostEvents.ts:91)
  host_commands   — per-op rows (hostCommandPolicy.ts:124)
  credit_ledger   — one row per billing draw. WEAKEST entry: it has no cited timer-driven insert site. Include it, but say in the comment that it is included by growth profile rather than write rate, so a future reviewer can drop it on evidence.
Explicitly NOT hot, with the reason inline: hosts (bounded by fleet size — this is why apps/api/migrations/2026-05-28-host-family.sql:9 creating hosts_family_idx non-concurrently needs no exception), templates, volumes, snapshots.

RULES (all scoped to added files):
  R0 (exemption, applies to R1 and R3) — if the same file contains a CREATE TABLE for the target table, skip it. An index on a table born in the same migration locks nothing. This is not a nicety: 0007 creates credit_ledger at :18 and indexes it at :55, and apps/api/migrations/2026-06-01-status-samples.sql:1-4 already documents exactly this reasoning in-repo ("Created non-CONCURRENTLY is fine — fresh table"). Without R0 the rules are wrong by construction.
  R1  drizzle/migrations/*.sql: CREATE [UNIQUE] INDEX on a HOT_TABLES table => error. Message must name the table AND spell out the full route (see PART 5), including the operator hand-apply step.
  R2  drizzle/migrations/*.sql: the token CONCURRENTLY anywhere => error. It cannot run inside a transaction block and dialect.cjs:62 wraps every file in one. This rule exists to catch and redirect the naive fix.
  R3  migrations/*.sql: CREATE [UNIQUE] INDEX on a HOT_TABLES table WITHOUT CONCURRENTLY => error.
  R4  any file containing CONCURRENTLY must not also contain BEGIN or COMMIT.
  R5 (WARNING, not error) — on a HOT_TABLES table, flag `ALTER TABLE … ALTER COLUMN … TYPE`, `… SET NOT NULL`, and `ADD COLUMN … DEFAULT`. Reviewer 1 is right that ALTER TABLE takes the stronger lock and is the most common hot-table DDL here (0006:7 host_commands, 0010:11 billing_events, 0011:4-7 audit_events × 4 columns). But a bare ADD COLUMN with no default is metadata-only in modern Postgres and must NOT be an error, or every routine expand migration is blocked. The rewriting forms are the ones worth a human's eyes, and warning is the right severity because lock_timeout + retry already covers the wait.

Parsing: strip `--` line comments and /* */ blocks BEFORE matching (the prose at 2026-06-01-billing-events-sandbox-index.sql:11 contains the word CONCURRENTLY and must not confuse R3's inverse). Match /CREATE\s+(UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(IF\s+NOT\s+EXISTS\s+)?"?[\w]+"?\s+ON\s+(ONLY\s+)?"?([\w.]+)"?/ig with newlines allowed in every \s+ (2026-06-01 puts ON on the next line at :13-14). Strip schema qualifier and quotes from the captured table. Report the 1-based line number of the match for the ::error annotation.

Workflow wiring (.github/workflows/db-migrations.yml): add a step to the existing static no-DB `lint` job, after the well-formedness loop (~line 72): setup-bun, `bun install` in apps/api, `bun run db:lint`. It needs the merge-base, so that job's checkout must use fetch-depth: 0 (copy whatever the immutability job at :82-90 already does). AND add these two paths to BOTH the pull_request and push paths filters at :18-35, or a PR that only edits the lint script or HOT_TABLES never runs it:
  - 'apps/api/scripts/**'
  - 'apps/api/package.json'
New script in apps/api/package.json alongside db:migrate/db:gen: "db:lint": "bun scripts/lint-migrations.ts".

PART 5 — document the route, honestly (apps/api/migrations/README.md, create it)

The lint is useless without a stated path around it, but the route has a real hole that must be written down rather than papered over: apps/api/migrations/ HAS NO AUTOMATED PROD APPLY PATH. deploy-bundle.sh:131-155 and infra/migrate.sh:39 run only `bun src/db/migrate.ts`; the hand dir is applied by psql ONLY in CI (db-migrations.yml:127-137). So routing an index there means it does not exist in prod until a human applies it. Combined with the verified fact that no index currently lives only in that dir (0000_baseline.sql:504 already has bill_sbx_ts_idx), this route would be exercised for the first time. Do not pretend it is a paved road.

README content:
  1. Declare the index in src/db/schema.ts as normal (drift CI at :157-175 requires schema and meta snapshot agree).
  2. `bun run db:gen`. Commit the meta snapshot as-is.
  3. In the NEWLY generated, not-yet-merged NNNN_*.sql, replace the emitted CREATE INDEX line with a comment naming the hand migration. Immutability CI (:74-97) diffs only against the PR merge-base, so editing a file your own PR introduced is legal; editing a merged one is not.
  4. Add the real statement to apps/api/migrations/YYYY-MM-DD-name.sql as CREATE INDEX CONCURRENTLY IF NOT EXISTS, modelled on 2026-06-01-billing-events-sandbox-index.sql.
  5. MANDATORY hand-off: the PR description must carry the exact psql command an operator runs on prod, because nothing applies it automatically. State plainly that until that command is run, the index does not exist in prod, the drizzle meta snapshot claims it does, `db:gen` will never re-emit it, shadow-db CI applies both dirs so it stays green, and therefore NO existing CI gate can detect the missing index. This is the sharpest residual risk in the whole change.
  6. Operator recovery: an interrupted CREATE INDEX CONCURRENTLY leaves an INVALID index that IF NOT EXISTS then skips forever, so the index looks present and the planner never uses it. Recovery: `DROP INDEX CONCURRENTLY <name>;` then re-run. Nothing detects this automatically.
  7. Ship migrations touching hot tables ONE PER DEPLOY: all pending files share one transaction (dialect.cjs:62), so locks accumulate across the batch and a 55P03 late in a big batch discards all the work before it.
Add a one-line pointer comment above the billingEvents index block at src/db/schema.ts:606-616 (userTsIdx at :609 is the 0010 index, sbxTsIdx at :613 the hand one) saying hot-table indexes follow apps/api/migrations/README.md.

WHAT TO DO ABOUT 0010: nothing in the repo. It is immutable (db-migrations.yml:74-97), it is ten migrations behind the 0020 tip, and deploy-bundle.sh:154 applied it long ago in every deployed environment. No revert, no compensating migration, no lint exception (added-files-only scoping means it is never examined). The only optional follow-up is a read-only operator query in the hand-off.

### Test plan
Everything below runs on macOS against local Postgres. No Linux, no KVM, no live host. Run apps/api tests PER FILE (full-suite bun test is broken by mock.module leakage).

1. Lint unit tests — primary proof.
   cd apps/api && bun test scripts/lint-migrations.test.ts
   Fixtures fed to the pure lintMigrations(); no disk, no git.
   - the literal 0010:20 statement (billing_events) under drizzle/migrations/ => one R1 finding. This doubles as proof the lint would have caught the audit's artifact.
   - the literal 0007 text (CREATE TABLE credit_ledger at :18 + CREATE INDEX at :55) => ZERO findings. Guards R0. If this fails, R0 is missing and the lint is wrong by construction.
   - plain CREATE INDEX on templates under drizzle/migrations/ => zero (not hot).
   - CONCURRENTLY under drizzle/migrations/ => R2.
   - plain CREATE INDEX on billing_events under migrations/ (no CREATE TABLE in file) => R3.
   - the REAL text of apps/api/migrations/2026-06-01-billing-events-sandbox-index.sql (multi-line ON at :13-14, prose comment containing "CONCURRENTLY" at :11) => zero. Guards both the newline-tolerant regex and comment stripping.
   - the REAL text of apps/api/migrations/2026-05-28-host-family.sql => zero. Guards the hosts-is-not-hot decision.
   - the REAL text of apps/api/migrations/2026-06-01-status-samples.sql => zero. Guards R0 in the hand dir.
   - CONCURRENTLY + explicit BEGIN => R4.
   - ALTER TABLE billing_events ALTER COLUMN x TYPE text => R5 WARNING (severity warning, not error).
   - ALTER TABLE billing_events ADD COLUMN y text (no default) => zero. Guards against blocking routine expand migrations.

2. Lint against the real tree, added-files scoping.
   cd apps/api && bun run db:lint          # on this branch vs origin/main => exit 0
   cd apps/api && bun run db:lint --all    # EXPECTED non-zero: flags 0007:55 and 0010:20. Assert this expectation in a comment in the script header so the output is never misread as a regression.

3. Guard tests.
   cd apps/api && bun test src/db-client-guards.test.ts   # new migrate.ts case must pass; deliberately break it locally by adding `lock_timeout: '5s'` as a bare key and confirm it FAILS, then revert.
   cd apps/api && bun test src/deploy-migrate.test.ts     # all 4 cases incl. the new PT_MIGRATE_LOCK_TIMEOUT plumbing assertion and the existing no-`|| true` guard at :30.

4. lock_timeout actually fires — standalone probe, NEVER by touching tracked migration files.
   Do NOT drop a throwaway file into drizzle/migrations: migrator.cjs:36-63 discovers files from meta/_journal.json, so it would be ignored, take no lock, exit 0, and read as a false pass. Also note a second db:migrate run on an up-to-date DB has zero pending files and takes no table lock at all, so re-running proves nothing.
   Instead, write /private/tmp/claude-501/.../scratchpad/lock-probe.ts that imports makeClient from apps/api/src/db/migrate.ts:
     createdb pt_locktest
     cd apps/api && DATABASE_URL=postgres://localhost/pt_locktest bun run db:migrate   # clean apply, exit 0, logs "[migrate] lock_timeout=5s"
     psql pt_locktest -c "BEGIN; LOCK TABLE billing_events IN ACCESS EXCLUSIVE MODE;" held open in session A
     bun scratchpad/lock-probe.ts   # makeClient(url,true), then `LOCK TABLE billing_events IN ACCESS EXCLUSIVE MODE`
   Assert: fails in ~5s with err.code === '55P03'. Then rerun with PT_MIGRATE_LOCK_TIMEOUT=0 and confirm it hangs instead (kill it). Roll back session A, rerun, confirm success.
   Also assert atomicity/no-partial-apply directly: SELECT count(*) FROM drizzle.__drizzle_migrations before and after a forced failure is unchanged.

5. Retry ladder — unit test, no DB. Export the retry wrapper and drive it with a fake that throws {code:'55P03'} twice then resolves: assert 3 attempts and success. Throw {code:'42P01'}: assert it rethrows immediately with ONE attempt (no retry on non-lock errors). Throw 55P03 three times: assert it rethrows after 3.

6. Fallback predicate — unit test isUnsupportedStartupParam: "FATAL: unsupported startup parameter: options" => true; "password authentication failed for user" => false. The pooler itself cannot be reproduced locally, so test the branch, not the pooler.

7. CI: shadow-db (db-migrations.yml:99-155) must stay green; the new lint step must appear in the `lint` job and pass; confirm the added paths entries actually trigger the workflow by making the PR touch only apps/api/scripts/.

### Live verification (human hand-off)
Control-plane and Postgres only. No data plane, no KVM, nothing on a sandbox host.

1. POOLER COMPATIBILITY — the one genuine unknown and the only real risk. Before this reaches prod, run the migrator by hand on staging against the exact DATABASE_URL the deploy resolves (deploy-bundle.sh:144-151 pulls it from the live CP process environ, so it is the SAME string and SAME role the app pool uses, i.e. whatever the app talks to, the migrator talks to). Confirm the startup line prints `[migrate] lock_timeout=5s`. If it prints the fallback WARNING instead, PlanetScale's PSBouncer is dropping `options` and the fix is INERT on that environment — which is acceptable (fail-open by design) but must be recorded, because it means prod is unprotected and only the lint is doing work there. Local Postgres cannot reproduce a pooler.

2. CONFIRM ON A REAL DEPLOY. Watch a staging deploy's migrate step for the `[migrate] lock_timeout=` line. If it reports 0 or falls back, the startup param was dropped somewhere in the path (note postgres-js merges DATABASE_URL query params AFTER connection options, index.js:484-488, so a url carrying ?options=… silently wins).

3. OPTIONAL, READ-ONLY, no change required — is the 0010 index valid rather than left INVALID by an interrupted build:
   SELECT indexrelid::regclass, indisvalid FROM pg_index WHERE indexrelid = 'bill_user_ts_idx'::regclass;
   If indisvalid is false: DROP INDEX CONCURRENTLY bill_user_ts_idx; then re-create it concurrently via a new hand migration. Not a prerequisite for merging.

4. Decide and record the operator runbook line for a lock_timeout deploy failure: FIRST look for the blocking session (pg_stat_activity / pg_locks WHERE NOT granted), do NOT blindly raise PT_MIGRATE_LOCK_TIMEOUT in /etc/platinum.env and re-run. Blind retry is the hazard the retry ladder is meant to remove, not license for.

### Surviving objections (7)
- THE HAND-MIGRATION DIR HAS NO PROD APPLY PATH, AND THE LINT PUSHES WORK INTO IT. deploy-bundle.sh:131-155 and infra/migrate.sh:39 run only bun src/db/migrate.ts; apps/api/migrations/*.sql is applied by psql ONLY in CI (db-migrations.yml:127-137). So the lint's success condition is literally 'the index does not exist in prod until a human remembers'. Verified worse than the draft claimed: 0000_baseline.sql:504 already creates bill_sbx_ts_idx non-concurrently, so NO index currently lives only in the hand dir — PART 5 would create that state for the first time. This is the same audit's M2 finding. Mitigated only by a README and a mandatory PR hand-off line, which are documentation, not controls. If M2 gets fixed (automated hand-migration apply on deploy), revisit PART 5 and delete the hand-off requirement.
- THE SPLIT-ROUTING DIVERGENCE IS UNDETECTABLE BY ANY EXISTING GATE. Once an index is declared in schema.ts and neutralized in the generated drizzle file, the meta snapshot records it as existing, so db:gen never re-emits it and the drift job (db-migrations.yml:157-175) stays green forever. Shadow-db CI applies BOTH dirs, so it also stays green. A prod silently missing that index is invisible to CI by construction. Nothing in this change detects it. Worth a follow-up: a startup or cron check comparing pg_index against the expected index set.
- ON A POOLED PROD THE lock_timeout FIX MAY BE A NO-OP THAT READS AS DONE. db-client-guards.test.ts:26-33 whitelists `options` as pooler-safe, which is why this route is sanctioned rather than a repeat of the 2026-06-18 incident, but PgBouncer versions differ and a pooler may track `options` while still discarding the GUC inside it. The design is deliberately FAIL-OPEN (warn and proceed unbounded), because a migrator that refuses to run on a pooler would be a total deploy freeze — strictly worse than today. Accept that pooled environments stay unprotected and state it in the PR body. The `[migrate] lock_timeout=` log line is the only way to know which mode you are in.
- ALTER TABLE ON HOT TABLES IS ONLY WARNED, NOT BLOCKED. Reviewer 1 is correct that ALTER TABLE takes ACCESS EXCLUSIVE (blocks readers too) and is the most common hot-table DDL in this repo (0006:7, 0010:11, 0011:4-7). R5 warns on the rewriting forms only, because erroring on bare ADD COLUMN would block every routine expand migration. A rewriting ALTER that slips through a warning is still possible; lock_timeout plus the retry ladder bounds the WAIT but not the WORK once the lock is granted.
- lock_timeout DOES NOT MITIGATE THE HARM THE AUDIT ACTUALLY ALLEGED. It bounds only the wait; once the lock is granted, a long index build blocks writers for its entire duration and lock_timeout is silent. The only defence against that is CONCURRENTLY, i.e. the lint. Do not let the PR body imply otherwise.
- CREDIT_LEDGER IN HOT_TABLES IS THE WEAKEST ENTRY — no cited timer-driven insert site, included on growth profile alone. Flagged inline so a future reviewer can drop it on evidence rather than cargo-culting the list. HOT_TABLES generally will rot if it is not re-read during schema review; the written admission criterion is the only thing keeping it honest.
- COMPOUNDING ROLLBACK COST IS REAL AND ONLY PARTLY MITIGATED. All pending files share one transaction (dialect.cjs:62), so a batch that spends minutes on a legitimate index build and then hits 55P03 discards that work on every one of the 3 retry attempts. The 'ship hot-table migrations one per deploy' rule in the README is a convention, not enforced by anything.

### Files
`apps/api/src/db/migrate.ts`, `apps/api/src/db-client-guards.test.ts`, `apps/api/scripts/lint-migrations.ts`, `apps/api/scripts/lint-migrations.test.ts`, `apps/api/package.json`, `.github/workflows/db-migrations.yml`, `infra/deploy-bundle.sh`, `apps/api/src/deploy-migrate.test.ts`, `apps/api/migrations/README.md`, `apps/api/src/db/schema.ts`

### Commit
```
fix(db): bound migrator lock waits with a retryable lock_timeout, and lint hot-table index builds out of the transactional migrator

The migrate connection set no lock_timeout, so a migration that queued behind
an existing transaction on a hot table would wait forever with every writer
queued behind it. Set lock_timeout via the pooler-tracked `options` startup
parameter (a bare GUC key is what caused the 2026-06-18 bring-up incident),
retry SQLSTATE 55P03 with backoff (safe: drizzle wraps the whole pending batch
in one transaction, so each attempt is a clean replay), log the effective value,
and fall back to an unbounded connection with a loud warning if a pooler rejects
the parameter. Plumb PT_MIGRATE_LOCK_TIMEOUT through the deploy so the override
is reachable when it is needed.

Add a static, added-files-only lint that keeps CREATE INDEX on hot tables out of
the transaction-wrapped migrator and routes it to the hand-applied dir with
CONCURRENTLY, which cannot run inside a transaction block. Extend the startup
parameter guard to cover the migrator.

No schema change. Verify: cd apps/api && bun test scripts/lint-migrations.test.ts
src/db-client-guards.test.ts src/deploy-migrate.test.ts && bun run db:lint

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
```

---

## 13. CP-N2 — P3 (low-P2 ceiling)
**Decision:** FIX · **Effort:** S · **Migration:** no

### Severity call
P3 (low-P2 ceiling). Real, correctly located, unfixed. Bounded on three sides: (a) reconciler.ts:1539 IDLE_HARD_CAP_DAYS=7 force-stops any zero-activity running box regardless of auto_stop_minutes, so a duplicate costs <=7 days of idle uptime plus a cap slot, not an open-ended bill; (b) every first-party client is contractually no-retry and every internal create path is in-process loopback, so only hand-written HTTP clients and vendor-SDK retries are exposed; (c) named creates are ALREADY exactly-once via sandboxes_org_name_uniq. The audit's "second VM + second billing stream" is literally true but the blast radius is a fraction of what it implies.

### Why (what the decider verified)
The finding is a real bug (verified: zero idempotency machinery anywhere on the create path; unnamed creates mint a fresh ULID at sandboxes.ts:952). But the proposed Idempotency-Key table is the wrong fix, and both reviewers independently landed on the reason from different angles.

The killer fact is one neither the plan nor the audit weighed: apps/api/src/db/schema.ts:435 sandboxes_org_name_uniq (partial unique on org_id,name where deleted_at is null) ALREADY provides at-most-once create semantics, enforced in the database, for any caller that passes a client-chosen `name`. sbxNameSchema (sandboxes.ts:126-131, /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/, max 63) accepts a bare UUID, so `name: crypto.randomUUID()` is a working idempotency token TODAY. The collision is caught twice (pre-check at :964 under the per-org advisory lock, hard index backstop at :1115 for the lock-skipping admin path) and returns a clean 409, never a second VM. A caller sophisticated enough to send an Idempotency-Key header is equally capable of sending a name. Adding the header would put a SECOND dedup mechanism on the single most correctness-sensitive handler in the product to serve callers who already have a first one.

The one thing genuinely missing is recoverability: the 409 body is {error, code:'name_taken', name} with NO id, so a client whose create timed out and retried learns only that its box exists, not what it is called. It must then list and match. That gap is closable in about ten lines with no schema change, no new statement in the advisory-locked section, and no change at all for callers who do not pass a name.

Against that, the header plan has holes the reviewers proved and I re-verified in the code: the replay lookup as placed sits after the kill-switch (:646), the per-IP spawn rate limiter (:670-680), inline-image build resolution (:705) and the prepaid-credit gate (:839), so a retry could be 429'd or 402'd instead of replayed; the 23505 backstop never fires for the concurrent duplicate that loses on cap (:876), inflight (:884), no_capacity (:948) or name_taken (:964) because all of those return before the key INSERT at :967; the replay reconstructs a response that silently drops the inline expose block (:1209-1214) and its `exposed[]`/url/token; recording the key in the commit turns a crash-before-fireForget (:1169-1171) into a permanently lost sandbox.create billing event and lost sandbox.created webhook; and (org_id,key) alone lets two users in one org collide on a naive key. Every one of those is fixable, but the fixed version is materially bigger than "one indexed insert", and it still would not cover the e2b/daytona compat surface, which is the only place a retry happens without the caller thinking about it (compat/core/sandboxService.ts calls the native route via in-process internalRequest and cannot forward a header a vendor client never sends).

So: FIX the narrow, zero-hot-path-risk half now, and DEFER the header with the specific holes written down so nobody rediscovers them. This is deliberately not splitting the difference: I am rejecting the header outright for this pass, not shipping a reduced version of it.

### Final plan
GOAL: make a retried NAMED create fully recoverable, and document `name` as the supported at-most-once token. No schema change, no new statement inside the advisory-locked transaction, byte-identical behaviour for every caller that does not pass `name`.

All paths below are in /Users/allenabraham999/platinum-fixes. Line numbers are from 8f01acd.

STEP 1 - carry the colliding id out of the transaction (apps/api/src/api/sandboxes.ts)
1a. Line 849, in the SpawnOutcome union, change
      | { kind: 'name_taken';        name: string }
    to
      | { kind: 'name_taken';        name: string; existingId: string }
1b. Lines 955-965, the in-tx name pre-check. It already selects the id:
      const [dupe] = await tx.select({ id: sandboxes.id }).from(sandboxes).where(...)
    Change line 964 from
      if (dupe) { outcome = { kind: 'name_taken', name: body.name }; return; }
    to
      if (dupe) { outcome = { kind: 'name_taken', name: body.name, existingId: dupe.id }; return; }
    Nothing else in the tx changes. No extra query: the id was already read and thrown away.
1c. Line 1128, the post-tx name_taken arm. Add the id to the JSON body, additively:
      return c.json({ error: `name '${outcome.name}' is already in use by another active sandbox in this org`, code: 'name_taken', name: outcome.name, sandbox_id: outcome.existingId }, 409);
    Keep `error`, `code` and `name` byte-identical so existing clients and the compat layer are unaffected.

STEP 2 - same treatment for the 23505 admin-race backstop (sandboxes.ts:1110-1117)
This arm runs in the catch, after the tx has rolled back, so it must use `db`, not `tx`, and must tolerate the row not being found (the winner could have been deleted between the collision and this read). Replace the body of the existing `if (e?.code === '23505' && String(...).includes('org_name'))` branch with:
      const [existing] = await db.select({ id: sandboxes.id }).from(sandboxes).where(and(
        eq(sandboxes.orgId, auth.orgId),
        eq(sandboxes.name, raw.name!),
        sqlExpr`deleted_at IS NULL`,
      )).limit(1).catch(() => [] as any[]);
      return c.json({
        error: `name '${raw.name}' is already in use by another active sandbox in this org`,
        code: 'name_taken', name: raw.name,
        ...(existing ? { sandbox_id: existing.id } : {}),
      }, 409);
Constraints to respect: keep the `includes('org_name')` match exactly as-is (it must not shadow the vsock-cid branch below it at :1119); do not move this branch; the extra SELECT is on a cold, rare path (admin-only concurrent same-name spawn) so it costs nothing in steady state; org-scope the SELECT (already done above) so it can never surface another tenant's id.

STEP 3 - tests (macOS, control-plane only; run PER FILE, never full-suite)
3a. Extend apps/api/src/api/sandboxes.naming.test.ts (existing file, mock style already established there and in sandboxes.clone-collision.test.ts:29-52):
    - create with name N succeeds; second create with the same name N returns 409 with code 'name_taken' AND sandbox_id equal to the first sandbox's id.
    - the 409 still carries `error`, `code` and `name` unchanged (assert the exact keys, so a future refactor cannot drop them).
    - a create with NO name is unaffected: still 201, and the SpawnOutcome path never reads a dupe id.
    - simulate the 23505 catch arm (make the insert throw { code:'23505', constraint_name:'sandboxes_org_name_uniq' }) and assert the 409 includes sandbox_id when the row is present and omits it cleanly when the lookup returns nothing.
    Run: cd apps/api && bun test src/api/sandboxes.naming.test.ts
3b. Regression, each individually (mock.module leakage breaks the full suite):
    bun test src/api/sandboxes.clone-collision.test.ts
    bun test src/api/sandboxes.resize.test.ts
    bun test src/api/sandboxes.agentready.test.ts
3c. No int-test needed: nothing touches Postgres schema and the unique index already exists and is already exercised.

STEP 4 - document the supported pattern (this is the actual deliverable for users)
4a. docs: on the sandbox-create page, add a short "Safe retries" block: pass a client-generated `name` (a UUID is valid: letters/digits/hyphens, starts alphanumeric, max 63 chars). Creating twice with the same name can never make two VMs; the second call returns 409 `name_taken` with `sandbox_id`, which is the sandbox the first call made. State the one caveat explicitly: the uniqueness index is partial on deleted_at IS NULL, so once the sandbox is deleted the name frees up and a later create with that name makes a new box (correct, but not an eternal lock).
4b. SDKs, MIRRORED across TS and Python per the house rule (a change on one SDK page must be mirrored to the other): document the same recipe on both SDK create pages, and show catching the 409 and reading `sandbox_id` off the error body. Do NOT add auto-retry anywhere: the frozen no-create-retry contract (packages/sdk-ts/src/errors.ts:72-73, packages/mcp/src/errors.ts:5, packages/sdk-py/platinum/aio.py) stays exactly as it is. This makes MANUAL retries safe; it does not introduce automatic ones.
4c. Do NOT touch apps/api/src/compat/* . A vendor client cannot supply a token and there is no safe way to synthesize one; that surface stays as it is and is named in openObjections.

EXPLICITLY DEFERRED (do not build in this pass): the Idempotency-Key header + sandbox_idempotency_keys table. If it is ever revisited, these are the settled findings so nobody rediscovers them:
 - The replay lookup must sit immediately after the body read, BEFORE the kill-switch (:646), the per-IP spawn limiter (:670-680), inline-image resolution (:705) and the credit gate (:839), and a replay must not consume a rate-limit token. Anywhere later and a retry gets 429/402/503 instead of its sandbox.
 - A single 23505 catch is NOT sufficient for concurrent duplicates. The advisory lock at :860 makes the loser enter the tx after the winner commits, so it commonly returns at cap (:876), inflight (:884), no_capacity (:948) or name_taken (:964) - all BEFORE the key insert at :967. The correct shape is one re-SELECT of the key row in the single post-tx failure block (just above :1126), covering every failure arm at once, plus the 23505 catch.
 - Record the key in the same transaction as the sandbox INSERT (partial-failure safety), but accept that this converts a crash between COMMIT and the fireForget block (:1169-1171) into a permanently lost sandbox.create billing event and a lost sandbox.created webhook.
 - The replay must re-run maybeWait AND the inline expose block (:1209-1214) and return `via`, or a retried create-with-expose comes back with no url/token.
 - Scope the unique index on (org_id, actor, key) where actor = auth.apiKeyId ?? auth.userId, and require a key of at least 16 chars; (org_id, key) alone lets two users in one org collide on a naive key and replay each other's sandbox.
 - Hash the canonicalized parsed body (recursively key-sorted), not raw bytes: raw-byte hashing 422s a legitimate retry that re-serialized with different key order or a conditionally-present field (compat sets body.wait conditionally).
 - Name the index so it contains neither 'org_name' nor 'vsock' (the catch at :1115 and isVsockCidCollision both substring-match).
 - Any TTL sweep belongs in reconciler.ts cycle() with its own hourly gate; the reconciler IS leader-gated (server.ts:1393 regionLeader.runAsLeader) but its cycle is 10s.
 - Blue-green with SO_REUSEPORT means the guarantee only holds after a rollout fully completes.

### Test plan
All control-plane only, runs on macOS. Per-file only (full-suite bun test is broken by mock.module leakage).

cd apps/api
bun test src/api/sandboxes.naming.test.ts     # extended: 409 name_taken now carries sandbox_id (pre-check path), carries it on the simulated 23505 path, omits it cleanly when the row is gone, and still carries error/code/name unchanged
bun test src/api/sandboxes.clone-collision.test.ts
bun test src/api/sandboxes.resize.test.ts
bun test src/api/sandboxes.agentready.test.ts

Manual proof of the end-to-end property against the local CP on :3002 (no host agent needed - the collision is decided entirely in the CP, the second request never reaches placement):
  curl -sS -XPOST localhost:3002/v1/sandboxes -H 'authorization: Bearer <key>' -H 'content-type: application/json' -d '{"template":"pt-base","name":"11111111-2222-3333-4444-555555555555"}'
  # repeat the identical command
  # expect: 201 the first time, 409 {code:"name_taken", sandbox_id:"sbx_..."} the second, and exactly ONE row in sandboxes for that org+name
  psql "$DATABASE_URL" -c "select id,name,state from sandboxes where name='11111111-2222-3333-4444-555555555555' and deleted_at is null"

No migration, so no db:migrate step and nothing to verify against an older binary.

### Live verification (human hand-off)
Optional and non-load-bearing (nothing in the fix depends on it). On the Scaleway dev host after deploy, the human runs the same two identical curl POSTs with a UUID `name` against the real CP with a live host agent: first returns 201 and boots a VM, second returns 409 with sandbox_id equal to the first id, and `GET /v1/sandboxes` shows exactly one box. The collision is resolved in the control plane before placement, so the local test already proves the logic; this only confirms nothing in the live path reshapes the 409 body.

### Surviving objections (6)
- The vendor-compat (e2b/daytona) surface remains fully exposed and is the ONLY surface where a client retries a create without the caller thinking about it. Vendor SDKs cannot send a Platinum idempotency token, and compat/core/sandboxService.ts reaches the native route through in-process internalRequest, so there is nothing to plumb. The deferred header fix would not have covered this either. If this surface matters, the real fix is a compat-layer-specific one (for example deriving a name from a vendor-supplied field), and it should be scoped as its own finding.
- Unnamed creates remain duplicable. A caller that sends no `name` and retries still gets a second VM. This fix makes safety available and cheap, it does not make it automatic. Say this plainly in the PR body: it is an opt-in recovery path, not a systemic guarantee.
- The uniqueness window is not eternal. sandboxes_org_name_uniq is partial on deleted_at IS NULL, so a retry that arrives after the original sandbox was deleted creates a fresh box. That is arguably correct behaviour but it is a real boundary and must be documented.
- Residual exposure cost, stated honestly: a duplicate consumes an org cap slot (the count at sandboxes.ts:868-876 includes running/provisioning) and bills idle uptime until reconciler.ts enforceIdleStop force-stops it at IDLE_HARD_CAP_DAYS=7. The user-visible symptom is often a spurious 429 cap_exceeded rather than a surprising bill.
- The Idempotency-Key header is deliberately NOT built. The named risk is that the correct version is not the one-insert change the plan described: it needs a replay check in the single post-tx failure block (or concurrent duplicates get 429/503/409 instead of a replay), a lookup hoisted above the rate limiter and credit gate, re-running maybeWait and the expose block, an (org_id, actor, key) scope, canonicalized-body hashing, and it accepts a lost billing event plus a lost webhook on a crash between COMMIT and the fireForget block. That is a real change to the most sensitive handler in the product in exchange for a guarantee that a client-chosen `name` already provides.
- One shape change ships: the 409 name_taken body gains a `sandbox_id` field. Additive only, and error/code/name are unchanged, but any consumer doing strict/exact response-shape assertions (compat protocol tests, SDK fixtures) should be grepped for `name_taken` before merge.

### Files
`apps/api/src/api/sandboxes.ts`, `apps/api/src/api/sandboxes.naming.test.ts`, `docs (sandbox create page: "Safe retries" section)`, `docs SDK pages for TypeScript and Python (mirrored)`

### Commit
```
fix(api): return the existing sandbox id on 409 name_taken

A named create that collides already refuses to make a second VM (the
per-org partial unique index catches it), but the 409 told the caller
only that the name was taken, not which sandbox held it. A client whose
create timed out and retried had to list and match to recover.

Carry the colliding id out of the spawn transaction (the pre-check
already read it) and surface it as `sandbox_id` on both 409 paths: the
in-tx pre-check and the unique-index backstop that covers the
lock-skipping admin path. Additive field; error/code/name unchanged.

Makes a client-generated `name` a complete at-most-once create token for
any caller, with no new statement in the advisory-locked critical section
and no change at all for callers that pass no name.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
```

---
