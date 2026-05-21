# Polled job queues in Postgres — applied to `host_commands`

## TL;DR

- Our `host_commands` table is a textbook Postgres-as-queue implementation:
  insert from CP, `FOR UPDATE SKIP LOCKED` claim from agent, status field
  marks pending→in_progress→done/failed.
- **What's right:** atomic claim (no double-pick), per-host fan-out, ULID
  PK gives natural FIFO when sorted by `created_at`.
- **What's missing:**
  1. No per-op **visibility timeout** — every command waits the global
     30-min reaper window if its agent crashes between pick and complete.
     For interactive ops (exec, file write) this means a stuck request
     can fail-loud at minute 30 instead of minute 1.
  2. No **per-command retry counter / dead-letter**. A flaky op (e.g.
     transient virtio-fs socket race) is retried by the user, not by the
     queue.
  3. No **fairness across orgs/sandboxes** — one org spawning 100
     sandboxes monopolizes the FIFO. Mitigated today by per-org inflight
     cap, but explicit fairness would be cleaner.
  4. The poll loop in host-agent is a busy-wait at 25ms when commands
     exist, 250ms when empty. **PG LISTEN/NOTIFY** would cut idle
     wake-ups to near-zero.

## Postgres as a queue — when it's the right call

Yes when:
- You already have Postgres, want one DB to back up.
- ≤few-K commands/sec sustained.
- Need transactional enqueue ("INSERT command iff sandbox row created").
- Want SQL queryability of the queue (debug-friendly).

No when:
- ≥10K commands/sec sustained (lock contention starts mattering).
- Need pub/sub fan-out across many consumers (NATS/Redis Streams better).
- Need cross-DC replication of the queue itself.

AegentCloud is squarely in the "yes" camp at current scale. The pattern
scales to ~5K cmd/s on modest hardware (3-host benchmark in the linked
Crunchy Data post below).

Refs:
- Crunchy Data, "Choosing a Postgres Queue", 2023:
  https://www.crunchydata.com/blog/message-queuing-using-native-postgresql
- River (Go queue on Postgres) — production-tested impl of the same
  primitives we're using: https://github.com/riverqueue/river

## The canonical claim pattern (what we do)

```sql
with picked as (
  select id from host_commands
   where host_id = $1 and status = 'pending'
   order by created_at asc limit $2
   for update skip locked
)
update host_commands set status = 'in_progress', picked_at = now()
 where id in (select id from picked)
 returning *;
```

Found at `apps/api/src/api/hosts.ts:144-161`.

Why each piece matters:
- **CTE wrapping the SELECT**: lets us SELECT-then-UPDATE in one
  statement (atomic in any isolation level).
- **`for update`**: takes a row-exclusive lock; another concurrent claim
  can't pick this row.
- **`skip locked`**: if a row is already locked by another claim,
  silently skip it instead of waiting. This is what gives the queue its
  parallelism.
- **`order by created_at asc limit N`**: FIFO ordering + bounded batch
  size per poll. The host-agent picks N=4 per poll.
- **`status='in_progress', picked_at=now()`**: the visibility-timeout
  primitive. `picked_at` is what the reaper uses to identify zombies.
- **`returning *`**: hands the agent everything it needs in one round-trip.

## The lifecycle

```
        CP                       host_commands                host-agent
   ─────────────                ──────────────                ───────────
    enqueue   ──── INSERT ─────►  pending
                                                              poll  ◄──── 25ms loop
                                  in_progress ◄── UPDATE ──── claim (SKIP LOCKED)
                                                              [exec op]
                                  done/failed ◄── UPDATE ──── complete
   sandboxStateUpdate ◄────────  result jsonb
```

CP-side enqueue: `apps/api/src/api/sandboxes.ts:481-511` (sandbox.create),
`volumes.ts:62-67` (volume.create), `reconciler.ts:215-227` (auto-archive),
plus ~20 other op types.

