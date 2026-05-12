# Daytona — Feature Inventory (researched 2026-05-12)

Sources: `daytona.io/docs/llms-full.txt` (61k lines), `openapi.json` (201 endpoints, base `https://app.daytona.io/api`), `toolbox-openapi.json` (78 endpoints, in-sandbox toolbox).

## Lifecycle
- Create — `POST /sandbox` (`createSandbox`); SDK `daytona.create(params)`. Defaults: 1 vCPU / 1 GiB / 3 GiB.
- Get — `GET /sandbox/{idOrName}`; SDK `daytona.get(id)` / `findOne()`.
- List — `GET /sandbox`, paginated `GET /sandbox/paginated`; SDK `daytona.list()`.
- Delete — `DELETE /sandbox/{idOrName}`; SDK `sandbox.delete()`.
- Start / Stop — `POST .../start`, `POST .../stop`; SDK `sandbox.start()/stop()`. Pause = stop (no separate pause).
- Archive / unarchive — `POST .../archive`; restore happens implicitly by `start` (state `Restoring`). Archive moves to cold storage, frees disk quota.
- Resize — `POST .../resize` (hot CPU/RAM up while running; disk only while stopped).
- Recover (from Error state) — `POST .../recover` + admin variant.
- Auto-stop — `POST .../autostop/{interval}`; default 15 min, 0 = never. Only resets on toolbox API hits, SSH, preview HTTP, lifecycle calls.
- Auto-archive — `POST .../autoarchive/{interval}`; default 7 days, 0 = max 30 days.
- Auto-delete — `POST .../autodelete/{interval}`; -1 disabled, 0 immediate-on-stop.
- Ephemeral — `ephemeral:true` (== `autoDeleteInterval:0`).
- Fork (experimental) — `POST .../fork`; copies fs + memory; parent-child fork tree (`GET .../forks`, `.../parent`, `.../ancestors`); parent undeletable while children exist.
- Snapshot-from-sandbox (experimental) — `POST .../snapshot`; immutable fs+memory checkpoint usable as base.
- Backup — `POST .../backup` (`createBackup`).
- Last-activity ping — `POST /sandbox/{id}/last-activity`.
- Labels — `PUT .../labels`.
- Public toggle — `POST .../public/{isPublic}`.

## Images / Snapshots / Templates
- `POST /snapshots`, `GET /snapshots`, `GET/DELETE /snapshots/{id}`, activate/deactivate, build logs (`.../build-logs`, `.../build-logs-url` presigned).
- CLI: `daytona snapshot create|list|delete|push`.
- Sources: **public OCI image**, local image (pushed via `snapshot push`), private registry, declarative builder. `latest`/`lts`/`stable` tags rejected — must pin tag or digest.
- Entrypoint optional, default `sleep infinity`.
- **Declarative builder** in-SDK: `Image.base(ref)`, `Image.debianSlim(pyVer)`, `.pipInstall(pkgs, opts)`, `.pyprojectToml(path, opts)`, `.addLocalFile/Dir`, `.env(k,v)`, `.workdir`, `.runCommands`, `.entrypoint`, `.cmd`, `.dockerfileCommands`, `.fromDockerfile`. Streams build logs back to client.
- Docker registries — `POST/GET /docker-registry`, transient push creds `GET /docker-registry/registry-push-access`.
- Default snapshots (Daytona-managed): data-science, docker-in-docker, k8s-in-sandbox.
- Object storage push access — `GET /object-storage/push-access` (presigned creds).

## Process execution
- Run code — toolbox `POST /process/code-run`; SDK `sandbox.process.codeRun(code, RunCodeOptions, timeout)`. Languages: python/ts/js. Returns `ExecutionResult{exitCode, result, artifacts}`. **Charts auto-parsed** into typed artifacts.
- Run command — toolbox `POST /process/execute`.
- **Sessions (stateful shell)** — `POST /process/session` (create), session list, exec async returns `commandId`, command details + logs + send-stdin, log stream over WebSocket.
- **Entrypoint session** — special always-on session: `GET /process/session/entrypoint` + logs.
- **Interpreter contexts (stateful Python/JS)** — `GET/POST /process/interpreter/context`, execute via WebSocket carrying `{code, contextId}`. Variables persist across `code-run` calls.
- **PTY** — `POST /process/pty`, connect via WebSocket, resize, kill. SDK `PtyHandle` with `sendCommand`, `sendInput`, `resize`, `wait`, output iterator, `kill`.

