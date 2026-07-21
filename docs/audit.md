---
icon: ScrollText
title: Audit log
description: Who did what in your organization, and when.
---

The audit log records what happens in your organization — who did it, what it touched, and when. Read it in the dashboard's [Audit tab](https://platinum.dev/dashboard#audit) or with `GET /v1/audit`.

Only org owners and admins can read the log; everyone else gets `403`.

## Query the log

```bash
curl -s "$PT_API_URL/v1/audit?action=sandbox.&status=denied&limit=100" \
  -H "Authorization: Bearer $PT_TOKEN"
```

### Event fields

| Field | Meaning |
|---|---|
| `action` | Dot-namespaced event name (prefix-filterable) |
| `resourceType` / `resourceId` | What was acted on (`sandbox`, `org`, `apikey`, …) |
| `actorUserId` / `actorEmail` / `actorName` | Who did it (`null` for non-user actors) |
| `actorType` | `user` \| `api_key` \| `admin_token` \| `system` |
| `status` | `ok` \| `denied` \| `error` |
| `source` | `web` \| `sdk` \| `cli` (`null` when unknown) |
| `apiKeyId` | The key used, when a key authenticated the request |
| `ip` | Client IP |
| `metadata` | Action-specific detail (JSON) |
| `createdAt` | Event time |

Some system rows have `null` `actorType` / `status` / `source`; the `status=ok` filter still matches them.

### Filters

| Param | Meaning |
|---|---|
| `q` | Substring match on action / resource id |
| `action` | Action **prefix** match (`sandbox.`, `org.member`) |
| `actor` | Exact `actorUserId` |
| `status` | `ok` \| `denied` \| `error` |
| `since` / `until` | Timestamp bounds (ISO-8601) |
| `limit` / `offset` | Pagination — `limit` 1–200, default 50 |

## What's recorded

The log covers account and sandbox management. Running code is logged as an event, but file operations and traffic inside a sandbox are not.

| Prefix | Events |
|---|---|
| `auth.*` | `sign_up`, `sign_in`, `sign_in_failed`, `sign_out`, `password_changed`, `session_revoked`, `admin_token_used` |
| `org.*` | `create`, `delete`, `member_invited`, `invite_accepted`, `invite_revoked`, `member_removed`, `member_role_updated`, `gpu_enabled_set`, `internal_set` |
| `apikey.*` | `created`, `revoked` |
| `sandbox.*` | `create`, `exec`, `run_code`, `rename`, `stop`, `start`, `pause`, `resume`, `snapshot`, `restore`, `clone`, `fork`, `archive`, `backup`, `restore_from_backup`, `resize`, `expose`, `unexpose`, `revoke_token`, `egress_policy`, `delete` |
| `snapshot.*` | `delete` |
| `volume.*` | `create`, `attach`, `detach`, `delete` |
| `app.*` | `create`, `update`, `delete`, `deploy`, `rollback`, `stop`, `start`, `restart` |
| `git_connection.*` | `create`, `delete` |
| `user.*` | `account_deleted` |
| `billing.*` | `credits_exhausted_stop` — a sandbox was auto-stopped on exhausted credits |
| `admin.*` | Platform-staff actions on your org. Actions taken while an admin impersonates a member land here too, tagged `metadata.impersonated_by`. |
| `unaudited_mutation` | Any other mutating call (e.g. template or webhook changes), with its method, path, and status |

## Retention

Each org keeps its most recent **10,000** rows for up to **90 days**. Older or excess rows are removed automatically.

Looking for logs from inside a sandbox? There is no log stream. Capture process output with [exec](exec.md) (`stdout` / `stderr` on completion), watch file changes with [filesystem watch](filesystem.md), receive lifecycle events via [webhooks](webhooks.md), or attach an interactive [terminal](terminal.md).