Agent-side poll + exec: `hosts/host-agent/cmd/host-agent/main.go:464-1097`
(pollLoop + executors).

Agent-side complete: POST `/internal/hosts/:hostId/commands/complete`
handler at `apps/api/src/api/hosts.ts:163-262`. Updates the command row
AND optionally the sandbox row (sandboxStateUpdate field) in the same
transaction-ish flow.

## Gap 1 — per-op visibility timeout

Today: `reconciler.ts:151-162` marks any in_progress command with
`picked_at < now() - interval '30 minutes'` as failed.

That's the same timeout for `exec` (synchronous, user is waiting), `archive`
(background, hours OK), and `backup` (background, hours OK). User-facing
ops get stuck for 30 min when an agent crashes.

**Proposed fix:** add a `visibility_timeout_s` column to host_commands
(default 1800, but enqueuers set it per op type). Reaper uses
`picked_at < now() - make_interval(secs => visibility_timeout_s)`.

Per-op recommended values:
| op | timeout |
|---|---|
| sandbox.exec, files.*, run-code, share.* | **60s** |
| sandbox.create, sandbox.restore | 180s |
| sandbox.start, sandbox.stop, sandbox.pause, sandbox.resume | 60s |
| volume.create, volume.attach, volume.detach | 60s |
| sandbox.archive, sandbox.unarchive, sandbox.backup | 1800s |
| sandbox.snapshot, sandbox.restore-snapshot | 300s |

Diff size: ~30 LOC (schema migration + per-enqueuer default + reaper SQL).
Migration is `ALTER TABLE host_commands ADD COLUMN visibility_timeout_s int NOT NULL DEFAULT 1800` — instant on Postgres ≥11 because the default is constant.

## Gap 2 — no retry counter / dead-letter

Today: a failed command's status flips to `failed` and stays there. The
sandbox/volume row is also marked failed. The user has to re-issue the
request.

For genuinely transient failures (vsock race, virtiofsd not yet
listening, host-agent restart mid-op), automatic retry would convert
visible failures into invisible delays.

**Proposed fix:** add `attempts int default 0`, `max_attempts int default 1`.
On the complete handler's failed branch, if attempts < max_attempts,
re-enqueue (status='pending', picked_at=null, attempts++) instead of
marking failed.

Per-op `max_attempts`:
| op | max_attempts | reason |
|---|---|---|
| sandbox.exec, files.* | 1 | user requested; let them retry semantically |
| sandbox.create, sandbox.restore | 1 | failures are usually deterministic (OOM, bad template) |
| volume.attach, volume.detach | 3 | virtio-blk add-disk has transient races |
| sandbox.backup | 3 | reflink+S3 has S3-side flake |
| sandbox.archive, sandbox.unarchive | 3 | same |

When `attempts == max_attempts` and op fails: send to dead-letter
(separate table `host_commands_dlq` or just flag with `state='dead_letter'`).
Operator can inspect + manually re-enqueue.

Diff: ~50 LOC including the DLQ table.

## Gap 3 — fairness across orgs

Today: ORDER BY created_at asc means one org's burst delays everyone
else's commands. If org A enqueues 100 sandbox.create commands at
t=0 and org B enqueues 1 at t=0.5s, org B waits behind all 100.

