---
icon: HardDrive
title: Persistence
description: Stop/start, snapshot, clone/fork, archive, backup — what survives what.
---

Persistence is every way a sandbox outlives the current request: stop/start,
disk snapshots with restore/clone/fork, S3 archive, and automatic backup. The
[summary table](#what-survives-what) shows what each one preserves.

## Stop and start

`stop` shuts the VM down and keeps its identity and disk; `start` brings it
back. The wait option holds the response server-side instead of polling.

```ts
import { Platinum } from "@platinum-dev/sdk";
const dn = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const sbx = await dn.sandboxes.connect("sbx_01K…");
await sbx.stop({ waitForStopped: true });
await sbx.start({ waitForRunning: true });
```
```python
from platinum import Platinum
dn = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")
sbx = dn.sandboxes.connect("sbx_01K…")
sbx.stop(wait_for_stopped=True)
sbx.start(wait_for_running=True)
```
```bash
curl -X POST "$API/v1/sandboxes/$SBX/stop?wait_for_state=stopped" -H "Authorization: Bearer $KEY"
curl -X POST "$API/v1/sandboxes/$SBX/start?wait_for_state=running" -H "Authorization: Bearer $KEY"
```

States: `running` → `stopping` → `stopped` on stop; `stopped` → `starting` →
`running` on start. Raw HTTP adds an optional `wait_timeout_ms` to the query.

> **Two stop behaviours.** A warm-pool-origin sandbox (`via: "restore"` on the
> create response) runs on lazily loaded memory the hypervisor cannot
> re-snapshot, so its stop is **disk-only**: files survive, `start` cold-boots
> in ~2–3 s, processes restart. Cold-boot-origin sandboxes — including every
> clone and fork — stop with a full memory image and resume processes intact
> in ~1.2 s. Any sandbox degrades to a disk-only stop if the guest is wedged
> at stop time.

A concurrent `stop`/`start`/`resume` mid-transition returns `409` with
`code: "in_progress"`. A transiently failed start leaves `failed-start` with
the disk intact — retry `start` on any sandbox that has run before.

## Snapshot a sandbox

`snapshot` captures the disk at this instant: guest `sync`, sub-second VM
pause, rootfs copy, resume. The sandbox must be `running`.

```ts
const snap = await sbx.snapshot();
// { id: "snap_…", sandbox_id, size_bytes, took_ms, signed }
```
```python
snap = sbx.snapshot()
```
```bash
curl -X POST "$API/v1/sandboxes/$SBX/snapshot" -H "Authorization: Bearer $KEY"
```

Small rootfs finish in ~0.2 s; an 8 GiB rootfs runs 80–90 s. Past 180 s the
call returns `202 { id, sandbox_id, state: "in_progress", detail }` — poll the
snapshot list for the row. Scrub flags `{ scrub_env: [...], clear_tmp: true,
clear_ssh_keys: true }` (Python: bare kwargs) wipe secrets first — use them
when you will share the snapshot.

> **Snapshots are disk-only.** Daemons and open sockets are not captured —
> deliberately: the hypervisor cannot reliably re-snapshot lazily loaded
> warm-pool memory, and a live-snapshotted VM's block device wedges
> afterwards. Memory imaging is reserved for paths where the source VM stops
> (cold-VM stop, template warm-capture).

Non-admin keys get a burst of 5 snapshots per sandbox, then 1/s, then `429`.
Snapshots are full rootfs copies and stay on the host disk until deleted:

```ts
const snaps = await sbx.listSnapshots();   // newest first
await sbx.deleteSnapshot(snap.id);         // frees the row + on-disk blob
```
```python
snaps = sbx.list_snapshots()
sbx.delete_snapshot(snap["id"])
```
```bash
curl "$API/v1/sandboxes/$SBX/snapshots" -H "Authorization: Bearer $KEY"
curl -X DELETE "$API/v1/sandboxes/$SBX/snapshots/$SNAP" -H "Authorization: Bearer $KEY"
```

## Restore a snapshot

`restore` rolls **this** sandbox's disk back to a snapshot (latest when
omitted) and cold-boots it — state `resuming`, ~4 s to `running`.

```ts
await sbx.restore({ snapshotId: snap.id });
await sbx.waitRunning();
```
```python
sbx.restore(snapshot_id=snap["id"])
sbx.wait_running()
```
```bash
curl -X POST "$API/v1/sandboxes/$SBX/restore" -H "Authorization: Bearer $KEY" \
  -d '{"snapshot_id": "snap_…"}'
```

Files created after the snapshot are gone; files deleted after it come back.

## Clone and fork

`clone` boots a **new** sandbox from one of this sandbox's snapshots (latest
when omitted). `fork` is the one-call composite — snapshot plus clone, ~3.5 s
to a running child. The parent keeps running untouched in both cases.

```ts
const c = await sbx.clone({ snapshotId: snap.id });  // omit → latest snapshot
const f = await sbx.fork();
// 201 → { id, forked_from, snapshot_id, state: "resuming", snapshot_size_bytes, snapshot_took_ms }
const child = await dn.sandboxes.connect(f.id);
await child.waitRunning();
```
```python
c = sbx.clone(snapshot_id=snap["id"])   # omit → latest snapshot
f = sbx.fork()
child = dn.sandboxes.connect(f["id"])
child.wait_running()
```
```bash
curl -X POST "$API/v1/sandboxes/$SBX/clone" -H "Authorization: Bearer $KEY" \
  -d '{"snapshot_id": "snap_…"}'        # body optional — defaults to latest
curl -X POST "$API/v1/sandboxes/$SBX/fork" -H "Authorization: Bearer $KEY"
```

