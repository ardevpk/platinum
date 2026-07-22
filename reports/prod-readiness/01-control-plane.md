# 01 — Control-Plane Production-Readiness Review

**Reviewer stance:** skeptical principal infra engineer, launch-blocking bar ("would I bet
the company on this at scale"). Method: read the source, traced the code paths, verified
against the existing `reports/*.md` and `research/*.md` (used as intent map, not trusted).
Scale model taken from the repo's own reports: ~10k users, 30–50k peak live sandboxes,
100+ hosts, multi-CP HA on the roadmap.

Each finding is labelled **PROVEN** (I traced the exact code path) or **SUSPECTED** (looks
wrong, couldn't fully confirm end-to-end within this pass).

---

## Verdict

This is a genuinely well-engineered control plane. The spawn/claim/capacity core is
concurrency-correct in the places that matter, and the failure-handling is visibly
incident-driven (almost every guard cites the outage that produced it). The single biggest
strength is that **capacity accounting is self-healing**: `cpu/ram/disk/gpu_allocated` are
treated as a hint that the 10 s `reconcileHostCapacity` sweep (`scheduler.ts:25-60`,
mirrored in the reconciler) overwrites from the authoritative live-sandbox set. A leaked or
double-counted allocation therefore converges within ~10 s instead of leaking forever — this
is the right architecture and it defuses an entire class of "cpu_allocated drift" bugs.

What is **not** yet at "bet the company at 30–50k sandboxes" bar: the billing/enforcement
sampler is O(n) sequential and cannot complete a cycle at target scale; the sandbox data-path
proxy has no upstream timeout (a single wedged host can exhaust CP sockets); and the DR
posture for Postgres is manual. None of these are architectural dead-ends — all have surgical
fixes — but they are the things that page you at 3am.

**Well-built, credit where due:**
- **Leader election** (`leader.ts`) — pooler-safe renewable DB lease, correct scope split
  (`global` exactly-once vs `region:<x>` per-region), DB-clock expiry (no node-clock skew),
  self-fencing exit on lost lease. This is textbook and it correctly gates the reconciler,
  billing sampler, status sampler, webhook retry, and CAS GC (`server.ts:1331-1341`). Two CPs
  will not double-run these singletons. **PROVEN.**
- **Spawn transaction** (`sandboxes.ts:855-1109`) — per-org advisory lock is taken *first*
  inside the tx (`:860`), then cap + inflight read, then placement + INSERT + host-command
  enqueue, all atomic, with `withRetry` for 40P01/40001 and vsock-cid 23505. The old TOCTOU
  the reports flagged (lock after cap read) is **fixed** in the current source. **PROVEN.**
- **Credit ledger** (`credits.ts`) — idempotent grants keyed on `stripe_event_id`
  (`:62-78`), atomic ledger-row + balance move, `FOR UPDATE` serialization, `negative_since`
  grace clock. Stripe redelivery cannot double-grant. **PROVEN.**
- **Reconciler reap safety** — mass-guest-dead circuit breaker (`reconciler.ts:461-498`),
  host-unreachable suppression (`:504-510`), in-flight-exec/snapshot exclusions
  (`:415-422`, `:388-394`), and the deliberate "no `deleted_at` on phantom reap, leave a
  visible tombstone" rule (`:516-531`) are all scarred-by-incident and correct. A wrongly
  reaped VM stays visible instead of vanishing. **PROVEN.**
- **Host-loss fencing** — when failover moves `host_id` to a new host, a returning
  partitioned host's heartbeat computes its VM as `stale` (owned but no row with
  `host_id = me`) and is told to kill it (`hosts.ts:672-695`). Split-brain is fenced on
  reconnect. **PROVEN.**

---

## BLOCKER

### B1 — Billing/enforcement sampler is O(n) sequential; cannot complete a 60 s cycle at target scale → silent under-billing + delayed spend enforcement
**PROVEN.** `billing.ts:214-230` (`sampleUptime`), driver loop `billing.ts:37-47`.

`sampleUptime` SELECTs every running sandbox, then loops **sequentially** with `await
emitUptimeRow(...)` per row (`:226-229`). Each `emitUptimeRow` does 2 `INSERT`s
(`:124-149`) plus a `debitCredits` → `useCredits` transaction when billing is enforced
(`:157`, `credits.ts:99-107`). At the repo's own stated 30–50k live sandboxes that is
100k–150k **sequential** DB round-trips per cycle. At even 1–2 ms/round-trip the cycle takes
100–300 s — it structurally cannot finish inside the `Bun.sleep(60_000)` cadence.

Two concrete consequences:
1. **Under-billing (money).** `emitUptimeRow` is called with a hard-coded `60` seconds
   (`billing.ts:227`) on the assumption the loop runs once per minute. When the loop actually
   takes 300 s, you bill 60 s for 300 s of real uptime → **~5× under-charge**. This is a
   fixed-quantum sampler with no elapsed-time term.
2. **Enforcement lag.** `evaluateSpendLimits` / `evaluateUserSpendLimits` and per-org credit
   debit run *after* the uptime loop each cycle (`:41-44`). A stalled loop means spend limits
   and balance draw-down lag by minutes, so an org can overspend well past its cap before the
   sweep catches up. (The per-request `creditGateBlocked` gate at `sandboxes.ts:838` is the
   only hard stop, and it only blocks *new* spawns, not runaway existing usage.)

**Blast radius:** whole fleet; revenue correctness + spend-cap containment. Not an outage —
degrades silently, which is worse for a billing system.

**Fix:** replace the per-row loop with a single set-based write —
`INSERT INTO billing_events (...) SELECT ... FROM sandboxes WHERE state='running' AND ...`
for the cpu and ram rows (two `INSERT…SELECT`s), and drive the credit debit as one
`UPDATE credit_accounts … FROM (SELECT org_id, SUM(cost) …)` grouped by org. Carry the
**actual elapsed seconds** since each sandbox's last sample (from `MAX(ts)` per sandbox or a
`last_sampled_at` column) instead of the hard-coded `60`, so a slow/skipped cycle self-corrects
instead of under-billing. This turns the cycle from 150k statements into ~3.

