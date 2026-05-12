# E2B — Feature Inventory (researched 2026-05-12)

SDK ref version sampled: **v2.14.1** (JS + Python). Docs: https://e2b.dev/docs (187 pages via llms.txt).

## Sandbox lifecycle
- Create — `Sandbox.create(template?, opts?)` / `Sandbox.betaCreate(...)`. opts: `timeoutMs`, `envs`, `metadata`, `lifecycle: { onTimeout: 'pause'|'kill', autoResume }`, `allowInternetAccess`, `network`, `allowPublicTraffic`, `volumeMounts`. REST: `POST /sandboxes`.
- Connect (resume) — `Sandbox.connect(sandboxId, opts?)` instance + static. REST: `GET /sandboxes/{id}` + `POST /sandboxes/{id}/resume`.
- Kill — `Sandbox.kill(sandboxId)` / `sandbox.kill()`. REST: `DELETE /sandboxes/{id}`.
- List — `Sandbox.list({ query: { state, metadata } })` — paginator (`nextItems`, `nextToken`, `hasNext`, default/max 100).
- Info — `getInfo()` / `getFullInfo()`.
- Set timeout at runtime — `sandbox.setTimeout(ms)`.
- Refresh — `POST /sandboxes/{id}/refresh` (keepalive).
- `isRunning()`.
- Max session length — 1h Base / 24h Pro (resets after pause/resume).
- Metadata tagging — `metadata: {...}` on create, filter on list; `POST /tags`, `DELETE /tags`.

## Persistence / pause-resume / snapshots
- **Pause** — `sandbox.pause()` / `Sandbox.pause(id)`; ~4 s per 1 GiB RAM; preserves processes + memory + fs. REST: `POST /sandboxes/{id}/pause`. Indefinite retention.
- **Resume** — via `Sandbox.connect(id, { timeoutMs })`; ~1 s.
- Auto-pause on timeout — `lifecycle: { onTimeout: 'pause' }`.
- **Auto-resume** — `autoResume: true`; reactivates on SDK call **or HTTP request to tunneled port**.
- Snapshots (named, reusable) — `sandbox.createSnapshot()`, `Sandbox.listSnapshots({sandboxId})`, `Sandbox.deleteSnapshot(id)`, then `Sandbox.create(snapshotId)` to fork. REST: `GET/POST /sandboxes/snapshots`.
- **Persistent volumes (private beta)** — `Volume.create('name')`, mount via `volumeMounts: { '/mnt/x': volume }`; multi-attach. REST: `/volumes` CRUD, `/volumes/mount`.

## Code interpreter (`@e2b/code-interpreter`)
- `sbx.runCode(code, { language, context, envs, onStdout, onStderr, onResult, onError, timeoutMs })`.
- Languages: Python, JS/TS, R, Java, Bash (Jupyter-style kernels).
- **Contexts (parallel kernels)** — `createCodeContext({ language, cwd })`, `listCodeContexts()`, `restartCodeContext(ctx)`, `removeCodeContext(ctx)`.
- Streaming callbacks — `onStdout`, `onStderr`, `onResult`, `onError`.
- Result format — iterable `results[]` with MIME-typed payloads (`png`, `jpeg`, `html`, `latex`, `markdown`, `json`, `text`); `execution.logs`, `execution.error{name,value,traceback}`.
- **Interactive charts** — structured chart data, not just bitmap.
- Pre-installed libs: pandas, numpy, scipy, matplotlib, sklearn, etc.

## Filesystem (`sandbox.files`)
- `exists(path)`, `getInfo(path)`, `list(path)`, `makeDir(path)`, `read(path)` (overloads → string | Uint8Array | Blob | ReadableStream), `remove(path)`, `rename(old, new)`, `write(path, data)` + bulk `write(WriteEntry[])`, `watchDir(path, onEvent, { recursive })` returns `WatchHandle`.
- **Pre-signed URLs** — `sandbox.uploadUrl(path?)`, `sandbox.downloadUrl(path)` (no SDK needed for large blobs).
- **Zero-copy compose** — REST `compose-multiple-files-into-a-single-file` deletes sources after merge.
- Watcher REST endpoints.
- Disk: 10 GB Hobby / 20 GB Pro.

