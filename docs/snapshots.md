---
icon: Camera
title: Snapshots & persistence
description: What survives what — stop/start, snapshot/restore, clone, fork, and backup.
---

Snapshot a sandbox to roll it back later, clone it into a new one, fork a live workspace, or back it up off-host. Manage snapshots from each sandbox's **Snapshots** tab in the [dashboard](https://platinum.dev/dashboard#sandboxes) or via the API below.

## Take, list, and restore snapshots

The sandbox must be `running` to snapshot; `restore` rolls it back (latest unless you pass one).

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
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/restore" -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"snapshot_id": "snap_…"}'
```

- After a restore, files created after the snapshot are gone; files deleted after it come back.
- Scrub flags (`scrub_env`, `clear_tmp`, `clear_ssh_keys`) wipe secrets before a snapshot is copied into a clone or fork.
- Each snapshot is a full disk copy, kept until you delete it.

## Clone or fork a sandbox

`clone` boots a **new** sandbox from one of this sandbox's snapshots (latest when omitted); `fork` does both in one call.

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

The parent keeps running untouched. Each fork reserves the parent's full cpu, ram, and disk, so you can only fan out as far as capacity allows.

## Back up and restore from backup

`backup` copies a **running** sandbox's root filesystem off-host. It briefly pauses the VM to make the copy, then resumes while the tar and upload run in the background.

```ts
const b = await sbx.backup();
const r = await sbx.restoreFromBackup();
```
```python
b = sbx.backup()
r = sbx.restore_from_backup()
```
```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/backup" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/restore-from-backup" -H "Authorization: Bearer $PT_TOKEN"
```

- Backups run automatically every 60 minutes; call `backup` yourself for a tighter cadence.
- `restore-from-backup` **cold-boots** the latest backup: files as of the backup survive, process state does not.

## Compare what survives what

| Operation | You get | Use when |
|---|---|---|
| [`stop` / `start`](sandboxes.md) | the same sandbox back, memory and processes intact where possible | pause work, save compute |
| [`archive`](sandboxes.md#archive) | the same sandbox, restored on next `start` | stopped for days, keep it cheap |
| `backup` → `restore-from-backup` | the same sandbox on a fresh host | host loss, disaster recovery |
| `snapshot` → `restore` | the sandbox rolled back to a point in time | checkpoints, undo |
| `clone` | a **new** sandbox from a snapshot | duplicate a prepared box |
| `fork` | a **new** sandbox beside the running parent | branch a live workspace |

Only `stop`/`start` and `archive` keep memory and running processes; the rest start from the disk alone, so processes restart and `/tmp` doesn't survive.

## See also

- **[Sandboxes](sandboxes.md)** — stop/start, archive, `auto_archive_days`, lifecycle states
- **[Templates](templates.md)** — build routes, stateful capture, warm spawns
- **[Volumes](volumes.md)** — data that moves between sandboxes without snapshots
- **[API reference](/docs/api)** — full request/response shapes