Fork has no `wait_for_state` long-poll — poll the child (or `waitRunning()`).
Clones and forks land on the **same host** as the parent, each reserving the
parent's full cpu/ram/disk fail-closed; a full host returns `503` with
`code: "capacity"`, so fan-out caps at the parent host's headroom. A fork that
503s has already taken its snapshot and returns `snapshot_id` in the error
body — `clone` from it after freeing capacity.

## Archive a sandbox

Archive moves a stopped sandbox to S3 cold storage. Archiving a running
sandbox returns `409 { error: "sandbox must be stopped to archive", state }`.

```ts
await sbx.stop({ waitForStopped: true });
await sbx.archive();
```
```python
sbx.stop(wait_for_stopped=True)
sbx.archive()
```
```bash
curl -X POST "$API/v1/sandboxes/$SBX/archive" -H "Authorization: Bearer $KEY"
# → { "id": "sbx_…", "state": "archiving" }
```

Async: `stopped` → `archiving` → `archived`. The host tars the whole
`vms/<id>/` directory — rootfs plus the stop snapshot, memory image included —
to `s3://<bucket>/<prefix>/archives/<sbx>.tar.zst`; the row records
`archiveS3Key`, `archivedSizeBytes`, `archiveS3Etag`. The local tarball is
deleted only after a successful S3 upload; without S3 it is the only copy, and
after an unarchive it stays on the host as a hot cache.

`start`, `resume`, or inbound HTTP on an exposed port auto-unarchives:
`archived` → `unarchiving` → `starting` → `running`, on the original host when
it is alive. Only S3-backed archives (`archiveS3Key` set) can re-home, pinned
to the source host's CPU family. A tarball carrying a stop snapshot resumes
processes; disk-only archives cold-boot. A 72 MB archive measured ~2.3 s to
archive, ~2.9 s back to `running`.

`auto_archive_days` archives automatically N days after stop; `0` disables it,
and there is no archive-immediately-on-stop setting.

## Back up a sandbox

Backup copies a **running** sandbox's rootfs to S3 without disrupting it:
pause (~4 ms) → copy-on-write rootfs clone → resume, then tar+zstd upload
async — the state stays `running`. Requires `PT_S3_*` on the host; without it
the backup fails fast.

```ts
const b = await sbx.backup();   // { id, backup_state: "pending" }
```
```python
b = sbx.backup()
```
```bash
curl -X POST "$API/v1/sandboxes/$SBX/backup" -H "Authorization: Bearer $KEY"
```

A second `backup` while one is in flight returns `409` — the check is atomic.
`GET /v1/sandboxes/:id` tracks progress via `backupState`
(`none | pending | in_progress | completed | error`), `backupS3Key`,
`backupSizeBytes`, and `lastBackupAt`.

Backups are **on by default**: `backupIntervalMin` is 60, and a reconciler
pass every 10 s queues sandboxes whose `lastBackupAt` is past their interval —
at most one backup per host per pass, so hourly is best-effort on dense hosts.
The interval is not settable through the API (create and `PATCH` ignore
`backup_interval_min`); for a tighter cadence call `backup` on your own timer.

## Restore from backup

Rebuilds a sandbox from its latest S3 backup when its host is gone.

```ts
const r = await sbx.restoreFromBackup();
// { id, state: "restoring", host_id, prev_host_id }
```
```python
r = sbx.restore_from_backup()
```
```bash
curl -X POST "$API/v1/sandboxes/$SBX/restore-from-backup" -H "Authorization: Bearer $KEY"
```

The scheduler picks a fresh host pinned to the old host's CPU family (`503` if
none has capacity), downloads the backup, and **cold-boots** it: `restoring` →
`running`. Files written before the backup survive; process state does not. A
never-backed-up sandbox returns `409` ("no backup on this sandbox") with its
`backup_state`.

Host loss recovers itself: a host missing heartbeats for 5 min is marked
`lost`, and after 10 more minutes of silence the reconciler restores its
running sandboxes from backup automatically — if the backup is fresher than
1.5× the sandbox's backup interval (`PT_BACKUP_STALE_MULTIPLIER`). A staler
backup, or none, marks the sandbox `failed-start` instead of silently losing
data.

## What survives what

| Operation | Where it lives | Comes back as | Survives |
|---|---|---|---|
| `stop`/`start` — cold-boot origin, clones, forks | host disk (memory + disk) | memory resume, ~1.2 s | disk **and** processes |
| `stop`/`start` — warm-pool origin | host disk (disk only) | cold boot, ~2–3 s | disk; processes restart |
| `snapshot` → `restore`/`clone`/`fork` | host disk | cold boot, ~4 s | disk at snapshot time |
| `archive` | S3 (local tarball without S3) | unarchive; memory resume when the stop snapshot is in the tarball | disk (+ memory for cold-boot origin) |
| `backup` → `restore-from-backup` | S3, hourly by default | cold boot on a fresh host | disk as of last backup |

`POST /v1/sandboxes/:id/migrate` (cross-host move) is operator-only: org API
keys get `403 forbidden — migration is an operator (admin) action`.

## See also

- **[Sandboxes](sandboxes.md)** — `auto_stop_minutes`, `auto_archive_days`, `auto_delete_days`
- **[Exec & files](exec-files.md)** — running commands and moving files in and out
- **[Networking](networking.md)** — exposed-port URLs survive pause/resume and trigger auto-resume
