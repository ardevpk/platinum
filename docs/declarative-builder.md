---
icon: Hammer
title: Declarative builder
description: Define a template image as a chain of steps in code. An identical spec reuses its cached build.
---

`Template` defines an image as a chain of steps in code. Build it as a named template, or pass it inline when you create a sandbox. An identical spec reuses its cached build.

## Build a template

Chain steps from a base image, then call `build()`. A failed build does not throw: it returns `state: "failed"` with the tail of `build_logs`, so always check `state`.

```ts
import { Platinum, Template } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });

const tpl = await Template
  .fromPythonImage("3.13-slim")
  .pipInstall(["pandas", "fastapi", "uvicorn"])
  .aptInstall(["curl", "ripgrep"])
  .env("LOG_LEVEL", "info")
  .workdir("/app")
  .copy("app.py", "/app/app.py")
  .entrypoint("uvicorn app:app --host 0.0.0.0 --port 8000")
  .build(client, { name: "my-agent", default_ram_mb: 1024 });

if (tpl.state === "failed") throw new Error(tpl.build_logs);
```

```python
import os
from platinum import Platinum, Template

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])

tpl = (Template.from_python_image("3.13-slim")
       .pip_install(["pandas", "fastapi", "uvicorn"])
       .apt_install(["curl", "ripgrep"])
       .env("LOG_LEVEL", "info")
       .workdir("/app")
       .copy("app.py", "/app/app.py")
       .entrypoint("uvicorn app:app --host 0.0.0.0 --port 8000")
       .build(client, "my-agent", default_ram_mb=1024))

if tpl["state"] == "failed":
    raise RuntimeError(tpl["build_logs"])
```

```bash
# No dedicated CLI command for from-spec builds. Use the API passthrough.
pt api POST /v1/templates/from-spec -d @spec.json
```

```curl
curl -X POST $PT_API_URL/v1/templates/from-spec \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{
    "name": "my-agent",
    "base_image": "python:3.13-slim",
    "steps": [
      { "op": "pip",     "packages": ["pandas", "fastapi", "uvicorn"] },
      { "op": "apt",     "packages": ["curl", "ripgrep"] },
      { "op": "env",     "key": "LOG_LEVEL", "value": "info" },
      { "op": "workdir", "path": "/app" }
    ],
    "entrypoint": "uvicorn app:app --host 0.0.0.0 --port 8000",
    "default_ram_mb": 1024
  }'
```

The step chain is SDK-only. The CLI and REST take the compiled spec. When the template is `ready`, create sandboxes with `template: "my-agent"`. See [Sandboxes](sandboxes.md).

## Choose a base image

Pin a version (`python:3.13-slim`) or a `@sha256:` digest. The build rejects floating tags: `latest`, `lts`, `stable`, `main`, `master`, `edge`, and `rolling`. An image with no tag means `latest`, so `alpine` is rejected too.

Start from `Template.fromImage(ref)` (`from_image`) with any image ref, or a shortcut: `fromPythonImage(v)`, `fromNodeImage(v)`, `fromBunImage(v)` (`oven/bun:<v>`), `fromUbuntuImage(v)`, `fromDebianImage(v)`, or `fromAlpineImage(v)`. Python names are snake_case, such as `from_python_image`.

## Add steps

Every step returns the builder, so calls chain. TS is camelCase, Python is snake_case.

| Step (TS / Python) | Compiles to |
|---|---|
| `.runCmd(cmd)` / `.run_cmd` | `RUN <cmd>` |
| `.pipInstall(pkgs)` / `.pip_install` | `RUN pip install …` |
| `.npmInstall(pkgs)` / `.npm_install` | `RUN npm install -g …` |
| `.aptInstall(pkgs)` / `.apt_install` | `RUN apt-get install -y …` |
| `.containerRuntime()` / `.container_runtime()` | full guest kernel module tree |
| `.env(key, value)` | `ENV` |
| `.workdir(path)` | `WORKDIR` |
| `.user(user)` | `USER` |
| `.copy(src, dst, mode?)` | `COPY`, inlined, up to 256 KiB per file |
| `.entrypoint(cmd)` | template entrypoint, launched at boot |
| `.readyCmd(cmd)` / `.ready_cmd` | readiness check |

- `copy` inlines a local file into the spec. Write larger files after create with the [filesystem API](filesystem.md).
- `containerRuntime()` is for sandboxes that run dockerd or Podman. It makes the template larger. The REST step is `{ "op": "kernel_modules", "profile": "container" }`.
- `readyCmd` does not gate boot: a sandbox is `running` once it boots. To wait for your app, poll its health endpoint with [exec](exec.md).

## Configure `build()`

TS takes an options object: `build(client, { name, ... })`. Python takes `name` and `version` as arguments, the rest as keywords: `build(client, "name", default_cpu=2)`.

| Option | Default | Notes |
|---|---|---|
| `name` | required | `^[a-z0-9][a-z0-9._-]*$`, max 64 chars, unique per organization. |
| `version` | `"1.0.0"` | Floating values are rejected. |
| `default_cpu` | `1` | 1–16, used when create does not set it. |
| `default_ram_mb` | `512` | 128–32768. |
| `default_disk_gb` | `2` | 1–100. |
| `size_mb` | `1024` | Initial root disk size in MB, capped at 20,480. |
| `wait_ms` | `300000` | How long to wait for `ready` or `failed`. `0` returns at once. On expiry it throws `PlatinumTimeoutError` and the build keeps running. |

The `default_*` values are also the least a create may ask for. A create below them answers `400`.

## Build inline at sandbox create

Pass the builder as `image`. Platinum builds and boots in one call. An inline build must finish within 240 s, so `build()` large images as a named template first.

```ts
const image = Template.fromImage("alpine:3.20").runCmd("apk add --no-cache curl jq");
const sbx = await client.sandboxes.create(
  { image, env: { GREETING: "hi" } },
  { waitForRunning: true, waitTimeoutMs: 600_000 },
);
```

```python
image = Template.from_image("alpine:3.20").run_cmd("apk add --no-cache curl jq")
sbx = client.sandboxes.create(image=image, env={"GREETING": "hi"},
                              wait_for_running=True, wait_timeout_ms=600_000)
```

```bash
# No CLI flag for an inline image spec. Use the API passthrough.
pt api POST /v1/sandboxes --query "wait_for_state=running" -d @body.json
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running&wait_timeout_ms=60000" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{
    "image": {
      "base_image": "alpine:3.20",
      "steps": [{ "op": "run", "cmd": "apk add --no-cache curl jq" }],
      "size_mb": 256
    }
  }'
```

| Status | Code | Why |
|---|---|---|
| `400` | `floating_tag_rejected` | The base image has no pinned tag. `rejected` names it. |
| `400` | `template_size_cap_exceeded` | `size_mb` is over your organization's cap (`max_size_mb`). |
| `422` | `image_build_failed` | The image did not build. `build_logs` has the last 4,000 characters of the log. |
| `503` | `image_build_unavailable` | The build failed on Platinum's side. With `retryable: true` the SDKs retry it. |
| `502` | | The build was still running at 240 s. |

- `image` and `template` are mutually exclusive. Omit both to use `pt-base`.
- The cache key covers only `base_image`, `steps`, `entrypoint`, and `ready_cmd`. A change to `size_mb` or a `default_*` still hits the old build. A failed spec rebuilds.
- The cache is per organization.

## See also

- **[Templates](templates.md)**: other build routes, listing, updates, and deletion
- **[Sandboxes](sandboxes.md)**: create options, wait semantics, lifecycle
- **[API reference](/docs/api)**: `/v1/templates/from-spec` request and response schemas
