---
icon: Layers
title: Templates
description: Reusable images with your packages, files, and default resources baked in.
---

A template is a reusable image — your packages, files, and default CPU/RAM/disk baked in. Creating a sandbox boots a fresh copy; the template itself never changes. Builds run in the background (`building` → `ready` or `failed`).

With no `template` or `image`, create uses **`pt-base`**, a minimal base image. Build your own with the SDK builder (below) for a richer environment, or manage templates in the [dashboard](https://platinum.dev/dashboard#templates).

## Build with the SDK builder

The usual way to build a template: a Dockerfile-as-code chain in the SDK, no separate files to manage. Full step reference: [declarative builder](declarative-builder.md).

```ts
import { Platinum, Template } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const tpl = await Template.fromPythonImage("3.13-slim")
  .pipInstall(["pandas", "fastapi", "uvicorn"])
  .aptInstall(["curl"])
  .entrypoint("uvicorn app:app --host 0.0.0.0 --port 8000")
  .build(client, { name: "my-agent", default_ram_mb: 1024 });
```

```python
import os
from platinum import Platinum, Template

client = Platinum(api_url=os.environ["PT_API_URL"], token=os.environ["PT_TOKEN"])
tpl = (Template.from_python_image("3.13-slim")
       .pip_install(["pandas", "fastapi", "uvicorn"])
       .apt_install(["curl"])
       .entrypoint("uvicorn app:app --host 0.0.0.0 --port 8000")
       .build(client, "my-agent", default_ram_mb=1024))
```

`build()` waits until the template is `ready` (up to 5 min) and returns it. Pass `wait_ms: 0` to skip the wait and poll `templates.get(id)` yourself.

## Build from an image

To turn an existing Docker image straight into a named template:

```bash
# via the API
curl -X POST "$PT_API_URL/v1/templates/from-image" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"py3-data","image":"python:3.13-slim","default_cpu":2,"default_ram_mb":1024}'

# or the CLI
pt template build py3-data --image python:3.13-slim --cpu 2 --ram 1024 --wait
```

The image is pinned and pulled at build time, and the rootfs grows to fit it. Omit `entrypoint` and the image's own `CMD`/`ENTRYPOINT` runs, supervised at boot; set `"none"` for a pure code-runner that launches nothing. Bake environment variables with the builder's `.env()` step, or pass `env` when you create the sandbox.

Once it's `ready`, create sandboxes with `"template": "py3-data"`.

When the **apps** feature is enabled for your org you can also build straight from a git repo with `POST /v1/templates/from-git` (the same build primitive that powers apps): it uses the repo's Dockerfile. Every build route and its request body: [API reference](/docs/api).

## List templates

```ts
const all = await client.templates.list();
const tpl = await client.templates.get("tpl_01K…");
```

```python
all = client.templates.list()
tpl = client.templates.get("tpl_01K…")
```

```bash
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/templates?name=py3-data"
```

`get` returns the template's current `state`, and once a build finishes, its `buildLogs`.

## Update a template

```bash
curl -X PATCH -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/templates/tpl_01K…" \
  -d '{ "version": "1.1.0", "default_ram_mb": 2048 }'
```

`PATCH /v1/templates/:id` updates the version, default CPU/RAM/disk, and entrypoint. The image and rootfs are baked in; to change those, rebuild.

## Delete a template

```ts
await client.templates.delete("tpl_01K…");
```

```python
client.templates.delete("tpl_01K…")
```

```bash
pt template rm tpl_01K…
```

Deleting a template frees its name right away. Sandboxes already running from it keep running; new ones can't be created from it.

## See also

- [Sandboxes](sandboxes.md) — create with `"template": "<name>"` or an inline `image`
- [Declarative builder](declarative-builder.md) — the full step-by-step build API
- [Snapshots](snapshots.md) — capture a running sandbox
- [CLI](cli.md) — `pt template list | get | build | rm`
