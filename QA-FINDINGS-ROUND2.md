# QA round 2 — deeper attack surfaces

**Date:** 2026-05-21
**Driver:** `verify/qa-adversarial-round2.sh`
**Categories not covered in round 1:** egress firewall, per-org quota / 429, reconciler kill-9 recovery, volume lifecycle, pause-during-exec, WebSocket through preview URL.

## Final tally

```
PASS: 21   FAIL: 0   BUG: 0   SKIP: 0
```

After the fixes shipped in this session.

## What this round found and fixed

### Critical: egress firewall was silently broken

`POST /v1/sandboxes/:id/egress-policy` returned `{ok:true}` and host-agent wrote nft rules — but the policy never enforced anything. A sandbox with `mode:allow, cidrs:[1.1.1.1/32]` (block 1.1.1.1, allow everything else) could still reach 1.1.1.1. A "kill all egress" policy let everything through.

**Root cause:** the host-agent installs a per-sandbox jump in the nft `forward` chain:

```
iifname "dnah-clo-X" jump egress_dnah_clo_X
```

When a sandbox sends a packet to the internet:
1. Sandbox → TAP `dnah-clo-X` → bridge `dnah-br0`
2. Bridge delivers locally (host IP layer takes over)
3. Host IP forward chain sees the packet with **iif = `dnah-br0`** (the bridge), not the TAP

So `iifname "dnah-clo-X"` never matched. The packet fell through to the generic `iifname "dnah-br0" oifname "eno1" accept` rule below, and went out.

I verified live with counter rules:

```
iifname "dnah-br0"     counter packets 12 bytes 1452   ← all traffic here
oifname "dnah-clo-X"   counter packets 0  bytes 0
iifname "dnah-clo-X"   counter packets 0  bytes 0     ← never matched
```

This bug exists regardless of whether `br_netfilter` is loaded — even with bridge-netfilter the IP forward chain sees the bridge, not the port. You'd need `physiifname` (br_netfilter-specific match) to recover the TAP name.

**Fix shipped (`hosts/host-agent/cmd/host-agent/egress.go`, +6 / −2 lines):**

```go
// match by sandbox IP source address instead of TAP iifname
nft insert rule inet daytonah_filter forward ip saddr <v.ip> jump <chain>
```

Each sandbox owns a unique `10.42.x.y` (managed by `allocIP()`), so source-address match identifies the sandbox without needing bridge-netfilter. Also fixed `cleanExistingJumps` to remove BOTH the legacy iifname-based rules (for upgrade) AND the new ip-saddr rules.

**Verified live:** after the fix, `mode:allow, cidrs:[0.0.0.0/0]` blocks all egress (curl times out connecting to 1.1.1.1); `mode:deny, cidrs:[1.1.1.1/32]` allows only 1.1.1.1 and blocks 8.8.8.8.

**Anti-spoofing note** added to the code: a malicious guest could craft packets with a fake source IP and bypass its own egress policy. Defense-in-depth would add an ebtables rule pinning each TAP's allowed src IP. Tracked separately; non-malicious tenants are safe today.

**Also fixed in the same patch:** the chain-replace bug from round 1 investigation — `nft delete chain` fails silently when the chain still has a jump pointing at it, so old rules + new rules accumulated. Verified live: applying two different policies in sequence on the same sandbox now produces a clean rule-set with only the latest policy's rules.

```
# Before the fix (after two policy applies):
chain egress_dnah_clo_596 {
    ip daddr 0.0.0.0/0 accept    ← from policy 1
    drop
    ip daddr 1.1.1.1 accept       ← from policy 2 — both still in effect, first wins
    drop
}

# After the fix:
chain egress_dnah_clo_290 {
    ip daddr 0.0.0.0/0 drop      ← latest policy only
    accept
}
```

### Doc bug: `mode=deny, cidrs=[0.0.0.0/0]` does NOT kill egress

`apps/api/src/api/sandboxes.ts:1624` says:

```
mode="deny",  cidrs=["0.0.0.0/0"]    deny everything (kill all egress)
```

Per the code in `egress.go`, `mode=deny` means "accept listed CIDRs, drop everything else". So `cidrs=[0.0.0.0/0]` ACCEPTS 0/0 (matches all packets), default-drop never reached — result is "accept everything". The opposite of what the doc says.

The correct "kill all" incantation is `mode=allow, cidrs=["0.0.0.0/0"]` (drop 0/0, default accept; rule matches all → all dropped) OR `mode=deny, cidrs=[]` (no exceptions, default drop).

Test updated to use the correct form. Comment in the API code should be fixed in a follow-up.

## Categories at a glance

### §H — Egress firewall (3/3 PASS after fix)

