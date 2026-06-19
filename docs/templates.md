# Templates

A template is an `ext4` rootfs + a default spec (CPU/RAM/disk). When you create a sandbox with `"template":"<name>"`, the host-agent does `cp --reflink=auto` of that rootfs (O(1)) and boots a fresh CH on it.

Two ways to build one: **from a Docker image** (closest to Daytona / E2B), or **declaratively** via the Template SDK (Dockerfile-as-code).

The base `pt-base` template is always available — minimal Alpine + busybox + Python 3 + the in-VM agent.

## From a Docker image

One-shot. Pass any public Docker image, we build a bootable rootfs.

```bash
POST /v1/templates/from-image
Content-Type: application/json

{
  "name":         "py3-data",
  "image":        "python:3.13-slim",
  "size_mb":      1024,                                  // rootfs size cap
  "entrypoint":   "uvicorn app:app --host 0.0.0.0",
  "env":          { "PYTHONUNBUFFERED": "1" },
  "default_ram_mb": 1024,
  "default_cpu":    2
}
```

Async — returns a `tpl_<ULID>` immediately. Build logs stream via the WS endpoint described below.

Track state:

```bash
GET /v1/templates/:id
```

```jsonc
{
  "id":     "tpl_01K…",
  "name":   "py3-data",
  "state":  "building",                 // building → ready | failed
  "buildLog": "…last 4 KiB of the build log…"
}
```

Once `state: ready`, use the template:

```bash
curl -X POST $PT_API_URL/v1/sandboxes \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"template":"py3-data","ram_mb":1024}'
```

### How it builds

1. `docker pull` the image on a builder sandbox host
2. Flatten via `docker export` into a tar
3. Untar into a new `ext4` loop-mounted file (sized per `size_mb`)
4. Bake `invm-agent` (PID 1 in the guest) on top
5. Write template metadata + entrypoint into `/etc/platinum/`
6. `cp --reflink=auto` the result into `/var/platinum/data/templates/<name>/rootfs.ext4`

Build typically takes 30 s – 3 min depending on image size + network.

## Declaratively — the Template SDK

Dockerfile-as-code. Same target output as `from-image`, but composable from your code:

```ts
import { Template } from "@platinum/sdk";

const tpl = await Template
  .fromPythonImage("3.13-slim")                   // base image
  .pipInstall(["pandas", "fastapi", "uvicorn"])
  .aptInstall(["curl", "ripgrep"])
  .env("LOG_LEVEL", "info")
  .workdir("/app")
  .copy("app.py", "/app/app.py")                  // <256 KiB inlined; larger via /files post-create
  .copy("requirements.txt", "/app/requirements.txt")
  .entrypoint("uvicorn app:app --host 0.0.0.0 --port 8000")
  .readyCmd("curl -fsS http://127.0.0.1:8000/health")    // sandbox isn't 'running' until this passes
  .build(dn, { name: "my-agent", default_ram_mb: 1024 });

console.log(tpl.id);   // tpl_01K…
```

Available builder calls:

| Call | Equivalent Dockerfile |
|---|---|
| `Template.fromImage("ubuntu:22.04")` | `FROM ubuntu:22.04` |
| `.fromPythonImage("3.13-slim")` | `FROM python:3.13-slim` |
| `.fromNodeImage("22-alpine")` | `FROM node:22-alpine` |
| `.aptInstall([...])` | `RUN apt-get update && apt-get install -y …` |
| `.pipInstall([...])` | `RUN pip install …` |
| `.npmInstall([...])` | `RUN npm install -g …` |
| `.copy(local, guest)` | `COPY` |
| `.run(cmd)` | `RUN` (escape-hatch for arbitrary steps) |
| `.env(k, v)` | `ENV` |
| `.workdir(path)` | `WORKDIR` |
| `.expose(port)` | `EXPOSE` (declarative — operators still call `/expose`) |
| `.entrypoint(cmd)` | `ENTRYPOINT` |
| `.readyCmd(cmd)` | wait-for-health probe (see below) |

The compiled spec is POSTed to `/v1/templates/from-spec`. Same async-build flow as `from-image`.

## Inline on `POST /v1/sandboxes` — one call, build + boot

For agents that want "give me a sandbox running my Dockerfile", skip the two-step dance. Pass `image: { ... }` inline to `POST /v1/sandboxes` and the control plane:

1. Hashes the spec (deterministic; sorted JSON keys).
2. Looks up `inline-<hash>` template. If `ready`, reuses it. If `building`, waits. If missing, builds it.
3. Boots the sandbox from the resolved template.

With `?wait_for_state=running`, the whole chain returns when the sandbox is up.

```bash
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running&wait_timeout_ms=600000" \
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

First call pays the build cost (~5-60 s for alpine, longer for big bases). Subsequent calls with identical specs hit the cache and only pay boot (~3 s for cold; <1 s if the spec matches a warm-pool template name).

Notes:

- `image` and `template` are mutually exclusive — supply one.
- Same `steps[]` DSL as `/from-spec` (env, workdir, user, run, pip, npm, apt, copy).
- User-built templates pin to the build host (rootfs is host-local in v1, no shared storage). The scheduler enforces this — `POST /v1/sandboxes` from the cached template always lands on the build host.
- The same `?wait_for_state=running` works against pre-built templates too — useful for tight client loops that don't want to poll.

## `ready_cmd` — health gate

When a sandbox boots, state goes:

```
provisioning → starting → running
```

If the template has a `ready_cmd`, the sandbox doesn't transition to `running` until that command exits 0 (poll every 200 ms, default timeout 30 s — override via `ready_timeout_ms`).

Useful for "don't return until my app is actually serving":

```ts
Template.fromPythonImage("3.13-slim")
  .pipInstall(["fastapi", "uvicorn"])
  .copy("server.py", "/app/server.py")
  .entrypoint("uvicorn server:app --host 0.0.0.0 --port 8080")
  .readyCmd("curl -fsS http://127.0.0.1:8080/healthz")
  .build(dn, { name: "agent-api" });
```

## List, get, delete

```bash
GET    /v1/templates                # org-scoped list (?name=<exact> to look one up)
GET    /v1/templates/:id            # full row with build log
DELETE /v1/templates/:id            # tombstone; rootfs cleaned by sweeper
```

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
CoW-fork that warm image (sub-second). `capture_env` is INHERITED BY EVERY
FORK — scope secrets to what the seed serves. Derived templates don't consume
the build quota (own cap: 200/org); same-name retries are idempotent (existing
ready row → `200 {existing: true}`). See [stateful-templates](stateful-templates.md).

## Floating-tag rejection

We refuse to start a build whose `image` or `base_image` resolves to a floating tag (`:latest`, `:edge`, `:main`, no tag at all). Same posture Daytona has — if the tag drifts, agents that picked your template "yesterday" silently shift under them. Pin to a digest or a version:

```jsonc
{ "image": "python:3.13-slim" }                                              // ✅ explicit version
{ "image": "python:3.13-slim@sha256:abcd…ef01" }                             // ✅ digest-pinned
{ "image": "python:latest" }                                                 // ❌ rejected — { "error": "floating tag" }
{ "image": "python" }                                                        // ❌ rejected — implicit :latest
```

## See also

- **[Sandboxes](sandboxes.md)** — `create` with `"template":"<name>"`
- **[Files](exec-files.md#files--read--write--delete)** — push code into a sandbox after create instead of baking it
