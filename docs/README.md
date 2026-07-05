# Platinum docs

Hardware-isolated sandboxes for AI agents — one Cloud Hypervisor microVM per sandbox. **14 ms warm-start, 4 ms exec roundtrip.** Drop-in for the E2B and Daytona SDKs.

## Start here

- **[Quickstart](quickstart.md)** — first sandbox in 60 seconds (curl, TS SDK, Python SDK)
- **[Authentication](auth.md)** — API keys, orgs, fail-closed rules

## Sandboxes

- **[Lifecycle](sandboxes.md)** — `create` · `list` · `get` · `delete` · `type` (persistent/ephemeral) · `auto_stop_minutes` · `auto_archive_days`
- **[Exec & files](exec-files.md)** — `exec` · `run-code` · `sessions` · `files` (read · write · watch · find · grep · replace) over vsock
- **[virtio-fs share](virtio-fs.md)** — per-sandbox host↔guest share at `/mnt/pt-share`, bulk-file fast path
- **[Networking](networking.md)** — exposed ports · HMAC preview URLs · per-sandbox egress firewall
- **[Persistence](persistence.md)** — `pause`/`resume` · `fork` · `snapshot`/`clone` · `archive` (S3) · `restore-from-backup`
- **[Git ops](git.md)** — `clone` · `add` · `commit` · `push` · `pull` · `checkout` · status · log

## Templates & images

- **[Templates](templates.md)** — build from Docker image · declarative `Template().pipInstall().build()` SDK · `ready_cmd`

## Integrations

- **[Agents](agents.md)** — MCP server (Claude / Cursor / Windsurf) · `llms.txt` · agent skill
- **[Webhooks](webhooks.md)** — HMAC-SHA-256 signed lifecycle events
- **[SDKs](sdks.md)** — TypeScript · Python · `pt` CLI

## Self-host & operate

- **[Deploy](https://github.com/kortix-ai/platinum/blob/main/DEPLOY.md)** — bare-metal setup, split-box topology, mTLS, Caddy
- **[Security model](https://github.com/kortix-ai/platinum/blob/main/SECURITY.md)** — threat model + defence-in-depth posture
- **[Limitations](LIMITATIONS.md)** — known constraints (pool exhaustion, cross-CPU snapshots, …)

## API reference

The canonical reference is the generated **[OpenAPI 3.1 spec](https://api.platinum.dev/openapi.json)** — 51 endpoints. Useful subset:

| Surface | Path |
|---|---|
| Lifecycle | `POST /v1/sandboxes` · `GET /v1/sandboxes` · `GET\|DELETE /v1/sandboxes/:id` |
| Run code | `POST /v1/sandboxes/:id/exec` · `POST /v1/sandboxes/:id/run-code` |
| Files (vsock) | `GET\|PUT\|DELETE /v1/sandboxes/:id/files?path=` · `GET /v1/sandboxes/:id/files/watch` |
| Share (virtio-fs) | `GET\|POST\|DELETE /v1/sandboxes/:id/share/{info,list,stat,get,put,mkdir,delete}` |
| Sessions | `POST /v1/sandboxes/:id/sessions` · `POST /:id/sessions/:sid/exec` |
| Network | `POST /v1/sandboxes/:id/expose` · `POST /v1/sandboxes/:id/egress-policy` |
| Persistence | `POST /:id/{pause,resume,fork,archive,backup,restore-from-backup,migrate}` |
| Templates | `POST /v1/templates/from-image` · `POST /v1/templates/from-spec` |
| Webhooks | `GET\|POST\|DELETE /v1/webhooks` |
| Billing | `GET /v1/billing/usage` |

For LLM/agent context: **[GET /llms.txt](https://api.platinum.dev/llms.txt)** — single-file API summary tuned for LLM ingestion.
