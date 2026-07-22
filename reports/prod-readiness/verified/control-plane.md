# Control-Plane — VERIFIED Production-Readiness Report

**Domain:** apps/api/src — server.ts, api/sandboxes.ts, reconciler.ts, api/hosts.ts,
scheduler.ts, leader.ts, billing.ts, credits.ts, sandboxProxy.ts, claim/concurrency.
**Method:** every finding below was re-traced against the actual source at the cited
`file:line`. The prior review (`01-control-plane.md`) was treated as a hypothesis list.
Severities were re-derived after the evidence test and several were downgraded.

Scale model: Kortix's own prod at launch = hundreds-to-low-thousands of concurrent
sandboxes; GA target = 30–50k live / 100+ hosts; north star = millions.

---

## 1) VERIFIED FINDINGS

| id | severity | status | file:line | one-line evidence |
|----|----------|--------|-----------|-------------------|
| B1 | CRITICAL | PROVEN | billing.ts:214-230, 226-229, 118-158 | `sampleUptime` loops `await emitUptimeRow(...,60)` per running sandbox; hard-coded 60s → under-bills + cadence slips past ~5k running VMs |
| C1 | CRITICAL | PROVEN | sandboxProxy.ts:511-704, 651 | proxy `Promise<Response>` has no timer; `bunConnect` has no `connectTimeout`; a host that connects-then-hangs leaks a socket+promise forever |
| B4 | CRITICAL | PROVEN (absence) / NEEDS-REPRO (exhaustion threshold) | server.ts:743-751, 781; auth.ts:134-136 | authMiddleware runs `authenticateRequest` (a DB SELECT for any `pt_live_`-prefixed bearer) with **no** pre-auth throttle; the only rate limits are post-auth/per-route |
| C2 | CRITICAL | NEEDS-REPRO (infra, out of code scope) | db/client.ts:5-6 | single `DATABASE_URL`, no replica/PITR client; whole CP state in one PG |
| C3 | MAJOR (was CRITICAL) | PROVEN (divergence) | reconciler.ts:255, 264-376; hosts.ts:672-695 | partitioned-but-live host's VMs are failed-over after 10 min → two live copies until reconnect-fence; bounded by staleness gate, 1 sandbox/event, no cross-tenant |
| M1 | MAJOR | PROVEN | sandboxes.ts:665-668 | spawn bucket keyed `spawn:${ip}` only; rotating-IP + valid token defeats it, bounded only by per-org inflight/cap |
| M2 | MAJOR (only w/ 2nd CP) | PROVEN | rateLimit.ts:18; sandboxProxy.ts:152 | token buckets + routeCache are per-process in-memory Maps → N× looser limits + duplicated cache when a 2nd CP is enabled |
| M3 | MAJOR | PROVEN (logic) / NEEDS-REPRO (density) | hosts.ts:678, 710 | `ownedSandboxes.slice(0,2000)` — a host with >2000 live VMs has the overflow treated as phantoms → mis-marked failed-start + capacity dropped |
| M5 | MINOR (was MAJOR) | PROVEN | reconciler.ts:206, 1910-1975 | `reconcileFailedColdBoots` re-drives a returned-`failed-start` cold boot onto a new host → live billable box the caller saw fail; excludes `deleted_at` so NOT a fight-user bug |
| N1 | MAJOR | PROVEN (new) | reconciler.ts:1918-1927 | `reconcileFailedColdBoots` CTE does `DISTINCT ON (sandbox_id) … FROM host_commands` with **no time filter** — full scan+sort of 7 days of create commands every 10s |
| N2 | MAJOR | PROVEN (new) | sandboxes.ts:854-887 | no `Idempotency-Key` on POST /v1/sandboxes; a client retry after a committed-but-timed-out create makes a 2nd VM + 2nd billing stream |
| N3 | MINOR | PROVEN (new) | (no DELETE for audit_events anywhere) | `audit_events` has no retention sweep (host_events does at reconciler.ts:1078) — unbounded table growth |
| REF-L2 | n/a | REFUTED-context | leader.ts:88-131 | leader election is genuinely pooler-safe single-writer; the "dual-CP double-run" risk is ONLY the non-singleton per-CP state in M2, not the singletons |
| REF-CAP | n/a | REFUTED (no bug) | scheduler.ts:25-60; reconciler.ts:1315-1348 | capacity is self-healing: `*_allocated` is overwritten from the live-sandbox SUM every 10s; no permanent cpu_allocated leak/double-count under concurrency |