## File system (toolbox)
- List, info/stat, create folder, **upload** (single + `bulk-upload`), **download** (single + `bulk-download` zip stream).
- Delete, move/rename, permissions (mode/owner/group).
- **Search** filenames (glob), **find in files** (grep), **replace in files** (multi-file find/replace).
- Working dir helpers, version, `POST /init`.

## Git (in-sandbox via toolbox)
- Clone (url, path, branch, commit_id, username, password).
- Status (branch, ahead/behind, file statuses).
- Branches list/create/delete.
- Checkout, add, commit (name+email+allow_empty), push, pull (with optional auth).
- History.

## LSP / language servers (in-sandbox via toolbox)
- Start/stop per language id + path.
- Document lifecycle (did-open, did-close).
- Completions (position-based).
- Document symbols, workspace symbols (sandbox-wide search).
- Supported: typescript, python.

## Network / Preview URLs
- Standard preview — `{port}-{sandboxId}.proxy.<region>.daytona.io`, auth via `x-daytona-preview-token` header.
- **Signed preview** — token embedded, expires; revocable via `POST .../signed-preview-url/{token}/expire`.
- Public toggle — tokenless.
- Active ports, in-use check.
- WebSocket support.
- Anti-phishing splash on public previews.
- Custom Preview Proxy (self-host).
- **Network firewall** — `networkBlockAll`, `networkAllowList` (IPv4 CIDRs, max 10), live update on Tier 3/4. Essential-services always allowed.
- Tailscale, OpenVPN, Netbird documented integrations.

## Volumes
- CRUD; mount at create via `volumes: [{volumeId, mountPath, subPath?}]`. Multiple per sandbox.
- **Subpath isolation** for multi-tenant data.
- **Cross-sandbox sharing** by mounting same volume id.
- FUSE-backed object storage (S3-style), persistent independent of sandbox lifecycle.
- Limit: 100 per org, no extra cost.
- Not for block storage / DB files (slower than local fs).

## Configuration
- `Resources{cpu, memory(GiB), disk(GiB)}` — defaults 1/1/3.
- `env` map, `.env` file import, `target` region, `labels` k/v, `name`, `snapshot` or `image`, `language`, `ephemeral`, `public`.
- Config via env, `.env`, in-code `DaytonaConfig`, defaults.

## SSH access
- `POST /sandbox/{id}/ssh-access` returns `{token, expiresAt}`. Connect: `ssh <token>@ssh.<region>.daytona.io`.
- Revoke, validate.
- CLI `daytona ssh <id>`. VS Code Remote-SSH and JetBrains Gateway flows documented.
- Web terminal in dashboard.

## Multi-tenancy
- Orgs CRUD + leave + suspend/unsuspend.
- Quotas per region.
- Usage overview, OTEL config per-org, default network egress policy.
- **Experimental config per-org** (PUT `.../experimental-config`).
- Roles, members, invitations (create/list/update/cancel/accept/decline).
- API keys per org with scopes.
- Regions: shared, custom, list-available, regenerate proxy/SSH-gateway/snapshot-manager creds.
- Linked accounts (GitHub, Google), MFA SMS.

## Observability
- Sandbox logs, traces, metrics endpoints.
- Build logs (snapshots & sandboxes) with presigned URL.
- Audit log (`/audit/organizations/{id}`) — ~40 typed actions, 11 target types.
- **Webhooks (Svix-style app portal)** — sandbox.created, state.updated, snapshot.created/state.updated/removed, volume.created/state.updated.
- OTEL: SDK tracing built in (Datadog/Honeycomb/Grafana), per-org OTLP endpoint.

## CLI
`daytona create|list|info|start|stop|delete|archive|exec|ssh|preview-url|login|logout|version|docs|autocomplete|mcp config|init|start|organization create|delete|list|use|snapshot create|delete|list|push|volume create|delete|get|list`.

