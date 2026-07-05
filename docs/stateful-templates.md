---
title: Stateful Templates
description: Boot sandboxes from a warm snapshot of a running VM — capture once, CoW-fork many.
---

A stateful template is snapshotted **while running**: the baker boots the
template, waits for your readiness condition, then snapshots the live VM —
memory included. Every spawn from that template CoW-forks the snapshot instead
of cold-booting, so processes resume mid-flight with their in-memory state.

The feature is on by default (`flags.stateful_templates` in `app_config` is the
cluster-wide kill switch; there is no env var). Cold-boot is always the
fallback: a missing, stale, or wrong-shape snapshot degrades to a normal boot —
it never errors.

## Enable capture on a template

Set `capture: "stateful"` plus a capture condition when creating the template:

```jsonc
// POST /v1/templates/from-build
{
  "name": "my-app-2026-06",
  // …build fields…
  "capture": "stateful",
  "capture_condition": {
    "http": { "port": 4096, "path": "/", "timeoutSec": 180 }
    // OR "cmd": "test -f /run/app-ready", "timeoutSec": 180
  },
  "capture_env": { "APP_MODE": "warm" }   // baked into the snapshot —
}                                          // inherited by EVERY fork
```

Accepted on `POST /v1/templates` (register; field names `capture`,
`captureCondition`, `captureEnv`), `/v1/templates/from-image` (`capture`,
`captureCondition`, `capture_env`), `/v1/templates/from-build`, and
`/v1/templates/:id/derive` (both snake_case as shown above).
**Not accepted on `/v1/templates/from-spec`** — unknown keys are silently
stripped there; use `from-build` or derive from a spec-built parent instead.

Capture condition semantics:

- `http` — polled by exec'ing `curl` **inside the guest**, so your image must
  ship curl. Slim images should use the `cmd` form.
- `cmd` — a shell command polled until it exits 0. It runs in the builder, so
  any state it writes is captured in the snapshot.
- Timeout defaults to **180 s** for both forms (`http.timeoutSec` for the http
  form, top-level `timeoutSec` for the cmd form).

Once the condition passes, the baker snapshots the running VM as
`stateful-<templateId>` on the host. The maintain loop bakes the snapshot onto
every ready host; snapshots are **host-local** (no cross-host store yet), and
each host advertises what it carries via its heartbeat, so coverage converges
within a few ticks and the scheduler prefers hosts that already have it.

> Security: a fork inherits the seed's entire in-memory state and its
> `capture_env`. Never put per-session secrets in the capture — inject them
> per sandbox after the fork.

## Per-customer seeds: `derive`

When readiness depends on per-customer data (a cloned repo, a hydrated DB),
derive a child template per customer. No build runs — the parent's rootfs,
kernel, and manifest are reused under a new name, and only the warm capture
differs:

```
POST /v1/templates/:id/derive
{
  "name": "proj-seed-<projectId>-<contentHash>",
  "capture_condition": { "cmd": "test -d /work/repo/.git" },
  "capture_env": { "REPO_URL": "…", "REPO_TOKEN": "…" },
  "default_cpu": 1, "default_ram_mb": 512, "default_disk_gb": 2
}
```

Rules:

- The parent must be `state: "ready"`, otherwise **409**.
- Names are meant to be content-addressed (bake whatever defines freshness —
  repo SHA, runtime hash — into the name). A name collision with an existing
  **ready** row returns **200** with `"existing": true` (idempotent); a
  collision with a non-ready row returns **409**.
- Derived seeds don't consume the build quota, but each org is capped at
  **200 ready derived seeds**; past that, derive returns **429** with
  `"code": "derived_template_quota_exceeded"` — delete stale seeds first.
- **Set `default_cpu` / `default_ram_mb` / `default_disk_gb` to the exact
  shape you will spawn at** — see the resource-shape gate below.

Delete stale seeds with `DELETE /v1/templates/:id`. The row goes to
`state: "deprecated"` (freeing the name for a fresh derive) and the response
reports how many derived children were cascaded:
`{ "id": "…", "state": "deprecated", "derived_deprecated": 3 }`. After the
delete, `GET /v1/templates?name=…` no longer returns it.

## Spawning warm

```
POST /v1/sandboxes  { "template": "proj-seed-…" }
```

The create response tells you which path you got:

```json
{ "id": "sbx_…", "state": "provisioning", "via": "restore" }
```

`"via": "restore"` = warm CoW-fork; `"via": "boot"` = cold boot. Check this
field — the fallback is silent by design.

A spawn is warm only when **all** of these hold:

- `flags.stateful_templates` is on (default: on).
- The placed host carries the `stateful-<templateId>` snapshot.
- The requested `cpu` / `ram_mb` / `disk_gb` **exactly match the template's
  defaults** — the snapshot was captured at that shape. Any override silently
  cold-boots. This is the most common reason a warm spawn "doesn't work".
- No volumes attached (`volume_ids` must be empty) and `skipWarmPool` not set.

Latency: the host-side `restore_clone` itself is sub-second; observed
end-to-end `create` → `state: "running"` on the live control plane was about
2.9 s for a 1 vCPU / 512 MB derived seed (including API overhead and poll
granularity). Cold boot of the same template takes materially longer.

### Per-sandbox env after the fork

Processes frozen in the snapshot keep their capture-time environment. At fork,
the platform writes the sandbox's own `envVars` to `/etc/pt-env`; adopting
them (read the file, or re-exec on change) is the guest image's job. To verify
warmth or inspect `/etc/pt-env`, exec into the sandbox — see
[exec & files](exec-files.md).

## When capture fails

An unmet capture condition never snapshots: the builder VM is deleted and the
capture retries on the next maintain tick. After **3 consecutive unmet
captures**, the baker gives up the warm intent: the template's `capture` flips
to `"none"`, the reason is written to its `buildLogs`, and the template **stays
`ready`** and serves cold-boot spawns. It is *not* marked failed.

Nothing re-arms capture automatically. If your seeds are cold-booting when you
expected warm, check the template's `buildLogs`; fix the condition and rebuild
(a rebuild re-sets `capture: "stateful"`).

Rebuilding a stateful template invalidates its snapshot: the stale snapshot is
dropped on every host and a fresh capture starts; spawns cold-boot the new
rootfs until the re-capture lands.

## Admin: trigger a capture manually

```
POST /internal/admin/templates/:id/capture      # optional ?host=<hostId>
```

Returns **202** immediately (the capture runs in the background — boot, wait
for the condition, snapshot). Observe completion by polling the build host's
`metadata.snapshotTemplates` for `stateful-<templateId>`, or the control-plane
logs.

## End-to-end verification

`verify/stateful-client-e2e.ts` exercises the full path against a live control
plane (run with an org key): memory survives the fork (a process older than
the sandbox), env replaced per sandbox, multi-host warm coverage, cold
fallback, lifecycle, and the no-junk-capture guarantee.
