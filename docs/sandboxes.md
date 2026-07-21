---
icon: Box
title: Sandboxes
description: "Create, list, rename, stop/start, resize, archive, and delete sandboxes."
---

A sandbox is one isolated microVM, created from a [template](templates.md). Manage sandboxes in the [dashboard](https://platinum.dev/dashboard#sandboxes) or via the API ([reference](/docs/api)).

Sandboxes are persistent by default: stopping one keeps its disk and spec, and `start` brings it back. A sandbox is removed only when you delete it, or automatically for `ephemeral` ones. See [Lifecycle](#lifecycle).

## Create

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const sbx = await client.sandboxes.create(
  { template: "pt-base", cpu: 2, ram_mb: 1024, type: "ephemeral" },
  { waitForRunning: true },
);
```

```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
sbx = client.sandboxes.create(template="pt-base", cpu=2, ram_mb=1024,
                          type="ephemeral", wait_for_running=True)
```

```bash
curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","cpu":2,"ram_mb":1024,"type":"ephemeral"}'
```

Common create fields:

| Field | Default | What it does |
|---|---|---|
| `template` | `pt-base` | Template to boot from — or `image` for an inline [build](declarative-builder.md); the two are mutually exclusive |
| `type` | `persistent` | `persistent` never auto-stops; `ephemeral` applies the auto-lifecycle defaults (see [Lifecycle](#lifecycle)) |
| `cpu` · `ram_mb` · `disk_gb` | template's defaults | Resource shape; template minimums are enforced |
| `env` | `{}` | Environment variables set in the sandbox at boot |
| `expose` | — | Ports to publish in the same round-trip as create — [networking](networking.md) |
| `region` | template's, else any | Where to place the sandbox — [regions](regions.md) |
| `metadata` | `{}` | Arbitrary JSON (≤ 16 KiB) echoed back on reads |

Full options, with types and validation rules, are in the reference for whichever you use:

- TypeScript: [`sandboxes.create` options](sdk/typescript.md#sandboxescreate)
- Python: [`sandboxes.create` kwargs](sdk/python.md#sandboxescreate)
- Raw HTTP: [`POST /v1/sandboxes`](/docs/api)

## Lifecycle

| State | What it means |
|---|---|
| `pending` | The create request has been accepted and the sandbox is queued; its first boot has not started. This is the earliest lifecycle state, before `provisioning`. |
| `provisioning` | The sandbox is booting for the first time and is not reachable yet. It becomes `running` on success, or `failed-start` if it cannot come up. |
| `starting` | A stopped sandbox is coming back up. It becomes `running` once it is reachable. |
| `resuming` | The sandbox is coming up from a point-in-time snapshot, as part of a `restore`, `clone`, or `fork`. Snapshots capture disk only, so this is a cold boot and running processes do not carry over. |
| `unarchiving` | An archived sandbox is being pulled back from cold storage before it starts. |
| `restoring` | The sandbox is being restored from a filesystem backup, cold-booting the backed-up disk. This also runs automatically to recover a sandbox after its host is lost. |
| `running` | The sandbox is live and accepting commands, code execution, and file operations. Snapshots are taken from this state. |
| `stopping` | The sandbox is shutting down and writing its state to disk. It becomes `stopped`. |
| `stopped` | The sandbox is frozen to disk. Its filesystem is preserved, and `start` brings it back. |
| `archiving` | A stopped sandbox's disk is being moved to cold storage. It becomes `archived`. |
| `archived` | The sandbox's disk is held in cold storage and its local disk is freed. `start` restores it. |
| `failed-start` | The sandbox did not come up. If it had run before, `start` retries it. |
| `deleted` | The sandbox and its disk have been torn down. This is a final state; the record is retained only for [audit](audit.md). |

Only `running` bills compute. `stopped` bills local storage; `archived` bills nothing. See [billing](billing.md).

### Retention

`type` sets when a sandbox auto-stops, auto-archives, and auto-deletes. These are only the defaults: pass `auto_stop_minutes`, `auto_archive_days`, or `auto_delete_days` at create to override any of them (`0` disables one). The `ephemeral` row below is just a preset of those fields.

| `type` | idle → stop | stopped → archive | stopped → delete |
|---|---|---|---|
| `persistent` | never | 7 days | never |
| `ephemeral` | 15 min | 7 days | 30 days |

## List

```ts
const { rows } = await client.sandboxes.list({ state: "running", limit: 100 });
for await (const s of client.sandboxes.iterate({ state: "running" })) { /* auto-paginate */ }
```

```python
rows = client.sandboxes.list(state="running", limit=100)["rows"]
for s in client.sandboxes.iter(state="running"):
    ...
```

```bash
curl "$PT_API_URL/v1/sandboxes?state=running&limit=100" -H "Authorization: Bearer $PT_TOKEN"
```

Query params: `state`, `limit` (default 50, max 200), `offset`, and `paginated=true`. Results are org-scoped.

## Get

```ts
const s = await client.sandboxes.get("sbx_01K…");
const sbx = await client.sandboxes.connect("sbx_01K…");
```

```python
s = client.sandboxes.get("sbx_01K…")
sbx = client.sandboxes.connect("sbx_01K…")
```

```bash
curl "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN"
```

Live metrics and usage are separate endpoints: `GET /:id/metrics` and `GET /:id/usage`.

## Rename

```ts
await sbx.rename("ci-runner-2");
```

```python
sbx.rename("ci-runner-2")
```

```bash
curl -X PATCH "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name":"ci-runner-2"}'
```

## Stop and start

```ts
await sbx.stop({ waitForStopped: true });
await sbx.start({ waitForRunning: true });
```

```python
sbx.stop(wait_for_stopped=True)
sbx.start(wait_for_running=True)
```

```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/stop?wait_for_state=stopped" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/start?wait_for_state=running" -H "Authorization: Bearer $PT_TOKEN"
```

`stop` saves memory where it can, so `start` resumes with processes intact. `start` also unarchives an `archived` sandbox first.

## Resize

```ts
await sbx.resize({ cpu: 4, ram_mb: 8192, disk_gb: 8 });
```

```python
sbx.resize(cpu=4, ram_mb=8192, disk_gb=8)
```

```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/resize" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"cpu":4,"ram_mb":8192,"disk_gb":8}'
```

Resize a `stopped` sandbox. `disk_gb` can only grow, and the resize cold-boots at the new size: the disk survives, in-memory state does not.

## Delete

```ts
await sbx.delete();
```

```python
sbx.delete()
```

```bash
curl -X DELETE "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN"
```

Delete is asynchronous: it returns right away and tears down the sandbox and its disk in the background.

## Archive

Move a `stopped` sandbox to cold storage:

```ts
await sbx.archive();
await sbx.start({ waitForRunning: true });
```

```python
sbx.archive()
sbx.start(wait_for_running=True)
```

```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/archive" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/start?wait_for_state=running" -H "Authorization: Bearer $PT_TOKEN"
```

Archiving frees the local disk, and an `archived` sandbox bills nothing. `start` restores it; there's no separate unarchive endpoint.

## Snapshot and fork

Beyond stop/start, a running sandbox can be snapshotted (disk + memory, point-in-time), restored, cloned into a new sandbox, or forked live. Running sandboxes also take continuous filesystem backups you can restore later. See [snapshots](snapshots.md).
