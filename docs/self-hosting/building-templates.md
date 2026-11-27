---
icon: Hammer
title: Building templates
description: Register the default template for every organization, and build your own from container images.
---

A template is the frozen image a sandbox boots from. On your own install, register the default template once, then build others from container images.

## Know the default

A create with no template, or with `pt-base`, uses the template named `pt-base` (`PT_DEFAULT_TEMPLATE`). Until one exists, each organization builds `PT_DEFAULT_IMAGE` (`python:3.12-slim` on Compose) on its first such create, which takes a few minutes. That template shows in `pt template list` as `inline-<hash>`.

## Register pt-base for everyone

A template with `"global": true` is visible to every organization. Only platform admins and the `ADMIN_TOKEN` can create one. Anyone else gets `403 global_template_forbidden`.

```bash
curl -s -X POST https://api.example.com/v1/templates/from-image \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"pt-base","image":"python:3.12-slim","global":true}'
```

Poll `GET /v1/templates/<id>` until `state` is `ready` or `failed`.

## Build your own

An API key builds a template for its own organization.

```bash
curl -s -X POST https://api.example.com/v1/templates/from-image \
  -H "Authorization: Bearer $PT_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"py313","image":"python:3.13-slim","default_cpu":2,"default_ram_mb":1024}'
```

- Pin the tag. `latest`, `lts`, `stable`, `main`, `master`, `edge`, `rolling` and no tag at all return `400 floating_tag_rejected`. A version or an `@sha256:` digest works.
- A name with no registry resolves to Docker Hub.

To build from the SDKs, the CLI or a spec, see [Templates](../templates.md) and [Declarative builder](../declarative-builder.md).

## Build from a Dockerfile

Upload a `.tar.gz` build context with the Dockerfile at its root, then register the template.

```bash
tar -czf context.tar.gz -C ./myapp .

# 1. Ask for an upload URL.
PRESIGN=$(curl -fsS -X POST https://api.example.com/v1/templates/from-build/presign \
  -H "Authorization: Bearer $PT_TOKEN" -H 'content-type: application/json' -d '{}')
KEY=$(printf '%s' "$PRESIGN" | jq -r .context_s3_key)
URL=$(printf '%s' "$PRESIGN" | jq -r .upload_url)

# 2. Upload the context.
curl -fsS -T context.tar.gz "$URL"

# 3. Register the template and start the build.
curl -fsS -X POST https://api.example.com/v1/templates/from-build \
  -H "Authorization: Bearer $PT_TOKEN" -H 'content-type: application/json' \
  -d "$(jq -n --arg key "$KEY" '{name: "myapp", context_s3_key: $key}')"
```

The build answers `202` with the template `id` and `state: "building"`. Poll `GET /v1/templates/<id>` until `state` is `ready` or `failed`, and read `buildLogs` there.

Your machine must reach the endpoint in `upload_url`. From outside the private network, see [Let clients upload build contexts](object-storage.md#let-clients-upload-build-contexts).

| Field | Required | Default |
|---|---|---|
| `name` | yes | Lowercase, digits, `.`, `_`, `-` |
| `context_s3_key` | yes | The key from `presign` |
| `dockerfile` | no | `Dockerfile`, relative to the context root |
| `size_mb` | no | `8192` |
| `default_cpu`, `default_ram_mb`, `default_disk_gb` | no | As in [Size it](#size-it) |
| `entrypoint`, `region` | no | None |

| Presign rule | Detail |
|---|---|
| Body | `{}` or `{"region": "eu-west"}` |
| URL lifetime | One hour |
| Key owner | Another organization's key gets `400` with `"build context key does not belong to this organization"`. |
| No object store | `503` with `code: "unavailable"` |

## Size it

The template sets defaults. A create can override CPU, RAM and disk.

| Field | Range | Default |
|---|---|---|
| `default_cpu` | 1–16 | 1 |
| `default_ram_mb` | 128–32768 | 512 |
| `default_disk_gb` | 1–100 | 2 |
| `size_mb` | 128–512000 | 1024 |

`size_mb` is the starting root filesystem size. RAM usually decides how many sandboxes fit on a host. See [Hardware](hardware.md#plan-capacity).
