---
title: Templates
description: Bake custom rootfs images with packages, files, and default specs.
---

A template is an `ext4` rootfs + a default spec (CPU/RAM/disk). When you create a sandbox with `"template":"<name>"`, the host-agent makes an O(1) copy-on-write clone of that rootfs and boots a fresh VM on it.

Four ways to build one:

- **from a Docker image** — `POST /v1/templates/from-image`
- **declaratively** — the Template SDK, compiled to `POST /v1/templates/from-spec`
- **from a real Dockerfile + build context** — `POST /v1/templates/from-build`
- **inline** on `POST /v1/sandboxes` — build + boot in one call

The base `pt-base` template is always available. It is minimal Alpine with busybox and the in-VM agent — **no Python, no package manager toolchain**. `python3` on `pt-base` returns `not found`. If you need Python (or anything beyond busybox), build a template from an image like `python:3.12-bookworm`.

## Names, quotas, limits

Every build endpoint enforces these up front:

- **Name**: `/^[a-z0-9][a-z0-9._-]*$/`, max 64 chars. Uppercase or over-long names fail validation with a 400.
- **Count quota**: per-org, tier-aware. Exceeding it → `429 { "code": "org_template_quota_exceeded", "quota": …, "used": … }`. Derived templates ([see below](#derive--warm-seeds-from-a-parent-template)) don't count against it.
- **Size cap**: 20,480 MB rootfs per org, enforced at the API (`400 template_size_cap_exceeded`) and again on the host against the post-grow size.
- **Name collision**: an existing `ready`/`building` template with the same name → `409 { "existing_id": "tpl_…" }`. `failed` and `deprecated` rows don't block a rebuild under the same name.

## From a Docker image

One-shot. Pass any public Docker image, we build a bootable rootfs.

```bash
POST /v1/templates/from-image
Content-Type: application/json

{
  "name":           "py3-data",
  "image":          "python:3.13-slim",
  "size_mb":        1024,
  "entrypoint":     "uvicorn app:app --host 0.0.0.0",
  "default_ram_mb": 1024,
  "default_cpu":    2
}
```

Accepted fields: `name`, `image`, `entrypoint?`, `version?`, `default_cpu?`, `default_ram_mb?`, `default_disk_gb?`, `size_mb?`, `region?`, plus `capture`/`captureCondition`/`capture_env` for [stateful templates](stateful-templates.md).

**There is no `env` field.** Unknown keys are silently stripped — an `"env": {…}` in the body is discarded with no error. To bake environment variables, use `/from-spec` (or an inline `image` spec) with `steps: [{ "op": "env", "key": "…", "value": "…" }]`, or pass `env_vars` at sandbox create.

`size_mb` is the *initial* ext4 size, not a cap — the build auto-grows the filesystem to fit the image. The real ceiling is the 20,480 MB per-org cap.

`entrypoint` semantics:

- **omitted** — the image's `CMD`/`ENTRYPOINT` is auto-discovered and run as a supervised child process (via a generated `/sbin/pt-app` script; overridable in-guest with `PT_APP_CMD`).
- **`"none"`** — pure code-runner, nothing launched at boot.

The call is async — returns `202` with a `tpl_<ULID>` immediately. **There is no log streaming.** `buildLogs` is empty until the build completes; the only way to follow a build is polling:

```bash
GET /v1/templates/:id
```

```jsonc
{
  "id":        "tpl_01K…",
  "name":      "py3-data",
  "state":     "building",       // building → ready | failed  (deprecated after DELETE)
  "buildLogs": ""                // populated on completion — last ~32 KiB, secrets redacted
}
```

Once `state: ready`, use the template:

```bash
curl -X POST $PT_API_URL/v1/sandboxes \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"template":"py3-data","ram_mb":1024}'
```

Failed builds land as `state: failed` with `buildLogs` populated. A failed row doesn't block a same-name rebuild.

### How it builds

1. `podman pull` the image on a build host, `podman create` + `podman export` to flatten it into a tar.
2. Extract into a staging directory; inject `/sbin/pt-init` (PID 1 in the guest), which daemonizes the in-VM agent and runs the image entrypoint as a supervised child via `/sbin/pt-app`.
3. `mkfs.ext4 -d <stagedir>` straight onto `/var/platinum/data/templates/<dir>/rootfs.ext4` — sized per `size_mb`, auto-grown to fit.

For org builds, `<dir>` is org-prefixed (`<orgid>__<name>`) so two orgs can't collide on a name; admin builds use the flat `<name>` layout.

## Declaratively — the Template SDK

Dockerfile-as-code. Same target output as `from-image`, but composable from your code:

```ts
import { Template } from "@platinum-dev/sdk";

const tpl = await Template
  .fromPythonImage("3.13-slim")                   // base image
  .pipInstall(["pandas", "fastapi", "uvicorn"])
  .aptInstall(["curl", "ripgrep"])
  .env("LOG_LEVEL", "info")
  .workdir("/app")
  .copy("app.py", "/app/app.py")                  // <256 KiB inlined; larger via /files post-create
  .copy("requirements.txt", "/app/requirements.txt")
  .entrypoint("uvicorn app:app --host 0.0.0.0 --port 8000")
  .build(dn, { name: "my-agent", default_ram_mb: 1024 });

if (tpl.state === "failed") throw new Error(tpl.build_logs);
console.log(tpl.id);   // tpl_01K…
```

Base-image factories: `fromImage(ref)`, `fromPythonImage`, `fromNodeImage`, `fromBunImage`, `fromUbuntuImage`, `fromDebianImage`, `fromAlpineImage`.

Available builder calls:

| Call | Equivalent Dockerfile |
|---|---|
| `.aptInstall([...])` | `RUN apt-get update && apt-get install -y …` |
| `.pipInstall([...])` | `RUN pip install …` |
| `.npmInstall([...])` | `RUN npm install -g …` |
| `.copy(local, guest)` | `COPY` (inline, <256 KiB — larger throws) |
| `.runCmd(cmd)` | `RUN` (escape-hatch for arbitrary steps) |
| `.env(k, v)` | `ENV` |
| `.workdir(path)` | `WORKDIR` |
| `.user(user)` | `USER` |
| `.entrypoint(cmd)` | `ENTRYPOINT` |
| `.readyCmd(cmd)` | stored on the template — see [ready_cmd](#ready_cmd) |

The compiled spec is POSTed to `/v1/templates/from-spec`. Same async-build flow as `from-image`.

`build()` mechanics: it queues the build, then polls `GET /v1/templates` every 3 s (default wait 5 minutes; pass `wait_ms: 0` to fire-and-forget). It returns `state: "failed"` with `build_logs` instead of throwing — **check `state`** on the result.

## From a Dockerfile + build context

For real Dockerfiles with large baked files that can't be expressed as inline steps. Two phases — build contexts are often hundreds of MB, so they upload directly to object storage, bypassing the API gateway:

```bash
# 1. Get a presigned upload URL
POST /v1/templates/from-build/presign
# → { "context_s3_key": "build-contexts/<ulid>.tar.gz", "upload_url": "https://…" }

# 2. PUT your context (a .tar.gz containing the Dockerfile) to upload_url

# 3. Queue the build
POST /v1/templates/from-build
{
  "name":           "my-app",
  "context_s3_key": "build-contexts/….tar.gz",
  "dockerfile":     "Dockerfile"          // path inside the tar, default "Dockerfile"
}
```

Also accepts `size_mb?`, `default_cpu?`, `default_ram_mb?`, `default_disk_gb?`, `entrypoint?`, `region?`, and the `capture*` fields. The presigned URL is valid for 1 hour. Returns `503 unavailable` if the deployment has no object storage configured.

## Inline on `POST /v1/sandboxes` — one call, build + boot

For agents that want "give me a sandbox running my Dockerfile", skip the two-step dance. Pass `image: { ... }` inline to `POST /v1/sandboxes` and the control plane:

1. Hashes the spec (deterministic; sorted JSON keys).
2. Looks up the `inline-<hash>` template. If `ready`, reuses it. If `building`, waits. If missing, builds it. If a previous build `failed`, the cached row is auto-deleted and rebuilt.
3. Boots the sandbox from the resolved template.

```bash
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running&wait_timeout_ms=60000" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{
    "image": {
      "base_image": "alpine:3.20",
      "steps": [
        { "op": "run", "cmd": "apk add --no-cache curl jq" },
        { "op": "env", "key": "GREETING", "value": "hi" },
        { "op": "workdir", "path": "/workspace" }
      ],
      "size_mb": 256
    }
  }'
```

First call pays the build cost. Subsequent calls with identical specs hit the cache and only pay boot. The cache is **org-scoped** — two orgs with identical specs each pay their own build.

Timeout behavior, precisely:

- `wait_timeout_ms` is **capped at 60,000 ms** — larger values are silently clamped, so `wait_timeout_ms=600000` waits at most 60 s.
- The inline build itself runs on a separate internal 300 s budget inside the request. A build slower than 5 minutes returns `502 { "error": "inline-image build failed" }` regardless of `wait_timeout_ms`. For big images, build the template explicitly via `/from-image` or `/from-spec` and poll, then create from it by name.

Notes:

- `image` and `template` are mutually exclusive — supply one.
- Same `steps[]` DSL as `/from-spec` (env, workdir, user, run, pip, npm, apt, copy).
- Builds are region-pinned: the rootfs lands on one host, and the template records that region. Inline builds additionally record the build host. When object storage (CAS) is configured, a successful build chunk-uploads the rootfs and clears the host pin — the template can then spawn on any host in the region.
- The same `?wait_for_state=running` works against pre-built templates too — useful for tight client loops that don't want to poll.

## `ready_cmd`

> **Status: not a boot gate.** `ready_cmd` is stored on the template but nothing in the normal boot path runs it. A sandbox transitions to `running` as soon as the in-VM agent answers a ping (polled every 250 ms, 30 s default budget). There is no `ready_timeout_ms` parameter.

Fresh creates go `provisioning → running`. (`starting` appears only on `/start`, `/resize`, and resume paths for existing sandboxes.)

If you need "don't return until my app is actually serving":

- **Any sandbox**: after create, poll your app's health endpoint yourself, or run the check via [exec](exec-files.md).
- **Stateful templates**: the warm-snapshot baker *does* wait on a command — set `captureCondition.cmd` (polled every 2 s, default timeout 180 s, override with `timeoutSec`). It runs once, at snapshot-capture time, and every fork boots from the already-warm state. See [stateful-templates](stateful-templates.md).

## List, get, edit, delete

```bash
GET    /v1/templates                # org-scoped list (?name=<exact> to look one up)
GET    /v1/templates/:id            # full row, including build logs
PATCH  /v1/templates/:id            # edit metadata without a rebuild
DELETE /v1/templates/:id            # deprecate; rootfs cleaned by sweeper
```

**List** strips `buildLogs` and `buildSpec` — fetch `GET /:id` for logs. Paginate with `?paginated=true&limit=…&offset=…` → `{ rows, total, offset, limit, has_more }` (limit max 200).

**Get** returns the full row. For global templates viewed by a non-owning org, `buildLogs`/`buildSpec` come back `null`.

**Patch** accepts `version`, `default_cpu`, `default_ram_mb`, `default_disk_gb`, `ready_cmd`, `entrypoint`. The image and rootfs are immutable (that's a rebuild). Refuses with `409` while the template is building.

**Delete** guards:

- `409 build_in_progress` while a build command is still pending or running.
- `409 template_in_use` with the count of live sandboxes still bound to it — delete those first.

Delete is a soft delete: the row goes `state: deprecated` (kept for billing/audit) and its name is immediately freed for reuse. Deleting a stateful parent cascades deprecation to its derived children — existing sandboxes keep running; new bakes/boots from those children stop.

## Derive — warm seeds from a parent template

```bash
POST /v1/templates/:id/derive
{ "name": "proj-seed-myproj-ab12cd34ef56",
  "capture_condition": { "cmd": "curl -fsS localhost:8000/health", "timeoutSec": 240 },
  "capture_env": { "REPO_URL": "…", "TOKEN": "…" } }
```

Clones a *ready* parent's rootfs/kernel/manifest under a new name as a
`capture: stateful` template — no build, no arbitrary paths, so org keys can
call it. The warm-snapshot machinery boots it with `capture_env`, waits for
`capture_condition`, snapshots the running VM, and sandboxes created from it
CoW-fork that warm image. `capture_env` is INHERITED BY EVERY
FORK — scope secrets to what the seed serves. Derived templates don't consume
the build quota (own cap: 200/org); same-name retries are idempotent (existing
ready row → `200 {existing: true}`). See [stateful-templates](stateful-templates.md).

## Floating-tag rejection

We refuse to start a build whose `image`, `base_image`, or `version` uses an explicit floating tag: `latest`, `lts`, `stable`, `main`, `master`, `edge`, `rolling`. Floating tags re-resolve over time — agents that picked your template yesterday silently shift under them.

An image with **no tag at all is accepted** and pulls `:latest` on the host — the check only sees explicit tags. Pin a version or digest anyway; untagged builds are just as unreproducible.

```jsonc
{ "image": "python:3.13-slim" }                     // ✅ explicit version
{ "image": "python:3.13-slim@sha256:abcd…ef01" }    // ✅ digest-pinned
{ "image": "python" }                               // ⚠️ accepted — pulls :latest, don't do this
{ "image": "python:latest" }                        // ❌ 400
```

Rejection shape:

```json
{ "error": "image tag must be pinned (no :latest, :lts, :stable). Use an explicit version or @sha256:...",
  "code": "floating_tag_rejected",
  "rejected": "docker.io/library/python:latest" }
```

## See also

- **[Sandboxes](sandboxes.md)** — `create` with `"template":"<name>"`
- **[Files](exec-files.md#files--read--write--delete)** — push code into a sandbox after create instead of baking it
