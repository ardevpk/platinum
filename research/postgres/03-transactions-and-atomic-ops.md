# Transactions & atomic operations

## TL;DR

- We have 5 `db.transaction()` blocks — all in `apps/api/src/api/auth.ts`,
  all clean: pure DB work, no external service calls, all <10ms.
- **🚨 Two real bugs I shipped in `volumes.ts` today** (audit found them):
  if `volume.create` fails or times out, the volume row is stuck in
  `state='pending'` forever. Caller sees a frozen row.
- The chained `volume.create` → `volume.attach` is also non-atomic — if
  attach fails after create succeeds, the volume becomes a half-state
  ("created but not attached") that the caller has to handle manually.
- General rule: **transactions must never call external services**
  (CH, S3, vsock, webhooks, HTTP). Use the outbox pattern instead.

## What a transaction guarantees

Postgres transactions give you ACID. The two properties we actually rely on:

1. **Atomicity**: all-or-nothing. Either every statement in the tx is
   visible to other connections, or none of it is.
2. **Isolation**: at READ COMMITTED, the tx sees a consistent snapshot
   per statement, and writes are invisible to other txs until COMMIT.

What transactions do NOT give you:
- Cross-system atomicity. If you write to Postgres AND send a webhook
  AND publish to S3, those three either all succeed or you have to write
  saga/outbox compensation logic.
- Cancellation safety. A `ROLLBACK` undoes DB state but does NOT undo
  a side-effect (HTTP call, file write, kernel action).

## The cardinal rule: keep transactions short

A long-running transaction:
- Holds row locks → other writers wait.
- Holds an open connection → reduces pool capacity.
- Holds an MVCC snapshot → bloats the table by preventing VACUUM cleanup.

A 5-second tx that hits S3 might block a 5ms scheduler claim that's
trying to read the same host row. Don't.

**Heuristic:** if your transaction body has `await fetch()`, `await s3.put()`,
or any `exec.Command()` — it's too long. Refactor into:
1. Write intent to a queue table (transactional).
2. Background worker picks intent, does external work, marks done
   (separate transaction).

This is the **outbox pattern**, and we already use it for `host_commands`.

## Our 5 transactions — all clean

All in `apps/api/src/api/auth.ts`. Pattern:

```ts
await db.transaction(async (tx) => {
  await tx.insert(...).values(...);
  await tx.insert(...).values(...);
  // …
});
```

Detail:
| Line | Purpose | External calls? | Duration |
|---|---|---|---|
| auth.ts:169-178 | Signup: insert org + user + member + optional invite-accept | none | <10ms |
| auth.ts:253-261 | Password-reset confirm: update hash, delete sessions, delete codes | none | <5ms |
| auth.ts:352-355 | Create org: insert org + member | none | <5ms |
| auth.ts:449-451 | Accept invite: insert member + update invite | none | <5ms |
| auth.ts:613-620 | Delete account: cascade across sessions/keys/members/orgs | none | <10ms |

✅ These are the right shape. Nothing to change.

## What's NOT in transactions but maybe should be

### `POST /v1/sandboxes` — sandboxes.ts:228-555

The handler does:
1. Validate body.
2. Check template + caps (multiple SELECTs).
3. **Claim host via scheduler** (UPDATE hosts.cpu_allocated…).
4. **INSERT sandboxes row** (state='provisioning').
5. **INSERT host_commands row** (op='sandbox.create').
6. (Optional) UPDATE volumes to mark them attached.
7. Return 201 to user.

If step 5 fails after step 3 succeeds, the host has phantom-allocated
capacity but no sandbox tracking it. Reconciler eventually reclaims it
(via the `lost host` and `orphaned commands` paths), but the window
is up to 10s.

**Is this worth fixing?** Probably not. Steps 3–5 are pure DB and run
in <5ms. Failure between them is rare (network blip mid-tx, basically).
A transaction wrap is ~10 LOC and gives us strict atomicity:

```ts
await db.transaction(async (tx) => {
  const placement = await tx.execute(sqlExpr`... UPDATE hosts ... RETURNING ...`);
  if (!placement) throw new HTTPException(503, 'no capacity');
  await tx.insert(sandboxes).values({...});
  if (body.volume_ids.length) await tx.update(volumes).set(...).where(...);
  await tx.insert(hostCommands).values({...});
});
```

Trade-off: the transaction holds a row lock on the host row through 3
extra inserts (~2ms more). Under burst spawn, this serializes spawns
*for the same host* — but they were going to serialize on the
`FOR UPDATE` anyway. Net: tiny throughput hit, much better failure
semantics.

**Recommendation: ship this** as part of the cleanup pass. Low risk.

### `volume.create` + chained `volume.attach` — volumes.ts:21-136 🚨

This is the one I just shipped that has real bugs. Three failure paths
leak state:

**Bug 1 (volumes.ts:117-124) — create-failed path**:
```ts
if (cmd?.status === 'failed') {
  return c.json({ error: 'volume create failed', ... }, 500);
}
```
The volume row was INSERTed at line 57 with `state='pending'`. The
host_command failed → we return 500 to caller. **Volume row stays
'pending' forever.** Caller sees the volume in their list, can't delete
it (because pending isn't in the deletable states).

**Fix:** before returning 500, set `state='failed'` (new state) or
hard-DELETE the volume row:
```ts
if (cmd?.status === 'failed') {
  await db.delete(volumes).where(eq(volumes.id, id));
  return c.json({ error: 'volume create failed', detail: cmd.errorMessage }, 500);
}
```

**Bug 2 (volumes.ts:127-132) — create-timeout path**:
```ts
if (!backingPath) return c.json({ error: 'volume create timed out' }, 504);
```
Same issue. Volume row stuck at 'pending'.

**Fix:** same — hard-DELETE before returning 504. The host-agent may
still complete the underlying allocation; the reconciler should pick up
orphaned `volume.create` commands with no matching volume row and
clean up the ext4 file.

**Bug 3 (chained attach failure) — volumes.ts:99-114, 117-124**:
If `volume.create` succeeds and the volume is `state='available'`, but
`volume.attach` then fails, we return 207 with a warning. The volume
is in a real state (`available`, on disk), but the caller wanted
`attached` and didn't get it. The 207 + warning is the right semantic
— caller can re-attach via the regular endpoint.

This isn't a bug; it's a documented partial-failure. But the warning
message should be machine-readable so SDKs can retry:
```json
{
  "id": "vol_...", "state": "available", "host_id": "...",
  "auto_attach": { "ok": false, "error_code": "ATTACH_FAILED", "detail": "..." }
}
```

### Why not just wrap volume.create + attach in a transaction?

Tempting but wrong. Both ops are queued to `host_commands` and executed
by the host-agent over seconds. A 30-second transaction holding open
the volumes row would (a) burn pool capacity, (b) starve concurrent
reads of that row, (c) make rollback meaningless (if the attach already
ran on the host, ROLLBACK doesn't undo the kernel virtio-blk action).

The right answer is: **make each step idempotent and recoverable**, not
atomic. Which is what we already do at the host_commands level — the
fix is to extend it to the volume row's state lifecycle.

## The right pattern for chained ops: explicit saga

For volume.create + attach, the right pattern is:

```ts
// Step 1: create. On failure, hard-DELETE volume row.
const vol = await createVolume(...);  // throws on fail; row deleted

// Step 2: attach. On failure, leave volume in 'available' state and
// return a clear 207 to caller with auto_attach.ok = false.
try {
  await attachVolume(vol.id, sandboxId);
} catch (e) {
  return c.json({
    ...vol,
    auto_attach: { ok: false, error_code: e.code, detail: e.message },
  }, 207);
}

return c.json({ ...vol, auto_attach: { ok: true } });
```

Each step's failure cleanly delineates what state the system is in.
Caller code can `if (!resp.auto_attach.ok) retryAttach()`. No half-states.

## Concrete fixes to ship

### Fix 1: hard-delete on volume.create failure paths (HIGH priority)

`apps/api/src/api/volumes.ts:117-124` and `127-132`. ~8 LOC.

```ts
if (cmd?.status === 'failed') {
  await db.delete(volumes).where(eq(volumes.id, id));
  return c.json({ error: 'volume create failed', detail: cmd.errorMessage }, 500);
}
// ... at timeout:
if (!backingPath) {
  await db.delete(volumes).where(eq(volumes.id, id));
  return c.json({ error: 'volume create timed out' }, 504);
}
```

### Fix 2: structured auto_attach response (MEDIUM priority)

`apps/api/src/api/volumes.ts:91-133`. Replace the freeform `warning`
string with a machine-readable `auto_attach: { ok, error_code, detail }`.
Update SDK types in `packages/sdk-ts/src/index.ts`. ~20 LOC.

### Fix 3: wrap POST /v1/sandboxes scheduler+insert in a transaction (MEDIUM priority)

`apps/api/src/api/sandboxes.ts:312-510`. ~20 LOC delta. Verify the
transaction body is still <50ms under load (it should be — all
in-DB).

### Fix 4: add `cleanup orphan volume.create commands` to reconciler (LOW priority)

If we ever fail to hard-DELETE the volume row (e.g., DB connection
drop mid-cleanup), the reconciler should sweep:
```sql
delete from volumes
 where state = 'pending'
   and created_at < now() - interval '5 minutes';
```
~5 LOC in `reconciler.ts`.

## References

- [PostgreSQL Transactions](https://www.postgresql.org/docs/current/tutorial-transactions.html)
- "Pattern: Saga" - Microservices.io:
  https://microservices.io/patterns/data/saga.html
- "Pattern: Transactional outbox":
  https://microservices.io/patterns/data/transactional-outbox.html
- Brandur Leach, "Postgres for the win as a job queue", 2017:
  https://brandur.org/postgres-queues
