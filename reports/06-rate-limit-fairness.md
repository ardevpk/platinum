# Report 06 — Rate Limit & Multi-Tenant Fairness

Scope: `rateLimit.ts`, spawn-handler gates, per-org inflight cap, per-key blast radius.

---

## TL;DR — top 5 surgical fixes

| # | Change | File:line | Effort |
|---|---|---|---|
| 1 | Add per-API-key spawn-rate cap (env-gated) | `sandboxes.ts:364` | ~6 lines |
| 2 | Prefer `x-pt-peer-ip` (Bun-stamped) over `x-forwarded-for` | `rateLimit.ts:57` | reorder |
| 3 | Hard cap `maxRequestBodySize: 1 MB` in `Bun.serve` | `server.ts:1010` | 1 line |
| 4 | Audit-log 429s (`audit_events`) | `sandboxes.ts:365` | fire-forget insert |
| 5 | Per-org cap on open `/files/watch` long-polls | `sandboxes.ts:1067` | Map counter |

---

## Failure-mode inventory (15)

1. **IP-keyed cap bypassed by multi-IP** — one stolen key from a CI fleet.
2. **Single IP, many orgs (shared NAT)** — one IP burns tokens for all orgs sharing it.
3. **Stolen-key blast radius** — no per-key spawn cap; revoke is eventually consistent.
4. **Revoke doesn't kill in-flight** — `auth.ts:104` checks once per request entry only.
5. **Org-quota TOCTOU** — mitigated by `pg_advisory_xact_lock` at the spawn path, but only if the lock survives retries.
6. **No billing-gate before spawn** — failed-card customers still spawn.
7. **No request-body cap** — Bun default 128 MB; slow-loris feasible.
8. **No long-poll cap** — `/files/watch` SSE endpoints can be held open indefinitely.
9. **429 retry storms** — no `Retry-After` header; clients retry instantly.
10. **Multi-CP HA = N× looser rate** — in-memory buckets per CP, documented but easy to forget.
11. **Eviction interval (5 min) vs idle cutoff (10 min)** — slow IP rotation never evicts.
12. **`x-forwarded-for` spoof risk** — `rateLimit.ts:57-63` trusts it; CP already stamps `x-pt-peer-ip` more defensively but isn't used here.
13. **No 429 audit trail** — operator can't tell legitimate burst from attack.
14. **No quota advisory to customer** — "you're at 9/10 inflight" never communicated.
15. **Warm-claim bypasses inflight cap** — claim transitions straight to `running`; inflight cap counts `provisioning`/`starting` only. Burst of 100 warm claims slips the gate.

---

## Top 8 admin-UI gaps

1. **429 leaderboard (last 24h)** — top IPs, top API keys, top (IP, org).
2. **Inflight spike detector** — per-org rolling max; alert at 80%.
3. **API key churn report** — first/last seen, spawn count; flag keys with >100 spawns/h.
4. **Token-bucket state inspector** — top 10 IPs/keys with current tokens, refill rate.
5. **Multi-org IP analysis** — IPs spawning for >3 orgs/h (shared-NAT detection).
6. **Org quota forecast** — at current burn, hours to limit.
7. **`Retry-After` honor audit** — distribution of client retry intervals after 429.
8. **CP node count display** — make the N× multiplier obvious to operators.

---

## Top 5 surgical fixes — details

### Fix 1 — Per-API-key spawn cap
**File:** `apps/api/src/api/sandboxes.ts:364`
```ts
const keyRate = parseInt(process.env.PT_KEY_SPAWN_RATE_PER_S ?? '0');
if (keyRate > 0 && auth.apiKeyId) {
  if (!rateAllow(`spawn-key:${auth.apiKeyId}`, keyRate, keyRate * 4)) {
    return c.json({ error: 'api key spawn rate limit exceeded' }, 429);
  }
}
```
Caps a stolen key's blast radius before revoke catches up.

### Fix 2 — Trust the right IP header
**File:** `apps/api/src/rateLimit.ts:57`
```ts
return (
  headers.get('x-pt-peer-ip') ??           // Bun-stamped, can't be spoofed
  headers.get('cf-connecting-ip') ??
  headers.get('x-real-ip') ??
  (headers.get('x-forwarded-for') ?? '').split(',')[0].trim() ??
  'unknown'
);
```

### Fix 3 — Body-size cap
**File:** `apps/api/src/server.ts:1010`
Add `maxRequestBodySize: 1 * 1024 * 1024` to `Bun.serve(...)`. Stops slow-loris and oversized JSON; 1 MB is comfortably above any legitimate spawn body.

### Fix 4 — Audit-log 429s
**File:** `apps/api/src/api/sandboxes.ts:365`
```ts
fireForget('audit.rate_limit', db.insert(auditEvents).values({
  id: `audit_${ulid()}`, orgId: auth.orgId,
  eventType: 'spawn.rate_limited',
  metadata: { ip, limit_per_s: SPAWN_RATE_PER_S, apiKeyId: auth.apiKeyId },
  ts: new Date(),
}));
```
Becomes the data behind the 429 leaderboard.

### Fix 5 — `/files/watch` cap
**File:** `apps/api/src/api/sandboxes.ts:1067`
Maintain `Map<orgId, number>`; increment on stream open, decrement on close. Reject (429) at `PT_ORG_MAX_WATCH_CONNS` (default 100).

---

## Optional follow-up (not surgical, but worth tracking)
- **Multi-CP shared rate state** — when HA lands, evaluate Postgres advisory locks for spawn rate-gate; reuses existing infra; no Redis.
- **Warm-claim inclusion in inflight** — at 10 k users, the warm-claim bypass means a key can burst 100 running sandboxes inside the cap window. Decide whether claims count toward `PT_ORG_MAX_INFLIGHT` or get their own bucket (`PT_ORG_MAX_WARM_CLAIMS_PER_S`).

---

## E2E verification plan

1. Spam spawns from one key across 10 IPs at 50/s — confirm 429 at `PT_KEY_SPAWN_RATE_PER_S` (fix 1).
2. Send `X-Forwarded-For: 192.168.1.1` from an internet client — confirm rate-limit uses the real peer IP (fix 2).
3. POST `/v1/sandboxes` with a 2 MB body — confirm 413 before the handler runs (fix 3).
4. Hit rate limit 100×; confirm rows in `audit_events.event_type='spawn.rate_limited'` (fix 4).
5. Open 101 `/files/watch` streams from one org — confirm 429 on the last (fix 5).
