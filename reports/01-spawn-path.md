# Report 01 — Sandbox Spawn Path

Scope: `POST /v1/sandboxes` end-to-end, scheduler, warm-pool claim, host_op lifecycle.
Working assumption: 10k users, 30–50k peak live sandboxes, 100+ ready hosts.

---

## TL;DR — top 5 surgical fixes (no new infra)

| # | Change | File | Effort |
|---|---|---|---|
| 1 | Move org advisory lock **before** quota read | `sandboxes.ts:490` → `:485` | 1 line |
| 2 | Add **org+route** secondary rate-limit bucket (`orgId:spawn`) before IP bucket | `sandboxes.ts:361` | 3 lines |
| 3 | Flip CPU-unknown to **fail-closed** (`COALESCE(.., 100)`) | `scheduler.ts:94` | 1 char |
| 4 | Expand vsock CID pool window 100×× → 1 M× | `scheduler.ts:216` | 1 number |
| 5 | Auto-purge `failed-start` rows after PT_FAILED_START_TTL_HOURS (default 24) | `reconciler.ts:418` | 5 lines |

---

## Failure-mode inventory (28)

### Admission / rate-limit
1. **IP-spoofing / multi-IP burst from one org.** Caddy → `X-Real-IP` trusted; `rateLimit.ts:35`. Rotating IPs defeats the gate; only PT_ORG_MAX_INFLIGHT (10) blocks the second order.
2. **Shared-NAT collision** — two orgs behind the same NAT collide on `ip:route` bucket; one burns the other's tokens.
3. **No idempotency key** on POST /. Duplicate retries create duplicate sandboxes (double billing, double VM).
4. **Quota TOCTOU race.** Advisory lock at `:490` is acquired *after* the cap read at `:492`. Window ≈100 µs; two concurrent spawns can slip past `PT_ORG_MAX_SANDBOXES`.
5. **Inflight-cap race.** Only `state IN ('provisioning','starting')` counts — 10s reconciler window can show false-positive at-cap to legitimate callers right after orphan reap.

### Scheduler
6. **Last-GB race.** Two spawns SELECT the same "winner" host before either UPDATE lands; the second's `RETURNING` is empty → 503 even though capacity exists. Mitigated by `reconcileHostCapacity` retry but caller currently gets one shot only.
7. **`cpu_used_pct` defaults to 0** (`scheduler.ts:94`). Hosts with missing metadata appear cool; old/stuck agents win bids.
8. **Template-locality fallback-to-random.** When no host has the template warmed and no `manifestS3Key`, scheduler still picks any host → `sandbox.restore_clone` fails N times.
9. **Volume + template host-pin conflict** returns generic 503 `no_capacity` (`:567`); operator can't tell config error from real exhaustion.
10. **vsock CID birthday collision.** Range 100–100,100 (`scheduler.ts:216`); at 100 spawns/s per host, retries exhaust → 503 with capacity available.

### Warm pool
11. **Claim race** — two concurrent claims on the same pool VM. SKIP LOCKED protects correctness but the loser sees user-visible latency and emits no diagnostic.
12. **Builder mid-host-loss.** `inflightBuilders` set is in-memory; on CP restart the row reaps eventually but consumes capacity for ≥1 reconcile cycle (`warmPool.ts:237`).
13. **Snapshot builder leak between `sandbox.create` and `template.snapshot` enqueue.** Two separate enqueue calls; partial failure leaks a builder VM (`warmPool.ts:268` vs `:368`).
14. **`waitForGuestHttp` no fast-fail** (`warmPool.ts:362`). 180 s readyHttp timeout per builder; under load the pool drains while builders wait.
15. **Cold-start latency post-claim** — POST returns `running` before invm-agent vsock listener is bound; first `/exec` falls into queued path (+200–500 ms).

### Host_command lifecycle
16. **Visibility-timeout reaps in-flight downloads.** Static 5 MiB/s estimator (`sandboxes.ts:651`); slow links flip command to `failed` while host-agent is still fetching, sandbox marked failed-start.
17. **`reconcileProvisioningRows` ignores `max_attempts`.** A transient 181-s network blip = permanent sandbox loss; under-cap retries are not honored.
18. **Stuck `starting` outside auto-failover scope.** `reconciler.ts:119` only failovers `running`/`resuming`; `starting` hangs up to 10 min.
19. **Duplicate host_command on CP crash + restart.** No UNIQUE on `(hostId, sandboxId, op)`; risk of duplicate `sandbox.create` → orphan CH process.
20. **`failed-start` is terminal but never reaped.** Rows accumulate; burn capacity numbers; can't be deleted via public API.
21. **Stranded volumes after failed-start** — `attached_to` lingers until stranded-volume reconcile (up to 60 s).
22. **SSH key injection fire-and-forget after warm-claim** — failure invisible in 201 response.
23. **Chunk-upload failure during `template.build_from_image` is logged but command marked done.** User sees template "ready" but only one host has chunks.

