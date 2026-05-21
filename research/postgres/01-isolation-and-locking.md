# Isolation & locking in Postgres — applied to AegentCloud

## TL;DR

- We run **READ COMMITTED** everywhere (Postgres default; postgres-js doesn't
  upgrade it). This is the right default for short OLTP transactions but
  it does **not** prevent "lost updates" — only `FOR UPDATE` does.
- Our hot paths (scheduler, warm-pool claim, command poll) all use
  `FOR UPDATE SKIP LOCKED` inside a CTE. This is correct and idiomatic.
- The two `SELECT count(*) → if < cap → INSERT` patterns in `sandboxes.ts`
  are TOCTOU races. Postgres won't save you here — READ COMMITTED sees a
  fresh snapshot per statement; two concurrent POSTs will both see count=24
  and both insert. **Fix: advisory lock on `(org_id, 'sandbox-create')` for
  the duration of the check + insert.**
- Use `pg_advisory_xact_lock` (auto-released on tx end), never
  `pg_advisory_lock` (manual release, leaks on crash).

## Postgres isolation in 30 seconds

Postgres supports 3 isolation levels (4 SQL standard, but READ UNCOMMITTED
maps to READ COMMITTED in Postgres):

| Level | Phantom reads | Non-repeatable reads | Lost updates | Cost |
|---|---|---|---|---|
| **READ COMMITTED** (default) | ✅ possible | ✅ possible | ✅ possible | cheap |
| **REPEATABLE READ** | ❌ prevented | ❌ prevented | ❌ prevented (raises 40001) | snapshot per tx |
| **SERIALIZABLE** | ❌ prevented | ❌ prevented | ❌ prevented (raises 40001) | predicate locks |

"Lost update" = two concurrent transactions both read X, both compute X+1,
both write back. Result: X+1, not X+2.

