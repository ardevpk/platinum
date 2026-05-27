# Report 08 — Warm Pool

Scope: `warmPool.ts` (build, maintain, claim, provision), template-locality vs pool, scheduler interaction.

---

## TL;DR — top 5 surgical fixes

| # | Change | File:line | Effort |
|---|---|---|---|
| 1 | Parallelize per-host snapshot builds with concurrency cap | `warmPool.ts:500-515` | `Promise.all` + semaphore |
| 2 | Strict heartbeat freshness (< 5 s) before `provisionPoolVM` | `warmPool.ts:419-420` | one constant |
| 3 | Split CREATE vs SNAPSHOT deadlines + per-phase log | `warmPool.ts:310-380` | 2 env vars + log lines |
| 4 | Wait for `sandbox.delete` on builder timeout | `warmPool.ts:343-352` | `waitCommand` call |
| 5 | Skip `tryClaim` on draining hosts | `warmPool.ts:158` | extra WHERE |

---

## Failure-mode inventory (13)

1. **Builder timeout leaks CH** — `sandbox.delete` is fire-and-forget; the comment at `warmPool.ts:339` flags this exact verified incident on waw-3 (2026-05-26).
2. **Claimed pool VM inherits a draining host** — `tryClaim` checks `h.state='ready'` but doesn't exclude `draining`; user sandbox lands on a host the operator just drained.
3. **Pool-config drift vs template defaults** — `POOL_CONFIGS` hardcoded; cpu/ram/disk drift = silent cold-boot. Caller-side default already applies (`sandboxes.ts:404`) but if the pool entry was tuned and the template default wasn't, claim never matches.
4. **Claim race detection invisible** — atomic SQL handles it; loser sees latency; nothing logged.
5. **New host joins → serial snapshot build** — `maintainOnce` (`warmPool.ts:500-515`) is a `for` loop over hostIds. 10 hosts joining at once = 10 × ~2 s. Pool empty in the meantime → cold-boot users.
6. **Pool size only tunable via redeploy** — `POOL_CONFIGS` is TypeScript array. No admin path.
7. **Tight snapshot deadline for large images** — `PT_WARM_BUILDER_DEADLINE_S=300` covers create + readyHttp + snapshot. kortix-computer leaves <30 s for snapshot under load.
8. **Aged-out pool VM reused** — no max-age trim. Pool VM idle 1 h+ has stale kernel state.
9. **Snapshot presence metadata drift** — heartbeat lag up to 60 s; `provisionPoolVM` picks a host that doesn't actually have the snapshot anymore. Mitigated by the recent `scanSnapshotTemplates` heartbeat field; the 5-s tightening below shrinks it further.
10. **Claim-miss invisible to user** — no log line; user thinks warm pool is broken.
11. **Template cache (`tplCache`) can serve stale pool config** — 5-s TTL bridges a config deploy → stale row → claim fail.
12. **Brief host loss leaves provisioning rows stuck** — host comes back, reconciler-marked `ready`, but in-flight commands enqueued during the loss landed on the dead version of the host.
13. **No per-template pool stats** — admin sees bulk warm_pool_current only.

---

## Top 6 admin-UI gaps

1. **Per-template pool dashboard** — target / current / fill-% / claim hit-rate (1 h) / miss count / avg age.
2. **Builder failure timeline** — snapshot, failed-at, error, host, retry status.
3. **Pool VM age histogram** — distribution per template; flag >4 h tail.
4. **Claim contention counter** — claims attempted vs hit; race count.
5. **Host snapshot-presence matrix** — host × snapshotName; gaps highlighted.
6. **Pool overflow/underflow alerts** — current > target sustained / current < target/2 sustained.

---

## Top 5 surgical fixes — details

### Fix 1 — Parallel per-host builds with cap
**File:** `apps/api/src/warmPool.ts:500-515`
```ts
const sem = new Semaphore(parseInt(process.env.PT_WARM_BUILD_PAR ?? '4'));
await Promise.all(hostIds.map(h => sem.run(() =>
  builtAlready(cfg, h) ? Promise.resolve() : buildSnapshotTemplate(cfg, h)
)));
```
New-host onboarding latency O(n×2 s) → O(2 s) with sane concurrency.

### Fix 2 — Strict freshness gate
**File:** `apps/api/src/warmPool.ts:419-420`
Replace the 60-s heartbeat threshold with 5 s (env-tunable `PT_PROVISION_HB_MAX_S`). Closes the staleness window before `provisionPoolVM` commits to a host.

### Fix 3 — Split deadlines + per-phase log
**File:** `apps/api/src/warmPool.ts:310-380`
```
PT_WARM_CREATE_DEADLINE_S=180
PT_WARM_SNAPSHOT_DEADLINE_S=120
```
Time each phase independently; `recordHostEvent('warm_pool_phase', {phase, ms, ok})`. Operator can finally see *which* step is the slow one.

### Fix 4 — Await delete on builder timeout
**File:** `apps/api/src/warmPool.ts:343-352`
After `enqueueHostCommand('sandbox.delete', ...)`, `await waitCommand(...)` (already exists for create/snapshot). Closes the zombie CH leak verified on waw-3.

### Fix 5 — Exclude draining hosts in claim
**File:** `apps/api/src/warmPool.ts:158`
Change predicate to `h.state='ready'` AND `h.state NOT IN ('draining','drained')`. Stops drain windows from being undermined by stranded warm claims.

---

## Optional follow-up
- **Runtime pool sizing** — new `pool_config_overrides` table + `POST /internal/admin/pool-config`. Lets operators tune target sizes for a launch / burst without redeploy. Estimate ~50 LoC. Defer until the basics above are in.

---

## E2E verification plan

1. Register 5 fresh hosts simultaneously; measure time for all snapshots to land — confirm parallel build pull-in (fix 1).
2. Pause one host's heartbeat for 10 s; confirm `provisionPoolVM` skips it (fix 2).
3. Force a builder to fail at snapshot; confirm log line `warm_pool_phase=snapshot ms=… ok=false` and a follow-up `sandbox.delete` finishes before the next maintain cycle (fixes 3+4).
4. Drain a host with 3 warm VMs of the popular pool config; confirm `tryClaim` skips it on next request (fix 5).
