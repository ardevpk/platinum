# Implementation plan

Reading order: this comes LAST. Read 00–05 first. This doc sequences
the work into shipable batches.

## Batches (ordered by ROI / risk)

### Batch A — bug fixes (ship today, MUST DO)

These are real bugs in code that's currently live. Total ~20 LOC.

| # | Fix | File | LOC | Risk |
|---|---|---|---|---|
| A1 | Hard-DELETE volume row on `volume.create` failure | `apps/api/src/api/volumes.ts:117-124` | 3 | none |
| A2 | Hard-DELETE volume row on `volume.create` timeout | `apps/api/src/api/volumes.ts:127-132` | 3 | none |
| A3 | Structured `auto_attach` field instead of `warning` string | `apps/api/src/api/volumes.ts:99-133` + SDK | 20 | low |
| A4 | Reconciler sweep for orphaned `volumes (state=pending, age>5min)` | `apps/api/src/reconciler.ts` | 8 | none |

**Test plan:**
- Force a `volume.create` failure (admin can drop `volumes` directory
  perms briefly on a host) → POST /v1/volumes → verify 500 returned AND
  no row in `volumes` table.
- Force a timeout (kill virtiofsd before responding) → same check.
- Normal happy path: POST /v1/volumes with `sandbox_id`, verify
  `auto_attach.ok = true` in response.

### Batch B — concurrency hardening (ship this week)

Closes the TOCTOU races and the missing transaction wrap. ~40 LOC.

| # | Fix | File | LOC | Risk |
|---|---|---|---|---|
| B1 | Advisory lock on org-cap check + insert | `apps/api/src/api/sandboxes.ts:280-410` | 15 | low — serializes per-org spawns only |
| B2 | Advisory lock on inflight-cap check + insert | same | 5 | low |
| B3 | Wrap scheduler.claim + sandbox.insert + command.enqueue in single tx | `apps/api/src/api/sandboxes.ts:312-510` | 20 | low |
| B4 | `withRetry` helper for 40001/40P01 errors | new `apps/api/src/db/retry.ts` + decorate auth.ts txs | 15 | none |

**Test plan:**
- Burst test: 50 concurrent POSTs to one org with cap=10, in-flight=10.
  Today: race lets 12+ through. After: exactly 10 (rest get 429).
- Deadlock injection (manual SQL session that holds a row lock) →
  verify retry fires, request eventually succeeds.

### Batch C — queue improvements (ship next week)

Closes the 30-min visibility window. ~80 LOC + 1 schema migration.

| # | Fix | File | LOC | Risk |
|---|---|---|---|---|
| C1 | Add `host_commands.visibility_timeout_s` column (default 1800) | schema + migration | 5 | none (ALTER ADD with default is instant on PG≥11) |
| C2 | Per-op timeout when enqueuing | every `db.insert(hostCommands)` call (~20 sites) | 30 | low |
| C3 | Reconciler uses per-cmd timeout instead of hardcoded 30m | `apps/api/src/reconciler.ts:151-162` | 5 | low |
| C4 | Add `attempts` + `max_attempts` columns + auto-retry in complete handler | schema + `hosts.ts:163-262` | 40 | medium |
| C5 | Dead-letter table + admin UI to inspect/replay | new schema + admin route + UI | ~100 | low |

**Test plan:**
- C1-C3: kill a host-agent mid-`sandbox.exec`. Today: sandbox blocks
  30 min then errors. After: errors at 60s.
- C4: simulate `volume.attach` failure (intermittent virtio race),
  verify it's auto-retried up to max_attempts. Inspect `attempts`
  column.
- C5: trigger 3 retries that all fail, verify command lands in DLQ.

### Batch D — pool + observability (ship anytime, low risk)

Tightens config defaults. ~30 LOC.

| # | Fix | File | LOC | Risk |
|---|---|---|---|---|
| D1 | `max_lifetime: 1800` + `connect_timeout: 5` + `statement_timeout` | `apps/api/src/db/client.ts` | 5 | none |
| D2 | `application_name` per process | same | 1 | none |
| D3 | Enable `pg_stat_statements` extension at bootstrap | `infra/01-bootstrap.sh` + `postgresql.conf` | 5 | none — adds one extension |
| D4 | Pool saturation alarm in heartbeat loop | new in `apps/api/src/server.ts` | 15 | none |
| D5 | Diagnostic SQL bundle | new `infra/scripts/pg-diag.sh` | 30 | none |

**Test plan:**
- D1: synthetic 35s query, verify it's killed by statement_timeout.
- D3: connect to PG, run `select * from pg_stat_statements limit 1` → returns rows.
- D4: artificially open 60 connections, verify alarm fires in journal.

### Batch E — idempotency (ship when needed)

Defer until first user complaint or before going GA. ~110 LOC + schema.

| # | Fix | File | LOC | Risk |
|---|---|---|---|---|
| E1 | `idempotency_keys` table + middleware | new schema + new middleware | 80 | low |
| E2 | Wire into all POST handlers via Hono middleware | various | 5 (one-liner) | low |
| E3 | SDK auto-sets `Idempotency-Key` on POST | `packages/sdk-ts/src/index.ts` | 10 | low |
| E4 | SDK auto-retry on idempotent verbs | same | 30 | low |
| E5 | Reconciler purges keys >24h old | `reconciler.ts` | 5 | none |

## Total LOC by batch

| Batch | LOC | Schema migrations | Time to ship |
|---|---|---|---|
| A | 34 | 0 | 30 min |
| B | 55 | 0 | 1-2 hours |
| C | 180 | 2 columns + 1 table | 3-4 hours |
| D | 56 | 0 (extension) | 30 min |
| E | 130 | 1 table | 2-3 hours |
| **Total** | **455** | **3 migrations** | **~10 hours** |

## What we deliberately do NOT change

- Drizzle escape hatches → builder calls. 148 sites, zero perf benefit,
  high regression risk. Keep escape hatches where they are.
- READ COMMITTED → SERIALIZABLE. Adds 40001 retry overhead; we don't need
  the strong guarantees.
- postgres-js → another driver. It's already the fastest.
- Postgres → another DB (CockroachDB, MySQL, etc.). Massive rewrite for
  zero net value at current scale.
- Adding pgbouncer. Single CP doesn't need it.

## Open questions for you (Vukasin)

1. **Idempotency keys** — ship now (Batch E) or wait for first user
   complaint? My take: wait. None of E2B/Modal/Daytona expose them.
2. **DLQ admin UI** — worth it? My take: yes if we ship Batch C; ops will
   want to inspect failures. ~100 LOC of dashboard + 50 LOC of admin API.
3. **`pg_stat_statements`** — operator decision; some prefer to keep
   extensions minimal. My take: enable. Built-in, free, invaluable for
   slow-query investigation.
4. **Multi-CP leader election** — billing.ts and reconciler.ts assume
   single CP. Do we ever plan to run multi-CP? If yes, add advisory-lock
   based leader election now (~30 LOC) before it becomes a 3am incident.

## Suggested order if you can only ship 2 batches this week

1. **A (bug fixes)** — must-do, fixes shipped bugs.
2. **D (pool + obs)** — cheap, defensive, gives us pg_stat_statements
   for the next investigation.

If you can fit a third: **B (concurrency hardening)** — solid value,
forward-compatible with batches C/E.

C and E are the more invasive ones — sequence them when you have a quiet
week.