## SDK ergonomics
- Sync + async (Py/TS), plus Ruby/Go/Java.
- Daytona client + helper subservices: `snapshot`, `volume`.
- Sandbox namespaces: `process`, `fs`, `git`, `lsp`, `computerUse`, `objectStorage`.
- Typed errors: Authentication, Authorization, NotFound, Conflict, RateLimit, Timeout, Validation, Connection — all with `headers`.
- Chart parsing helpers in `Charts` module.
- ObjectStorage helper (push creds + S3 client).

## Dashboard / UI tabs
Sandboxes (list, details, web-terminal, VNC, fork tree, build logs), Snapshots (create with declarative builder, GPU toggle), Volumes, Keys, Limits, Billing/Wallet, Audit, Organizations (members/roles/invitations), Linked Accounts, Webhooks (Svix app portal), MCP, Regions, Docker Registry, OTEL config. Per-sandbox: Terminal, VNC, Files, Logs, Traces, Metrics, Forks, Settings, Preview URLs.

## Beta / experimental
Fork, Snapshot-from-sandbox, GPU sandboxes, Computer Use on macOS/Windows, MFA SMS, custom regions, runner pool draining.

## Pricing / quotas / limits (public)
- Tier 1 (email only): 10 vCPU / 20 GiB / 30 GiB; 10k req/min, 300 create/min.
- Tier 2 (CC + $25 + GitHub linked): 100 / 200 / 300; 20k/400.
- Tier 3 ($500): 250/500/2000; 40k/500.
- Tier 4 ($2k/30d): 500/1000/5000; 50k/600.
- Per-sandbox cap: 4 vCPU / 8 GiB / 10 GiB unless raised.
- Rate-limit headers + Retry-After per throttler class.

## Computer Use (in-sandbox via toolbox + VNC)
- `POST /computeruse/start|stop`, status, per-process status/logs/errors/restart.
- Mouse (move, click, drag, scroll, position).
- Keyboard (type, key, hotkey).
- Screenshot (full, region, compressed jpeg/png, quality/scale, cursor opt).
- Display info + window list.
- **Screen recording** — start/stop/list/get/delete/download as video.
- VNC via dashboard or preview URL on noVNC port.

## Marketing / integrations
- **MCP server** bundled in CLI (`daytona mcp init --claude|--cursor|--windsurf`) exposing sandbox mgmt, fs, git, exec, computer-use, preview as tools.
- llms.txt + llms-full.txt + per-page `.md` URLs.
- `npx skills add github.com/daytona/skills --skill daytona` — Claude/Cursor agent skill.
- First-party guides: AgentKit, OpenCode, LangChain, Claude Code, Claude Agent SDK, Codex SDK, OpenAI Agents SDK, Mastra, Letta, Amp, Google ADK, AG2, Flue, TRL+RL, OpenEnv, veRL, DSPy RLMs.
- SOC 2 / security exhibit page.
- Open-source self-host (control plane + runners), customer-managed compute, custom regions.

---

## What's unique to Daytona (beyond standard sandbox-cloud features)
1. **Fork sandboxes** with parent-child tree and lineage queries (`forks`/`parent`/`ancestors`).
2. **Snapshot-from-running-sandbox** capturing fs AND memory (live checkpoint, usable as base).
3. **Interpreter contexts** as first-class resource — stateful Python/JS REPL backed by WebSocket exec; variables persist.
4. **Auto-parsed chart artifacts** in `ExecutionResult` (matplotlib → typed Bar/Line/Scatter etc. on SDK side).
5. **Tier-gated network firewall** with IPv4 allow-list, live-updatable, essential-services always-on.
6. **Computer Use + screen recording** as a native documented API.
7. **Customer-managed runners / custom regions** with open-source deployment path.
8. **Per-org OTEL collector config** — sandbox traces/metrics forwarded to customer observability.
9. **Signed preview URLs with revocable tokens** + public toggle + anti-phishing warning.
10. **Entrypoint session** as first-class always-on log-streamable process.
11. **Declarative image builder** in-SDK (Modal-style chain) returning streamed build logs, alongside Dockerfile + OCI paths.
12. **Volumes with subpath multi-tenant isolation** + cross-sandbox sharing.
13. **Webhooks app-portal (Svix-style)** — self-service subscriber UI per org.
14. **Audit log with ~40 typed actions across 11 target types** including infra ops.