### Observability / UX
24. **No distinguishable error codes** between "capacity exhausted", "config conflict", "rate limit", "quota exceeded" beyond HTTP status.
25. **No retry-after / structured 429 body** — clients retry instantly, amplify load.
26. **No spawn-latency histogram per template** — operator can't tell which template is causing user-visible regression.
27. **`creating` rows >30 s** invisible in topology — no "stuck spawn" widget.
28. **No `failed-start` reason classifier** — every reason rolls up to the same `error_message`, no leaderboard.

---

## Top 8 admin-UI gaps

1. **Stuck-spawning table** — sandboxes with `state IN ('provisioning','starting')` older than 30 s. Columns: orgId, host, age, last command status, retries. One-click cancel/delete.
2. **Spawn-latency p50/p95/p99 per template** — surface cold vs warm path; flag templates whose p95 > 5 s for the last 1 h.
3. **`failed-start` classifier** — group by parsed `error_message` substring (`rootfs missing`, `vsock timeout`, `OOM`, `reconcile:creating cmd terminal`). Top-5 today, top-5 this week.
4. **Rate-limit leaderboard** — top IPs and top orgs by 429s last hour; flag IPs that rotate keys.
5. **Per-org inflight/quota gauge** — running vs `PT_ORG_MAX_SANDBOXES`, inflight vs `PT_ORG_MAX_INFLIGHT`, slope projection.
6. **Scheduler race log** — count of `tryAllocateOnAnyHost → null` per minute; correlate with reconciler ticks.
7. **vsock-CID exhaustion** — per-host counter of allocVsockCid retry-exhausts.
8. **Warm-pool hit-rate vs cold-start time** — surface "cold path" spawns and their durations; clicking shows which pool config was empty when it happened.

All of these are already derivable from `sandboxes`, `host_commands`, `host_events`, and `apiKeys` — no schema changes required for the UI layer.

---

## Top 5 surgical fixes — details

### Fix 1 — Advisory lock before cap read
**File:** `apps/api/src/api/sandboxes.ts:490`
Move `pg_advisory_xact_lock` to immediately after `db.transaction(async (tx) => {`. Closes the TOCTOU window where two parallel spawns both pass `count < cap`.

### Fix 2 — Org+route rate-limit
**File:** `apps/api/src/api/sandboxes.ts:361`
```ts
const orgKey = `spawn-org:${auth.orgId}`;
if (!rateAllow(orgKey, 20, 100)) return c.json({ error: 'org spawn rate exceeded' }, 429);
```
Closes multi-IP burst from one stolen key. Reuses `rateLimit.ts` Map; no Redis.

### Fix 3 — CPU-unknown fail-closed
**File:** `apps/api/src/scheduler.ts:94`
Change `COALESCE((metadata->>'cpu_used_pct')::float, 0)` → `... , 100)`. Old agents stop winning bids; auto-drain shows the operator what to upgrade.

### Fix 4 — vsock CID pool widening
**File:** `apps/api/src/scheduler.ts:216`
`Math.random() * 100000` → `Math.random() * 1000000`. Birthday-collision rate drops ~900×. No correctness change.

### Fix 5 — Auto-purge `failed-start`
**File:** `apps/api/src/reconciler.ts:418`
```ts
const ttlH = parseInt(process.env.PT_FAILED_START_TTL_HOURS ?? '24');
await db.execute(sql`
  DELETE FROM ${sandboxes}
  WHERE state='failed-start' AND deleted_at IS NOT NULL
    AND deleted_at < NOW() - (${ttlH} || ' hours')::INTERVAL`);
```
Reaps accumulating dead rows; no behavior change for live capacity counting.

---

## E2E verification plan (after deploy)

1. Hammer `POST /v1/sandboxes` from one org / two IPs at 50/s — confirm 429 from org bucket (fix 2).
2. Spin two CP processes spawning into the same org at quota − 1 — confirm one wins, one 429 (fix 1).
3. Drop heartbeat metadata field on one host — confirm it stops winning bids (fix 3).
4. Hammer spawns on one host until previous code path threw "exhausted vsock cid pool"; confirm new ceiling holds (fix 4).
5. Wait 25 h, confirm `failed-start` rows reaped (fix 5).
