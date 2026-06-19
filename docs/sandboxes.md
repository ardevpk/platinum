# Sandboxes — lifecycle

A sandbox is one Cloud Hypervisor microVM. Each is hardware-isolated (KVM-backed), gets its own rootfs (`cp --reflink=auto` of the template — O(1)), and has its own IP on `pt-br0` (`10.42.0.0/16`).

## Create

```bash
POST /v1/sandboxes
```

```jsonc
{
  "template":          "pt-base",       // or any org-readable template id/name
  "cpu":               1,                // 1-16, default 1
  "ram_mb":            256,              // 64-16384, default per template (commonly 512)
  "disk_gb":           2,                // 1-100, default 2
  "gpus":              0,                // 0+, requires GPU-enabled host
  "env":               { "OPENAI_API_KEY": "sk-…" },
  "language":          "python",         // default for run-code; "python" | "bash" | "node"
  "auto_stop_minutes": 30,               // freeze idle sandbox after N min (default: never)
  "auto_archive_days": 7,                // tar+zstd → S3 after N days stopped
  "auto_delete_days":  30,               // delete after N days archived
  "ssh_keys":          ["ssh-ed25519 AAA…"],
  "volume_ids":        ["vol_…"],        // mount persistent volumes (same host)
  "metadata":          { "user_id": 42 },// arbitrary, returned on read

  // OPTIONAL inline expose — saves one RTT vs the dedicated /expose
  // endpoint. Each entry is the same shape POST /v1/sandboxes/:id/expose
  // would have returned. Max 8 ports per spawn.
  "expose":            [{ "port": 8000 }]
}
```

### `?wait_for_state=running`

Add `?wait_for_state=running&wait_timeout_ms=60000` to the spawn URL and the response is held open until the sandbox is reachable. One server-side wait instead of a cross-Atlantic poll loop — the warm-claim fast path then completes in **one round-trip total**. Combined with `expose`, that's `POST /v1/sandboxes` → `{id, state:'running', host_id, exposed: [{url, …}]}` in a single ~300 ms call.

### Response

```jsonc
{
  "id":      "sbx_01K…",
  "state":   "running",
  "host_id": "host_01K…",
  "warm":    true,
  // Present iff the request body included `expose: […]` AND state reached
  // `running` within the wait window. Omitted on cold-boot timeouts so the
  // caller can fall back to POST /v1/sandboxes/:id/expose once they see
  // the sandbox running.
  "exposed": [
    { "port": 8000, "url": "https://8000-01k….sbx.platinum.dev/?t=…", "token": "…", "public": false }
  ]
}
```

### E2B-compatible body

We also accept E2B's create shape — no client change:

```jsonc
{ "templateID": "python-3.13", "metadata": {…}, "envVars": {…}, "timeoutMs": 1800000 }
```

## Read

```bash
GET /v1/sandboxes/:id
```

```jsonc
{
  "id":            "sbx_01K…",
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
| `migrating` | mid cross-host move |
| `failed-start` | CH crashed or vsock never came up; the VM is reaped, disk kept. `start` is retryable for previously-running sandboxes |
| `deleted` | tombstoned, returned in admin list but invisible to org callers |

## List

```bash
GET /v1/sandboxes?state=running&limit=100
```

Org-scoped — you only see your own org's sandboxes. Admin tokens can pass `?org_id=` on **`/v1/billing/usage` only** (every other endpoint refuses cross-org reads).

Filters: `?state=`, `?limit=` (max 200).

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
| `auto_delete_days` | sandbox `archived` for ≥ N days | drop S3 object, soft-delete row |

Activity = any exec, file op, run-code, or HTTP through an exposed port. Webhook ping or stat-only does **not** count.

To disable a tier, omit the field or set it to `0`.

## Pause / resume

```bash
POST /v1/sandboxes/:id/pause     # or /stop  (aliases)
POST /v1/sandboxes/:id/resume    # or /start (aliases — auto-unarchives from S3 if needed)
```

For cold-boot-origin sandboxes, `stop` writes a CH memory snapshot and `start` resumes it in ~1.2 s with processes intact. Warm-fork-origin sandboxes stop disk-only (synced rootfs kept, memory skipped — CH v52 can't re-snapshot UFFD-restored VMs) and `start` cold-boots the kept disk in ~2–3 s.

`resume` against an `archived` sandbox **auto-unarchives** — fetches the `.tar.zst` from S3, extracts to a freshly-picked host, restores CH from snapshot, brings the VM up. Adds ~300 ms–2 s depending on archive size and S3 latency.

> **Cross-host snapshot resume between different CPU families** (e.g. Xeon Haswell → AMD Zen4) may land at `failed-start` because CH's memory snapshot is bound to the host CPU feature set. See [LIMITATIONS](LIMITATIONS.md). Same-family migrations work cleanly.

## Migrate

```bash
POST /v1/sandboxes/:id/migrate
Content-Type: application/json

{ "target_host_id": "host_01K…", "keep_stopped": false }
```

Cross-host move. The source host-agent rsyncs `/var/platinum/data/vms/<id>/` to the target, the DB pointer flips, the target resumes. If the sandbox was running, `keep_stopped: false` (default) starts it on the target. If `true`, it stays stopped.

The target must be in `state: ready` and have free capacity matching the sandbox's spec.

## Snapshot / clone / fork

See [persistence.md](persistence.md) — disk point-in-time `snapshot` (~0.2 s) with true `restore` rollback, plus `clone` to boot new sandboxes from any snapshot.

## Restore from backup

```bash
POST /v1/sandboxes/:id/restore-from-backup
```

Used when a host disappears or CH dies under it. Re-spawns the sandbox on a fresh host using the latest filesystem-only S3 backup (taken by the continuous backup cron — see [persistence.md](persistence.md)).

Marker files written before the backup survive. In-memory state (process tree, sockets) does **not** — restore is a cold-boot from the backup rootfs.

## Capacity errors

If no host has free capacity for the requested shape:

```jsonc
HTTP/1.1 503
{ "error": "no capacity" }
```

The rejection is logged to `audit_events` as `sandbox.create.no_capacity` with the requested shape (`1c/4096m/2g`). The admin **[capacity dashboard](https://platinum.dev/_admin/)** counts these in real time — if you're seeing buy-now banners, that's why.

## See also

- **[Exec & files](exec-files.md)** — work with a running sandbox
- **[Networking](networking.md)** — expose ports, egress policies
- **[Persistence](persistence.md)** — fork, snapshot, archive, backup
- **[Templates](templates.md)** — build custom rootfs
