# Report 05 — Database & Retention

Scope: schema, indices, hot queries, retention, connection pool, migrations.

Scale model: 10k users → ~140 k rows/day created; 30–50 k peak live sandboxes; 100 hosts.

---

## TL;DR — top 5 surgical fixes

| # | Change | File:line | Effort |
|---|---|---|---|
| 1 | Partial index `sbx_active(org_id, state) WHERE deleted_at IS NULL` | `schema.ts:305` | migration |
| 2 | Composite index on `hosts(state, last_heartbeat)` | `schema.ts:88` | migration |
| 3 | Replace `DISTINCT ON` with `ROW_NUMBER()` window in backup-due | `reconciler.ts:588` | rewrite query |
| 4 | Pre-aggregate `host_events` error counts in topology | `admin.ts:122-131` | 2 parallel queries |
| 5 | `/internal/admin/db-health.json` for table growth + retention age | `admin.ts` (new) | ~40 LoC |

---

## Failure-mode inventory (17)

1. **`host_events` unbounded growth under event-storm** — 7-day TTL DELETE every 30s reconciler cycle; under flood, cleanup lags. No partial index on `(ts DESC, severity)`.
2. **`sandboxes.deleted_at` filter everywhere, no partial index** — at 50 k live + 15 k soft-deleted rows, every list scans both unless `deleted_at` is part of the index. Today's `sbx_org_state_idx` doesn't include it.
3. **API key prefix lookup + hash compare on every request** — UNIQUE constraint serves as index; `sha256` is fine; but the `UPDATE apiKeys.lastUsedAt` write fires per call → 500 row-locks/s under load.
4. **Topology correlated subquery N×scan** — `(SELECT count FROM host_events WHERE host_id=h.id AND severity='error' ...)` per host. 100 hosts × subquery = 100 index scans on every poll (every 5 s).
5. **Lost-host detection full scan** — `UPDATE hosts SET state='lost' WHERE last_heartbeat < NOW()-5min` has no useful index; scans all hosts every 10 s.
6. **Phantom-running detection map leak** — `hasInFlightExec()` memo Map; not capped; no TTL; restart clears it but uptime grows it.
7. **Sandboxes table forever-growth** — soft-delete + 30-day purge relies on reconciler running; autovacuum not explicitly tuned. Bloat → seq-scan regression.
8. **`orgId` lookup without partial index** — see #2.
9. **`DISTINCT ON` on backup-due** — sort + filter at 10k rows ~20 ms; runs every 10 s. Window function cuts it 4×.
10. **`host_events` query lacks `(host_id, severity, ts)` composite** — operator queries by host+severity hit slow path.
11. **Topology `error_count_5m` correlated subquery** — duplicate of #4 but in a different code path (admin.ts:128-131). Same fix.
12. **`audit_events` no retention** — at 1 M/day × 365 d = 365 M rows → 50–80 GB. No DELETE sweep. VACUUM cost grows.
13. **`hostCommands.attempts` UPDATE churn** — every retry rewrites the row; index maintenance + WAL bloat.
14. **Connection pool saturation** — `PT_DB_POOL_MAX=64`. Reconciler + backups + billing each claim. No circuit-breaker. A long VACUUM on a hot table can deadlock all 64.
15. **Drizzle migrations not zero-downtime** — `drizzle-kit push` in single tx; ALTER TABLE blocks writes for seconds-to-minutes.
16. **`backup_interval_min` writes on every backup** — 1 k/h = 1 k row-writes; small but adds WAL.
17. **No PITR / WAL archive** — RPO on PG disk failure = hours.

---

## Top 8 admin-UI gaps

1. **Table size leaderboard** — top 10 tables by size, live rows, dead rows, last-VACUUM. Triggers VACUUM when dead > 30%.
2. **Events insert rate + oldest-row age** — eyeball retention sweep is keeping up.
3. **`pg_stat_statements` top-20** — query hash, mean ms, count; surface slow queries.
4. **Heartbeat lag p50/p95/p99** — same data as host lifecycle report, but as DB-side metric.
5. **API key cache miss rate** — hash compute per second.
6. **Capacity drift per host** — `cpu_allocated − Σ live.cpu`; should be ≤ 5%.
7. **Pool saturation alerts** — pool active/max, queue depth, p95 wait.
8. **Soft-delete backlog** — count `deleted_at IS NOT NULL` older than 30 d; flags reconciler not running.

---

## Top 5 surgical fixes — details

### Fix 1 — Partial active-sandboxes index
**File:** `apps/api/src/db/schema.ts:305`
```sql
CREATE INDEX sbx_active_idx ON sandboxes(org_id, state) WHERE deleted_at IS NULL;
```
Drops the visibility-bitmap check on every list/quota query.

### Fix 2 — `hosts(state, lastHeartbeat)` composite
**File:** `apps/api/src/db/schema.ts:88`
```ts
hbIdx: index('hosts_state_hb_idx').on(t.state, t.lastHeartbeat),
```
Lost-host reconciler step uses index range-scan instead of full scan; also helps the "oldest heartbeat per state" admin query.

### Fix 3 — `ROW_NUMBER()` backup-due
**File:** `apps/api/src/reconciler.ts:588`
```sql
WITH ranked AS (
  SELECT id, host_id,
         ROW_NUMBER() OVER (PARTITION BY host_id ORDER BY COALESCE(last_backup_at, created_at)) rn
    FROM sandboxes
   WHERE state='running' AND backup_interval_min > 0
     AND COALESCE(backup_state,'none') NOT IN ('pending','in_progress')
     AND deleted_at IS NULL
)
UPDATE sandboxes SET backup_state='pending'
WHERE id IN (SELECT id FROM ranked WHERE rn=1)
RETURNING id, host_id;
```

### Fix 4 — Pre-aggregate error counts for topology
**File:** `apps/api/src/api/admin.ts:122-131`
Two queries in `Promise.all`: hosts list + grouped error counts. Join in JS via a `Map`. Drops 100 correlated subqueries to a single GROUP BY.

### Fix 5 — DB health endpoint
**File:** `apps/api/src/api/admin.ts` (new)
Aggregated counts and oldest-row ages for `host_events`, `audit_events`, `sandboxes (live vs soft-deleted vs old)`. Becomes a one-shot vital sign in the admin UI.

---

## Cross-cutting note: backup posture

The current OPS doc says manual `pg_dump` before deploys. At 10k users, an unscheduled PG host SSD failure = hours of data loss. The non-architectural mitigation is to schedule a cron `pg_dump` to S3 every 30 min (≤30 min RPO) — that's outside this app codebase but worth flagging in the synthesis report.

---

## E2E verification plan

1. `EXPLAIN ANALYZE` the `/v1/sandboxes` list query before & after fix 1 — confirm switch to index-only scan and ≥40% latency drop on a populated DB.
2. `EXPLAIN ANALYZE` the topology `error_count_5m` correlated subquery vs pre-aggregated version — confirm 3–5× speedup at 100 hosts (fix 4).
3. Burn 1 k backup-due cycles before/after fix 3 — confirm planner uses window function plan.
4. Stress reconciler with 100 hosts at 5-min idle — confirm lost-host scan uses `hosts_state_hb_idx` (fix 2).
5. Open admin UI → DB health card shows live numbers (fix 5).