---

## 2) PER-FINDING EVIDENCE + FIX

### B1 — Billing sampler is O(n) sequential; under-bills and slips cadence at scale — CRITICAL, PROVEN
**Trace.** `sampleUptime` (billing.ts:214) SELECTs every running sandbox, then:
```
226  for (const row of (rows as any[])) {
227    if (row.state === 'running') await emitUptimeRow(row.org_id, row.id, ..., 60).catch(()=>{});
228    if (billStorage) await emitStorageRow(..., 60).catch(()=>{});
229  }
```
Each `emitUptimeRow` (billing.ts:118) does two `INSERT`s (`:124`) then `debitCredits`
(`:157`), which when billing is enforced runs a full `useCredits` transaction
(credits.ts:99-107 → `bumpBalance` UPSERT + ledger INSERT). So ~2–4 **sequential** DB
statements per running sandbox, driven from a single `while(true){…; await
Bun.sleep(60_000)}` loop (billing.ts:37-47). The quantum handed to `emitUptimeRow` is the
literal `60` (billing.ts:227) — there is no elapsed-time term.

Two consequences, both PROVEN from the code:
1. **Cadence slip → under-billing.** With N running sandboxes the cycle is ~N×(2–4)
   statements. At ~1–2 ms/statement the cycle exceeds the 60 s sleep once the loop body
   costs >60 s, i.e. around **~5k concurrent running sandboxes** (60 s ÷ ~4 ms ÷ ~3
   statements). Past that, wall-time per cycle grows but each sandbox is still billed a
   flat 60 s → real uptime is under-charged by (actual_cycle_seconds / 60). At the 30–50k
   GA target this is a ~3–5× under-charge.
2. **Enforcement lag.** `evaluateSpendLimits` / `evaluateUserSpendLimits` and per-org
   debit run *after* the uptime loop each cycle (billing.ts:41-44). A slow loop delays
   spend-cap detection by minutes; the only hard stop is the per-spawn `creditGateBlocked`
   gate (sandboxes.ts:838), which blocks *new* spawns, not runaway existing usage.

**Fix.** Replace the per-row loop with set-based writes carrying **actual elapsed
seconds** so a slow/skipped cycle self-corrects:
- Two `INSERT INTO billing_events (…) SELECT …, EXTRACT(EPOCH FROM now() -
  GREATEST(last_sampled_at, started_at)) * cpu / ram … FROM sandboxes WHERE
  state='running' AND deleted_at IS NULL AND (metadata->>'pool') IS DISTINCT FROM 'true'`.
- Add a `sandboxes.last_sampled_at timestamptz` column, `UPDATE … SET last_sampled_at =
  now()` in the same tx; the elapsed term is `now() - last_sampled_at` (or `started_at` on
  first sample) so no fixed quantum.
- Drive the enforced-org debit as one grouped `UPDATE credit_accounts … FROM (SELECT
  org_id, SUM(cost) … GROUP BY org_id)`. Keeps the ledger-append invariant by writing a
  single summarized `usage` row per org per cycle.