| Test | Result | Notes |
|---|---|---|
| H.1 default egress reachable | PASS | curl 1.1.1.1 → 301 (baseline) |
| H.2 deny-all blocks egress | PASS | After fix: curl times out (connection blocked) |
| H.3 allow-1.1.1.1-only | PASS | 1.1.1.1 → 301 ✓, 8.8.8.8 → timeout ✓ |

### §I — Per-org sandbox cap / 429 (3/3 PASS)

Provisioned a non-admin org with a real `dnah_live_…` API key. Default cap is 25.

| Test | Result | Notes |
|---|---|---|
| I.1 spawn until 429 | PASS | 25 succeeded, 5 returned 429 with `{count:25,cap:25}` |
| I.2 429 response body shape | PASS | `cap` field present (machine-parseable) |
| I.3 delete-one → next spawn succeeds | PASS | Cap drops within 1 s of host-agent processing the delete |

**Test methodology bug found + fixed:** initially I.3 was deleting `head -1 DEL_FILE`, but DEL_FILE accumulated test sandboxes from all sections including the admin-org §H test. Deleting an admin-org sandbox doesn't affect `org_qa_cap`'s cap count. Now I.3 tracks I.1's cap-org spawns in a separate file.

### §J — Reconciler kill-9 recovery (4/4 PASS)

Spawn → ssh to host → find CH PID → `kill -9` → measure recovery time + capacity release.

| Test | Result | Notes |
|---|---|---|
| J.0 find CH pid | PASS | via `lsof grep cloud-hyp` |
| J.1 SIGKILL | PASS | clean |
| J.2 state → failed-start | PASS | **within ≤5 s** (much faster than OPS.md's ≤150 s ceiling) |
| J.3 cpu_allocated released | PASS | host's cpu_allocated dropped by 1 |

The `watchCHExit` path is doing its job — sub-second detection and capacity release.

### §K — Volume lifecycle (5/5 PASS)

| Test | Result | Notes |
|---|---|---|
| K.0 create volume | PASS | vol_… returned |
| K.1 spawn with volume attached | PASS | mounted at /mnt/data |
| K.2 write + read marker | PASS | data round-trips through guest mount |
| K.3 double-attach rejected | PASS | second sandbox spawn returns "volume not available" |
| K.4 detach + reattach: data persisted | PASS | new sandbox reads the same marker |

Volume lifecycle is solid.

### §L — Pause during running exec (4/4 PASS)

Note: the `/pause` endpoint is currently an **alias for `/stop`** (sets state=stopping, op=sandbox.stop) — not a CH-suspend. The API name is misleading but the behaviour is consistent.

| Test | Result | Notes |
|---|---|---|
| L.1 pause accepted mid-exec | PASS | returned state=stopping (alias behavior) |
| L.2 resume after pause | PASS | returned state=starting |
| L.3 exec returns structured response | PASS | not silently lost |
| L.4 no stuck in_progress commands | PASS | host_command queue clean |

No data loss, no zombie commands. If product wants real CH-pause (memory-resident, sub-second resume) the endpoint would need to change ops; currently the API matches the README's "auto-stop" semantics.

### §M — WebSocket through preview URL (2/2 PASS)

Verified the HMAC-gated proxy correctly forwards `Upgrade: websocket` handshakes.

| Test | Result | Notes |
|---|---|---|
| M.1 WS upgrade with valid HMAC reaches sandbox | PASS | target (python http.server) returns 200; proxy+HMAC+upgrade path OK |
| M.2 WS upgrade with bad HMAC → 404 | PASS | blocked at edge (HMAC check fires before upgrade) |

The dashboard's terminal feature (which uses WS through the same path) is unblocked.

## Files changed

```
hosts/host-agent/cmd/host-agent/egress.go    +14 / −5     egress fix (chain merge + iifname → ip saddr)
verify/qa-adversarial-round2.sh              new file     21 tests, ~430 lines
QA-FINDINGS-ROUND2.md                        new file     this report
```

The egress fix is **live on both prod hosts** (h1, h2). `br_netfilter` is now persisted via `/etc/modules-load.d/daytonah.conf` + `/etc/sysctl.d/99-aegent-cloud-bridge.conf` (defence-in-depth even though the new code doesn't strictly need it).

## What's left for a round 3

The original "next round" list from round 1 had 10 items. Round 2 covered 6. Remaining:

1. **Snapshot signature enforcement** (`AEC_SIG_REQUIRED=1`, restore unsigned should refuse) — requires env flip on prod.
2. **S3 archive corruption** — destructive, do in staging.
3. **Multi-host fork** — currently blocked by the dnah-base snapshot/restore regression; revisit once that's fixed.
4. **DB pool exhaustion** — moderate disruption risk on prod, do off-peak.

The 4 cluster-altering ones above plus a quieter round of: API rate limiting, OAuth flow if any, audit-log completeness, snapshot-template signing key rotation, S3 backup roundtrip with byte-level checksum, host-bootstrap-token replay, edge-proxy connection-pool exhaustion.
