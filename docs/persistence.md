# Persistence — stop/start, snapshot, fork, archive, backup

Six knobs for "this sandbox should outlive this request":

| Knob | Where it lives | Restore time | What survives |
|---|---|---|---|
| **`stop` / `start`** (cold-boot sandboxes) | host disk (memory + disk snapshot) | ~1.2 s | disk **and** process state |
| **`stop` / `start`** (warm-fork sandboxes) | host disk (disk only) | ~2–3 s (cold boot) | disk; processes restart |
| **`snapshot` + `restore`/`clone`** | host disk (disk, point-in-time) | ~0.2 s snapshot · ~4 s restore | disk at snapshot time |
| **`archive` → S3** | S3-compatible object storage | ~1–2 min round-trip | disk (+ memory for cold-boot origin) |
| **Continuous backup** | S3, taken every N min while running | ~2 s (cold-boot from rootfs) | disk as of last backup |
| **`migrate`** | another host | ~300 ms – 2 s | disk + state |

> **Why two stop behaviours?** Sandboxes spawned from a warm snapshot
> (the default fast path, `via: "restore"`) run on UFFD-lazily-loaded
> memory, and Cloud Hypervisor v52 cannot re-snapshot such a VM reliably
> (the image aliases live pages). Their stop is therefore **disk-only**:
> the rootfs is synced and kept, the memory image is skipped, and `start`
> cold-boots the kept disk. Data always survives; daemons restart. Cold-boot
> sandboxes keep the full memory resume. The durable fix is CH-side.

## Stop / start

```bash
POST /v1/sandboxes/:id/stop
POST /v1/sandboxes/:id/start
```

After stop: state goes `running` → `stopping` → `stopped`. After start: `stopped` → `starting`/`resuming` → `running`.

For cold-boot-origin sandboxes the stop writes a CH memory image and `start`
resumes it (~1.2 s, processes intact). For warm-fork-origin sandboxes the
stop keeps only the (synced) disk and `start` cold-boots it (~2–3 s).
A `start` that fails transiently leaves the row at `failed-start` with the
disk intact — `start` may be retried on a previously-run sandbox.

## Snapshot / restore / clone — disk point-in-time ★

`snapshot` captures the sandbox's **disk at this instant** (guest `sync` →
sub-second pause → `cp --reflink` of the rootfs → resume; ~0.2 s, the
sandbox barely notices). `restore` rolls THIS sandbox's disk back to a
snapshot; `clone` boots a NEW sandbox from a snapshot's disk.

```bash
POST /v1/sandboxes/:id/snapshot     # → { id: "snap_…", took_ms }
POST /v1/sandboxes/:id/restore      # body {"snapshot_id": "snap_…"} (default: latest)
POST /v1/sandboxes/:id/clone        # → new sandbox from the snapshot's disk
```

Semantics, verified end-to-end:

- a file deleted after the snapshot **comes back** on restore;
- a file created after the snapshot **is gone** after restore;
- the restored/cloned guest is fully healthy (writes + `sync` work);
- `clone` gives a fresh sandbox id/IP; the parent keeps running untouched.

Restore and clone **cold-boot** the snapshot's disk (~4 s to running).
Process state (running daemons, open sockets) is *not* part of a snapshot —
CH v52 cannot reliably re-snapshot the memory of warm-fork VMs, and a
live-snapshotted VM's block device wedges afterwards, so memory imaging is
deliberately excluded here and reserved for paths where the source VM stops
(cold-VM stop, template warm-capture).

Use it for: agent-rollback ("let me try this branch"), parallel exploration
("try 8 variants from this state"), state-checkpointing without losing the
parent.