This turns ~150k statements into ~3–4.
**Effort:** M (<2d incl. migration + read-back compat — read paths already handle
mixed `ram_mb`/`ram_gib` rows). **Fix risk:** medium (billing correctness; needs the
`last_sampled_at` backfill to default to `started_at` so the first post-deploy cycle
doesn't bill a huge catch-up — clamp elapsed to ≤2× cycle).
**Verify:** unit-test that a 300 s simulated cycle bills 300 s not 60 s; load-test the
sampler at 20k synthetic running rows and assert cycle wall-time <5 s and
`SUM(quantity)` matches wall-clock uptime within 1%.

### C1 — Sandbox proxy has no upstream timeout → one wedged host leaks CP sockets — CRITICAL, PROVEN
**Trace.** `proxySandboxRequest` (sandboxProxy.ts:443) returns a `new Promise` (`:511`)
that resolves ONLY from: `finishHeaders` after `data` (`:675`), socket `close` (`:677`),
socket `error` (`:681`), or `connectPromise.catch` for a synchronous connect reject
(`:698-703`). There is **no `setTimeout`** anywhere in the promise, and `bunConnect`
(`:651`) is called with no `connectTimeout`/idle-timeout option. If a host completes the
TCP handshake (`open` fires, request is written at `:656-657`) but the guest/edge then
hangs and sends no response bytes and never closes the socket, then `data`/`close`/`error`
never fire → the promise never resolves and the upstream socket is never torn down. The
WS leg is *documented* as having no dial timer (`:276-278`) — the same gap exists on the
HTTP leg but is undocumented.

`Bun.serve({ idleTimeout: 60 })` (server.ts:1352) drops the *client* connection after 60 s
idle, but nothing aborts the still-pending handler promise or the upstream `Bun.connect`
socket (no `AbortSignal` is wired to the upstream, and no `Response`/`ReadableStream`
exists yet in the pre-header hang, so the `cancel(){ sock?.end?.() }` at `:621` never
runs). Every request to any sandbox on the wedged host leaks one FD + one closure until
process restart.

**Blast radius:** starts as "one host's sandboxes hang," escalates to CP-wide FD/socket
exhaustion → all proxied traffic fails. Data-path outage from one bad host.
**Fix.** Add a single overall deadline + a header-arrival deadline:
```ts
const HARD_MS = +(process.env.PT_SBX_PROXY_TIMEOUT_MS ?? 30000);
const HDR_MS  = +(process.env.PT_SBX_PROXY_HEADER_MS  ?? 10000);
const deadline = setTimeout(() => { if (!resolved){ resolved=true; resolve(notFound('upstream-timeout',504)); } try { sock?.end?.(); } catch {} }, HARD_MS);
// separate header timer cleared in finishHeaders; on body progress reset a rolling idle timer.
```
Clear all timers on resolve/close/error. Also pass `connectTimeout` to `bunConnect`. For
long-lived streams, reset the idle timer on each `feedBody` so a legitimately slow
download isn't cut. Mirror the same guard onto the WS path (a bounded connect timer that
closes the client 1011 if the upstream WS never opens).
**Effort:** S (<½day). **Fix risk:** low (timer logic; main care is not cutting long
streams — use idle-reset not absolute cap on the body phase).
**Verify:** point a sandbox route at a netcat listener that accepts then goes silent;
assert the request 504s within HARD_MS and `lsof`/`/proc/self/fd` count returns to
baseline. Add a regression test with a mock socket that never emits `data`.

### B4 — No pre-auth rate limit; every /v1 & /internal request does a DB query before any throttle — CRITICAL, PROVEN (absence) / NEEDS-REPRO (exhaustion)
**Trace.** The `/v1/*` and `/internal/*` chains start with `authMiddleware`
(server.ts:781, 848), which unconditionally calls `authenticateRequest`
(server.ts:747). For any bearer of shape `pt_live_<a>_<b>` that reaches `authenticate`
(auth.ts:134), the code runs `db.select().from(apiKeys).where(prefix=…, revokedAt is
null)` (auth.ts:135) **before** returning 401. A `grep` of `rateAllow` shows every use is
either post-auth per-org (`ckout:`/`ckstat:` in api/billing.ts, `exec:`/`snapshot:` in
sandboxes.ts) or a per-route per-IP bucket inside a specific handler (`contact:`,
`spawn:`). There is no `app.use` global limiter and no limiter before `authenticateRequest`.

An unauthenticated flood of `Authorization: Bearer pt_live_x_y_z` requests therefore each
costs ≥1 indexed DB SELECT with zero throttle. The pool is `max:64` (db/client.ts:25);
postgres-js queues beyond that (db/client.ts:97-99 explicitly warns on a growing queue).
Sustained auth-lookup load competes with host heartbeats, the reconciler, and real user
work for those 64 connections and the in-process queue, degrading the whole CP.

**Severity call.** The *absence* is PROVEN. Whether it reaches hard pool exhaustion vs.
"just" latency amplification depends on request concurrency and query latency
(NEEDS-REPRO). If a Cloudflare/Caddy edge rate limit is in front (the code reads
`cf-connecting-ip`, implying CF), that mitigates the internet-facing case → CRITICAL. If
there is no edge limit, treat as BLOCKER.
**Fix.** Add a global per-IP pre-auth bucket as the very first `/v1/*` and `/internal/*`
middleware (before `authMiddleware`), e.g. `rateAllow('pre:'+clientIp, 50, 100)` → 429.
Cheap, in-memory, already have the primitive. Additionally: return 401 for malformed
bearer *before* the DB hit where possible (a token that doesn't match the exact
`pt_live_` length/segment shape need not query). Belt-and-braces: confirm an edge WAF rate
limit exists and document it as a launch gate.
**Effort:** S. **Fix risk:** low (must exempt host-agent heartbeat IPs / ADMIN_TOKEN or
size the bucket for their real RPS, else you throttle the fleet's own control traffic —
key the pre-auth bucket generously and rely on the edge for the hard cap).
**Verify:** load-test 5k rps of bogus `pt_live_` bearers; assert `pg_stat_activity` for
`platinum-cp-*` stays well under 64 and p99 of a concurrent legit request stays flat.