This is invisible at our scale today (per-org inflight cap = 10 keeps
each org's queue depth bounded), but it's a future-proofing concern.

**Proposed fix (don't do this yet):** weighted-fair ordering:
```sql
order by (extract(epoch from created_at) +
          1000 * coalesce(org_seq, 0)) asc
```
where `org_seq` is per-org-per-host-second counter. River does
something similar with its "queue" concept.

Cost: complicates the SQL meaningfully. Defer until we see a noisy
neighbor problem.

## Gap 4 — busy-wait poll → LISTEN/NOTIFY

Today: pollLoop at `main.go:464-484` sleeps 25ms when commands exist,
250ms when empty. At 2 hosts × idle: ~8 polls/sec to CP, mostly empty.
At our enqueue rate that's fine, but at 100 hosts × idle = 400 polls/sec
of mostly-empty work.

Postgres has `LISTEN/NOTIFY`. Enqueuer does:
```sql
notify host_cmd_inserted, $hostId;
```
Subscriber gets a wake-up. We'd still poll periodically (every 5s) as a
safety net against missed notifies, but the bulk of latency drops to
the network RTT (~1ms instead of 0-250ms).

Caveat: `LISTEN/NOTIFY` is per-connection. With pgbouncer in transaction
mode, the LISTEN connection is the wrong abstraction. We don't use
pgbouncer today so this is fine; revisit if we ever add it.

Diff: ~30 LOC in host-agent (LISTEN goroutine) + 1 line in the enqueuer
(`pg_notify`). Defer until host count grows.

## Worked example: how a `sandbox.create` flows

1. **t=0**: User POSTs `/v1/sandboxes`. CP handler:
   - Validates body, checks org caps.
   - Calls `schedule(...)` → claims a host via FOR UPDATE SKIP LOCKED
     CTE on `hosts` (scheduler.ts:54-80). Decrements host capacity.
   - `INSERT into sandboxes (..., state='provisioning')`.
   - `INSERT into host_commands (..., op='sandbox.create', payload, status='pending')`.
   - Returns `{id, state: 'provisioning'}` to user.
2. **t=10ms**: host-agent's pollLoop tick:
   - POSTs `/internal/hosts/:id/commands/poll?max=4`.
   - CP handler runs the FOR UPDATE SKIP LOCKED CTE, returns 1 cmd.
3. **t=20ms**: host-agent spawns a goroutine running `startVM()`.
4. **t=1100ms**: CH boots, vsock comes up, invm-agent responds. Agent
   POSTs `/internal/.../commands/complete` with
   `{status:'done', sandboxStateUpdate: {state:'running', internalIp:'10.42.x.y'}}`.
5. CP handler: `UPDATE host_commands SET status='done', finished_at=now() ...`,
   then `UPDATE sandboxes SET state='running', internal_ip=...`.
6. User polls `/v1/sandboxes/:id` → sees `state='running'`.

Failure mode if host-agent crashes between step 3 and 4:
- Command stays `in_progress`, picked_at = t=10ms.
- Reconciler at t=30min sees `now() - picked_at > 30min`, flips
  `sandboxes` to `failed-start`, `host_commands` to `failed`.
- User saw `provisioning` for 30 min, then failed-start.

With per-op visibility timeout (gap 1 fix): user would see failed-start
at t=180s instead. With retries (gap 2 fix): a transient agent crash
would re-enqueue and succeed on retry, user never sees the failure.

## Recommendations summary

| Fix | Priority | LOC | Risk |
|---|---|---|---|
| Per-op visibility timeout (gap 1) | high | ~30 | low — schema add + default |
| Retry counter + DLQ (gap 2) | medium | ~50 | medium — semantics of double-exec |
| Fairness ordering (gap 3) | low | ~10 | low — defer |
| LISTEN/NOTIFY wake-up (gap 4) | low | ~30 | low — keep poll as fallback |

The visibility timeout fix is the highest-impact single change — it
turns a 30-minute user-facing stall into a 1-minute one for interactive
ops. Ship that first.

## References

- [SELECT FOR UPDATE / FOR NO KEY UPDATE / SKIP LOCKED](https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE)
- [LISTEN / NOTIFY](https://www.postgresql.org/docs/current/sql-listen.html)
- River queue implementation: https://github.com/riverqueue/river
- Crunchy Data, "Message queuing using native PostgreSQL", 2023:
  https://www.crunchydata.com/blog/message-queuing-using-native-postgresql
- 2ndQuadrant, "What is SELECT…SKIP LOCKED for", 2016:
  https://www.2ndquadrant.com/en/blog/what-is-select-skip-locked-for-in-postgresql-9-5/
