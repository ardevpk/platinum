# Connection pooling

## TL;DR

- We use `postgres-js` (v3.4.5) with `{ max: 64, idle_timeout: 30 }`.
  This is the fastest pg driver for Bun/Node by ~2-5×.
- 64 is fine for current load (no observed saturation) but the
  comment in `client.ts` hand-waves about why; we should make it
  configurable via env so ops can tune without a redeploy.
- **Missing knobs:** `max_lifetime` (plan-cache bloat), `connect_timeout`
  (slow-DB failover), `prepare` setting (postgres-js prepares all
  statements by default which interacts badly with pgbouncer).
- No `statement_timeout` set at session level — a runaway query holds
  its connection forever.
- We don't use pgbouncer yet. We don't need it yet (Bun runtime + 64
  pg connections handle ~5K req/s comfortably).

## What the current config does

`apps/api/src/db/client.ts:14`:
```ts
export const sql = postgres(url, { max: 64, idle_timeout: 30 });
export const db = drizzle(sql, { schema });
```

- `max: 64` — at most 64 active TCP connections to Postgres.
- `idle_timeout: 30` — close a connection after 30 seconds of no use.

postgres-js defaults left in place:
| Setting | Default | What it does |
|---|---|---|
| `max_lifetime` | `null` (no limit) | maximum lifetime of a connection |
| `connect_timeout` | 30s | how long to wait for initial connect |
| `idle_timeout` | 0 (off) — **we set 30** | close idle conns after N sec |
| `prepare` | `true` | use prepared statements (faster, but pgbouncer-hostile) |
| `connection.application_name` | `'postgres.js'` | shows in `pg_stat_activity` |

Docs: https://github.com/porsager/postgres#all-postgres-options

## Pool sizing — first principles

The classic formula (HikariCP, Stripe, etc.):

```
connections = ((core_count * 2) + effective_spindle_count)
```

For Postgres on NVMe, `spindle_count ≈ 1` (NVMe is one queue). For our
prod CP box (16 vCPU): `connections ≈ 33`. So 64 is roughly 2× the
floor, leaving headroom for burst.

A more useful framing: **what's the average connection hold time?**

For AegentCloud's hot paths:
- Scheduler claim (`schedule()`): 1 statement, ~2-5ms.
- Sandbox INSERT: 1 statement, ~1ms.
- Command poll (`/commands/poll`): 1 statement (CTE), ~5ms.
- Auth `db.transaction()` blocks: 3-5 statements, ~5-10ms.

Heuristic: average hold ≈ 5ms. With 64 connections:
```
throughput = 64 / 5ms = 12.8K queries/sec
```

We're nowhere near that. **64 is plenty.** The bottleneck under burst
would be Postgres CPU or disk, not connection count.

If we ever do hit saturation:
- Symptom: `pg_stat_activity` shows ≥60 active connections sustained,
  `postgres-js` clients see `getConnection() ` waits.
- First response: bump to 128, watch CPU.
- Second response: add pgbouncer in transaction mode and bump to 200+
  on the Bun side, leaving pgbouncer to multiplex.

## What we should add

### `max_lifetime` (low priority)

Postgres caches prepared-statement plans per connection. Long-lived
connections accumulate cached plans → memory bloat at the backend.
postgres-js's default is no max_lifetime, meaning a connection lives
until idle_timeout fires (so 30s in our case — actually fine).

But: idle_timeout only fires if the connection is IDLE for 30s
continuously. Under sustained load (which is when bloat matters most),
connections never idle and never get cycled.

**Recommendation:** add `max_lifetime: 60 * 30` (30 min). Cycle each
connection every 30 min regardless of idle state. Postgres reclaims
plan cache memory. Cost: ~1 reconnect per minute per connection = trivial.

### `connect_timeout`

postgres-js defaults to 30s. If the primary fails, every new request
sees a 30s delay before TIMEOUT/ENETUNREACH propagates. Set to 5s.

### `statement_timeout` at session level

Postgres supports a per-session `statement_timeout` that aborts any
query running longer than N ms. Without it, a runaway query (bad join,
missing index causing seq scan on 10M rows) holds its connection
forever, eventually exhausting the pool.