### C2 — Postgres is an unreplicated SPOF, manual recovery — CRITICAL, NEEDS-REPRO (operational)
**Trace.** `db/client.ts:5-6` — one `DATABASE_URL`, no replica/failover client. All CP
state (sandbox rows, capacity ledger, credit balances, billing_events, leader_lease) is in
this one PG. This is an infra/ops finding, not app code; confirmed by the DB reports.
**Fix (ops):** enable WAL archiving / PITR or move to a managed PG with automated backups +
a standby; target RPO ≤ minutes; rehearse restore. **Effort:** L (ops). **Verify:** kill
the primary in staging, restore, measure RPO/RTO.

### C3 — Partition failover can run two live copies of a sandbox — MAJOR (downgraded), PROVEN (divergence)
**Trace.** A host merely partitioned from the CP (still serving users via its own
`public_ip`) is marked `lost` after 5 min (reconciler.ts:119-124), and after the 10-min
`HOST_LOST_GRACE_MS` (reconciler.ts:255) its sandboxes are rescheduled onto a fresh host +
`restore_from_backup` enqueued (reconciler.ts:328-366). The original VM keeps running on
the partitioned host until it reconnects and its VMs are computed `stale` (owned but no row
with `host_id=me`) and told to kill (hosts.ts:672-695). During the partition window there
are two live copies with the same sandbox identity.

**Downgrade rationale (why not CRITICAL):** the divergence is bounded by the
`BACKUP_STALE_MULTIPLIER` gate (reconciler.ts:287-326) — a backup older than 1.5× interval
refuses to restore and flips to `failed-start` instead of silently resurrecting stale
state; only one sandbox is affected per event; no cross-tenant impact; and fencing IS
correct on reconnect. The "backup-key overwrite" sub-claim from the prior review is
REFUTED-as-mitigated: backups are CP-command-driven and a partitioned host cannot poll new
commands, so it cannot race a new backup to the same key.
**Fix.** Add a generation/epoch fence token on the sandbox that the host-agent must present
on rootfs write/backup, so the stale copy is rejected at the storage layer, not just killed
on reconnect. Minimum: emit a `host_events` split-brain marker when a returning host is
fenced. **Effort:** M–L. **Fix risk:** medium (touches host-agent write path).
**Verify:** partition a host with `iptables` (keep it serving), let failover fire, confirm
the returning host's writes to S3/backup are refused by epoch and a split-brain event is
recorded.

### M1 — Spawn rate limit is per-IP only — MAJOR, PROVEN
**Trace.** sandboxes.ts:668 keys the bucket `spawn:${ip}`. The only per-org bound is the
in-tx sandbox cap + `inflight` cap (sandboxes.ts:876-884). A valid-token attacker rotating
source IPs defeats the IP bucket; each attempt still takes the per-org advisory lock
(sandboxes.ts:860) and runs the count/inflight/placement queries even when it 429s on cap —
DB/scheduler pressure. **Fix.** Add `spawn-org:${auth.orgId}` bucket before the IP bucket
(~3 lines). **Effort:** S. **Verify:** unit test that N spawns from N IPs, one org, get
throttled by the org bucket.

### M2 — Rate limits + route cache are per-CP — MAJOR (only when a 2nd CP is enabled), PROVEN
**Trace.** rateLimit.ts:18 `buckets` and sandboxProxy.ts:152 `routeCache` are
per-process Maps. The leader machinery (leader.ts) is already built for a 2nd CP; when one
is turned on, every limit becomes N× looser and each CP keeps its own route cache.
**Fix.** Move token buckets to a shared store (Redis or PG-backed counters) before enabling
a 2nd API-serving CP; document the coupling in OPS. **Effort:** M. **Verify:** run 2 CPs,
confirm aggregate limit == configured, not 2×.

