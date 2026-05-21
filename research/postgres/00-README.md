# Postgres research — AegentCloud control plane

This folder is the spec we'll implement from. Read in order; each doc cites
the file:line of the current state and proposes a concrete delta.

## Reading order

1. **[01-isolation-and-locking.md](01-isolation-and-locking.md)** — how Postgres
   actually locks rows, isolation levels, `FOR UPDATE` variants, advisory locks.
   Grounds the rest.
2. **[02-job-queues-with-skip-locked.md](02-job-queues-with-skip-locked.md)** —
   the `host_commands` table is a polled job queue. Our implementation is mostly
   correct (`FOR UPDATE SKIP LOCKED` + 30-min orphan reaper). Gaps: no
   per-command retry, no dead-letter, no per-op visibility timeout, agent crash
   between pick and exec leaves a 30-min stall.
3. **[03-transactions-and-atomic-ops.md](03-transactions-and-atomic-ops.md)** —
   the 5 explicit `db.transaction()` blocks (all in auth.ts, all clean), the
   two TOCTOU races in sandbox cap checks, and **the two volume-create bugs
   I shipped today**.
4. **[04-connection-pooling.md](04-connection-pooling.md)** — postgres-js sizing,
   what `max:64, idle_timeout:30` actually does, what's missing
   (`max_lifetime`, `connect_timeout`), how to add a saturation alarm.
5. **[05-idempotency-and-retries.md](05-idempotency-and-retries.md)** — we have
   none. What it'd take to add Idempotency-Key headers, and why most public
   sandbox APIs (E2B, Modal) don't bother for `POST /sandboxes`.
6. **[06-implementation-plan.md](06-implementation-plan.md)** — prioritized
   work list with file:line, estimated diff size, blast radius, test plan.
   Read this last; it sequences everything.

## Headline findings

| # | Issue | Severity | File |
|---|---|---|---|
| 1 | `POST /v1/volumes` leaves volume in `state='pending'` forever when `volume.create` fails or times out | 🚨 high | `apps/api/src/api/volumes.ts:77,117,127` |
| 2 | Org sandbox-cap + in-flight cap are check-then-insert races (mild over-subscription possible) | ⚠ medium | `apps/api/src/api/sandboxes.ts:286-310` |
| 3 | `host_commands` reaper window is 30 min — an agent crash mid-exec stalls user-facing ops for half an hour | ⚠ medium | `apps/api/src/reconciler.ts:151-162` |
| 4 | `billing.ts` uptime sampler is not multi-CP-safe (no leader election) — double-bills if two CPs ever run | ⚠ medium (future risk) | `apps/api/src/billing.ts:30-40` |
| 5 | No `max_lifetime` on the pg pool — long-lived sandbox-cloud connections accumulate plan-cache bloat | low | `apps/api/src/db/client.ts:14` |
| 6 | No `statement_timeout` set per session — a stuck `db.execute` can hold a connection forever | low | global |

What's NOT a problem (audited, confirmed clean):
- Soft-delete filters: every `WHERE` we checked has `deleted_at IS NULL`.
- Atomic state transitions: `provisioning → running → stopping → stopped → archived → deleted` are all
  guarded by state checks in the UPDATE.
- The warm-pool claim and scheduler host allocation both use `FOR UPDATE SKIP LOCKED` correctly.
- Drizzle escape-hatch usage (148 sites) is appropriate — they're where the
  builder genuinely doesn't express the SQL well (CTEs with UPDATE-RETURNING,
  SKIP LOCKED, etc.). No need to convert.

## Out of scope

- Replacing postgres-js with another driver. It's the fastest pg driver for
  Node/Bun; Drizzle wraps it natively.
- Sharding / read replicas. Not yet warranted at our scale.
- Migrating to a different queue substrate (Redis Streams, NATS JetStream).
  Our `host_commands` pattern is fine for current throughput; revisit at
  ≥500 commands/sec.

## Conventions used in these docs

- **TL;DR** at the top of each doc: 3-5 bullets, no more.
- **Theory** sections are short — just enough to ground the recommendation. Links
  to the canonical Postgres docs for depth.
- **Our codebase** sections always cite `file:line` from `apps/api/src/` or `hosts/`.
- **Recommended pattern** is a code sketch you can paste, not pseudo-code.
- All SQL examples use **lowercase keywords** to match what Drizzle emits
  via `sqlExpr\`\`` (consistency in grep output).
