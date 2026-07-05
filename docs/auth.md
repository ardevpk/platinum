---
title: Authentication
description: API keys, bearer tokens, session cookies, and org scoping for every /v1 call.
---

`/v1/*` accepts two credentials:

1. **Bearer token** — `Authorization: Bearer pt_live_…` (SDKs, CI, scripts).
2. **Session cookie** — `pt.session_token`, set when you sign in to the dashboard (email + password via `/api/auth/sign-in/*`). This is how the dashboard talks to the API; browser clients can use it too.

If both are present, the Bearer token wins. Tokens are **org-scoped** — you see only your own org's resources. A few `/v1/auth/*` paths are public by design (`config`, signup, login, password reset); everything else is 401 without a credential.

## Token format

```
pt_live_<13-char>_<52-char>
```

Both parts are random bytes (8 and 32) base32-encoded. The first 21 characters (`pt_live_` + the 13-char public part) are the **prefix** — that's what the dashboard and the key-list endpoint show for identification. The full token is hashed with SHA-256 in Postgres — we never store plaintext.

## How to get one

### Self-serve (dashboard)

Dashboard → **API Keys** tab → mint → copy. The token is shown **once** — store it immediately.

### Programmatic (`POST /v1/auth/api-keys`)

Mint a key in your own org with any valid credential:

```bash
curl -X POST $PT_API_URL/v1/auth/api-keys \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "name": "ci-bot" }'
# → { "id": "key_…", "name": "ci-bot",
#     "prefix": "pt_live_wjfh7akyzj8h4",
#     "token":  "pt_live_wjfh7akyzj8h4_6vzv63zcfddjwy1eq9fr987ey3psv56ny6dr4gdcmkjsvywrxsh0",
#     "scopes": ["*"] }
```

- `name` is **required** (1–120 chars) — omitting it returns a 400.
- `scopes` is optional and defaults to `["*"]` for every caller.
- The key is created in the caller's org — there is no `org_id` field; the org is taken from your credential.
- Save the `token` immediately — it's returned only once.

### List your org's keys (`GET /v1/auth/api-keys`)

```bash
curl -H "Authorization: Bearer $PT_TOKEN" $PT_API_URL/v1/auth/api-keys
# → [ { "id": "key_…", "prefix": "pt_live_…", "name": "ci-bot",
#       "scopes": ["*"], "createdAt": "…", "lastUsedAt": "…", "revokedAt": null }, … ]
```

This is where you find a key's `id` to revoke it. Plaintext tokens are never returned here — only the prefix.

## Scopes

> **Status: not enforced.** The `scopes` array is stored and returned, but no `/v1/*` endpoint checks it. Every `pt_live_` key has **full org access** regardless of its scopes — a key minted with `["sandbox:read"]` can still create and delete sandboxes. Do not use scopes to hand a limited key to a semi-trusted system; use a separate org instead.

The one scope rule that does exist: minting a key with `host` or `host:*` in its scopes is refused with `403 {"code":"scope_forbidden"}` — those scopes grant cross-tenant admin reach and can only be minted by the operator's bare `ADMIN_TOKEN` (in practice, by the host bootstrap path).

Cross-org access with an org key is always refused, even with `["*"]` — admin-only endpoints live under `/internal/admin/*`.

## Revoke

```bash
curl -X DELETE $PT_API_URL/v1/auth/api-keys/$KEY_ID \
  -H "Authorization: Bearer $PT_TOKEN"
# → { "ok": true }
```

Sets `revoked_at = NOW()`. There is no auth cache — every request re-checks the database, so the very next request with the revoked key fails with `401 {"error":"unauthorized","code":"unauthorized"}`.

## Header conventions

```http
Authorization: Bearer pt_live_…
```

We **do not** accept tokens in query strings on `/v1/*` — `?token=` there returns 401 (query strings leak via reverse-proxy logs). The single exception is the `/terminal` WebSocket upgrade, where the browser can't set headers; only there is `?token=` accepted.

Note: `GET /v1/sandboxes/:id/files/watch` is Server-Sent Events over a plain GET and goes through the normal middleware — it needs the `Authorization` header (or a session cookie); `?token=` does not work there. See [exec-files.md](exec-files.md) for the watch endpoint's behavior.

## Errors

Auth failures are machine-readable — match on `code`:

- Missing/invalid/revoked credential on `/v1/*` → `401 {"error":"unauthorized","code":"unauthorized"}`
- Org token on `/internal/*` → `403 {"error":"admin only","code":"forbidden"}`
- `host`/`host:*` scopes at mint → `403 {"code":"scope_forbidden"}`

## Legacy paths

`/v1/api-keys` and `/v1/orgs` respond with a `308` redirect to `/v1/auth/api-keys` and `/v1/auth/orgs`. A `308` preserves the method and body only if your HTTP client replays them — use the `/v1/auth/…` paths directly.

## Admin vs org tokens

| | Org token | Admin token (`ADMIN_TOKEN` bearer) |
|---|---|---|
| `/v1/*` | ✅ org-scoped | ✅ **bypasses org scoping** — sees and acts on every org's resources |
| `/internal/admin/*` | ❌ 403 | ✅ |
| `/internal/hosts/*` | ❌ 403 | ✅ (used by host-agent only) |
| Cross-org `?org_id=` on `/v1/billing/usage` | ❌ | ✅ |

The bare `ADMIN_TOKEN` is the operator's god-mode key with cross-tenant reach — a leak exposes every org, not just one. (A super-admin signed in via session cookie is different: they are scoped to their active org on `/v1/*`.) Keep the admin token out of source control and out of client environments.

In production the control plane fails closed: it refuses to start with dev-default secrets (`ADMIN_TOKEN`, `EDGE_HMAC_SECRET`, dev `DATABASE_URL`) — see [DEPLOY.md → Production checklist](https://github.com/kortix-ai/platinum/blob/main/DEPLOY.md#production-checklist).

## See also

- **[SECURITY.md](https://github.com/kortix-ai/platinum/blob/main/SECURITY.md)** — threat model + defence-in-depth
- **[DEPLOY.md](https://github.com/kortix-ai/platinum/blob/main/DEPLOY.md)** — production checklist and fail-closed env vars
