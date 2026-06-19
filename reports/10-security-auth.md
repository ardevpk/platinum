# Report 10 — Security, Auth, Secret Hygiene

Scope: API key lifecycle, bootstrap tokens, host key blast radius, admin-token bypass, snapshot signing, vsock RPC trust.

---

## TL;DR — top 5 surgical fixes

| # | Change | File:line | Effort | Severity |
|---|---|---|---|---|
| 1 | Salt API key hashes (SHA256(salt‖token)) | `auth.ts:90,106` + `schema.ts:18` | 1 migration + ~30 LoC | HIGH |
| 2 | Atomic bootstrap-token consume | `hosts.ts:213,247-252` | wrap in tx | MED |
| 3 | Audit-log `ADMIN_TOKEN` use | `auth.ts:95` | 5 LoC | MED |
| 4 | `verifyRequired()` on every snapshot restore path | `snapshotSig.ts` + `warmPool.ts` + restore | ~30 LoC | MED |
| 5 | Host key rotation signal (90-day default) | `schema.ts` + `hosts.ts:270` | 1 migration + ~40 LoC | HIGH |

---

## Threat list with severity

| # | Threat | Sev |
|---|---|---|
| 1 | API key hash unsalted (`crypto.ts:3-5`) | LOW |
| 2 | Bootstrap-token replay if `usedAt` write fails (`hosts.ts:252`) | MED |
| 3 | Host key with `host:*` scope = effective admin; never rotates | **CRITICAL** |
| 4 | `ADMIN_TOKEN` plaintext env, no audit trail (`auth.ts:25-95`) | HIGH |
| 5 | Snapshot signature only verified on explicit `/restore` (not warm-pool, not backup-restore) | MED |
| 6 | Bootstrap token has no IP/cert binding | MED |
| 7 | `EDGE_HMAC_SECRET` defaults to dev string (`hmac.ts:5-8`) | HIGH (refused in prod, but easy to misconfigure) |
| 8 | `PT_SIG_PRIVATE_KEY` ephemeral by default — every CP restart invalidates signatures | HIGH |
| 9 | `ADMIN_TOKEN` bypasses `orgScope` (`auth.ts:38-40`) — cross-org blast radius | **CRITICAL** |
| 10 | Webhook secret plaintext in DB (`schema.ts:187`) | LOW |
| 11 | Rate-limit doesn't randomize 429 timing — weak oracle for key validity | LOW |
| 12 | Admin password login (Better Auth) — no per-account brute-force throttle | MED |
| 13 | vsock RPC token shared across all sandboxes (`PT_VSOCK_PROXY_TOKEN`) | MED |
| 14 | vsock RPC framing: no max-size, no version/CRC | INFO |
| 15 | Bootstrap-token enumeration via timing on `tokenHash` lookup | LOW |
| 16 | `host_events` 7-day retention vs forensics window | LOW |

---

## Top 6 admin-UI security gaps

1. **API key first-seen / last-IP / usage heatmap** — detect stolen keys early.
2. **Host key rotation status per host** — minted-at, last-rotated, due-at; flag stale > 90 d.
3. **Bootstrap tokens panel** — pending vs used vs expired; alert on tokens unused > 24 h (likely lost in transit).
4. **`ADMIN_TOKEN` usage audit** — every call, IP, route. Today it's invisible.
5. **Snapshot signing status** — % signed, last verification failure, signing key ID currently active.
6. **vsock RPC anomalies** — invm_rpc_timeout / invm_rpc_malformed counts per sandbox; spike = compromised guest.

---

## Top 5 surgical fixes — details

### Fix 1 — Salt API key hashes
**File:** `apps/api/src/db/schema.ts:18` + `apps/api/src/auth.ts:90,106`
Add `salt TEXT NOT NULL` column. On key mint, `salt = randomBytes(16).toString('hex')`, store, hash = `sha256(salt || token)`. On lookup, prefix → row → recompute and constant-time-compare with the row's salt. Makes pre-computed rainbow tables useless if the DB is exfiltrated.

### Fix 2 — Atomic bootstrap-token consume
**File:** `apps/api/src/api/hosts.ts:213,247-252`
Wrap host INSERT + `hostBootstrapTokens` UPDATE in `db.transaction`. Re-read `usedAt IS NULL` inside the tx; fail with 403 if already used. Closes replay-after-transient-write-fail.

### Fix 3 — Audit-log `ADMIN_TOKEN` use
**File:** `apps/api/src/auth.ts:95`
```ts
fireForget('audit.admin_token', db.insert(auditEvents).values({
  id:`audit_${ulid()}`, orgId:'admin', eventType:'auth.admin_token_used',
  metadata: { ip, path, method }, ts: new Date(),
}));
```
Cross-org `ADMIN_TOKEN` is by design but operators must be able to forensic-trace it.

### Fix 4 — `verifyRequired()` on every restore path
**File:** `apps/api/src/snapshotSig.ts` (new export) + call sites
Extract a single `verifyRequired(manifest, signature)` that throws when `PT_SIG_REQUIRED=1` and signature missing/invalid. Call from:
- `apps/api/src/api/sandboxes.ts` `/restore` (already does)
- `apps/api/src/warmPool.ts` `provisionPoolVM` before enqueueing `restore_clone`
- the host-agent's `sandbox.restore_from_backup` path (Go-side)
Closes the bypass where warm-pool / failover restore loads unsigned state.

### Fix 5 — Host key rotation
**File:** `apps/api/src/db/schema.ts` + `apps/api/src/api/hosts.ts:270`
Add `host_api_key_rotation_due_at TIMESTAMPTZ` on `hosts`. Default `created_at + 90 days`. In `/heartbeat`, if `now > rotation_due_at` AND the previous mint > 90 d old, mint a new `pt_live_…` host key and include it in the response under `rotation`. Host-agent persists the new key, deletes the old after one successful heartbeat with the new key. Old key remains valid for a 1 h grace window, then `revokedAt = now`. No new tables; reuses `apiKeys`.

---

## Out-of-scope-for-this-app

- **`PT_SIG_PRIVATE_KEY` lifecycle** — generate during host provisioning and persist to `/etc/platinum.env`; tracked in OPS/runbook, not in app code.
- **Multi-CP HA secret distribution** — depends on multi-CP design.
- **vsock RPC per-sandbox token** — useful, but bigger than surgical; design separately.

---

## E2E verification plan

1. Mint a key; confirm new `salt` column populated and lookup works (fix 1).
2. Mint a bootstrap token, register a host successfully; replay the same token; confirm 403 (fix 2).
3. Hit any admin route with `ADMIN_TOKEN`; confirm a row in `audit_events` (fix 3).
4. Tamper with a snapshot's signature (in DB) and trigger a warm-pool claim of that template; confirm rejection (fix 4).
5. Bump rotation due-at into the past on a host; confirm next heartbeat includes a new key, both keys are valid for the grace window, then the old key becomes 401 after the grace (fix 5).