### M3 — `ownedSandboxes.slice(0,2000)` mis-reaps live VMs beyond 2000/host — MAJOR, PROVEN (logic) / NEEDS-REPRO (density)
**Trace.** hosts.ts:710 `(body.ownedSandboxes||[]).slice(0,2000)` in the phantom path;
the phantom query (hosts.ts:713-720) selects `state='running' … NOT (id = ANY(owned))`.
When a host reports >2000 live VMs, the sliced-off overflow is absent from `owned` and thus
matches the phantom predicate → marked `failed-start`, `stopped_at=NOW()`, and capacity
released (hosts.ts:727-744). Corrected mechanism (vs prior "killed as phantoms"): the VM is
NOT told to die (the stale set at hosts.ts:678 is also computed from the truncated `owned`,
so it never includes the overflow), so the guest keeps running while its DB row reads
`failed-start` and its capacity is permanently dropped by the 10 s recompute
(reconciler.ts:1324 excludes `failed-start`) → silent overcommit + a user-facing
"failed" box that is actually alive.
**Reachability:** requires >2000 live VMs on one host. The disk-overcommit reality noted in
scheduler.ts:104 (~35 fat boxes/host) makes this far off today, but reachable on
high-core, small-VM hosts at the millions target.
**Fix.** Raise/remove the cap, or have the agent send `truncated:false` + a total count and
only run the phantom reap when the reported set is known-complete; never treat a truncated
list as authoritative for reaping. **Effort:** S (CP) + S (agent field). **Verify:** unit
test heartbeat with 2500 owned → assert zero phantoms flagged.

### M5 — Reconciler re-drives returned-`failed-start` cold boots — MINOR (downgraded), PROVEN
**Trace.** reconciler.ts:1910-1975 re-drives `failed-start` rows whose latest `sandbox.create`
is terminal + retryable onto a new host up to `PT_BOOT_MAX_ATTEMPTS`, within a 10-min
window. It excludes `deleted_at IS NOT NULL` (the CTE `WHERE s.deleted_at IS NULL`), so a
user delete is respected — **not** a fight-the-user bug. Residual issue: a caller who
received `failed-start` may end up with a live, billable box. This is a deliberate
"never-502" feature; severity is a billing/UX surprise only → MINOR.
**Fix.** Surface the retried→running transition via webhook/state so the SDK converges, or
make the re-drive opt-in. **Effort:** S.

---

## 3) NEW FINDINGS (not in the first review)

