---
title: Sandboxes
description: "The core unit: create, lifecycle states, naming, resize, autostop, delete."
---

A sandbox is one Cloud Hypervisor microVM. Each is hardware-isolated (KVM-backed), gets its own rootfs (`cp --reflink=auto` of the template — O(1)), and has its own IP on `pt-br0` (`10.42.0.0/16`).

## Create

```bash
POST /v1/sandboxes
```

```jsonc
{
  "template":          "pt-base",       // or any org-readable template id/name
  "name":              "ci-runner-1",   // optional label — see Naming below
  "type":              "persistent",    // or "ephemeral" — sets lifecycle defaults
  "cpu":               1,                // 1-16
  "ram_mb":            256,              // 128-32768
  "disk_gb":           2,                // 1-100
  "gpus":              0,                // 0-8; requires the org gpu_enabled flag
  "env":               { "OPENAI_API_KEY": "sk-…" },
  "language":          "python",         // run-code default; "python" | "bash" | "sh" | "node"
  "auto_stop_minutes": 30,               // 0 = never; see lifecycle table below
  "auto_archive_days": 7,
  "auto_delete_days":  30,
  "ssh_keys":          ["ssh-ed25519 AAA…"],
  "volume_ids":        ["vol_…"],        // mount persistent volumes (same host)
  "metadata":          { "user_id": 42 },// JSON object, max 16 KiB serialized

  // OPTIONAL inline expose — same shape and effect as
  // POST /v1/sandboxes/:id/expose, done in the create round-trip.
  // Max 8 ports per spawn.
  "expose":            [{ "port": 8000 }]
}
```

Spec defaults: if `cpu` / `ram_mb` / `disk_gb` are omitted, the warm-pool spec configured for the template applies first, then the template's own defaults, then `1 / 512 / 2` as a last resort. Requesting less than a template's minimum returns `400` with the minimum in the body.

`gpus > 0` requires the org's `gpu_enabled` flag (set by an operator) in addition to GPU host capacity — without it the create fails `403 {"code":"gpu_not_enabled"}`.

`metadata` is returned on read, but the serialized object is capped at 16 KiB — larger bodies fail `400 "metadata too large"`.

### Lifecycle type

`type` picks the auto-lifecycle defaults:

| `type` | `auto_stop_minutes` | `auto_archive_days` | `auto_delete_days` |
|---|---|---|---|
| `persistent` (default) | 0 (never) | 0 | 0 |
| `ephemeral` | 15 | 7 | 30 |

Explicit `auto_*` values in the body always win, including explicit `0`.

### Waiting for `running`

Without a wait, the create returns `201` with `state: "provisioning"` and you poll. To block instead:

```bash
POST /v1/sandboxes?wait_for_state=running&wait_timeout_ms=60000
```

The response is held open until the sandbox reaches the target state, hits a terminal failure state, or the timeout elapses. `wait_timeout_ms` defaults to 30000 and is capped at 60000. Body `{"wait": true}` is equivalent to `?wait_for_state=running`. `?wait_for_state` also works on `/stop` and `/start` (not `/pause`).

The default create path is a cold boot and typically takes ~1–3 s. A warm-restore fast path exists but is feature-flag gated off by default; when it fires, the response reports `via: "restore"`.

### Response

```jsonc
HTTP/1.1 201
{
  "id":      "sbx_01K…",
  "name":    null,
  "state":   "running",      // "provisioning" unless you waited
  "host_id": "host_01K…",
  "via":     "cold-boot",    // or "restore" (flag-gated warm path)
  // Present iff the request body included `expose: […]` AND state reached
  // `running` within the wait window. Omitted otherwise — fall back to
  // POST /v1/sandboxes/:id/expose once the sandbox is running.
  "exposed": [
    { "port": 8000, "url": "https://8000-01k….sbx.platinum.dev/?t=…", "token": "…", "public": false }
  ]
}
```

### Alternate create-body aliases

Also accepted: `templateID` (template id or name), `envVars` (same as `env`), and camelCase `ramMb` / `diskGb`.

Not accepted: `timeoutMs`, `timeout`, `autoPause`. Validation strips unknown fields silently — a create that relies on `timeoutMs` for auto-shutdown gets a sandbox that never auto-stops and keeps billing. Use `auto_stop_minutes` or `type: "ephemeral"` instead.

### Create errors

