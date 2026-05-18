# Idempotency & retries

## TL;DR

- We have **no idempotency at the HTTP layer**. A retried `POST /v1/sandboxes`
  creates a second sandbox. Same for `POST /v1/volumes`.
- Most public sandbox APIs (E2B, Modal, Daytona) don't bother either —
  the surface area is `POST /sandboxes`, and clients are expected to
  not retry POSTs blindly. Adding Stripe-style `Idempotency-Key` is a
  ~80 LOC change but not urgent unless we see real duplicate-sandbox
  complaints.
- The **internal** retries that matter are server-side: should we
  re-execute a failed `host_commands` job? Today: no. See doc #2 for
  the queue-level retry proposal.
- Postgres can throw `40001` (serialization failure) at SERIALIZABLE,
  or `40P01` (deadlock) at any level. We don't catch + retry these
  anywhere. Trivial to add; would protect against transient lock-order
  hiccups.

## What "idempotency" actually means

Different layers, different meanings:

1. **HTTP idempotency**: an `Idempotency-Key: <uuid>` header that says
   "this is the same request as last time, return the same answer, don't
   double-execute side-effects." Required for safe client retries on
   network timeouts. Stripe is the canonical implementation.
2. **DB transaction retry**: a transaction that aborts with 40001 or
   40P01 must be retried by the application. Postgres requires this for
   SERIALIZABLE; READ COMMITTED can also see 40P01 from deadlocks.
3. **Queue job idempotency**: a job picked twice (because of crash +
   replay) should produce the same result. Either the job is naturally
   idempotent (PUT-like) or it carries a dedup key.

We handle (3) implicitly: every `host_commands` job operates on a
specific `sandbox_id` whose state guards re-execution (an `op='sandbox.start'`
on a sandbox already running just returns immediately). We don't
handle (1) or (2).

## HTTP idempotency — Stripe-style

Pattern:

```
POST /v1/sandboxes
Idempotency-Key: 0b3f5a8c-1d2e-4f3a-9b8c-7d6e5f4a3b2c
{...spec...}
```

Server:
1. Look up `idempotency_keys (key, org_id, request_hash, response_body, status, created_at)`.
2. If found with matching `request_hash`: return cached response.
3. If found with different `request_hash`: 422 "idempotency key reused
   with different body".
4. If not found: execute the request, then INSERT the result keyed by
   `(key, org_id)`.
5. Background job purges keys older than 24h.

Schema add:
```sql
create table idempotency_keys (
  key            text not null,
  org_id         text not null references orgs(id) on delete cascade,
  request_hash   text not null,
  status_code    int  not null,
  response_body  jsonb not null,
  created_at     timestamptz not null default now(),
  primary key (key, org_id)
);
create index idempotency_keys_created_idx on idempotency_keys (created_at);
```

Middleware (Hono):
```ts
const idem = c.req.header('idempotency-key');
if (idem) {
  const [hit] = await db.select().from(idempotencyKeys).where(and(
    eq(idempotencyKeys.key, idem),
    eq(idempotencyKeys.orgId, auth.orgId),
  )).limit(1);
  if (hit) {
    const reqHash = await sha256(await c.req.text());
    if (hit.requestHash !== reqHash) return c.json({ error: 'idempotency key reused with different body' }, 422);
    return c.json(hit.responseBody, hit.statusCode);
  }
  // ... do the thing, then cache the response:
  await db.insert(idempotencyKeys).values({...});
}
```

Cost:
- Schema migration: 1 new table, 1 index.
- ~80 LOC middleware + integration into key POST handlers.
- ~5ms latency added per POST (1 extra SELECT + 1 INSERT).
- DB storage: ~1 KB per request × 24h × ~10K req/day = ~10 MB. Trivial.

**When to ship this:** when an SDK user opens an issue saying "I got two
sandboxes back from one create call after my network blipped". Not before.

## Retry on Postgres serialization / deadlock errors

Postgres SQLSTATE error codes that mean "retry me":

| SQLSTATE | Name | When |
|---|---|---|
| `40001` | serialization_failure | SERIALIZABLE tx aborted; another tx wrote a row we read |
| `40P01` | deadlock_detected | two txs deadlocked, one was killed |
| `55P03` | lock_not_available | `NOWAIT` lock failed (we don't use this) |

For 40001 (only happens at SERIALIZABLE — we don't use it) and 40P01
(can happen at any isolation level), the application must retry the
ENTIRE transaction.

Today we don't catch either. A deadlock causes a 500 to the user.

postgres-js exposes the SQLSTATE on errors via `err.code`:

```ts
async function withRetry<T>(fn: () => Promise<T>, max = 3): Promise<T> {
  for (let i = 0; i < max; i++) {
    try { return await fn(); }
    catch (e: any) {
      if ((e.code === '40001' || e.code === '40P01') && i < max - 1) {
        await Bun.sleep(50 * Math.pow(2, i));  // 50, 100, 200ms
        continue;
      }
      throw e;
    }
  }
  throw new Error('unreachable');
}

// usage:
await withRetry(() => db.transaction(async (tx) => { ... }));
```

Diff: ~15 LOC for the helper + decorating the 5 existing transactions
in `auth.ts` and any new ones we add.

Cost: zero (only fires on actual conflict). Benefit: turns intermittent
500s under load into seamless success.

## Internal retries — host_commands

Covered in detail in `02-job-queues-with-skip-locked.md` (gap 2).
Summary: add `attempts`/`max_attempts` columns; the complete-handler
re-enqueues failed commands with `attempts < max_attempts`. Per-op
defaults; e.g. `volume.attach` gets 3 retries (transient races),
`sandbox.exec` gets 1 (user-semantic).

## SDK-side retry guidance

The TypeScript SDK should:

1. **Auto-retry idempotent verbs** (GET, HEAD, DELETE) on:
   - Network errors (`ECONNRESET`, `ETIMEDOUT`).
   - 502 / 503 / 504.
   - 429 with `Retry-After`.
2. **Never auto-retry POST/PATCH** unless an `Idempotency-Key` was set
   AND the server signaled the retry is safe (e.g. 502 from upstream
   timeout where we know the request didn't reach the handler).
3. **Backoff with jitter**: `min(maxBackoff, base * 2^attempt * (0.5 + rand()))`.

Today's SDK (`packages/sdk-ts/src/index.ts`) has no retry logic. Adding
it is a 30-LOC change + a flag (`autoRetry: false` to disable).

## Recommendations summary

| Fix | Priority | LOC | Risk |
|---|---|---|---|
| `withRetry` helper for 40001/40P01 | medium | 15 | low |
| host_commands retry counter (doc #2 gap 2) | medium | 50 | medium |
| HTTP Idempotency-Key middleware | low | 80 + schema | low |
| SDK auto-retry on safe verbs | low | 30 | low |

The `withRetry` for deadlock recovery is the highest-leverage micro-fix:
it costs nothing in the happy path and prevents a class of intermittent
500s.

## References

- Stripe, "Designing robust and predictable APIs with idempotency", 2017:
  https://stripe.com/blog/idempotency
- Postgres error codes: https://www.postgresql.org/docs/current/errcodes-appendix.html
- Brandur Leach, "Implementing Stripe-like idempotency keys in Postgres":
  https://brandur.org/idempotency-keys
- AWS, "exponential backoff and jitter":
  https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/