### N1 — `reconcileFailedColdBoots` scans all of `host_commands` every 10 s — MAJOR, PROVEN
**Trace.** reconciler.ts:1918-1927:
```
WITH latest AS (
  SELECT DISTINCT ON (sandbox_id) sandbox_id, op, status, error_message
    FROM host_commands
   WHERE sandbox_id IS NOT NULL AND op IN ('sandbox.create','sandbox.restore_clone')
   ORDER BY sandbox_id, created_at DESC
) …
```
There is **no time filter** on the CTE — the outer query's `s.stopped_at > NOW() -
INTERVAL '10 minutes'` bounds the *sandboxes* join, but `latest` first materializes a
`DISTINCT ON … ORDER BY sandbox_id, created_at DESC` over every create/restore command in
the table. `host_commands` is retained 7 days (reconciler.ts:715-717), so at the GA/millions
create rate this CTE sorts millions of rows **every 10 s** (CYCLE_MS, reconciler.ts:42),
inside the single-threaded reconciler cycle that also runs the capacity recompute and ~10
other sweeps. This is a hard scale cliff — the reconciler cycle time blows past 10 s and
every downstream sweep (failover, phantom, capacity heal) starves.
**Fix.** Add `AND created_at > NOW() - INTERVAL '15 minutes'` to the CTE (the outer filter
already restricts to boxes that stopped in the last 10 min, so older commands are
irrelevant), and add a partial index `host_commands (sandbox_id, created_at DESC) WHERE op
IN ('sandbox.create','sandbox.restore_clone')`. **Effort:** S. **Fix risk:** low.
**Verify:** `EXPLAIN ANALYZE` before/after at 1M-row `host_commands`; assert the CTE goes
from seq-scan+sort to index scan and cycle wall-time drops.

### N2 — No `Idempotency-Key` on POST /v1/sandboxes → retry double-creates — MAJOR, PROVEN
**Trace.** The spawn tx (sandboxes.ts:854-887) generates a fresh `sbxId` and INSERTs; the
per-org advisory lock (`:860`) serializes but does not dedupe. A client that times out on a
committed create and retries makes a second VM with a second billing stream. **Fix.** Accept
an `Idempotency-Key` header; store `(org_id, key) → sandbox_id` with a UNIQUE constraint and
return the existing row on replay. **Effort:** M. **Verify:** fire two identical creates with
the same key concurrently → assert one sandbox, one create billing event.

### N3 — `audit_events` has no retention sweep — MINOR, PROVEN
**Trace.** `host_events` is swept (reconciler.ts:1078) and `host_commands` is swept
(reconciler.ts:715), but a repo-wide search finds no `DELETE FROM audit_events`. At the
documented ~1M rows/day this grows unbounded. **Fix.** Add a per-org-capped +
platform-indefinite retention sweep (the comment at reconciler.ts:711-712 already describes
the intended policy — it just isn't implemented). **Effort:** S.

---

## 4) REFUTED / CONFIRMED-STRONG (do not spend team time here)

- **REF-CAP — "cpu_allocated leaks/double-counts under concurrency": REFUTED.**
  `scheduler.ts:25-60` (inline, on 503) and `reconciler.ts:1315-1348` (every 10 s) both
  overwrite `*_allocated` from `SUM(live sandboxes)` with an identical exclusion set
  (`failed-start/archived/archiving/stopped/deleted`). Placement increments
  (scheduler.ts:263-273) are advisory and serialized by `FOR UPDATE` on the host row. Any
  transient over/under-count self-heals within 10 s. This is the system's best property.
- **REF-L2 — "two CPs double-run singletons": REFUTED.** `leader.ts:88-104` is a renewable
  DB-lease UPSERT gated on `holder = SELF OR expires_at < now()`, all expiry on the DB clock,
  self-fencing exit on lost lease (`:122-127`). It correctly gates billing/status/webhook/GC
  (global) and reconciler/probe/seedBaker (region) at server.ts:1331-1341. The real 2-CP risk
  is only the per-CP in-memory state in M2.
- **Credit ledger is double-grant-safe: CONFIRMED.** `addCredits` claims the ledger row
  first with `ON CONFLICT (stripe_event_id) DO NOTHING` (credits.ts:62-73); Stripe
  redelivery is a no-op. `bumpBalance` + ledger append are one tx (credits.ts:99-107).
- **Reconciler reap safety: CONFIRMED.** Failover only touches `state='lost'` hosts past a
  10-min grace; phantom/stale reaps have a 60 s grace and leave visible `failed-start`
  tombstones (never `deleted_at` on a phantom); coldboot re-drive excludes `deleted_at`.
  No user-fighting path was constructible except the bounded C3 and the density-gated M3.

---

## 5) DOMAIN SCALE CEILING (where control-plane breaks as sandbox count grows)

| mechanism | breaks at | why |
|-----------|-----------|-----|
| Billing sampler (B1) | **~5k concurrent running sandboxes** | sequential per-row loop exceeds the 60 s cadence → silent under-billing + enforcement lag |
| `reconcileFailedColdBoots` CTE (N1) | **~1M rows in host_commands** (≈ sustained high create rate over 7 d) | untimed `DISTINCT ON … ORDER BY` full-scans+sorts the table every 10 s inside the reconciler cycle → cycle blows past CYCLE_MS, starving failover/phantom/capacity heal |
| Reconciler cycle as a whole | **10s of thousands of live sandboxes** | `cycle()` runs ~15 sequential full-table sweeps + a `SUM…GROUP BY host_id` capacity recompute over all live sandboxes every 10 s; single reconciler per region, no sharding |
| Pre-auth DB load (B4) | **any sustained hostile RPS** | no throttle before the auth DB lookup; pool `max:64` + in-process queue is the only backstop |
| Per-IP spawn limit (M1) | **first abusive tenant** | per-IP, not per-org; a rotating-IP tenant reaches the scheduler/DB directly |
| Phantom truncation (M3) | **>2000 live VMs on one host** | fixed `slice(0,2000)` mis-reaps the overflow |
| Per-CP limits/cache (M2) | **the moment a 2nd CP is enabled** | in-memory Maps don't coordinate across CPs |

**Bottom line:** the concurrency core (spawn claim, capacity self-heal, leader election,
credit ledger) is correct and scales. The domain's true ceiling is the **single-threaded
reconciler cycle + the O(n) billing sampler**, both of which start degrading in the
low-thousands-to-~5k concurrent-sandbox range — well below the 30–50k GA target — and N1
adds a second, retention-driven cliff independent of live count. B1 + N1 must be fixed
before scaling past a few thousand live sandboxes; C1 + B4 before opening the data path and
API to hostile traffic.