Set via `connection.statement_timeout`:
```ts
postgres(url, {
  max: 64,
  idle_timeout: 30,
  max_lifetime: 1800,
  connect_timeout: 5,
  connection: { statement_timeout: 30000 }  // 30s
})
```

For background queries that legitimately take longer (billing rollups,
heavy migrations), explicitly opt out: `SET LOCAL statement_timeout = 0`
inside the relevant `db.transaction()`.

### `application_name` per process

Default is `postgres.js` for every connection. Useless in
`pg_stat_activity`. Set per-CP-process so we can see which process
is doing what:
```ts
connection: { application_name: `daytonah-cp-${process.pid}` }
```

### Saturation alarm

postgres-js exposes connection count via the client. Wrap into a
heartbeat metric:

```ts
// In a 60s loop:
const active = sql.parameters.length;  // active connections
const queued = sql.queue.length;       // requests waiting
if (queued > 10) console.warn(`[pool] queued requests = ${queued}`);
```

Or expose on `/internal/metrics`. Cheap, surfaces problems before they
become 500s.

## pgbouncer — when we'd want it

We don't run pgbouncer today. Bun → Postgres direct.

Add pgbouncer when:
- The pg backend's `max_connections` becomes the bottleneck (Postgres
  default 100; on a beefy box we'd raise to ≥500 and use pgbouncer
  for multiplexing).
- We want to run multiple CP processes with shared connection
  budget.
- We need queueing semantics at the pool level (if our pool fills,
  pgbouncer can hold requests; postgres-js queues them in-process).

pgbouncer gotchas:
- **Transaction mode** breaks prepared statements unless `prepare: false`
  on postgres-js (or `pgbouncer.pool_mode = session`, which loses
  multiplexing benefit).
- Breaks `LISTEN/NOTIFY` in transaction mode.
- Breaks `SET LOCAL` (resets per-tx, fine) but breaks `SET` (persists,
  pollutes other users).

For AegentCloud's profile (single CP, ~50 connections under load),
adding pgbouncer is more complexity than benefit. Skip.

## Monitoring

Useful queries to keep in `infra/scripts/pg-diag.sh`:

```sql
-- Active backend count
select count(*) from pg_stat_activity where backend_type = 'client backend';

-- Long-running queries (anything > 5s)
select pid, query_start, state, query
  from pg_stat_activity
 where state != 'idle' and query_start < now() - interval '5 seconds';

-- Waiting locks
select bl.pid, bl.locktype, bl.mode, bl.granted, a.query
  from pg_locks bl
  join pg_stat_activity a on a.pid = bl.pid
 where not bl.granted;

-- Connection breakdown by app name
select application_name, state, count(*)
  from pg_stat_activity
 group by 1, 2 order by 3 desc;

-- Top slow queries (needs pg_stat_statements extension)
select substring(query for 80), calls,
       total_exec_time, mean_exec_time, rows
  from pg_stat_statements
 order by total_exec_time desc limit 10;
```

`pg_stat_statements` is a Postgres extension that's free + always-on
once enabled. Add to bootstrap:
```sql
create extension if not exists pg_stat_statements;
```
Then update `postgresql.conf` to include it in `shared_preload_libraries`.
This is a one-time `infra/01-bootstrap.sh` change worth shipping.

## Recommended config delta

`apps/api/src/db/client.ts`:

```ts
export const sql = postgres(url, {
  max: parseInt(process.env.AEC_DB_POOL_MAX ?? '64'),
  idle_timeout: 30,
  max_lifetime: 60 * 30,           // 30 min — cycle plan cache
  connect_timeout: 5,              // 5s — fail fast on bad DB
  connection: {
    statement_timeout: 30000,      // 30s — bound runaway queries
    application_name: `daytonah-cp-${process.pid}`,
  },
});
```

Diff: ~5 LOC. Zero behavioral change under normal load; better safety
margins under failure.

## References

- postgres-js README + all options: https://github.com/porsager/postgres
- HikariCP pool sizing analysis (applies to any pool):
  https://github.com/brettwooldridge/HikariCP/wiki/About-Pool-Sizing
- Postgres `pg_stat_activity`:
  https://www.postgresql.org/docs/current/monitoring-stats.html
- pgbouncer pool modes:
  https://www.pgbouncer.org/config.html#pool_mode