## Commands / process execution (`sandbox.commands`)
- `run(cmd, { cwd, envs, user, timeoutMs, background, onStdout, onStderr })` — returns `CommandResult` OR `CommandHandle` when `background: true`.
- `connect(pid)` reattach to running process, `list() -> ProcessInfo[]`, `kill(pid)`, `sendStdin(pid, data)`.
- REST: `start`, `connect`, `list`, `sendinput`, `streaminput`, `closestdin`, `sendsignal`, `update`.

## PTY / terminal (`sandbox.pty`)
- `create({ cols, rows, cwd, envs, user, timeoutMs, onData })`, `connect(pid)`, `sendInput(pid, bytes)`, `resize(pid, {cols,rows})`, `kill(pid)`. Bidirectional, ANSI-aware, reconnectable.

## Internet access & networking
- Default open egress; toggle with `allowInternetAccess: false`.
- Fine-grained `network: { allow: [...], deny: [...] }` — CIDR, IP, **domain with wildcards** (`*.example.com`). Domain filtering only on :80 (Host) and :443 (SNI); UDP/QUIC unsupported. ALL_TRAFFIC constant. DNS auto-allowed.
- **IP tunneling** — shadowsocks (aes-256-gcm, port 8388) for single egress IP; SOCKS5 on 1080 or transparent iptables redirect on 12345.

## Hosts / public URLs
- `sandbox.getHost(port)` returns `<port>-<id>.e2b.app`.
- `allowPublicTraffic: false` requires `e2b-traffic-access-token` header.
- **Auto-resume triggers on inbound HTTP** to tunneled port.
- **Custom domain** via documented Caddy/GCP-VM reverse proxy + Cloudflare wildcard DNS + ACME.
- **SSH access** via websocat WebSocket proxy → :22; supports scp/sftp.
- Secured access — `X-Access-Token` header on direct envd calls; SDK v2.0.0+ on by default.

## Sandbox templates (V2 — code-defined)
- `Template()` builder chain (JS + Python).
  - Base images: `fromBaseImage`, `fromPythonImage`, `fromNodeImage`, `fromBunImage`, `fromDebianImage`, `fromUbuntuImage`, `fromImage(img, creds)`, `fromDockerfile`, `fromTemplate(t)`, `fromAWSRegistry`, `fromGCPRegistry`.
  - Package mgmt: `npmInstall`, `bunInstall`, `pipInstall`, `aptInstall`, `addMcpServer`.
  - FS: `copy`, `copyItems`, `makeDir`, `remove`, `rename`, `makeSymlink`, `gitClone(url, path, { auth })`.
  - Config: `setWorkdir`, `setUser`, `setEnvs`, `runCmd`, `skipCache`.
  - **Lifecycle**: `setStartCmd(cmd, readyCmd)`, `setReadyCmd(...)` — start process baked into the snapshot ⇒ zero-wait warm boot.
  - Devcontainer (beta): `betaDevContainerPrebuild`, `betaSetDevContainerStart`.
  - Build/deploy: `build`, `buildInBackground`, `exists`, `getTags`, `assignTags`, `removeTags`, `getBuildStatus`, `toDockerfile`, `toJSON`.
- Legacy CLI: `e2b template init`, `e2b.toml`, build/push.
- Tags + multiple build versions; private registries (AWS ECR / GCR / generic Docker).

## Resource specs
- Default: 2 vCPU / 512 MB (template-defined). Hobby/Pro cap 8 vCPU / 8 GB / 10-20 GB disk. **No GPU** in docs. Pay-per-second.

## Auth / API keys
- API key (team-scoped) — used as `X-API-Key`. Personal access tokens for CLI auth. `e2b auth login`.

## Multi-tenant / teams
- Teams API: `GET /teams`, `GET /teams/metrics`, `GET /teams/metrics/max`. Concurrent sandboxes 20 / 100-1100 / custom. Concurrent builds 20.

## Observability
- `Sandbox.getMetrics(id)` — CPU %, cores, mem, disk, ISO timestamp, sampled every 5 s.
- Sandbox logs — `GET /sandboxes/{id}/logs`.
- **Lifecycle webhooks** — events `sandbox.lifecycle.created|killed|updated|paused|resumed|checkpointed`; HMAC-SHA256 (`e2b-signature`, `e2b-webhook-id`, `e2b-delivery-id`).
- envd health/stats endpoints.