> Note: at *today's* small scale this is invisible and the code is correct. It is a
> launch-blocker specifically against the 30–50k-sandbox GA target the reports assume.

---

## CRITICAL (launch with pager risk)

### C1 — Sandbox data-path proxy has no upstream connect/read timeout → one wedged host can exhaust CP sockets/promises
**PROVEN.** `sandboxProxy.ts:511-704`, `bunConnect` at `:651` (no `connectTimeout`), no idle
deadline anywhere in the promise.

The raw-socket proxy resolves its `Promise<Response>` only from socket callbacks: headers
parsed, socket `close`, or socket `error` (`:677-703`). There is **no timer**. If a host
completes the TCP handshake but the guest/edge then hangs and never sends response headers and
never closes (host under memory pressure, edge-proxy wedged, guest kernel-stalled), the promise
**never resolves** and the upstream socket is never torn down. `Bun.serve idleTimeout:60`
(`server.ts:1352`) will drop the *client* connection after 60 s, but the abandoned handler
promise and the upstream `Bun.connect` socket persist (no `AbortSignal` is wired to the
upstream). Under a sustained single-host hang, every request to sandboxes on that host leaks a
socket/FD + a pending promise on the CP.

**Blast radius:** starts as "one host's sandboxes hang," escalates to **whole-CP** FD/socket
exhaustion → every proxied request fails → fleet-wide data-path outage from one bad host. This
is exactly the "single slow host stalls the whole request path" class.

**Fix:** add `connectTimeout` to `Bun.connect` and an overall deadline timer (e.g. a
`setTimeout` that, if `!resolved`, resolves a 504 and calls `sock?.end?.()`), plus a
header-arrival deadline (headers must arrive within N s of connect). Reset on body progress for
long streams. Without this there is no backpressure against a wedged upstream.

### C2 — Postgres is an unreplicated SPOF with manual, hours-RPO recovery
**SUSPECTED (infra, corroborated by code + reports).** `db/client.ts` (single `DATABASE_URL`,
no read-replica/failover client); reports `05-database.md#17` and `09-migration-ha.md#7`
both flag "no PITR / WAL archive, RPO on PG disk failure = hours, manual `pg_dump`."

The entire control plane — sandbox state, capacity ledger, credit balances, billing events,
leader lease — lives in one Postgres. Loss of the PG disk with only periodic `pg_dump` means
hours of RPO and a manual restore runbook. For a platform running Kortix's own production
agents, "we lost the last N hours of every sandbox's state and all billing since the last dump"
is a company-level event.

**Blast radius:** whole fleet; data loss. **Fix (operational, outside this app):** enable WAL
archiving / PITR (or a managed PG with automated backups + a standby), target RPO ≤ a few
minutes, and rehearse the restore. This is a launch gate for a data-durability-critical
service even though it is not an app-code change.

