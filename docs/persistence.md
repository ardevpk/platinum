# Persistence — pause, fork, snapshot, archive, backup

Six knobs for "this sandbox should outlive this request":

| Knob | Where it lives | Restore time | Cost |
|---|---|---|---|
| **`pause` / `resume`** | host disk (memory + disk snapshot) | ~100 ms | host RAM-disk |
| **`snapshot` + `clone`** | host disk | ~25 ms snapshot + 50 ms clone | per clone, until destroyed |
| **`fork`** (one call) | host disk | ~66 ms total | per fork, until destroyed |
| **`archive` → S3** | S3-compatible object storage | ~600 ms (S3 fetch) | per object stored |
| **Continuous backup** | S3, taken every N min while running | ~2 s (cold-boot from rootfs) | per object stored |
| **`migrate`** | another host | ~300 ms – 2 s | wall-time of rsync |

## Pause / resume

```bash
POST /v1/sandboxes/:id/pause
POST /v1/sandboxes/:id/resume
```

`pause` writes the CH memory image to `state.json`, suspends vCPUs, keeps the rootfs in place. `resume` reads `state.json` back and re-attaches vCPUs.

After pause: state goes `running` → `stopping` → `stopped`. After resume: `stopped` → `resuming` → `running`.

Roundtrip ~200 ms total. Disk image is still on the host — no rebuild on resume.

## Fork — snapshot + clone in one call ★

The one we ship that Cube has as "coming soon" and Daytona splits into two operations.

```bash
POST /v1/sandboxes/:id/fork
Content-Type: application/json

{}            # optional metadata override
```

```jsonc
{
  "id":        "sbx_01K…",
  "state":     "running",
  "parent_id": "sbx_<original>",
  "via":       "fork"
}
```

What happens under the hood, in **66 ms median**:

1. Pause original (CH snapshot of memory) — ~25 ms
2. `cp --reflink=auto` of the rootfs — O(1)
3. Allocate fresh TAP + IP on `dnah-br0`
4. Spawn a new CH on the cloned image, restoring from the parent's memory snapshot
5. Resume original

Both parent and fork keep running. The fork has a fresh sandbox id and IP. KSM dedups identical pages across them, so the marginal memory cost of forking is much lower than `ram_mb`.

Use it for: agent-rollback ("let me try this branch"), parallel exploration ("try 8 hyperparameters from this state"), state-checkpointing without losing the parent.

## Snapshot + clone (the two-step variant)

If you want a long-lived snapshot (a save-point you can clone from minutes later):

```bash
POST /v1/sandboxes/:id/snapshot     # → { snapshot_id }
POST /v1/sandboxes/:id/clone         # → new sandbox from this sandbox's latest snapshot
POST /v1/sandboxes/:id/restore       # → restore THIS sandbox back to its latest snapshot
```

`snapshot` is non-destructive — original keeps running. `clone` is the same restore-path as `fork` minus the parent-pause step.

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
3. Untars to `/var/dnah/data/vms/<id>/`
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

If you need the live memory state to survive, use `pause` / `snapshot` instead — those keep the CH state.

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