| Status | When | Body |
|---|---|---|
| 400 | `cpu`/`ram_mb`/`disk_gb` below the template minimum | `{"error":"ram_mb=256 is below the template minimum (8192)","requested":…,"minimum":…}` |
| 404 | template not found (includes another org's private template) | `{"error":"template not found"}` |
| 409 | template not `ready` yet | `{"error":"template not ready","state":"building"}` |
| 409 | `name` already used by an active sandbox in the org | `{"code":"name_taken"}` |
| 429 | org sandbox cap reached (counts live states only — stopped/archived don't count) | `{"error":"org sandbox cap reached (N/cap) …","count":…,"cap":…}` |
| 429 | too many creates in flight for the org | `{"error":"too many starts in flight (N/cap) …"}` |
| 429 | per-IP spawn rate limit (admin tokens exempt) | `{"error":"spawn rate limit exceeded","limit_per_s":…,"burst":…}` |
| 503 | no host with free capacity for the shape | `{"error":"no capacity","region":…,"pinned_host":…}` |

The 503 is logged to `audit_events` as `sandbox.create.no_capacity` with the requested shape (`1c/4096m/2g`).

## Naming

`name` is an optional per-sandbox label: max 63 chars, `/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/`, unique per org among non-deleted sandboxes. Set it at create time or rename later:

```bash
PATCH /v1/sandboxes/:id
Content-Type: application/json

{ "name": "ci-runner-2" }    # null or "" clears the label
```

Collisions (on create or rename) return `409 {"code":"name_taken"}`.

## Read

```bash
GET /v1/sandboxes/:id
```

```jsonc
{
  "id":            "sbx_01K…",
  "name":          "ci-runner-1",
  "orgId":         "org_01K…",
  "templateId":    "tpl_01K…",
  "state":         "running",
  "hostId":        "host_01K…",
  "internalIp":    "10.42.1.42",
  "cpu":           1,
  "ramMb":         256,
  "diskGb":        2,
  "createdAt":     "2026-…",
  "lastActivityAt":"2026-…",
  "exposedPorts":  [8000],
  "backupState":   "completed",
  "lastBackupAt":  "2026-…",
  "metadata":      {…}
}
```

States the sandbox can be in:

| State | Meaning |
|---|---|
| `provisioning` | cold spawn in progress |
| `starting` · `resuming` · `unarchiving` | transient — coming up |
| `running` | reachable, exec works |
| `stopping` · `stopped` | frozen to disk (cold-boot origin: memory + disk; warm-fork origin: disk only — see [persistence](persistence.md)) |
| `archiving` · `archived` | tar+zstd in S3, local copy freed |
| `restoring` | re-spawn from S3 backup in progress (set by `/restore-from-backup`; the reconciler retries stuck rows) |
| `migrating` | mid cross-host move |
| `failed-start` | CH crashed or vsock never came up; the VM is reaped, disk kept. `start` is retryable for previously-running sandboxes |
| `deleted` | tombstoned — `GET /:id` returns 404 and the row never appears in any list, admin included |

## List

```bash
GET /v1/sandboxes?state=running&limit=100
```

Org-scoped — you see your own org's sandboxes. Bare `ADMIN_TOKEN` callers (no session) can cross orgs with `?org_id=<id>` (one org) or `?org_id=*` (all orgs). Deleted sandboxes are filtered out unconditionally.

Query params:

- `?state=` — filter by lifecycle state
- `?limit=` — default 50, max 200
- `?offset=` — default 0
- `?paginated=true` — wrapped response `{ rows, total, offset, limit, has_more }`; the default is a bare array

## Delete

```bash
DELETE /v1/sandboxes/:id
```

Asynchronous. Returns immediately; host-agent reaps the CH process + rootfs + TAP within a few hundred ms. The DB row is soft-deleted (`deleted_at = NOW()`) — audit history preserved.

## Auto-stop, auto-archive, auto-delete

The lifecycle reconciler runs every 10 s and applies the three TTLs:

| Field | Trigger | Action |
|---|---|---|
| `auto_stop_minutes` | `lastActivityAt < now - N min` AND `state = running` | freeze to disk (same semantics as `stop`) |
| `auto_archive_days` | sandbox `stopped` for ≥ N days | tar+zstd → S3, free local disk |
| `auto_delete_days` | sandbox `archived` AND stopped ≥ N days ago | drop S3 object, soft-delete row |

The delete clock runs from `stopped_at` (fallback `created_at`), not from when the archive completed — the archive and delete timers run concurrently from the stop time. With `auto_archive_days: 7, auto_delete_days: 30`, deletion happens 30 days after the stop, i.e. 23 days after the archive.

Activity = any request that reaches the guest: exec, run-code, every file operation **including stat and directory listing**, `GET /:id/metrics`, and HTTP through an exposed port (see [exec & files](exec-files.md)). A dashboard polling metrics or stat keeps a sandbox alive indefinitely. Plain `GET /v1/sandboxes/:id` does not bump the timer.

To disable a tier, omit the field (with `type: "persistent"`, the default) or set it to `0`.

## Stop / start (pause / resume)

```bash
POST /v1/sandboxes/:id/stop      # or /pause
POST /v1/sandboxes/:id/start     # or /resume  (auto-unarchives from S3 if needed)
```

For cold-boot-origin sandboxes, `stop` writes a CH memory snapshot and `start` resumes it with processes intact. Warm-fork-origin sandboxes stop disk-only (synced rootfs kept, memory skipped — CH v52 can't re-snapshot UFFD-restored VMs) and `start` cold-boots the kept disk.

The aliases are close but not identical:

- `/stop` and `/start` honor `?wait_for_state=`; `/pause` and `/resume` return immediately (`{"state":"stopping"}` / `{"state":"starting"}`).
- `/start` accepts a retryable `failed-start` sandbox (one that has previously run — its disk is kept); `/resume` rejects it with 409. Point retry logic at `/start`.

`start` against an `archived` sandbox **auto-unarchives** — fetches the `.tar.zst` from S3, extracts it, restores CH from the snapshot, brings the VM up. Duration depends on archive size and S3 latency.

> **Cross-host snapshot resume between different CPU families** (e.g. Xeon Haswell → AMD Zen4) may land at `failed-start` because CH's memory snapshot is bound to the host CPU feature set. See [LIMITATIONS](LIMITATIONS.md). Same-family moves work cleanly.

## Resize

```bash
POST /v1/sandboxes/:id/resize
Content-Type: application/json

{ "cpu": 4, "ram_mb": 8192, "disk_gb": 8 }   # at least one field required
```

Stopped sandboxes only — a running one gets `409 {"code":"sandbox_not_stopped"}`. Resize discards the stop snapshot and cold-boots the sandbox at the new size: the **disk survives, in-memory state does not**. `disk_gb` can only grow (offline `resize2fs` can't shrink). Ranges match create: cpu 1–16, ram_mb 128–32768, disk_gb 1–100.

## Migrate

> **Operator (admin) only.** Org API keys get `403 forbidden — migration is an operator (admin) action`. Tenants get host moves via admin-driven drain; there is no self-serve migrate.

```bash
POST /v1/sandboxes/:id/migrate
Content-Type: application/json

{ "target_host_id": "host_01K…", "keep_stopped": false }
```

Cross-host move. The source host-agent rsyncs `/var/platinum/data/vms/<id>/` to the target, the DB pointer flips, the target resumes. If the sandbox was running, `keep_stopped: false` (default) starts it on the target; `true` leaves it stopped.

Gates on the target: the host row must exist, its heartbeat must be fresher than 30 s, and its CPU family/microarchitecture must be snapshot-compatible with the source. Sandboxes with attached volumes are refused — volumes are host-local; detach first (`POST /v1/volumes/:id/detach`), then migrate.

## Snapshot / clone / fork

See [persistence.md](persistence.md) — disk point-in-time `snapshot` with true `restore` rollback, plus `clone` to boot new sandboxes from any snapshot.

## Restore from backup

```bash
POST /v1/sandboxes/:id/restore-from-backup
```

Used when a host disappears or CH dies under it. Re-spawns the sandbox on a fresh host using the latest filesystem-only S3 backup (taken by the continuous backup cron — see [persistence.md](persistence.md)). Returns `{ id, state: "restoring", host_id, prev_host_id }`; the sandbox passes through `restoring` on its way back to `running`.

Files written before the backup survive. In-memory state (process tree, sockets) does **not** — restore is a cold-boot from the backup rootfs.

## See also

- **[Exec & files](exec-files.md)** — work with a running sandbox
- **[Networking](networking.md)** — expose ports, egress policies
- **[Persistence](persistence.md)** — fork, snapshot, archive, backup
- **[Templates](templates.md)** — build custom rootfs
