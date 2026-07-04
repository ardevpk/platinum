---
title: Persistence
description: Stop/start, snapshot, fork, archive, backup — what survives what.
---

Five knobs for "this sandbox should outlive this request":

| Knob | Where it lives | Restore time | What survives |
|---|---|---|---|
| **`stop` / `start`** (cold-boot sandboxes) | host disk (memory + disk snapshot) | ~1.2 s | disk **and** process state |
| **`stop` / `start`** (warm-pool sandboxes) | host disk (disk only) | ~2–3 s (cold boot) | disk; processes restart |
| **`snapshot` + `restore`/`clone`** | host disk (disk, point-in-time) | ~0.2 s snapshot · ~4 s restore | disk at snapshot time |
| **`archive` → S3** | S3-compatible object storage | a few seconds for tens-of-MB archives; scales with size and S3 bandwidth | disk (+ memory for cold-boot origin) |
| **Automatic backup** | S3, every 60 min while running (default) | cold-boot from backed-up rootfs | disk as of last backup |

There is also `POST /v1/sandboxes/:id/migrate` (cross-host move), but it is an
operator action: org API keys get `403 forbidden — migration is an operator
(admin) action`. See **[Sandboxes → Migrate](sandboxes.md#migrate)**.

> **Why two stop behaviours?** Sandboxes spawned from a warm snapshot
> (the default fast path, `via: "restore"` in the create response) run on
> UFFD-lazily-loaded memory, and Cloud Hypervisor v52 cannot re-snapshot such
> a VM reliably (the image aliases live pages). Their stop is therefore
> **disk-only**: the rootfs is synced and kept, the memory image is skipped,
> and `start` cold-boots the kept disk. Data always survives; daemons restart.
> Cold-boot sandboxes keep the full memory resume.
>
> "Warm" here means warm-**pool**-restored creates only. A sandbox created by
> `POST /:id/fork` or `POST /:id/clone` is **not** warm-pool origin: it keeps
> its running processes across stop/start (full memory resume). Check the
> `via` field on the create response if you need to know which path you got.

## Stop / start

```bash
POST /v1/sandboxes/:id/stop
POST /v1/sandboxes/:id/start
```

After stop: state goes `running` → `stopping` → `stopped`. After start: `stopped` → `starting`/`resuming` → `running`.

Both endpoints support a server-side long-poll instead of client polling:

```bash
POST /v1/sandboxes/:id/stop?wait_for_state=stopped
POST /v1/sandboxes/:id/start?wait_for_state=running
```

For cold-boot-origin sandboxes the stop writes a CH memory image and `start`
resumes it (~1.2 s, processes intact). For warm-pool-origin sandboxes the
stop keeps only the (synced) disk and `start` cold-boots it (~2–3 s).
A `start` that fails transiently leaves the row at `failed-start` with the
disk intact — `start` may be retried on a previously-run sandbox.

Transitions are claimed atomically: a concurrent `stop`, `start`, or `resume`
on a sandbox already mid-transition returns `409` with `code: "in_progress"`.

## Snapshot / restore / clone — disk point-in-time ★

`snapshot` captures the sandbox's **disk at this instant** (guest `sync` →
sub-second pause → `cp --reflink` of the rootfs → resume; ~0.2 s, the
sandbox barely notices). `restore` rolls THIS sandbox's disk back to a
snapshot; `clone` boots a NEW sandbox from a snapshot's disk.

```bash
POST   /v1/sandboxes/:id/snapshot            # → { id: "snap_…", sandbox_id, size_bytes, took_ms, signed }
GET    /v1/sandboxes/:id/snapshots           # list this sandbox's snapshots (newest first)
POST   /v1/sandboxes/:id/restore             # body {"snapshot_id": "snap_…"} (default: latest)
POST   /v1/sandboxes/:id/clone               # → new sandbox from the snapshot's disk
DELETE /v1/sandboxes/:id/snapshots/:snapId   # free the snapshot's row + on-disk blob
```

