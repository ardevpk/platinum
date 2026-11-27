---
icon: Box
title: Sandboxes
description: "Create, list, stop, start, resize, archive, and delete sandboxes. A stop keeps memory and processes, and a stopped sandbox bills only its disk."
---

A sandbox is an isolated microVM created from a [template](templates.md). Run untrusted code, agents, or dev workloads in it, from the SDKs, the CLI, the [API](/docs/api), or the [dashboard](https://www.platinum.dev/dashboard#sandboxes).

Sandboxes persist until you delete them or their [retention timers](#retention) do.

## Create

Create a sandbox and wait until it is running:

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const sbx = await client.sandboxes.create(
  { template: "pt-base", cpu: 2, ram_mb: 1024 },
  { waitForRunning: true },
);
```

```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
sbx = client.sandboxes.create(template="pt-base", cpu=2, ram_mb=1024,
                              wait_for_running=True)
```

```bash
pt sandbox create -t pt-base --cpu 2 --ram 1024
```

```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","cpu":2,"ram_mb":1024}'
```

| Field | Default | What it does |
|---|---|---|
| `template` | `pt-base` | Template to boot from. Or pass `image` for an inline [build](declarative-builder.md), not both. |
| `cpu` · `ram_mb` · `disk_gb` | template defaults | Resource shape. Template minimums apply. |
| `auto_stop_minutes` · `auto_archive_days` · `auto_delete_days` | `0` · `7` · `0` | Lifecycle timers. `0` disables one. See [Retention](#retention). |
| `env` | `{}` | Environment variables, readable by anything in the sandbox. Use a [secret](secrets.md) for a credential. |
| `expose` | — | Ports to publish. See [Networking](networking.md). |
| `volumes` | — | Volumes to mount, keyed by guest path. See [Volumes](volumes.md). |
| `region` | template's, else any | Where it runs. See [Regions](regions.md). |
| `ssh_keys` | — | OpenSSH public keys. See [Terminal](terminal.md#inject-ssh-keys). |
| `metadata` | `{}` | Any JSON up to 16 KiB, returned on reads. |
| `backup_interval_min` | `60` | Minutes between automatic root-disk [backups](snapshots.md#know-what-a-backup-protects). `0` turns them off. |

All options: [TypeScript](sdk/typescript.md#create-options), [Python](sdk/python.md#sandboxes), [HTTP](/docs/api).

## Lifecycle

| State | What it means |
|---|---|
| `running` | Live. It accepts commands, code, and file calls. |
| `stopped` | Memory, processes, and disk are saved. `start` resumes it. |
| `archived` | The disk is in cold storage. `start` restores the sandbox. |
| `failed-start` | The sandbox did not come up. If it ran before, `start` retries it. |
| `deleted` | Torn down. Final. The record stays for the [audit log](audit.md). |

In between, a sandbox passes through `pending`, `provisioning`, `starting`, `stopping`, `archiving`, and `unarchiving`. `resuming` boots a snapshot (disk only) after `restore`, `clone`, or `fork`. `restoring` cold-boots a backup, also after a host is lost.

Only `running` bills compute. `stopped` bills disk. `archived` bills disk at half the rate. See [Billing](billing.md).

### Retention

| Field | Default | Timer |
|---|---|---|
| `auto_stop_minutes` | `0` (never) | idle → stop |
| `auto_archive_days` | `7` | stopped → archive |
| `auto_delete_days` | `0` (never) | archived → delete |

Set them at create. `0` disables a timer. For a short-lived sandbox, pass for example `auto_stop_minutes: 15, auto_delete_days: 30`. The server ignores a `type` field (`persistent` / `ephemeral`).

A deleted sandbox's record is purged after **30 days**. If the platform deleted a sandbox that had a completed backup or archive, that recovery data is kept for **90 days**.

### Auto-resume

A request with a valid token to a stopped or archived sandbox's [preview URL](networking.md#use-preview-urls) starts it, then forwards the request. Set `auto_resume: false` when your own system decides when the sandbox runs. Then only `start` or `resume` brings it back, and a preview request gets `404` with the reason `auto-resume-disabled`.

```ts
const sbx = await client.sandboxes.create({ template: "pt-base", auto_resume: false });
await sbx.setAutoResume(true);                                  // turn it back on
await client.sandboxes.update(sbx.id, { auto_resume: false });  // or by id
```

Over HTTP, send `PATCH /v1/sandboxes/:id` with `{"auto_resume": false}`.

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
pt sandbox list --state running --limit 100
```

```curl
curl "$PT_API_URL/v1/sandboxes?state=running&limit=100" -H "Authorization: Bearer $PT_TOKEN"
```

Query params are `state`, `limit` (default 50, max 200), `offset`, and `paginated=true`. Results are your organization's sandboxes, newest first, without environment values. A sandbox created or deleted between calls can shift rows across offset pages.

## Parent and child sandboxes

Set `parent_id` at create to group sandboxes under a parent. An agent inside a sandbox can create children and manage only those.

```ts
const child = await client.sandboxes.create({ template: "pt-base", parent_id: parent.id });
const kids = await client.sandboxes.children(parent.id);
const roots = await client.sandboxes.list({ rootsOnly: true });
```

```python
child = client.sandboxes.create(template="pt-base", parent_id=parent.id)
kids = client.sandboxes.children(parent.id)
roots = client.sandboxes.list(roots_only=True)["rows"]
```

```bash
pt sandbox create -t pt-base --parent sbx_01K…
pt sandbox children sbx_01K…
pt sandbox list --roots
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes" -H "Authorization: Bearer $PT_TOKEN" \
  -H 'Content-Type: application/json' -d '{"template":"pt-base","parent_id":"sbx_01K…"}'
curl "$PT_API_URL/v1/sandboxes/$SBX/children" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/sandboxes?parent_id=none" -H "Authorization: Bearer $PT_TOKEN"
```

- The parent must be running and in your organization. A missing parent returns `404`.
- `parent_id` cannot change later.
- The list filters by `parent_id`. `parent_id=none` (`rootsOnly`) returns top-level sandboxes.
- Delete children first. Deleting a parent with live children returns `409` and names them. A delete never removes children.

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
pt sandbox get sbx_01K…
```

```curl
curl "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN"
```

`get` returns the record. `connect` returns a handle for further calls. Metrics and billed usage are at `GET /v1/sandboxes/:id/metrics` and `/usage`.

## Events

Read what happened to a sandbox, newest first.

```ts
const sbx = await client.sandboxes.connect("sbx_01K…");
const { events, next_cursor } = await sbx.events({ limit: 50 });
const older = next_cursor && (await sbx.events({ before: next_cursor }));
```

```python
sbx = client.sandboxes.connect("sbx_01K…")
page = sbx.events(limit=50)
older = sbx.events(before=page["next_cursor"]) if page["next_cursor"] else None
```

```bash
pt sandbox events sbx_01K… --limit 50
```

```curl
curl "$PT_API_URL/v1/sandboxes/$SBX/events?limit=50" -H "Authorization: Bearer $PT_TOKEN"
```

Each event is `{ id, time, type, severity, message, detail }`. `type` is a stable name: `start_failed`, `start_retried`, `memory_not_restored`, `disk_pressure`, or `disk_resized`. `severity` is `info`, `warn`, or `error`. `detail` holds numbers for some types, such as `used_pct`. `limit` defaults to 50 (max 200). `next_cursor` pages back and is `null` at the end. Events are kept about a week.

## Rename

Pass `null` (Python: `None`) to clear the name.

```ts
await sbx.rename("ci-runner-2");
```

```python
sbx.rename("ci-runner-2")
```

```bash
pt sandbox rename $SBX ci-runner-2
# clear the name:
pt sandbox rename $SBX --clear
```

```curl
curl -X PATCH "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name":"ci-runner-2"}'
```

## Update environment variables

Merge variables into an existing sandbox, for example to rotate a credential. A `null` value removes a key. Keys you leave out stay. The response lists key names, never values.

```ts
await sbx.setEnv({ API_TOKEN: "new-value", OLD_UNUSED: null });
(await sbx.exec(["printenv", "API_TOKEN"])).stdout;   // new-value; OLD_UNUSED is unset
```

```curl
curl -X PATCH "$PT_API_URL/v1/sandboxes/$SBX/env" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"env":{"API_TOKEN":"new-value","OLD_UNUSED":null}}'
```

Every later `exec`, process start, and `run-code` sees the change. Running processes, boot services, and terminal shells keep the old environment until the next cold boot. `applies` in the response is `next_exec` for a running sandbox and `next_start` for a stopped one.

## Stop and start

`stop` saves memory, CPU state, and every running process. `start` resumes them where they were, and unarchives an `archived` sandbox first. A stopped sandbox bills only its disk. Each stop answers `memory_saved` and each start answers `restore`, so you know what came back. See [Stop keeps memory](/blog/stop-keeps-memory).

```ts
await sbx.stop({ waitForStopped: true });
await sbx.start({ waitForRunning: true });
```

```python
sbx.stop(wait_for_stopped=True)
sbx.start(wait_for_running=True)
```

```bash
pt sandbox stop sbx_01K…
pt sandbox start sbx_01K…
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/stop?wait_for_state=stopped" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/start?wait_for_state=running" -H "Authorization: Bearer $PT_TOKEN"
```

`/start` and `/resume` are idempotent:

| Sandbox state | Answer |
| --- | --- |
| `running` | `200 {id, state: "running"}` |
| `starting`, `unarchiving`, `resuming` | `202 {id, state}`, joining the start in flight. `200` once a `wait_for_state` target is reached. |
| `stopping` | `/start` waits up to 45 s for the stop to settle, then starts it. |
| `archiving`, `migrating`, `provisioning` | `409 in_progress` with `state`. Retry when it settles. |
| `failed-start` that never ran, `lost` | `409 sandbox_not_startable` with `state`. |

A `wait_for_state` that runs out (on create, start, resume, stop, or pause) answers `202` with `wait_timed_out: true`, `Retry-After: 5`, and the current state. Poll by `id`. Do not create the sandbox again. A start that moves hosts answers `202` with `code: "relocating"` and finishes in the background.

### What a stop saved

`stop` saves memory. It saves only the disk when:

- the guest stopped responding;
- the guest filesystem would not freeze;
- guest processes are stuck on I/O, so the next start boots clean;
- the host is low on disk;
- the sandbox was resumed moments ago and its memory had not finished loading;
- a backup check found the root filesystem damaged. The next start repairs it.

The stop still succeeds and reports it:

| Field | Value | Meaning |
| --- | --- | --- |
| `memory_saved` | `true` | The next start resumes processes and memory as they were. |
| | `false` | Only the disk was saved. Files are intact. **The next start cold-boots it: every process, and anything held only in memory, is gone.** |
| | `null` | Unknown: the sandbox has not stopped since it last ran. |

`memory_saved` for the latest stop is on the sandbox record, on `/stop` and `/pause` with `?wait_for_state=stopped`, on the `sandbox.state_updated` [webhook](webhooks.md), and in `metadata.last_stop`. It goes back to `null` when the sandbox runs again.

```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/stop?wait_for_state=stopped" -H "Authorization: Bearer $PT_TOKEN"
# {"id":"sbx_01K…","state":"stopped","memory_saved":false}
# memory_saved=false: the next start cold-boots; plan to restart what the sandbox runs
```

### What a start restored

A start that reaches `running` says what it brought back:

| Field | Value | Meaning |
| --- | --- | --- |
| `restore` | `"memory"` | Memory, processes, and the clock are as they were at the stop. |
| | `"disk_only"` | The sandbox cold-booted its kept disk. Files are intact. **Every process, and anything held only in memory, is gone.** |
| | `"running"` | It was already running. Nothing was restored or lost. |
| `ram_restored` | `true` / `false` | `false` exactly when `restore` is `"disk_only"`. |

The fields are absent on a `202`. The latest value is kept in `metadata.last_start`. The Daytona and E2B start answers carry the same information.

```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/start?wait_for_state=running" -H "Authorization: Bearer $PT_TOKEN"
# {"id":"sbx_01K…","state":"running","host_id":"host_…","restore":"disk_only","ram_restored":false}
# ram_restored=false: restart whatever the sandbox should be running before using it
```

## Resize

```ts
await sbx.resize({ cpu: 4, ram_mb: 8192, disk_gb: 8 });
```

```python
sbx.resize(cpu=4, ram_mb=8192, disk_gb=8)
```

```bash
pt sandbox resize sbx_01K… --cpu 4 --ram 8192 --disk 8
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/resize" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"cpu":4,"ram_mb":8192,"disk_gb":8}'
```

- `disk_gb` only grows. A running sandbox grows it in place within a second.
- A running sandbox changes `cpu` and `ram_mb` live. Send `disk_gb` in a separate request.
- A stopped sandbox resizes by cold-booting. The disk survives, memory does not.
- A `202` with `applies_at: "pending"` is still in progress. Read the sandbox for its size.

### Live CPU and memory resize

A running sandbox resizes live, with its processes running, within the headroom it booted with:

```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/resize" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"cpu":4,"ram_mb":8192}'
# {"id":"sbx_01K…","state":"running","cpu":4,"ram_mb":8192,"disk_gb":20,"applies_at":"now",
#  "requested":{"cpu":4,"ram_mb":8192},"partial":false,
#  "live":{"max_cpu":16,"max_ram_mb":16384,"guest_cpus_online":4,"guest_mem_total_mb":7962}}
```

- New vCPUs and memory are online when the call returns.
- Memory shrinks back to the boot size at most, as far as the guest can free it. When it frees less, the answer has `"partial": true` and the `ram_mb` it kept.
- Billing follows the size the sandbox has, from the moment of the resize.
- Your plan's per-sandbox limits and your organization's quota apply.

Past the headroom, or on a sandbox or image older than live resize, `/resize` answers `409 sandbox_not_resizable` with the reason and a `hint`. Stop it, then resize. The cold boot gives it new headroom.

## Archive

Archive a `stopped` sandbox to move its disk to cold storage, billed at the archived rate in [Billing](billing.md). `start` restores it.

```ts
await sbx.archive();
```

```python
sbx.archive()
```

```bash
pt sandbox archive $SBX
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/archive" -H "Authorization: Bearer $PT_TOKEN"
```

## Delete

Delete removes the sandbox and its disk. The call returns at once.

```ts
await sbx.delete();
```

```python
sbx.delete()
```

```bash
pt sandbox rm sbx_01K…
```

```curl
curl -X DELETE "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN"
```

## Snapshot and fork

A running sandbox also supports snapshot, restore, clone, fork, and off-host backup. See [Snapshots](snapshots.md).

## Errors

| Status | `code` | When |
|---|---|---|
| `400` | `env_var_too_large` | One `KEY=VALUE` string is over 128 KiB. |
| `413` | `env_too_large` | The merged environment is over 256 KiB. A rejected patch changes nothing. |
| `409` | `disk_grow_unsupported` | The guest cannot grow its filesystem online. It keeps its size. |
| `503` | `capacity` | No room to start it now. The sandbox stays `stopped`. Retry after `Retry-After`. |
| `503` | `relocation_snapshot_unavailable` | Its host was lost soon after the stop. `POST /restore-from-backup` boots its last backup, disk only, on another host. |
