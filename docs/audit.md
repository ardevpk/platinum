---
icon: ScrollText
title: Audit log
description: Who did what in your organization, and when.
---

Every control-plane action in your organization — sandbox lifecycle, template
and volume changes, API-key issuance, membership changes, sign-ins — is
recorded as an audit event. Org **owners and admins** can read the trail via
the API or the dashboard's **Audit log** tab.

Auditing covers control-plane actions only: `exec` / `run_code` invocations are
logged as events, but per-file operations and traffic inside the sandbox are
not.

## Read the log

```bash
GET /v1/audit?limit=50&offset=0
Authorization: Bearer $PT_TOKEN
```

```jsonc
// 200
{
  "rows": [
    {
      "id": "aud_01K…",
      "action": "sandbox.create",
      "resourceType": "sandbox",
      "resourceId": "sbx_01K…",
      "actorUserId": "usr_01K…",
      "actorName": "Ada Dev",
      "actorEmail": "dev@acme.com",       // null for API-key / system actors
      "actorType": "user",                 // user | api_key | admin_token | system
      "status": "ok",                      // ok | denied | error
      "source": "web",                     // web | sdk | cli (null when unknown)
      "apiKeyId": null,
      "ip": "203.0.113.7",
      "metadata": {},
      "createdAt": "2026-07-07T09:30:00.000Z"
    }
  ],
  "total": 1234,
  "offset": 0,
  "limit": 50,
  "has_more": true
}
```

The endpoint requires an **owner/admin** credential: a session, or an API key
minted by an owner/admin user. Keys minted with `ADMIN_TOKEN` (no user
attached) are denied. Everyone else receives `403`.

## Query it programmatically

No SDK or CLI method wraps the audit log — use the raw request helpers: `dn.request("GET", "/v1/audit")` in either SDK, or `pt api /v1/audit`. There is no CSV or export endpoint; page through the API with `limit` / `offset`.

## Filters

| Param    | Meaning                                                        |
|----------|----------------------------------------------------------------|
| `q`      | substring match on action / resource id                        |
| `action` | action **prefix** match                                        |
| `actor`  | exact `actorUserId`                                            |
| `status` | `ok` \| `denied` \| `error`                                    |
| `since` / `until` | timestamp bounds — any parseable date; use ISO-8601   |
| `limit` / `offset` | pagination — `limit` 1–200 (default 50)              |

## Event taxonomy

Actions are dot-namespaced, prefix-filterable:

- `auth.*` — `sign_in`, `sign_in_failed`, `sign_out`, `sign_up`,
  `password_changed`, `session_revoked`, `admin_token_used`
- `org.*` — `create`, `delete`, `member_invited`, `invite_accepted`,
  `invite_revoked`, `member_removed`, `member_role_updated`, `gpu_enabled_set`
- `apikey.*` — `created`, `revoked`
- `sandbox.*` — `create`, `create.no_capacity`, `create.rate_limited`,
  `exec`, `run_code`, `stop`, `start`, `pause`, `resume`, `fork`, `clone`,
  `snapshot`, `restore`, `restore_from_backup`, `archive`, `backup`,
  `resize`, `rename`, `expose`, `unexpose`, `revoke_token`, `egress_policy`,
  `migrate`, `migrate.failed`, `sweep_failed`, `delete`
- `snapshot.*` — `delete`
- `volume.*` — `create`, `attach`, `detach`, `delete`
- `app.*` — `create`, `update`, `delete`, `deploy`, `rollback`
- `git_connection.*` — `create`, `delete`
- `user.*` — `account_deleted`
- `admin.*` — `impersonation_start` / `impersonation_stop`, `user_banned` /
  `user_unbanned` (platform admins). `impersonation_start` is attributed to the
  **admin** who initiated it, with the target in `resourceId` /
  `metadata.impersonated_user`; any action performed *while* impersonating
  carries `metadata.impersonated_by`. These platform-forensics rows are
  org-less and exempt from the retention sweep.
- `unaudited_mutation` — safety net: a mutating API call whose handler didn't
  write a specific event (records method, path, and HTTP status)

Notes:

- **Failed sign-ins** carry no organization (there's no session to attribute),
  so they don't appear in the org view.
- Rows with `null` `actorType` / `status` / `source` come from system
  producers with no request context — billing webhooks, for example — or
  predate actor attribution. Treat `null` status as `ok`.

## Retention

Org-scoped events are retained **90 days** by default
(`PT_AUDIT_RETENTION_DAYS` on the control plane; `0` disables the purge).

## See also

- [Webhooks](/docs/webhooks) — push-based lifecycle notifications
- [Authentication](/docs/auth) — credential types and org roles