### C3 — Host-loss auto-failover can run a second live copy of a sandbox during a CP↔host partition
**PROVEN (divergence) / SUSPECTED (backup-key corruption).** `reconciler.ts:241-376`
(failover), fencing at `hosts.ts:672-695`.

A host that is merely **partitioned from the CP** (still up, still serving users directly via
`host.public_ip`) is marked `lost` after 5 min (`reconciler.ts:119-124`) and, after the 10 min
grace, its sandboxes with a backup are rescheduled onto a fresh host and restored from S3
(`:328-366`). The original VM keeps running on the partitioned host until it reconnects and is
fenced (`hosts.ts:672-695`). During the partition window there are **two live VMs with the same
sandbox identity**. Fencing is correct *on reconnect*, but the window is unbounded by the length
of the partition.

- **Divergence (proven):** the restored copy starts from a backup up to `backup_interval_min`
  stale; work done on the original copy after the last backup is lost. Bounded by the staleness
  gate (`:287-326`) but real.
- **Backup-key overwrite (suspected):** if the partitioned host had an in-flight/queued backup
  to the same `backup_s3_key`, it could race the restore's source. Not confirmed — backups are
  CP-command-driven and a partitioned host can't poll new commands, which mitigates it.

**Blast radius:** one sandbox per event; data divergence, no cross-tenant impact. **Fix:** add a
generation/epoch fence token to the sandbox that the host-agent must present on write/backup, so
the stale copy is refused at the storage layer, not just killed on reconnect. At minimum emit a
`host_events` split-brain marker when a returning host is fenced (report 09 recommends this and
it is not yet implemented).

---

## MAJOR

