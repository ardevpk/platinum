# Authentication

Every `/v1/*` call requires `Authorization: Bearer <token>`. Tokens are **org-scoped** — you see only your own org's resources.

## Token format

```
dnah_live_<32-char hex>
```

The first 16 characters are the **prefix** (visible in the dashboard for identification). The full token is hashed with SHA-256 in Postgres — we never store plaintext.

## How to get one

### Self-serve (dashboard)

Dashboard → **Account** → **Generate API token** → copy. The token is shown **once** — store it immediately.

### Operator-minted (`POST /internal/admin/api-keys`)

For programmatic provisioning. Admin token required:

```bash
curl -X POST $DNAH_API_URL/internal/admin/api-keys \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
        "org_id":  "org_yourcompany",
        "name":    "ci-bot",
        "scopes":  ["sandbox:*", "template:read"]
      }'
# → { "id": "key_…", "token": "dnah_live_…", "prefix": "dnah_live_abcd…" }
```

Save the `token` immediately — it's shown only on the response.

## Scopes

A token's `scopes` is a JSONB array. `["*"]` = full org access (the default for admin-minted keys). For least-privilege:

| Scope | Allows |
|---|---|
| `sandbox:read` | `GET /v1/sandboxes/*` |
| `sandbox:write` | `POST/PUT/DELETE /v1/sandboxes/*` |
| `sandbox:*` | both of the above |
| `template:read` | `GET /v1/templates/*` |
| `template:write` | template builds |
| `volume:*` | volumes |
| `webhook:*` | webhook config |
| `billing:read` | `GET /v1/billing/usage` |
| `*` | everything in the org |

Cross-org access is **always refused**, even with `*` — admin-only endpoints are at `/internal/admin/*`.

## Revoke

```bash
DELETE /internal/admin/api-keys/:id
```

Sets `revoked_at = NOW()`. Subsequent requests fail with `401 invalid token`. Effective within the auth-cache TTL (≤2 s).

## Header conventions

```http
Authorization: Bearer dnah_live_…
```

We **do not** accept tokens in query strings (e.g. `?token=`) — they leak via reverse-proxy logs. The only exception is the WebSocket upgrade endpoints (`/terminal`, `/files/watch`) where the browser can't set headers; there we accept `?token=` and rotate-friendly by design.

## Fail-closed posture

When `DNAH_PRODUCTION=1` is set on the control plane, the process refuses to start with any of:

- `ADMIN_TOKEN` still on its dev default (`dev_admin_token_change_me`)
- `EDGE_HMAC_SECRET` on its dev default
- `DATABASE_URL` pointing at the local dev creds

The error tells the operator which knob to set and how to generate a real value (`openssl rand -hex 32`). See [DEPLOY.md → Production checklist](../DEPLOY.md#production-checklist).

## Admin vs org tokens

| | Org token | Admin token |
|---|---|---|
| `/v1/*` | ✅ org-scoped | ✅ org-scoped (sees its own admin org's resources) |
| `/internal/admin/*` | ❌ 403 | ✅ |
| `/internal/hosts/*` | ❌ 403 | ✅ (used by host-agent only) |
| Cross-org `?org_id=` on `/v1/billing/usage` | ❌ | ✅ |

The admin token is the operator's god-mode key. Keep it in `/etc/dnah.env` (0600 root) on the CP box — not in source control, not in client environments.

## Two-layer auth (dev period)

For the trial / dev deployment we run an **HTTP basic-auth** gate at the edge (Caddy) in front of `web.mikroos.com`. That's a coarse "is this a real human" gate before the dashboard HTML is even served. Inside the dashboard, you still sign in with your Bearer token. The API and sandbox-preview URLs are **not** basic-auth-gated — they're Bearer-only (API) or HMAC-token-only (preview URLs).

To rotate the basic-auth pw:

```bash
ssh daytonah-cp 'sudo caddy hash-password --plaintext "<new-pw>"'
# replace both $2a$14$… lines in /etc/caddy/Caddyfile, then:
ssh daytonah-cp 'sudo systemctl reload caddy'
```

## See also

- **[SECURITY.md](../SECURITY.md)** — threat model + defence-in-depth
- **[DEPLOY.md](../DEPLOY.md)** — production checklist and fail-closed env vars
