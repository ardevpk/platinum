# Report 02 — Host Lifecycle

Scope: `register` → `verifying` → `ready` → `draining` / `quarantined` / `lost` → `recovered`.
Includes root-cause analysis of the intermittent `host_recovered` event-miss seen in chaos tests.

---

## TL;DR — top 5 surgical fixes

| # | Change | File:line | Effort |
|---|---|---|---|
| 1 | Idempotent `host_recovered` insert (dedup last 1h) | `hostEvents.ts:46-67` | ~10 lines |
| 2 | Reaper for builders on `lost` hosts | `reconciler.ts:717` | 5 lines (extra `OR`) |
| 3 | `(provider, providerInstanceId) UNIQUE` partial index | `schema.ts:88` | migration |
| 4 | Atomic bootstrap-token consume + insert | `hosts.ts:247-252` | tx wrap |
| 5 | Watchdog for stuck `verifying` (>1h, no heartbeat) | `reconciler.ts:` new step | ~20 lines |

---

## Root cause: `host_recovered` event-miss

### What we proved
- Synthetic SQL flip (`UPDATE hosts SET state='lost' WHERE id=X`) + next real heartbeat → event fires (downMs=5005). Logic is correct.
- Real chaos test (`systemctl stop`, wait > 5min, `systemctl start`) → state correctly goes `ready → lost → ready`, **event sometimes missing**.

### What is actually happening
The host-agent boot order is `register()` first (`main.go:317`), then `heartbeatLoop` (`main.go:418`). `register` updates `lastHeartbeat` at `hosts.ts:239` but never reads the previous state and never emits `host_recovered`. The race timeline:

```
T+5m00s   reconciler step 0: WHERE last_heartbeat < NOW()-5min → flip → 'lost' + emit host_lost  ✓
T+5m01s   host-agent boots, /register fires:
            - bumps lastHeartbeat = now
            - state column preserved by CASE (only 'installing' → initialState)
            - NO host_recovered emitted (this endpoint has no wasLost logic)
T+5m02s   first /heartbeat fires:
            - reads prevStateRow = state? Could be 'lost' (good) OR 'ready' (bad)
              ↑ depends on whether the reconciler's next 10s tick ran between 5m01s and 5m02s
            - reconciler step 0 actually won't re-flip to 'lost' because last_heartbeat
              is now fresh from /register, so it stays whatever it was
```

Two distinct holes:

1. **Loss path (rare):** if `hostEvents` insert silently fails (`hostEvents.ts:74-76` fires-and-forgets with `.catch(() => {})`), the event is dropped permanently. No retry, no idempotency.
2. **Race path (common):** if `/heartbeat` arrives between two reconciler ticks AND the reconciler step that just ran had already flipped to `lost` and committed but the `wasLost` SELECT in `/heartbeat` snapshot-isolated through *before* commit, it can see `ready` — no transition observed.

### The fix
Make `host_recovered` idempotent on `(hostId, kind, 1h-window)`. Then it doesn't matter whether the SELECT-then-UPDATE race observes the transition once or zero times — a second `host_lost` immediately followed by a heartbeat-with-fresh-row will fire it, and duplicates are no-ops.

```sql
INSERT INTO host_events (id, host_id, kind, severity, message, ts, context)
SELECT $1, $2, 'host_recovered', 'info', $3, NOW(), $4
WHERE NOT EXISTS (
  SELECT 1 FROM host_events
  WHERE host_id=$2 AND kind='host_recovered' AND ts > NOW() - INTERVAL '1 hour'
);
```

Alternative: have the reconciler ALSO emit `host_recovered` when it sees a `ready` row whose most-recent `host_lost` event has no following `host_recovered`. Twice-belt-and-suspenders.

---

## Failure-mode inventory (12)