## CLI
`e2b auth login`, `e2b sandbox create <template>`, `e2b sandbox connect <id>`, `e2b sandbox list`, `e2b sandbox kill`, `e2b sandbox metrics <id>`, `e2b sandbox exec`, `e2b template init`, `e2b template build`, `e2b template list/delete`, `e2b sbx create claude` (agent-template shortcut).

## SDK ergonomics
- Async + sync Python SDKs.
- Typed error tree: `SandboxError`, `TimeoutError`, `NotFoundError`, `AuthenticationError`, `RateLimitError`, `BuildError`, `TemplateError`, `FileUploadError`, `GitAuthError`, `GitUpstreamError`, `NotEnoughSpaceError`, `InvalidArgumentError`. Helper `formatSandboxTimeoutError()`.
- `sandbox.getMcpToken()`, `sandbox.getMcpUrl()` for MCP gateway hookup.

## Integrations
- **Agents**: Claude Code, Codex, Devin, Amp, Opencode, OpenAI Agents SDK, OpenClaw. Dedicated `claude` template + headless `--dangerously-skip-permissions`, `--output-format stream-json`, `--resume`.
- **MCP gateway** inside sandbox: type-safe access to 200+ servers from Docker MCP Catalog (Browserbase, Exa, Notion, Stripe, GitHub). Custom servers via GitHub or custom template. HTTP transport + token auth.
- **Computer use / desktop** template — Ubuntu 22.04 + XFCE + VNC; mouse/keyboard/scroll/screenshot, configurable resolution/DPI.
- Use-case templates: remote-browser, coding-agents, CI/CD GitHub Actions.
- **Cloud storage mounts**: GCS (`gcsfuse`), S3 (`s3fs`), Cloudflare R2 mounted at `/home/user/bucket` during template build.
- **Git**: `sandbox.git` — clone, branch, commit, push/pull, `configureUser`, `dangerouslyAuthenticate`/`dangerouslyStoreCredentials`.

## Pricing / limits
Hobby $0 + $100 credit (20 concurrent, 1h, 8vCPU, 8GB, 10GB, 1/s create, 20 concurrent builds) · Pro $150/mo (100→1100 concurrent, 24h, 5/s create) · Enterprise (custom + BYOC). Per-second compute billing.

## Beta / experimental
Volumes (private beta) · `betaCreate` · `betaPause` (deprecated) · `betaDevContainerPrebuild` / `betaSetDevContainerStart` · OpenClaw · v3 template API · v2 lifecycle endpoints.

## BYOC
Enterprise-only deployment of E2B control plane into customer AWS/GCP VPC (Azure in dev) via Terraform + machine images. Templates/snapshots/logs stay in customer VPC; only anonymized CPU/mem metrics leave.

---

## What's unique to E2B
1. **Code-defined templates in TS/Python** (`Template()` builder with `pipInstall`/`npmInstall`/`gitClone`/`fromDockerfile`/`fromAWSRegistry`) — not just a Dockerfile + toml.
2. **Start-cmd baked into the snapshot** so sandboxes boot with the user process already running — true zero-cold-start agent envs.
3. **Auto-resume on inbound HTTP** to a tunneled port — paused preview servers wake on first request.
4. **First-class code interpreter** with multi-language Jupyter-style kernels, parallel code contexts, streaming `onResult` for typed outputs (PNG, HTML, LaTeX, interactive charts).
5. **MCP gateway inside the sandbox** exposing 200+ catalog servers with type-safe access.
6. **Lifecycle webhooks** with HMAC-signed events.
7. **Domain-aware egress firewall** (`*.example.com` via SNI/Host inspection) plus shadowsocks IP tunneling.
8. **Secured preview URLs** + documented custom-domain pattern.
9. **SSH-over-WebSocket** so scp/sftp/SSH work without inbound port.
10. **Cloud storage mounts** (GCS/S3/R2) built into template builder.
11. **Per-team metrics endpoint** (`teams/metrics`, `teams/metrics/max`) for quota dashboards.
12. **BYOC turnkey** — Terraform/AMI install with VPC peering.
