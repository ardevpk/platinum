# Gap analysis — DaytoNah vs Daytona vs E2B (2026-05-12)

This is the punch list: what they have that we don't, ranked by build effort × user value.

## What we already match or beat
- microVM isolation (CH vs their KVM)
- snapshot / restore / clone
- **fork** as one-shot snapshot+clone (we have it; Daytona has it experimental; E2B has it as snapshot-then-create)
- archive / cold storage tier (we + Daytona)
- pause/resume aliases for E2B SDK drop-in
- per-sandbox HMAC-signed port URLs (we have, both lack revocable tokens in same form)
- per-sandbox nftables egress policy (we have; E2B has domain-aware via SNI which is stricter)
- content-hash template versioning (we have; both have)
- floating-tag rejection on template register (we have; Daytona has)
- auto-stop / auto-archive / auto-delete (we have; Daytona has the matching 3-tier model)
- env vars on create (we have; both have)
- per-sandbox language default for /run-code (we have; Daytona has via `language` field)
- 50-concurrent boot perf better than Cube's published numbers
- mini admin panel (we have a real one with create flows)

## P0 — must build next (high value, low-medium effort)

### 1. **Templates from Docker image at API level** (this commit)
What Daytona's "Create New Snapshot" does:
- form fields: name, image (`ubuntu:22.04`), region, cpu/ram/disk, entrypoint (default `sleep infinity`)
- backend pulls the image and builds the rootfs
- floating-tag rejection
- template state: building → ready

We have a `template-from-docker.sh` script but it's a shell command, not an API. Need:
- `POST /v1/templates/from-image` — body `{name, image, entrypoint?, defaultCpu, defaultRamMb, defaultDiskGb}`
- Async build: insert row state=building, queue `template.build_from_image` host command, host-agent runs the script, posts state=ready or failed
- Templates table gains `image`, `entrypoint`, `buildLogs` columns

### 2. **Code interpreter contexts** (stateful kernels)
E2B's killer feature. Variables persist across `code_run` calls. Daytona has the same.
- New table `interpreter_contexts` (id, sandboxId, language, cwd)
- POST/GET/DELETE `/v1/sandboxes/:id/contexts`
- `/run-code` accepts `context_id`; invm-agent spawns a long-lived `python -i` (or jupyter kernel) per context, pipes code in, captures output

### 3. **Process sessions** (persistent shells with stdin)
Daytona has these as first-class. Useful for agents that want to run a build, tail logs, etc.
- POST `/v1/sandboxes/:id/sessions` → creates a long-lived shell
- POST `/v1/sandboxes/:id/sessions/:sid/exec` → fires a command in the session, returns commandId
- GET `/v1/sandboxes/:id/sessions/:sid/commands/:cid` → output, exit code, status
- POST `/v1/sandboxes/:id/sessions/:sid/commands/:cid/stdin`
- WebSocket follow on session log
- invm-agent owns the bash subprocess via a session map

### 4. **Watch / inotify on filesystem**
E2B has `watchDir(path, onEvent, { recursive })`. Daytona doesn't.
- New invm-agent op: `watch_dir { path, recursive }` → opens inotify, streams events back over WS
- Control plane proxies via WS `/v1/sandboxes/:id/files/watch?path=...`

### 5. **Find/replace + grep across files**
Daytona has them in toolbox.
- invm-agent ops: `find_in_files`, `replace_in_files`
- HTTP: `GET /v1/sandboxes/:id/files/find?path=&pattern=`, `POST .../files/replace`

### 6. **Git operations** (clone, commit, push, pull, branch)
Daytona has them. Easy: shell out to git via the existing exec primitive.
- invm-agent op `git_clone`, `git_status`, etc. OR control plane translates to `exec git ...`
- Keep auth secure (use credential helper, never log the password)

### 7. **Preview URLs with signed/revocable tokens**
We have HMAC tokens. Need: explicit "signed-preview-url with expiry" + revoke endpoint.
- POST `/v1/sandboxes/:id/expose?signed=true&expires=...` → URL with embedded token
- DELETE `/v1/expose/tokens/:token` → expire

## P1 — meaningful adds (medium effort)

### 8. **Lifecycle webhooks (HMAC-signed)**
- New `webhooks` table (org-scoped: url, secret, events[])
- POST `/v1/webhooks` to register
- Fire on every state transition (sandbox.created/state.updated/snapshot.created/...)
- HMAC-SHA256 signature header

