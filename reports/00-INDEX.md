# Platinum Reliability Reports — Master Index

FAA-grade audit across the platform, scoped to 10 k users / 30–50 k peak live sandboxes / ~100 hosts.

Each report follows the same structure:
- **TL;DR** with top 5 surgical fixes (file:line, effort)
- **Failure-mode inventory** (numbered, with root cause and current mitigation)
- **Top admin-UI gaps** (what a 2 am on-call engineer must see/click)
- **Surgical fix details** with code pointers
- **E2E verification plan**

No new daemons, no new services, no new queues. Every fix reuses existing tables (`host_events`, `audit_events`, `host_commands`, `sandboxes`, `apiKeys`) or adds a single column / partial index.

---

## Reports

| # | Report | Top finding | Highest-leverage fix |
|---|---|---|---|
| [01](01-spawn-path.md) | Spawn path | Org-quota TOCTOU + IP-only rate limit | Move advisory lock before quota read; add org-rate bucket |
| [02](02-host-lifecycle.md) | Host lifecycle | `host_recovered` silently dropped on insert failure | Idempotent `host_recovered` (NOT EXISTS in 1 h window) |
| [03](03-storage-templates.md) | Storage & templates | Hung CAS materialize blocks all followers forever | Singleflight context timeout |
| [04](04-network-proxy.md) | Network & proxy | Non-atomic egress nft swap; per-sandbox stream cap missing | `nft -f -` atomic ruleset; concurrent-stream cap |
| [05](05-database.md) | Database & retention | `host_events` correlated subquery N×scan in topology | Pre-aggregate + partial indices |
| [06](06-rate-limit-fairness.md) | Rate limit & fairness | No per-key cap; `x-forwarded-for` trust loose | Per-key bucket; prefer `x-pt-peer-ip` |
| [07](07-admin-observability.md) | Admin UI gaps | Unstable hosts + stuck spawns invisible at 2 am | Red badge on Hosts list + new "Stuck Spawns" tab |
| [08](08-warm-pool.md) | Warm pool | Serial new-host snapshot build; builder-timeout CH leak | Parallel build; wait for `sandbox.delete` |
| [09](09-migration-ha.md) | Migration & HA | Restore is single-shot, kernel mismatch = total loss | Cross-host restore retries + backup staleness gate |
| [10](10-security-auth.md) | Security & auth | Host `host:*` key never rotates; `ADMIN_TOKEN` cross-org silent | Host key rotation + audit-log admin token use |

---

## Cross-cutting themes

### 1. Observability into events that already exist
Most "blind spots" are queryable today from `host_events` + `host_commands` + `sandboxes`. The work is admin-UI surfacing, not new data pipelines.

### 2. Idempotency over correctness-by-luck
`host_recovered`, bootstrap-token consume, host_command enqueue, snapshot verify — all of these have at least one failure mode that today depends on "the right ordering" instead of "any ordering". Idempotent inserts / atomic transactions / dedup checks close them.

### 3. Fail-closed defaults
`COALESCE(cpu_used_pct, 0)`, host-agent missing fields, snapshot signature on non-/restore paths — multiple places fail open. Flip them to fail-closed.

### 4. Reuse `host_events` for every operator timeline
Every report's admin-UI gap is "show me the timeline of this thing". `host_events` already exists with severity + context. Add new `kind` values (`warm_pool_phase`, `template_evicted`, `host_flapping`, `rate_limited`, `restore_started`, `restore_failed`) instead of new tables.

### 5. Surgical, not architectural
No fix in any report introduces a new daemon, queue, or service. Largest items are: one column + migration, one new admin endpoint, one tx wrapper, one index. Everything fits inside the existing CP / host-agent / Drizzle / Bun stack.

---

## Master action list (highest-impact, smallest blast)

Order by ROI (impact × inverse-effort), tracked across the 10 reports:

### Week 1 — bleed-stopping (must-ship before scaling)
1. **Idempotent `host_recovered`** ([02] fix 1) — stops the bug verified in chaos tests.
2. **Builder `sandbox.delete` await** ([08] fix 4, [03] fix 4) — closes the verified waw-3 CH-zombie leak.
3. **Singleflight timeout in CAS materialize** ([03] fix 1) — one hung S3 call no longer wedges the cluster.
4. **`max_request_body_size: 1 MB`** ([06] fix 3) — slow-loris closure, one line.
5. **Audit-log 429s + `ADMIN_TOKEN`** ([06] fix 4, [10] fix 3) — forensic visibility, no new tables.

### Week 2 — fairness & gates
6. **Org+route rate bucket** ([01] fix 2) — closes stolen-key burst path.
7. **CPU-unknown → fail-closed** ([01] fix 3) — stops old-agent hosts winning bids.
8. **Advisory lock before quota read** ([01] fix 1) — closes parallel-spawn over-cap TOCTOU.
9. **Per-key spawn cap** ([06] fix 1) — second layer on stolen-key blast.
10. **Trust `x-pt-peer-ip`** ([06] fix 2) — header-spoof closure.

### Week 3 — failover quality
11. **Failover retries across hosts** ([09] fix 1) — kernel mismatch no longer = total loss.
12. **Backup staleness gate** ([09] fix 2) — no silent stale-restore.
13. **S3 restore timeout** ([09] fix 3) — no "stuck restoring forever".
14. **Atomic bootstrap-token consume** ([02] fix 4, [10] fix 2) — replay closed.
15. **Reaper for builders on lost hosts** ([02] fix 2) — capacity unstuck.

### Week 4 — admin UI surge
16. **Unstable-host red badge + click-to-events** ([07] add 1).
17. **Stuck-spawns tab** ([07] add 2).
18. **Per-org activity table** ([07] add 3).
19. **Hosts list: hb_age_s + drain queue** ([07] add 4).
20. **Templates: p99 + eviction panel** ([07] add 5).

### Slower (still surgical)
- Partial indices on sandboxes / hosts ([05] fixes 1+2).
- `DISTINCT ON` → `ROW_NUMBER()` for backup-due ([05] fix 3).
- Pre-aggregate error counts in topology ([05] fix 4).
- Atomic nftables ruleset on egress update ([04] fix 1).
- Per-sandbox stream cap ([04] fix 2) + WS backpressure ([04] fix 3) + chunk-parse deadline ([04] fix 4).
- `verifyRequired()` on every restore path ([10] fix 4).
- Host key rotation ([10] fix 5).
- API key salt ([10] fix 1).

---

## What is NOT in these reports (deliberate)

- **Multi-CP HA** — documented as caveat in `rateLimit.ts`; design separately.
- **PG PITR / WAL archive** — operational, not app code; flagged in [05].
- **External alerting** — outside scope (PagerDuty/Slack wiring is OPS).
- **New service decomposition** — explicitly rejected by the "no architectural complexity" constraint.
- **vsock RPC per-sandbox token** — security improvement but bigger than surgical; tracked in [10] as "out-of-scope-for-this-app".

---

## Verification protocol

Every fix in every report has a 1-5 step E2E test. Suggested ship cadence:
1. Land fix → green CI.
2. Deploy to staging → run the E2E from the report.
3. Watch `host_events` and `audit_events` for the expected new rows.
4. Ship to prod behind the env flag (every fix is env-gated where behavior changes).
5. Flip the env flag on; watch the admin-UI panel for 24 h.

---

Last updated: 2026-05-25.