1. **`host_recovered` miss** — root-cause above.
2. **Lost→ready boot race** — `/register` fires before the reconciler's lost-flip; either way, state transitions but emit-once on `wasLost` is fragile.
3. **Clock skew host↔CP** — `lastHeartbeat` is server-side `NOW()`, so host clock skew is irrelevant for liveness. Good. But timestamps in `metadata.cpu_used_at` are host-clock — risk for staleness checks.
4. **Non-monotonic uptime after reboot** — same UUID; `lastHeartbeat` resets fine; nothing detects "this host rebooted" beyond agent-version bump.
5. **Agent-version skew during rolling deploy** — metadata column only, no scheduler gate; older agents missing fields (e.g. `cpu_used_pct`) still win bids (see spawn report fix #3).
6. **Bootstrap token replay** — `usedAt` update at `hosts.ts:249` is fire-and-forget; if CP dies between auth and mark, the same token can register a second host.
7. **Host-agent crashloop while `verifying`** — `/state` flip to `ready` never happens; host parks `verifying` forever. No watchdog. Invisible to scheduler (good) but bleeds capacity numbers.
8. **Auto-drain hysteresis** — error events expire at 7d; drain threshold is 10 events / 5min. Window math: drain → events expire one by one → never un-drain. Drain is sticky by design but operators don't see why.
9. **Quarantine without trail** — `POST /:id/state` (admin-only) sets `quarantined`, no audit context columns (`reason`, `by_user_id`, `at`). Operator turnover loses history.
10. **Multiple hosts same `providerInstanceId`** — only a non-unique index; typo/replay → two `hosts` rows for one VM → scheduler races, capacity double-counted.
11. **Phantom-reap during long snapshot** — ownedSandboxes diff with 60s grace; very large snapshot writes can exceed that.
12. **Builder VM stuck on `lost` host** — `reconcileSnapshotBuilderRows` waits for `inflightBuilders` set to clear, but on a `lost` host the builder will never finish; capacity is held.

---

## Top 8 admin-UI gaps

1. **Host flap leaderboard** — `host_events` count of (lost+recovered) per host in last 1h; flag >3.
2. **Agent-version skew table** — `GROUP BY agentVersion`, % of fleet, oldest version timestamp.
3. **Heartbeat lag p95/p99** — `NOW() - lastHeartbeat` per host distribution; alert >120s p99.
4. **Auto-drain reason + un-drain button** — show drain trigger event(s) + one-click re-enable.
5. **Bootstrap-token lifecycle panel** — created/used/usedBy; expired-and-still-listed badge.
6. **Quarantine audit log** — operator, reason, since-ts.
7. **Per-host pressure card** — CPU%/load1/cpu_steal_pct/disk pressure, all already in `metadata`; not surfaced together.
8. **Ghost sandbox detection** — `prev_host_id IS NOT NULL AND prev_host.state='ready'` — failover happened but original host came back. Flag for operator to migrate back.

---

## Top 5 surgical fixes — details

### Fix 1 — Idempotent `host_recovered`
**File:** `apps/api/src/hostEvents.ts:46`
Wrap the INSERT in a `WHERE NOT EXISTS` against `(hostId, kind='host_recovered', ts > NOW()-1h)`. Eliminates the "event silently dropped" failure mode. Also emit from the reconciler when it sees `state='ready'` with an unmatched `host_lost`. Two paths, both safe.

### Fix 2 — Reap builders on lost hosts
**File:** `apps/api/src/reconciler.ts:717` (`reconcileSnapshotBuilderRows`)
Extend the predicate with `OR s.host_id IN (SELECT id FROM hosts WHERE state='lost')`. Stops a lost host from holding builder capacity until it comes back. ~5 lines.

### Fix 3 — Unique `(provider, providerInstanceId)`
**File:** `apps/api/src/db/schema.ts:88`
Convert the existing index to `uniqueIndex` with a partial `WHERE provider <> ''`. Prevents accidental dual-registration. Drizzle migration; no code change beyond schema.

### Fix 4 — Atomic bootstrap-token consume
**File:** `apps/api/src/api/hosts.ts:247-252`
Wrap the read + mark in `db.transaction`. Make the mark conditional on `usedAt IS NULL` and abort the register if it was already used. Today the `.catch(() => {})` swallows races.

### Fix 5 — `verifying` watchdog
**File:** `apps/api/src/reconciler.ts` (new step)
```sql
UPDATE hosts SET state='quarantined'
WHERE state='verifying' AND last_heartbeat < NOW() - INTERVAL '1 hour'
```
Closes the stuck-`verifying` hole. Quarantine is reversible by admin once they understand why the agent never finished self-test.

---

## E2E verification plan

1. Re-run chaos test (`systemctl stop`, > 5 min, `systemctl start`) 5× — confirm `host_recovered` emitted every time (idempotent insert handles both paths).
2. Inject network partition on a builder host mid-snapshot — confirm reconciler reaps within next cycle (fix 2).
3. Attempt double-register with same `providerInstanceId` — confirm UNIQUE violation (fix 3).
4. Replay a bootstrap token — confirm 403 with `token already used` (fix 4).
5. Spin a host with broken self-test; wait 1 h — confirm auto-quarantine (fix 5).
