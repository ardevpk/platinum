---
icon: KeyRound
title: API keys & auth
description: "Create, scope, list, and revoke the API keys that authenticate every Platinum API call."
---

API keys authenticate every API call. Each key belongs to one org and sees only that org's resources. Use a key from the SDKs, the CLI, CI, or raw REST.

## Authenticate

Send the key as a bearer token in the `Authorization` header. Do not put it in a `?token=` query parameter. The one exception is the [`/terminal` WebSocket](terminal.md), because browsers cannot set headers on it.

| Credential | Form | Used by |
|---|---|---|
| API key | `Authorization: Bearer pt_live_…` | SDKs, CLI, CI, curl |
| Session cookie | `client.session_token`, set at dashboard sign-in | the dashboard |

Check what a credential resolves to:

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const me = await client.me();
```

```python
from platinum import Platinum

client = Platinum()
me = client.me()
```

```bash
pt whoami
```

```curl
curl -H "Authorization: Bearer $PT_TOKEN" $PT_API_URL/v1/me
```

`GET /v1/me` needs a full-access (`*`) key or a session. A scoped key uses `GET /v1/auth/me` instead.

## Create a key

The token appears once, when you create the key. No later call or dashboard view shows it. Store it right away.

You can also create keys in the dashboard → [API keys](https://www.platinum.dev/dashboard#apikeys). The SDKs have no typed key-management methods, so the examples use `client.request()`.

```ts
const key = await client.request("POST", "/v1/auth/api-keys", {
  name: "ci-bot",
  scopes: ["sandboxes:*"],
  expires_at: "2027-06-30T00:00:00Z",
});
```

```python
key = client.request("POST", "/v1/auth/api-keys", json={
    "name": "ci-bot",
    "scopes": ["sandboxes:*"],
    "expires_at": "2027-06-30T00:00:00Z",
})
```

```bash
pt key create --name ci-bot --scope "sandboxes:*" --expires-in 90
```

```curl
curl -X POST $PT_API_URL/v1/auth/api-keys \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "name": "ci-bot", "scopes": ["sandboxes:*"], "expires_at": "2027-06-30T00:00:00Z" }'
```

| Field | Rules |
|---|---|
| `name` | Required, 1–120 characters |
| `scopes` | Optional `string[]`. Defaults to `["*"]`. |
| `expires_at` | Optional ISO 8601 time in the future. Omit it for a key that never expires. |

For local development, `pt login` creates a key and stores it in `~/.config/platinum/credentials`, readable only by you. In CI, set `PLATINUM_API_KEY` to override it.

## Scope a key

Scopes limit what a key can touch. Only keys you create carry scopes. Dashboard sessions are unscoped. Each resource matches its `/v1/<resource>` routes:

| Resource | Covers | Actions |
|---|---|---|
| `sandboxes` | [Sandboxes](sandboxes.md) | `read`, `write` |
| `templates` | [Templates](templates.md) | `read`, `write` |
| `volumes` | [Volumes](volumes.md) | `read`, `write` |
| `secrets` | [Secrets](secrets.md) | `read`, `write`, `use` |
| `inference` | [Inference](inference.md). `read` lists models and usage. `write` sends completions. | `read`, `write` |
| `browsers` | [Browsers](browsers.md) | `read`, `write` |

| Scope token | Grants |
|---|---|
| `*` | Everything (the default) |
| `<resource>:read` | Read-only (`GET`/`HEAD`) |
| `<resource>:write` | Write, which implies read |
| `secrets:use` | Bind a secret to a sandbox |

`<resource>` and `<resource>:*` grant every action the resource lists, including `use` for `secrets`. A token with an action its resource does not list, such as `sandboxes:use`, is rejected.

Account routes (auth, billing, org, audit, and key management) need `*`. There are three exceptions:

- Any key can call `GET /v1/auth/me`.
- A key with read on `sandboxes`, `templates`, or `browsers` can call `GET /v1/regions`.
- A key with read on `sandboxes` can call `GET /v1/capacity`.

List the full scope model with `pt key scopes`.

### The `secrets` scopes

`secrets:write` does not grant `secrets:use`.

| Scope | Holder can |
|---|---|
| `secrets:read` | List secrets and their metadata. Values are never returned. |
| `secrets:write` | Create, rotate, and delete secrets. |
| `secrets:use` | Bind a secret to a sandbox, so the proxy adds its value to that sandbox's requests. |

Editing a secret's allowed hosts or headers needs both `secrets:write` and `secrets:use`. See [Choose the allowed hosts](secrets.md#choose-the-allowed-hosts).

No dashboard preset includes a `secrets` scope. Pick secrets scopes under **Custom**. Secrets scopes cannot be granted over OAuth: use an API key you create yourself.

## Scope a key to one sandbox

A `sandbox:<id>` scope confines a key to one sandbox and its direct children. Use it to give an agent inside a sandbox its own credential. A sandbox cannot create a key for itself: you create the key and inject it.

```ts
// Create the key with the CLI or REST call, then inject the token
// when you create the child sandbox.
await client.sandboxes.create({ template: "pt-base", parent_id: sbx.id, env: { PT_TOKEN: scopedToken } });
```

```python
# Create the key with the CLI or REST call, then inject the token
# when you create the child sandbox.
client.sandboxes.create(template="pt-base", parent_id=sbx.id, env={"PT_TOKEN": scoped_token})
```

```bash
pt key create --name agent --scope "sandbox:sbx_01K…"
```

```curl
curl -X POST "$PT_API_URL/v1/auth/api-keys" -H "Authorization: Bearer $PT_TOKEN" \
  -H 'Content-Type: application/json' -d '{ "name": "agent", "scopes": ["sandbox:sbx_01K…"] }'
```

| Request | Result |
|---|---|
| Any call on the scoped sandbox or a direct child | Allowed |
| Create a sandbox | Allowed, as a child of the scoped sandbox |
| Fork or clone the scoped sandbox or a child | Allowed. The copy is a child of the scoped sandbox. |
| List sandboxes | Returns the scoped sandbox and its children |
| Any call on a grandchild or any other sandbox | 403 `sandbox_out_of_scope` |
| Templates, volumes, secrets | 403. Add those scopes separately. |

`sandbox:*` is rejected. Use the `sandboxes` scope for org-wide sandbox access.

## List keys

Each row carries `id`, `prefix`, `name`, `scopes`, `createdAt`, `lastUsedAt`, `expiresAt`, and `revokedAt`, never the token. Use the `prefix` to tell keys apart.

```ts
const keys = await client.request("GET", "/v1/auth/api-keys");
```

```python
keys = client.request("GET", "/v1/auth/api-keys")
```

```bash
pt key list
```

```curl
curl -H "Authorization: Bearer $PT_TOKEN" $PT_API_URL/v1/auth/api-keys
```

## Revoke a key

Revocation is immediate. To rotate a key, create a new one, move traffic to it, then revoke the old one.

```ts
await client.request("DELETE", "/v1/auth/api-keys/key_123");
```

```python
client.request("DELETE", "/v1/auth/api-keys/key_123")
```

```bash
pt key rm key_123
```

```curl
curl -X DELETE -H "Authorization: Bearer $PT_TOKEN" $PT_API_URL/v1/auth/api-keys/key_123
```

Keys belong to the org. Any member can create keys. A member lists and revokes only the keys they created. Owners and admins see and revoke every key in the org. Each create and revoke is in the [audit log](audit.md) as `apikey.created` or `apikey.revoked`.

Full request and response shapes are in the [API reference](/docs/api).