If the host takes longer than 180 s (large rootfs), `snapshot` returns
`202 { id, sandbox_id, state: "in_progress", detail }` — poll
`GET /v1/sandboxes/:id/snapshots` until the row appears.

Two limits to plan around:

- **Rate limit.** Non-admin keys get a burst of 5 snapshots per sandbox, then
  1/s; beyond that the endpoint returns `429`.
- **Disk.** Snapshots are full reflinked rootfs copies and accumulate on the
  host disk until you `DELETE` them. Clean up snapshots you no longer need.

Semantics, verified end-to-end:

- a file deleted after the snapshot **comes back** on restore;
- a file created after the snapshot **is gone** after restore;
- the restored/cloned guest is fully healthy (writes + `sync` work);
- `clone` gives a fresh sandbox id/IP; the parent keeps running untouched.

Restore and clone **cold-boot** the snapshot's disk (~4 s to running).
Process state (running daemons, open sockets) is *not* part of a snapshot —
CH v52 cannot reliably re-snapshot the memory of warm-pool VMs, and a
live-snapshotted VM's block device wedges afterwards, so memory imaging is
deliberately excluded here and reserved for paths where the source VM stops
(cold-VM stop, template warm-capture).

Use it for: agent-rollback ("let me try this branch"), parallel exploration
("try N variants from this state"), state-checkpointing without losing the
parent.

