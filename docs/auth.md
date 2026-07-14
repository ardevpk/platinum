---
icon: KeyRound
title: Authentication
description: API keys, scopes, session cookies, and org membership for every /v1 call.
---

Every `/v1/*` call is authenticated and **org-scoped** — a credential sees only its own org's resources. Keys can be scoped to specific resources and set to expire.

## Authenticate requests

Two credentials work:

1. **Bearer token** — `Authorization: Bearer pt_live_…` for SDKs, CI, and scripts.
2. **Session cookie** — `pt.session_token`, set when you sign in to the dashboard. The legacy `pt_session` cookie is still accepted.

If both are present, the Bearer token wins. Only five `/v1/auth/*` paths are public: signup, login, `password-reset/request`, `password-reset/confirm`, and `config`. Everything else returns 401 without a credential.

`?token=` in the query string is rejected on `/v1/*` — query strings leak via reverse-proxy logs. The single exception is the `/terminal` WebSocket upgrade, where the browser can't set headers. The SSE endpoint `GET /v1/sandboxes/:id/files/watch` still needs the `Authorization` header or a cookie.

Check which identity a credential resolves to:

```ts
const me = await dn.me();
```

```python
me = dn.me()
```

```bash
curl -H "Authorization: Bearer $PT_TOKEN" $PT_API_URL/v1/me
```

## Mint an API key

Tokens look like `pt_live_<13-char>_<52-char>`. The first 21 characters are the **prefix** — what the dashboard and key list show for identification. Only a SHA-256 hash is stored; plaintext is never persisted.

The SDKs don't manage keys — use the CLI or raw HTTP. `pt login` opens the dashboard's `/cli-auth` page and stores the minted key in your OS keychain (or a `0600` credentials file); `PLATINUM_API_KEY` overrides it in CI.

```bash
pt login
pt key create ci-bot --scope "sandboxes:*" --expires-in 90
```

The same mint over raw HTTP, with an explicit expiry:

```bash
curl -X POST $PT_API_URL/v1/auth/api-keys \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "name": "ci-bot", "scopes": ["sandboxes:*"], "expires_at": "2026-10-12T00:00:00Z" }'
# → { "id": "key_…", "name": "ci-bot", "prefix": "pt_live_wjfh7akyzj8h4",
#     "token": "pt_live_wjfh7akyzj8h4_6vzv63…", "scopes": ["sandboxes:*"],
#     "expiresAt": "2026-10-12T00:00:00.000Z" }
```

> **Warning:** the `token` field is returned exactly once, at mint time. It is never shown again — not in the dashboard, not in the key list. Store it immediately.

`name` is required (1–120 chars). `scopes` defaults to `["*"]`. `expires_at` is optional ISO 8601 and must be in the future; omit it for a key that never expires. The key is minted in the caller's org and bound to the minting user — owner/admin-minted keys inherit that role on `/v1/audit`.

List keys with `pt key list` or `GET /v1/auth/api-keys` — each row carries `id`, `prefix`, `name`, `scopes`, `expiresAt`, `lastUsedAt`, and `revokedAt`, never the token.

## Scope a key

Scopes are enforced on every request. Four resources are scopeable — `sandboxes`, `templates`, `volumes`, `apps` — each matching its `/v1/<resource>` route group:

| Scope | Grants |
|---|---|
| `*` | Everything (the default) |
| `<resource>:read` | `GET`/`HEAD` on that resource |
| `<resource>:write` | All methods on that resource (implies read) |
| `<resource>` or `<resource>:*` | Same as `:write` |

Account-level routes (auth, billing, org, admin, audit — including key management) require `*`. The one exception: any scoped key may still `GET /v1/auth/me` to identify itself. A request outside a key's scopes fails with:

```json
403 { "code": "insufficient_scope", "required": "sandboxes:write" }
```

Invalid scopes are rejected at mint with `400 {"code":"bad_scope"}` — the grammar above is the whole language. Discover resources and UI presets programmatically with `pt key scopes` or `GET /v1/auth/scopes`, which returns `{ resources, presets }`.

Minting a key with `host` or `host:*` is refused with `403 {"code":"scope_forbidden"}` — those scopes grant cross-tenant admin reach and only the operator's bare `ADMIN_TOKEN` can mint them. Cross-org access is always refused, even with `["*"]`.

## Revoke a key

```bash
pt key rm key_01J…
```

Or over raw HTTP, using the `id` from the key list:

```bash
curl -X DELETE $PT_API_URL/v1/auth/api-keys/$KEY_ID \
  -H "Authorization: Bearer $PT_TOKEN"
# → { "ok": true }
```

API keys are re-checked against the database on every request, so the very next request with a revoked key fails with `401 {"code":"unauthorized"}`. Dashboard sessions are different: the session cookie is cached for ~30 seconds, so a revoked session can linger that long.

## Manage your org

Org and member management lives under `/v1/auth/*` — no SDK surface, use the dashboard, `pt api`, or curl:

| Operation | Endpoint |
|---|---|
| Create an org / switch active org | `POST /v1/auth/orgs`, `POST /v1/auth/orgs/switch` |
| List members | `GET /v1/auth/orgs/members` |
| Invite (`role`: `admin` or `member`) | `POST /v1/auth/orgs/members/invite` |
| List sent / received invites | `GET /v1/auth/orgs/invites`, `GET /v1/auth/orgs/invites/received` |
| Accept / decline / revoke an invite | `POST /v1/auth/orgs/invites/accept`, `POST /v1/auth/orgs/invites/:id/decline`, `DELETE /v1/auth/orgs/invites/:id` |
| Change role / remove a member | `PATCH /v1/auth/orgs/members/:userId`, `DELETE /v1/auth/orgs/members/:userId` |

Invites are accepted with the invitation id (`inv_…`) as the code. Both role changes and removals guard the last owner — an org can never end up ownerless.

Legacy paths: `/v1/api-keys` and `/v1/orgs` respond with a `308` redirect to the `/v1/auth/…` equivalents — use the new paths directly.

## Admin token

The bare `ADMIN_TOKEN` bearer is the operator's god-mode credential: it bypasses org scoping on `/v1/*`, is the only caller allowed on `/internal/*`, and can pass cross-org `?org_id=` on billing usage. A leak exposes every org. A super-admin signed in via session cookie does not get this — they stay scoped to their active org.

In production the control plane fails closed: with `PT_PRODUCTION=1` it refuses to start on dev-default secrets (`ADMIN_TOKEN`, `EDGE_HMAC_SECRET`, dev `DATABASE_URL`) — see [DEPLOY.md → Production checklist](https://github.com/kortix-ai/platinum/blob/main/DEPLOY.md#production-checklist).

## See also

- **[SECURITY.md](https://github.com/kortix-ai/platinum/blob/main/SECURITY.md)** — threat model + defence-in-depth
- **[DEPLOY.md](https://github.com/kortix-ai/platinum/blob/main/DEPLOY.md)** — production checklist and fail-closed env vars