`POST /v1/sandboxes/:id/fork` is the one-call composite: snapshot + clone
(~3.5 s to a running fork with the parent's disk; parent keeps running).

## Archive — cold storage in S3

When a sandbox stops being interesting but you might want it back:

```bash
POST /v1/sandboxes/:id/archive
```

```jsonc
{ "id": "sbx_…", "state": "archiving" }
```

Async. State goes `stopped` → `archiving` → `archived`. Once `archived`:

- The rootfs + state.json is tar+zstd'd and uploaded to `s3://<bucket>/<prefix>/archives/<sbx>.tar.zst`
- The DB row records `archive_s3_key`, `archived_size_bytes`, `etag`
- The local copy on the host is **deleted** — the host disk only carries live sandboxes

```bash
GET /v1/sandboxes/:id
```
```jsonc
{
  "state":              "archived",
  "archive_s3_key":     "prod/archives/sbx_01K….tar.zst",
  "archived_size_bytes": 58_255_350
}
```

### Resume from archive

`POST /v1/sandboxes/:id/resume` against an archived sandbox **auto-unarchives**:

1. Scheduler picks a host with room (NOT necessarily the original host)
2. That host's host-agent fetches `<archive_s3_key>` from S3
3. Untars to `/var/platinum/data/vms/<id>/`
4. Boots a fresh CH from the rootfs + state.json
5. Sandbox transitions `archived` → `unarchiving` → `running`

Wall-time: ~600 ms for a small (50 MiB compressed) archive on NVMe. Larger archives or busy S3 add proportionally.

> Cross-CPU-family resume from archive may land at `failed-start` — see [LIMITATIONS](LIMITATIONS.md). Fix is in flight.

## Continuous backup — running-VM safety net

Daytona's `BackupManager` parity. Snapshots a **running** sandbox's filesystem (rootfs only) to S3 without disrupting it.

```bash
POST /v1/sandboxes/:id/backup
```

```jsonc
{ "id": "sbx_…", "backup_state": "pending" }
```

How it works:

1. `ch-remote pause` — freeze the VM (~4 ms)
2. `cp --reflink=auto rootfs.ext4 rootfs.ext4.tmp` — instant snapshot, ~ms
3. `ch-remote resume` — VM continues running (sandbox state stays `running` the whole time)
4. Async: `tar | zstd` the cloned rootfs and upload to `s3://<bucket>/<prefix>/backups/<sbx>.tar.zst`

The DB row tracks:

```jsonc
{
  "backup_state":    "completed",           // pending | uploading | completed | error
  "backup_s3_key":   "prod/backups/sbx_….tar.zst",
  "backup_size_bytes": 23_184_802,
  "last_backup_at":  "2026-…"
}
```

### Restore from backup (host-loss recovery)

If the host that owns the sandbox dies (CH killed, hardware fault, network partition):

```bash
POST /v1/sandboxes/:id/restore-from-backup
```

The scheduler picks a fresh host, downloads the latest backup from S3, untars, **cold-boots** the sandbox. Files written before the backup survive; in-memory state (process trees, open sockets) does NOT.

If you need live memory state to survive, `stop`/`start` keeps it for cold-boot-origin sandboxes (see the two stop behaviours above). Snapshots are deliberately disk-only.

### Auto-backup cron

A 60-second cron scans running sandboxes whose `last_backup_at` is older than their `backup_interval_min`. Default off (omit field). Per-sandbox opt-in:

```bash
POST /v1/sandboxes -d '{"template":"…", "backup_interval_min": 60}'
```

## Migrate

Cross-host move while the sandbox is paused. See **[Sandboxes → Migrate](sandboxes.md#migrate)**. For live (no-downtime) migration, you'd combine `snapshot` on src + `clone` on dst + cut-over — not exposed as a one-call API yet.

## Recipes

**"Save my agent's state every 5 min"** — set `backup_interval_min: 5` at create time. No code needed; the cron handles it.

**"Try this branch, throw it away if it fails"** —
```ts
const fork = await sbx.fork();
try {
  await fork.exec(["risky", "thing"]);
  await fork.exec(["promote-to-prod"]);
} catch {
  await fork.delete();   // original sbx is untouched
}
```

**"Park this sandbox for a week, bring it back when the user comes back"** — set `auto_stop_minutes: 10` and `auto_archive_days: 0` (immediately on stop). When the user visits an exposed-port URL, auto-resume on inbound HTTP wakes the sandbox and unarchives from S3.

## See also

- **[Sandboxes](sandboxes.md)** — `auto_stop_minutes`, `auto_archive_days`, `auto_delete_days`
- **[Networking](networking.md)** — exposed-port URLs survive pause/resume and trigger auto-resume
- **[LIMITATIONS](LIMITATIONS.md)** — heterogeneous-CPU snapshot constraints