`POST /v1/sandboxes/:id/fork` is the one-call composite: snapshot + clone
(~3.5 s to a running fork with the parent's disk; parent keeps running).
It returns `201 { id, forked_from, snapshot_id, state: "resuming",
snapshot_size_bytes, snapshot_took_ms }` — poll the new id (or long-poll)
until `running`.

**Placement:** clones and forks always land on the **same host** as the
parent, and each one reserves the parent's full cpu/ram/disk fail-closed.
Once the host fills, `clone`/`fork` return `503` with `code: "capacity"` —
so fan-out ("try 8 variants") caps out at the parent host's headroom. A
`fork` that 503s has already taken its snapshot and includes `snapshot_id`
in the error body: call `clone` with that id later, after freeing capacity.

## Archive — cold storage in S3

When a sandbox stops being interesting but you might want it back:

```bash
POST /v1/sandboxes/:id/stop       # archive requires state=stopped
POST /v1/sandboxes/:id/archive
```

```jsonc
{ "id": "sbx_…", "state": "archiving" }
```

Archiving a running sandbox returns `409 { "error": "sandbox must be stopped to archive" }`.

Async. State goes `stopped` → `archiving` → `archived`. Once `archived`:

- The rootfs + state.json is tar+zstd'd and uploaded to `s3://<bucket>/<prefix>/archives/<sbx>.tar.zst`
- The DB row records `archiveS3Key`, `archivedSizeBytes`, `etag`
- The local tarball is deleted **after a successful S3 upload**. If the host
  has no S3 configured, the local tarball is the only copy and is kept. After
  an unarchive, the host also keeps the tarball as a hot cache for the next
  resume.

```bash
GET /v1/sandboxes/:id
```
```jsonc
{
  "state":             "archived",
  "archiveS3Key":      "prod/archives/sbx_01K….tar.zst",
  "archivedSizeBytes": 72288033
}
```

### Resume from archive

`POST /v1/sandboxes/:id/resume` against an archived sandbox **auto-unarchives**:

1. Scheduler picks a host with room (NOT necessarily the original host).
   Re-homing is pinned to the source host's CPU family, so the resumed VM
   never lands on an incompatible microarchitecture.
2. That host's host-agent fetches `<archiveS3Key>` from S3
3. Untars to `/var/platinum/data/vms/<id>/`
4. Boots a fresh CH from the rootfs + state.json
5. Sandbox transitions `archived` → `unarchiving` → `running`

Wall-time is a few seconds for tens-of-MB archives (measured: a 72 MB archive
took ~2.3 s to archive and ~2.9 s to resume to `running` against local S3).
Larger archives or WAN S3 add proportionally.

## Automatic backup — running-VM safety net

Backs up a **running** sandbox's filesystem (rootfs only) to S3 without
disrupting it. Requires S3 (`PT_S3_*`) configured on the host — without it,
backups fail.

```bash
POST /v1/sandboxes/:id/backup
```

```jsonc
{ "id": "sbx_…", "backup_state": "pending" }
```

A second `backup` while one is running returns `409` ("backup already in
flight").

How it works:

1. `ch-remote pause` — freeze the VM (~4 ms)
2. `cp --reflink=auto rootfs.ext4 rootfs.ext4.tmp` — instant snapshot, ~ms
3. `ch-remote resume` — VM continues running (sandbox state stays `running` the whole time)
4. Async: `tar | zstd` the cloned rootfs and upload to `s3://<bucket>/<prefix>/backups/<sbx>.tar.zst`

The sandbox row tracks (via `GET /v1/sandboxes/:id`):

```jsonc
{
  "backupState":     "completed",           // none | pending | in_progress | completed | error
  "backupS3Key":     "prod/backups/sbx_….tar.zst",
  "backupSizeBytes": 11853055,
  "lastBackupAt":    "2026-…"
}
```

### Restore from backup (host-loss recovery)

If the host that owns the sandbox dies (CH killed, hardware fault, network partition):

```bash
POST /v1/sandboxes/:id/restore-from-backup
```

The scheduler picks a fresh host, downloads the latest backup from S3, untars,
**cold-boots** the sandbox. Files written before the backup survive; in-memory
state (process trees, open sockets) does NOT. If the sandbox has never been
backed up (`backupS3Key` is null), this returns `409` ("no backup on this
sandbox").

If you need live memory state to survive, `stop`/`start` keeps it for cold-boot-origin sandboxes (see the two stop behaviours above). Snapshots are deliberately disk-only.

### Auto-backup cron

Backups are **on by default**: every running sandbox is backed up hourly
(`backupIntervalMin` defaults to 60) whenever its host has S3 configured. A
60-second reconciler cron scans running sandboxes whose `lastBackupAt` is
older than their interval and queues a backup.

The interval is currently **not settable through the API** — `POST
/v1/sandboxes` and `PATCH /v1/sandboxes/:id` silently ignore a
`backup_interval_min` field. For a tighter cadence, call
`POST /v1/sandboxes/:id/backup` on your own timer.

## Recipes

**"Save my agent's state every 5 min"** — the platform already backs up every
running sandbox hourly (see above). For a 5-minute cadence, drive it yourself:

```bash
while true; do
  curl -X POST "$API/v1/sandboxes/$SBX/backup" -H "Authorization: Bearer $KEY"
  sleep 300   # a 409 here means the previous backup is still uploading — fine
done
```

**"Try this branch, throw it away if it fails"** —
```ts
const r = await sbx.fork();                   // { id, parent_id, state: "resuming" }
const fork = new Sandbox(client, r.id);
await fork.waitRunning();
try {
  await fork.exec(["risky", "thing"]);
  await fork.exec(["promote-to-prod"]);
} catch {
  await fork.delete();   // original sbx is untouched
}
```

**"Park this sandbox for a week, bring it back when the user comes back"** —
set `auto_stop_minutes: 10` and `auto_archive_days: 1` (archives one day after
stop; `0` *disables* auto-archive — there is no archive-immediately-on-stop
setting). When the user visits an exposed-port URL, auto-resume on inbound
HTTP wakes the sandbox and unarchives from S3.

## See also

- **[Sandboxes](sandboxes.md)** — `auto_stop_minutes`, `auto_archive_days`, `auto_delete_days`
- **[Exec & files](exec-files.md)** — running commands and moving files in and out
- **[Networking](networking.md)** — exposed-port URLs survive pause/resume and trigger auto-resume
- **[LIMITATIONS](LIMITATIONS.md)** — fork & snapshot: what's preserved