**READ COMMITTED behavior we rely on:** every statement sees the latest
committed snapshot at statement-start. A `SELECT count(*)` after another tx
commits will see the new row. `UPDATE ... WHERE` re-evaluates the WHERE
against the latest snapshot for matching rows (this is why our atomic-state
transitions work — `UPDATE sandboxes SET state='running' WHERE state='provisioning'`
won't double-fire even under concurrent UPDATEs).

**What READ COMMITTED does NOT do**: prevent two `SELECT count`s from
both returning 24 in different transactions. For that you need either
`FOR UPDATE` on a shared row or an advisory lock.

Postgres docs: https://www.postgresql.org/docs/current/transaction-iso.html

## Row-locking variants

| Clause | Blocks | Allows others to | When to use |
|---|---|---|---|
| `for update` | UPDATE, DELETE, other FOR UPDATE/NO KEY UPDATE/SHARE | nothing | strongest; default if unsure |
| `for no key update` | UPDATE of key cols, DELETE, FOR UPDATE/NO KEY UPDATE | SELECT FOR SHARE, FOR KEY SHARE | when you'll UPDATE non-key cols only (lets FKs read) |
| `for share` | UPDATE, DELETE, FOR UPDATE/NO KEY UPDATE | SELECT, FOR SHARE, FOR KEY SHARE | rarely useful in practice |
| `for key share` | DELETE, FOR UPDATE | almost everything | what FK checks use internally |

All accept these qualifiers:
- `nowait` — error immediately if can't lock (SQLSTATE 55P03)
- `skip locked` — silently skip locked rows; pick the next available
- `of table_name` — only lock rows from these tables (when joining)

**Our pattern (correct):** `select ... for update of host skip locked` in
the scheduler's host-claim CTE. Two concurrent scheduler calls pick disjoint
host candidates; neither blocks.

**A pattern we DON'T use but should consider:** `for no key update` instead
of `for update` in the scheduler, since we're updating capacity counters,
not the `id`. Lets FK validations on `sandboxes.host_id → hosts.id` proceed
without waiting. Marginal benefit at our scale.

## Advisory locks

Postgres has a separate mutex system for application-level coordination:

```sql
-- session-scoped (released by pg_advisory_unlock OR session close)
select pg_advisory_lock(key);

-- transaction-scoped (released on COMMIT/ROLLBACK; cannot leak)
select pg_advisory_xact_lock(key);

-- both come in try_ variants:
select pg_try_advisory_xact_lock(key);  -- returns bool, doesn't block
```

`key` is a `bigint` (or two `int4`s). Convention: hash a string to a bigint.

```sql
select pg_advisory_xact_lock(hashtext('sandbox-cap:' || $org_id));
```

`hashtext()` returns a 32-bit hash, so you get ~10^9 distinct keys — fine
for org-keyed locks. Collisions cause occasional false serialization
between unrelated orgs (harmless; you just wait one tx).

**Rule of thumb:** use `pg_advisory_xact_lock` (auto-release) unless you
have a reason for session-scope. The `_xact_` variant is impossible to
leak. Always check `_xact_` in queries via `pg_locks` if debugging:
```sql
select locktype, classid, objid, granted from pg_locks where locktype='advisory';
```

Postgres docs: https://www.postgresql.org/docs/current/explicit-locking.html#ADVISORY-LOCKS

## When to upgrade past READ COMMITTED

Three legitimate cases:

1. **Same-row UPDATE based on its current value** that isn't expressible
   as a single SQL statement — use `FOR UPDATE` to lock then update.
   *Easier alternative:* express it as `UPDATE x SET val = val + 1` (one
   statement, atomic in READ COMMITTED).

2. **Read multiple rows that must be a consistent snapshot** — e.g.,
   billing month-end totals across many sandboxes. Use **REPEATABLE READ**.
   *Cost:* a snapshot is held for the duration. Don't combine with
   external service calls.

3. **Application-level invariant that spans rows** — e.g., "sum of
   sandbox cpu allocations on host ≤ host capacity". This is what our
   scheduler does, but it uses explicit `FOR UPDATE` on the host row
   instead of upgrading the isolation level. **That's the right call.**
   SERIALIZABLE works but has higher 40001-retry rates under load.

## Our codebase — current locking

### scheduler.ts:39-99 (host allocation) — ✅ correct

```ts
const [picked] = await db.execute(sqlExpr`
  with candidate as (
    select id from hosts
     where state = 'ready'
       and (cpu_total - cpu_allocated) >= ${req.cpu}
       ...
     order by (cpu_total - cpu_allocated) desc
     limit 1
     for update skip locked
  )
  update hosts set cpu_allocated = cpu_allocated + ${req.cpu}, ...
   where id in (select id from candidate)
   returning id, ...
`);
```

This is the canonical "atomic claim from a candidate pool" pattern. The
CTE's `FOR UPDATE SKIP LOCKED` picks a candidate without waiting on other
schedulers; the outer UPDATE both commits the claim and returns the row
in one statement. No explicit transaction needed — single-statement
auto-commit is atomic.

### warmPool.ts:121 (warm-claim) — ✅ correct

Same pattern: `FOR UPDATE OF s SKIP LOCKED` on a SELECT, immediate UPDATE
that transfers ownership. Race-safe.

### hosts.ts:144-161 (`/commands/poll`) — ✅ correct

```sql
with picked as (
  select id from host_commands
   where host_id = $1 and status = 'pending'
   order by created_at asc limit $2
   for update skip locked
)
update host_commands set status = 'in_progress', picked_at = now()
 where id in (select id from picked)
 returning *
```

This is the textbook polled-queue claim. The host-agent never sees a
command that another agent (or another poll from the same agent) already
claimed. Worth noting in the research because this is the pattern we'd
want for ANY future polled work.

## Our codebase — gaps

### `apps/api/src/api/sandboxes.ts:286-310` — TOCTOU on caps (🚨 fix)

Current:
```ts
const [{ count }] = await db.execute(sqlExpr`
  select count(*)::int as count from sandboxes
   where org_id = ${auth.orgId} and ...`);
if (count >= cap) return c.json({ error: '...' }, 429);
// ... insert sandbox
```

Two concurrent POSTs both see `count=24`, both pass the check, both
INSERT. Org ends up with 26 sandboxes vs the 25 cap.

**Fix (proposed):** wrap the check + insert in an advisory-lock'd block:

```ts
await db.transaction(async (tx) => {
  await tx.execute(sqlExpr`
    select pg_advisory_xact_lock(hashtext('sandbox-cap:' || ${auth.orgId}))`);
  const [{ count }] = await tx.execute(sqlExpr`
    select count(*)::int as count from sandboxes
     where org_id = ${auth.orgId} and ...`);
  if (count >= cap) throw new HTTPException(429, {...});
  // ... INSERT inside same tx
});
```

Concurrent POSTs for the same org now serialize on the advisory lock; the
second sees the first's INSERT and rejects with 429. POSTs from different
orgs don't contend (different hash key). Cost: ~1ms extra per spawn.

The same pattern applies to the in-flight cap check on the next 8 lines.

### Long-running transactions — ❌ none exist (✅)

The audit checked every `db.transaction()` (5 in auth.ts) and confirmed
none call external services (CH, S3, vsock, webhooks). All are pure DB
work, <10ms. This is the right discipline — keep transactions short.

If you ever need to coordinate "external thing + DB update", use the
outbox pattern: write the intent to a table inside the tx, have a
background worker pick it up and call the external service. See
`host_commands` for our existing version of this.

## Recommendations summary

1. Add `pg_advisory_xact_lock(hashtext('sandbox-cap:' || org_id))` around
   the cap check + insert in `sandboxes.ts:280-410`. ~10 LOC.
2. Document the "atomic claim via CTE + FOR UPDATE SKIP LOCKED" pattern
   in `db/README.md` (small) as the canonical way to add new polled-work
   tables.
3. Don't upgrade global isolation level. Keep READ COMMITTED + targeted
   locks where needed. Targeted SERIALIZABLE on specific transactions
   (e.g., billing month-end aggregations) is fine — but doesn't exist
   today and isn't urgent.

## References

- [PostgreSQL Transaction Isolation](https://www.postgresql.org/docs/current/transaction-iso.html)
- [Explicit Locking](https://www.postgresql.org/docs/current/explicit-locking.html)
- Wenz, "SKIP LOCKED for low-impact work queues in PostgreSQL 9.5+", 2016.
  https://www.2ndquadrant.com/en/blog/what-is-select-skip-locked-for-in-postgresql-9-5/