### M1 — Spawn rate limit is per-IP only; a stolen key from rotating IPs bypasses it
**PROVEN.** `sandboxes.ts:665-681` keys the bucket `spawn:${ip}` only. `rateLimit.ts:18` is an
in-memory Map. The only per-org throttle is `PT_ORG_MAX_INFLIGHT` counted in-tx
(`sandboxes.ts:878-884`), which only counts `provisioning|starting`. An attacker (or a runaway
script) with a valid token rotating source IPs defeats the IP bucket; they are then bounded only
by inflight cap, whose window widens exactly when the reconciler is slow. **Blast radius:** one
org can hammer the scheduler/DB. **Fix:** add a secondary `spawn-org:${orgId}` bucket before the
IP bucket (the reports' fix #2; ~3 lines).

### M2 — Rate limits and route cache are per-CP; multi-CP HA multiplies limits and duplicates cache
**PROVEN.** `rateLimit.ts:1-25` (in-memory, self-documented "N× the configured rate" under
multi-CP), `sandboxProxy.ts:152-153` (per-process `routeCache`). When the second CP is turned on
(the leader machinery is already built for it), every rate limit becomes N× looser and each CP
keeps its own route cache. **Blast radius:** admission fairness / DoS protection degrades exactly
when you scale out. **Fix:** move the token buckets to a shared store (or Postgres-backed
counters) before enabling a second API-serving CP; document the coupling in OPS.

### M3 — Heartbeat reaper truncates `ownedSandboxes` at 2000 → live VMs beyond 2000/host reaped as phantoms
**SUSPECTED.** `hosts.ts:710` `.slice(0, 2000)` (phantom path) and `:678` (stale path). A host
reporting >2000 owned sandboxes has the overflow sliced off; the phantom step then SELECTs
running rows on that host `NOT (id = ANY(owned))` and marks them `failed-start` + releases
capacity (`:713-733`). With 20× CPU overcommit and small sandboxes, >2000 VMs on one beefy host
is reachable. **Blast radius:** up to (density−2000) live VMs on a single dense host killed each
heartbeat. **Fix:** raise/remove the cap, or compute phantoms only when the reported set is
known-complete (agent sends a `truncated=false`/total-count field); never treat a truncated list
as authoritative for reaping.

### M4 — Volumes do not migrate with the sandbox on failover/migrate → dangling mount / silent data loss
**SUSPECTED (per report + code shape; migration.ts not fully traced this pass).**
`reconciler.ts:328-366` failover reschedules onto a new host and restores rootfs from S3 but
does nothing with attached volumes; `report 09-migration-ha.md#12` states `migration.ts:50-87`
only copies `vms/<id>/` and leaves `volumes.attached_to` on the source host. The restored copy
comes up without its volume; the guest mount path dangles. **Blast radius:** one sandbox;
user-visible data loss on the volume. **Fix:** on failover/migrate, replicate the volume backing
file to the target or refuse with a structured 409 (report 09 fix #5).

### M5 — Reconciler silently re-drives `failed-start` cold-boots onto new hosts
**PROVEN.** `reconciler.ts:199-206` (`reconcileFailedColdBoots`, "never-502 guard"). A create
that returned `failed-start` to the caller can be re-driven onto a different host up to
`PT_BOOT_MAX_ATTEMPTS` and become `running`+billing. Correctly excludes user-deleted rows
(`deleted_at IS NULL`), so not a fight-the-user bug, but the customer who got a failure now has a
live, billable box they didn't see succeed. **Blast radius:** billing/UX surprise per sandbox.
**Fix:** surface the retried→running transition via webhook/state so the SDK converges, or make
the re-drive opt-in.

---

## MINOR

- **`routeCache` is unbounded** (`sandboxProxy.ts:152`): entries are only overwritten on
  re-lookup, never evicted on expiry. At 100k churny sandboxes the Map grows without bound
  (slow leak; restart clears). Add a periodic sweep like `rateLimit.ts:22-25`. **PROVEN.**
- **`phantomMisses` / `hostAllDeadStreak` Maps unbounded** (`reconciler.ts`, report 05 #6): keyed
  by sandbox/host id, cleaned on `alive`/reap but not on delete-via-other-path. Bounded growth.
  **PROVEN.**
- **Phantom-reaper regex asymmetry** (`hosts.ts:711` `^sbx_[A-Z0-9]+$` vs stale-reaper `:679`
  `^sbx_[A-Za-z0-9_-]+$`): harmless for production ids (all `sbx_`+uppercase ULID, incl.
  fork/clone at `sandboxes.ts:2410/2491`) but would drop lowercase/underscore manual/test ids
  from the owned set and mis-reap them. Align the two regexes. **PROVEN.**
- **Drizzle migrations are not zero-downtime** (report 05 #15): `ALTER TABLE` in a single tx can
  block writes. Fine at current cadence; flag for the 100k-row era. **SUSPECTED.**
- **`audit_events` / `host_events` retention** (report 05 #12, #1): host_events has a 7-day
  sweep; audit_events has no DELETE sweep — unbounded at ~1M/day. **SUSPECTED.**

---

## Answers to the specific hunts

- **cpu_allocated leak / double-count under concurrency?** No permanent leak. Increments in
  `scheduler.ts` are advisory; `reconcileHostCapacity` (`scheduler.ts:25-60`) and the reconciler
  overwrite `*_allocated` from the live-sandbox SUM every ~10 s, and the hosts-row lock
  serializes concurrent spawns against the recompute. Transient over/under-count self-heals.
  **PROVEN, and this is the system's best property.**
- **Leader / single-writer with 2 CPs?** Singletons are safe (B-list "well-built"). What breaks
  with 2 CPs is *non-singleton* per-CP state: rate limits (M2), route cache (M2). Enable the 2nd
  CP only after M2.
- **Can the reconciler delete a live sandbox / fight the user?** Not that I could construct — the
  reap paths have circuit breakers (C-guard), leave visible tombstones, exclude in-flight
  ops/deleted rows, and fence on `host_id`. The realistic destructive path is C3 (partition
  failover divergence) and M3 (>2000/host truncation).
- **Idempotency of POST /?** No idempotency key on create (report 01 #3): a client retry after a
  timed-out-but-committed create makes a second sandbox (double VM + double billing). The advisory
  lock serializes but does not dedupe. Worth an `Idempotency-Key` header before GA.
- **60 s billing sampler under load?** B1 — cannot keep up at scale.
- **Single slow host stalls the request path?** C1 — yes, no proxy timeout.
- **Backpressure when Postgres is slow?** `connect_timeout:5` + pool `max:64` + `preflightDB`
  crash-loop are good; but there is no circuit breaker on the hot path, and a long VACUUM/lock on
  the hot `sandboxes`/`hosts` rows can starve all 64 connections (report 05 #14). SUSPECTED MAJOR-
  adjacent; not separately listed.

---

## Recommended launch gate

Must-fix before betting prod agents on it: **B1** (sampler), **C1** (proxy timeout), **C2** (PG
DR). Should-fix in the same window: **M1** (org spawn bucket), **M3** (2000 truncation),
**M2** before turning on a 2nd CP. Everything else is fast-follow.