### 9. **Sandbox metrics endpoint**
- E2B: `Sandbox.getMetrics()` — CPU%, mem, disk, sampled every 5s
- We have /metrics for the whole cluster; need per-sandbox
- Reconciler-style: host-agent polls `/proc/<ch-pid>/stat` + smaps_rollup every 5s, posts to control plane

### 10. **Code-defined template builder SDK**
- TS/Python: `Template().fromImage('python:3.13').pipInstall(['pandas']).runCommand('apt install jq').build()`
- Wraps our existing `POST /v1/templates/from-image` with sequential layers
- Could also generate a Dockerfile and POST it

### 11. **Start-command baked into snapshot** (zero-wait warm boot)
- E2B's killer: template defines `setStartCmd('uvicorn app:app', readyCmd='curl localhost:8000/health')`
- When sandbox boots from this snapshot, the start command is already running
- We have invm-agent + `/sbin/dnah-app` from --entrypoint flag; need to extend the snapshot template metadata to include ready probe

### 12. **MCP server**
- Daytona has `daytona mcp init`; E2B has `getMcpToken`
- A small Go binary that speaks MCP over stdio and forwards tool calls to our /v1 API
- Lets Claude Desktop / Cursor / Windsurf manage sandboxes natively

### 13. **Auto-resume on inbound HTTP** (E2B's unique)
- Today: sandbox stopped → /expose returns nothing
- Want: stopped sandbox with exposed port → inbound HTTP wakes it
- edge-proxy hold-reads on stopped sandboxes, triggers /start, waits for state=running, replays the request

### 14. **Volumes with subpath + cross-sandbox sharing**
- We have volumes. Add `subPath` field and allow same volume mounted to multiple sandboxes (already?)
- Daytona's `subPath` lets a single volume host multi-tenant data

## P2 — DX / marketing (low effort, high signaling value)

### 15. **`llms.txt` + `llms-full.txt` for our docs**
- One file that lists every endpoint with example
- Lets Claude/agents discover us natively

### 16. **Agent skill / MCP install command**
- `npx skills add github.com/<your>/dnah-skills --skill dnah`
- Shipping a skills/ folder in the repo is essentially free

### 17. **OpenAPI / Swagger spec** at `/openapi.json`
- We can autogenerate from Hono + Zod
- Both Daytona and E2B publish theirs

### 18. **Better dashboard polish**
- Fork tree view (we have `forked_from_id`, render the tree)
- VNC viewer per sandbox (Daytona has this — requires a Computer Use template, deferable)
- Sandbox detail page with logs, metrics, traces, file browser

## P3 — engineering-heavy, defer

- **LSP attach** (TypeScript/Python language servers in toolbox)
- **Computer Use / VNC / screen recording**
- **Domain-aware egress firewall** (SNI inspection for `*.example.com`)
- **Multi-region** (we're single-region; need a region column + scheduler that picks)
- **BYOC** (deploy our control plane into customer VPC)
- **Per-org OTEL endpoint**
- **Signed preview URLs that survive pause/resume** with rotating secrets
- **Cloud-storage FUSE mounts** at template build time (gcsfuse / s3fs / r2)

## What WE have that they don't (one-up bullets)
1. **`/fork` as a single API call** (snap+clone in 66 ms) — Daytona has it experimental; E2B requires `createSnapshot()` then `Sandbox.create(snapshotId)`.
2. **Per-process orphan-CH sweep + watchCHExit reactive reaper** — our reconciler catches a kill -9 in <5 s; both rivals rely on slower periodic checks.
3. **Stock-distro kernel + tiny install footprint** (~10 MB of binaries on Ubuntu LTS) vs Cube's 427 MB + custom kernel; vs Daytona/E2B which are SaaS-only outside enterprise BYOC.
4. **Per-command timeout** as a body param (E2B has it; Daytona doesn't).
5. **Real-time `/exec` direct TCP path** (~8 ms p50) — bypasses the command queue.

## What I'm building this session
1. `POST /v1/templates/from-image` + async build pipeline + panel modal (matches Daytona's "Create New Snapshot" screen). **P0 #1.**
2. Save this gap analysis + research notes.
3. Update the panel to use the image flow.
