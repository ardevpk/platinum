---
icon: ScrollText
title: Audit log
description: The record of account and sandbox actions in your org, with who did what and when.
---

The audit log records account and sandbox actions in your org: who did what, to what, and when. Read it in the dashboard [Audit tab](https://www.platinum.dev/dashboard#audit) or over REST.

## Query the log

Only org owners and admins can read the log. Other members get `403`. The SDKs have no typed audit method, so use `client.request()`.

```ts
const events = await client.request(
  "GET",
  "/v1/audit?action=sandbox.&status=denied&limit=100",
);
```

```python
events = client.request(
    "GET",
    "/v1/audit?action=sandbox.&status=denied&limit=100",
)
```

```bash
pt api /v1/audit --query "action=sandbox.&status=denied&limit=100"
```

```curl
curl -s "$PT_API_URL/v1/audit?action=sandbox.&status=denied&limit=100" \
  -H "Authorization: Bearer $PT_TOKEN"
```

### Filters

| Param | Meaning |
|---|---|
| `q` | Substring match on action or resource id |
| `action` | Action **prefix** match (`sandbox.`, `org.member`) |
| `actor` | Exact `actorUserId` |
| `status` | `ok` \| `denied` \| `error` |
| `since` / `until` | Timestamp bounds (ISO-8601) |
| `limit` / `offset` | Pagination. `limit` is 1–200, default 50. |

### Event fields

| Field | Meaning |
|---|---|
| `action` | Dot-namespaced event name (prefix-filterable) |
| `resourceType` / `resourceId` | The target (`sandbox`, `org`, `apikey`, …) |
| `actorUserId` / `actorEmail` / `actorName` | The actor (`null` for non-user actors) |
| `actorType` | `user` \| `api_key` \| `admin_token` \| `system` |
| `status` | `ok` \| `denied` \| `error` |
| `source` | `web` \| `sdk` \| `cli` \| `mcp` (`null` when unknown) |
| `apiKeyId` | The API key that authenticated the request, if any |
| `ip` | Client IP |
| `metadata` | Action-specific detail (JSON) |
| `createdAt` | Event time |

Some system rows have `null` `actorType` / `status` / `source`. The `status=ok` filter still matches them.

## Recorded events

The log records code execution as an event. It does not record file operations or network traffic inside a sandbox.

| Prefix | Events |
|---|---|
| `auth.*` | `sign_up`, `sign_in`, `sign_in_failed`, `sign_out`, `password_changed`, `session_revoked`, `admin_token_used` |
| `org.*` | `create`, `delete`, `member_invited`, `invite_accepted`, `invite_revoked`, `member_removed`, `member_role_updated` |
| `apikey.*` | `created`, `revoked` |
| `sandbox.*` | `create`, `exec`, `run_code`, `rename`, `stop`, `start`, `pause`, `resume`, `snapshot`, `restore`, `clone`, `fork`, `archive`, `backup`, `restore_from_backup`, `resize`, `expose`, `unexpose`, `revoke_token`, `egress_policy`, `network`, `delete` |
| `snapshot.*` | `delete` |
| `volume.*` | `create`, `open`, `rename`, `delete`, `tag`, `untag`, `restore`, `fork`, `file.write`, `file.copy`, `file.move`, `file.remove`, `upload.plan`, `upload.commit` |
| `sandbox.volume.*` | `attach`, `detach`, `commit`, `pull` |
| `template.*` | `build`, `build_cancelled`, `patch`, `update`, `delete` |
| `secret.*` | `create`, `update`, `rotate`, `delete`, `bind`, `unbind` |
| `webhook.*` | `created`, `updated`, `deleted`, `tested`, `delivery_retried` |
| `user.*` | `account_deleted` |
| `billing.*` | `credits_exhausted_stop`: the platform stopped a sandbox at a zero balance |
| `admin.*` | Platform staff actions on your org, tagged `metadata.impersonated_by` when staff act as a member |
| `unaudited_mutation` | Any other mutating call, with its method, path, and status |

## Retention

Each org keeps its most recent **10,000** rows for up to **90 days**. Older and excess rows are removed.

## Logs inside a sandbox

The audit log does not stream process output. Capture `stdout` and `stderr` with [exec](exec.md), watch files with the [filesystem](filesystem.md) watch API, get lifecycle events from [webhooks](webhooks.md), or attach a [terminal](terminal.md).
