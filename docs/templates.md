---
icon: Layers
title: Templates
description: Reusable images with your packages, files, and default CPU, RAM, and disk baked in.
---

A template is a reusable image with your packages, files, and default CPU, RAM, and disk baked in. Every sandbox boots a fresh copy of one. The default is **`pt-base`**, a minimal template. You can also manage templates in the [dashboard](https://www.platinum.dev/dashboard#templates).

Builds run in the background, from `building` to `ready` or `failed`. While building, `buildPhase` shows progress. `queued` means the build waits for a free slot.

## Build from an image

Turn an existing Docker image into a named template:

```ts
import { Platinum, Template } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const tpl = await Template.fromImage("python:3.13-slim")
  .build(client, { name: "py3-data", default_ram_mb: 1024 });
```

```python
import os
from platinum import Platinum, Template

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
tpl = Template.from_image("python:3.13-slim").build(client, "py3-data", default_ram_mb=1024)
```

```bash
pt template build py3-data --image python:3.13-slim --cpu 2 --ram 1024 --wait
```

```curl
curl -X POST "$PT_API_URL/v1/templates/from-image" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"py3-data","image":"python:3.13-slim","default_cpu":2,"default_ram_mb":1024}'
```

- The build pins and pulls the image. The disk grows to fit it.
- `build()` waits until the template is `ready`, up to 5 minutes. Pass `wait_ms: 0` to return at once and poll `templates.get(id)`.
- Without an `entrypoint`, the image's own `CMD`/`ENTRYPOINT` runs at boot, supervised. Set `"none"` to launch nothing.
- Bake environment variables in with the builder's `.env()` step, or pass `env` at sandbox create.

When the template is `ready`, create sandboxes with `"template": "py3-data"`. See [Sandboxes](sandboxes.md).

## Build with code

`Template` also defines an image as a chain of steps, such as `pipInstall`, `aptInstall`, `copy`, and `workdir`. See the [declarative builder](declarative-builder.md) for every step and for inline builds at sandbox create.

## Prepare a template in another region

Before you create sandboxes in another region, prepare the ready template there:

```curl
curl -X POST "$PT_API_URL/v1/templates/tpl_01K…/prepare" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"region":"us-east"}'
```

`200` with `"state": "ready"` means the region has it. `202` means the copy is in progress: repeat the request after `retry_after_ms`. `503 template_prepare_unavailable` means that region cannot prepare it. `403 region_not_enabled` means your organization cannot use that region.

A region where your organization created a sandbox in the last 7 days copies new templates on its own. Prepare confirms the copy finished. It starts no VM and uses no sandbox quota.

For the fastest first boot, also materialize the template. This assembles its disk ahead of time without starting a VM. The call waits up to 15 seconds, then answers `200` when the disk is ready or `202` while it continues.

```curl
curl -X POST "$PT_API_URL/v1/templates/tpl_01K…/materialize" \
  -H "Authorization: Bearer $PT_TOKEN"
```

## List and get

`list` returns every template your organization can see, newest first, global templates included. To page, pass `limit` (at most 200) and `offset`, or `paginated=true` for `{ rows, total, has_more }`. `get` returns the `state` and, once a build finishes, its `buildLogs`.

```ts
const all = await client.templates.list();
const tpl = await client.templates.get("tpl_01K…");
```

```python
all = client.templates.list()
tpl = client.templates.get("tpl_01K…")
```

```bash
pt template list
pt template get tpl_01K…
```

```curl
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/templates?name=py3-data"
# template detail routes: see /docs/api
```

## Update a template

The image and disk are baked in: rebuild to change them. `PATCH` updates the version, the default CPU, RAM, and disk, and the entrypoint.

```ts
// no typed method — use client.request("PATCH", "/v1/templates/tpl_01K…", { version: "1.1.0", default_ram_mb: 2048 })
```

```python
# no typed method — use client.request("PATCH", "/v1/templates/tpl_01K…", json={"version": "1.1.0", "default_ram_mb": 2048})
```

```bash
pt template update tpl_01K… --version 1.1.0 --ram 2048
```

```curl
curl -X PATCH -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/templates/tpl_01K…" \
  -d '{ "version": "1.1.0", "default_ram_mb": 2048 }'
```

## Delete a template

Delete the sandboxes that use a template first. An active build must finish or be cancelled. Deleting frees the name and removes the template from lists.

```ts
await client.templates.delete("tpl_01K…");
```

```python
client.templates.delete("tpl_01K…")
```

```bash
pt template rm tpl_01K…
```

```curl
# template delete route: see /docs/api
```

## See also

- [Sandboxes](sandboxes.md): create with `"template": "<name>"` or an inline `image`
- [Declarative builder](declarative-builder.md): the step-by-step build API
- [Snapshots](snapshots.md): capture a running sandbox
- [CLI](cli.md): `pt template list | get | build | rm`
