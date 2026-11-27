---
icon: Camera
title: Snapshots & persistence
description: Snapshot, restore, clone, fork, and back up a Platinum sandbox, and see what each operation keeps.
---

A snapshot is a full copy of a sandbox's disk at one point in time. Restore rolls a sandbox back to it, clone boots new sandboxes from it, and fork does both while the parent keeps running. You can also use each sandbox's **Snapshots** tab in the [dashboard](https://www.platinum.dev/dashboard#sandboxes).

## Take, list, restore, and delete snapshots

The sandbox must be `running`. `restore` uses the latest snapshot unless you pass an id.

```ts
import { Platinum } from "@platinum-dev/sdk";
const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const sbx = await client.sandboxes.connect("sbx_01K…");

const snap = await sbx.snapshot();
const snaps = await sbx.listSnapshots();
await sbx.restore({ snapshotId: snap.id });
await sbx.waitRunning();
await sbx.deleteSnapshot(snap.id);
```
```python
from platinum import Platinum
client = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")
sbx = client.sandboxes.connect("sbx_01K…")

snap = sbx.snapshot()
snaps = sbx.list_snapshots()
sbx.restore(snapshot_id=snap["id"])
sbx.wait_running()
sbx.delete_snapshot(snap["id"])
```
```bash
pt sandbox snapshot $SBX
pt sandbox snapshots $SBX
pt sandbox restore $SBX --snapshot snap_…
pt sandbox snapshot-rm $SBX snap_…
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/snapshot" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/sandboxes/$SBX/snapshots" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/restore" -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"snapshot_id": "snap_…"}'
curl -X DELETE "$PT_API_URL/v1/sandboxes/$SBX/snapshots/snap_…" -H "Authorization: Bearer $PT_TOKEN"
```

A restore deletes files created after the snapshot and brings back deleted ones. A snapshot stays until you delete it.

To keep secrets out of clones, pass scrub flags to `snapshot`. `scrub_env: ["KEY", …]` removes those variables. `clear_ssh_keys: true` removes every user's `authorized_keys` and private keys. `clear_tmp: true` empties `/tmp` and `/var/tmp`. The flags change the running sandbox too. The snapshot fails rather than capture a secret it could not remove.

## Clone or fork a sandbox

`clone` boots a **new** sandbox from one of this sandbox's snapshots, the latest by default. `fork` takes a snapshot and clones it in one call.

```ts
const c = await sbx.clone({ snapshotId: snap.id });
const f = await sbx.fork();
const child = await client.sandboxes.connect(f.id);
await child.waitRunning();
```
```python
c = sbx.clone(snapshot_id=snap["id"])
f = sbx.fork()
child = client.sandboxes.connect(f["id"])
child.wait_running()
```
```bash
pt sandbox clone $SBX --snapshot snap_…
pt sandbox fork $SBX
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/clone" -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"snapshot_id": "snap_…"}'
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/fork" -H "Authorization: Bearer $PT_TOKEN" \
  -d '{}'
```

The parent keeps running. The new sandbox cold-boots from disk, without memory or processes, and keeps the parent's `auto_stop_minutes`, `auto_archive_days`, `auto_delete_days`, and `auto_resume`. Each fork reserves the parent's full CPU, RAM, and disk.

Snapshots do not include [volumes](volumes.md). `clone` and `fork` fail with `volume_busy` while volumes are mounted: detach them first.

## Back up and restore from backup

`backup` copies a running sandbox's disk off its host. It pauses the sandbox for the copy, then resumes it. `restore-from-backup` cold-boots the latest completed backup. It answers `409` until one exists.

```ts
const b = await sbx.backup();
const r = await sbx.restoreFromBackup();
```
```python
b = sbx.backup()
r = sbx.restore_from_backup()
```
```bash
pt sandbox backup $SBX
pt sandbox restore-from-backup $SBX
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/backup" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/restore-from-backup" -H "Authorization: Bearer $PT_TOKEN"
```

### Know what a backup protects

| Property | Automatic backups |
|---|---|
| When | While `running`: about 3 minutes after create, then every `backup_interval_min` (default `60`). `0` turns them off. |
| What | The root disk. No memory or processes. |
| How many | One per sandbox. Each backup replaces the last. Use [snapshots](#take-list-restore-and-delete-snapshots) for points in time. |

If a host goes silent for 10 minutes, its running sandboxes are restored on another host from a backup at most 1.5 × `backup_interval_min` old. Writes after that backup are lost. With an older backup, the sandbox goes to `failed-start`: call `restore-from-backup` to accept it.

> **Warning:** a `stop` answers before its snapshot is off the host. If the host is lost first, `start` answers `503 relocation_snapshot_unavailable`. Call `restore-from-backup` to boot the last backup elsewhere.

## Compare what survives what

| Operation | You get | Use when |
|---|---|---|
| [`stop` / `start`](sandboxes.md) | the same sandbox with its memory, unless `restore` says only the disk came back | pause work, bill only the disk |
| [`archive`](sandboxes.md#archive) | the same sandbox, restored on next `start` | stopped for days |
| `backup` → `restore-from-backup` | the same sandbox on a fresh host | host loss |
| `snapshot` → `restore` | the sandbox rolled back | checkpoints, undo |
| `clone` | a **new** sandbox from a snapshot | duplicate a prepared sandbox |
| `fork` | a **new** sandbox beside the running parent | branch a live sandbox |

Only `stop`/`start` and `archive` keep memory and running processes. The others boot from disk: processes restart and `/tmp` is empty.

## See also

- **[Sandboxes](sandboxes.md)**: stop, start, archive, and lifecycle states
- **[Volumes](volumes.md)**: versioned disks shared across sandboxes
- **[RL environments, cloned per rollout](/blog/rl-environments-fork)**: one snapshot, a clone per rollout
- **[API reference](/docs/api)**: request and response shapes
