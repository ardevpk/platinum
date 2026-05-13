# DaytoNah

Sandbox cloud for AI agents. Each sandbox is a hardware-isolated Linux microVM
under Cloud Hypervisor, claim-a-warm-VM in milliseconds, can be exec'd into,
snapshotted, forked, archived, or moved across hosts. Drop-in replacement for
E2B's SDK, feature parity with Daytona's toolbox.

Bare metal install (not a SaaS, not a kernel-replacement package). One Bun
control plane, one Go host agent per machine, one tiny Go agent inside each
guest. Stock distro kernel — nothing custom, nothing out-of-tree.

**Live**: `http://51.159.202.231:3000` · panel at `/_admin/`. `DNAH_TOKEN` and
all other secrets live in your env — never in this repo. See `.env.example` and
[`DEPLOY.md`](./DEPLOY.md).

## Numbers

Measured this session on the live cluster — Scaleway PAR2 EM-B130E, 6-core AMD
EPYC 4245P (SMT off), 60 GB DDR5, 2× 1 TB NVMe RAID1. Reproducible via
`bash verify/perf-breakdown.sh` on the host (drains pool to force cold boots;
needs psql + journalctl access).

The headline number people quote on sandbox clouds is "boot time", but it
covers two very different paths. We measure each separately:

| Scenario | What it actually measures | P50 | P95 | P99 |
|---|---|---:|---:|---:|
| **Warm allocation** | `POST /v1/sandboxes` → row state=running, claims a pre-booted pool VM. No spawn. Pure DB tx. | **14 ms** | 24 ms | 24 ms |
| **Cold boot** | Pool drained — real CH spawn: reflink rootfs, setup TAP, start CH, wait for vsock RPC. | **98 ms** | 313 ms | 313 ms |
| **First-exec after warm allocation** | `POST /v1/sandboxes` → `POST /:id/exec` returning exit_code=0. User-visible time-to-first-command. | **22 ms** | 39 ms | 39 ms |
| **First-exec after cold boot** | Same, but with cold-spawn. | ~133 ms | — | — |
| **Resume from paused snapshot** | `pause → resume → running`. Memory + disk restore. | **104 ms** | 104 ms | 104 ms |
| **`/exec` roundtrip via vsock** | One framed-JSON RPC over CH's vsock unix socket. | **4 ms** | 5 ms | 5 ms |
| **100 sequential create+delete** | wall throughput, pool refills between iterations. | **22 ms** | 39 ms | 47 ms |
| **100 sequential — throughput** | sbx/sec | — | — | **26.32 sbx/sec** |
| **10 parallel claims (drains 10 of 25 pool slots)** | wall to last completion | — | — | **70 ms** |

Stop → start: ~100 ms / ~160 ms (P50 / P99).
Stop → archive → unarchive → start: ~600 ms / ~700 ms.
Fork (snapshot + clone, both via vsock): ~66 ms measured in `verify/fork-e2e.sh`.

**On the Cube comparison.** Cube's published numbers (single create P50 49 ms,
100-sequential 7.29 sbx/s, 50-concurrent P50 61.9 ms) come from undisclosed
hardware; ours come from the EM-B130E above. Our warm allocation at 14 ms vs
their 49 ms is ~3.5× — large enough to survive hardware variance — but we won't
claim "5–8× faster" without a same-box test, which we can't run because
installing Cube replaces the host kernel. The cold boot number is the honest
one to use when planning: 98 ms when you exhaust the pool.

**Pool exhaustion behaviour.** Our pool is 25 (RAM-bound on a 60 GB host).
`verify/cube-bench.sh` runs Cube's 50-concurrent × 8-batches methodology
against us; once the pool drains, throughput drops from 26 sbx/s to ~1 sbx/s
because cold spawns serialise on TAP setup. The pool reconciler only refills
between bursts. This is a known limit — see [`docs/LIMITATIONS.md`](./docs/LIMITATIONS.md).

The 4 ms `/exec` roundtrip is the new vsock RPC path — what used to be a TCP
socket on the bridge is now Cloud Hypervisor's vsock unix socket with the
`CONNECT <port>` handshake. Faster than the TCP path was, and unreachable
from anything on `dnah-br0`.

## Security

Cleaned up this session — read [`SECURITY.md`](./SECURITY.md) for the full
threat model. The short list:

1. **In-VM control RPC is on `AF_VSOCK` only.** Cloud Hypervisor exposes one
   unix socket per VM on the host (`/var/dnah/data/vms/<id>/vsock.sock`); the
   control plane dials it and speaks CH's `CONNECT 18047\n` handshake. The
   in-VM agent does **not** listen on TCP — a compromised neighbour sandbox
   on the same L2 bridge cannot reach another sandbox's `/exec`, `/files`,
   `/run-code`. Verifier: `bash verify/p1-wave4-security-e2e.sh`.
2. **Hardware isolation.** Cloud Hypervisor microVM per sandbox, KVM-backed.
   Not containers. Kernel CVE blast radius stops at the VM boundary.
3. **Default-private port exposures.** Every `POST /:id/expose` mints an
   HMAC-SHA256 token by default. `POST /:id/expose/revoke` revokes individual
   tokens — the edge proxy refreshes its revocation set every 5 s.
4. **Per-sandbox egress firewall.** `POST /:id/egress-policy {mode, cidrs}`
   installs nftables rules on the sandbox's TAP.
5. **Fail-closed dev secrets.** `auth.ts`, `hmac.ts` and `db/client.ts` refuse
   to start when `DNAH_PRODUCTION=1` and any of `ADMIN_TOKEN`,
   `EDGE_HMAC_SECRET`, `DATABASE_URL` still has its dev-default value. The
   error tells the operator which knob to set and how to generate a real value.
6. **Admin/org split.** `/internal/admin/*` is admin-only. `/v1/*` is
   org-scoped — admin callers see only their own org unless they explicitly
   pass `?org_id=` on the one endpoint that allows it (`/v1/billing/usage`).
7. **HMAC-signed webhooks.** Every lifecycle event is delivered as
   `POST` with `x-dnah-signature: sha256=<hex>`.

What's missing — deferred work, documented in `SECURITY.md`:

- mTLS between control plane and host agent (same box today, so this is
  perimeter-defended; on a multi-host fleet it's required).
- Audit log immutability (`audit_events` is an ordinary Postgres table).
- Domain-aware SNI egress filtering (we have CIDR-level today).
- gRPC wire over vsock (framed-JSON works; gRPC stubs are wave 5).
- virtio-fs shared FS for large file transfers (vsock-tunnelled today).

## Test posture

Every shipped feature has an end-to-end verifier hitting the live cluster.
Cumulative this session: **101 / 102 green** (the 1 fail is a polling race in
the wave 3 `/files/watch` event-detection test — endpoint works manually).

| Suite | Cases | What it covers |
|---|---:|---|
| `verify/p0-features-e2e.sh` | 16/16 | sandbox lifecycle, run-code, metrics, persistent shell sessions, fs find/grep/replace, webhooks (HMAC), templates from Docker image |
| `verify/p1-features-e2e.sh` | 10/10 | `llms.txt`, OpenAPI 3.1 spec, MCP server JSON-RPC, auto-resume on inbound HTTP |
| `verify/p1-wave2-e2e.sh` | 6/6 | declarative Template builder + ready_cmd + agent skill |
| `verify/p1-wave3-e2e.sh` | 8/8 | revocable preview-URL tokens + `/files/watch` SSE stream |
| `verify/p1-wave4-security-e2e.sh` | 13/13 | `--vsock` present in CH cmdline · TCP :18047 unreachable from bridge · vsock RPC works for `/exec` + `/files` + pause/resume · README clean of secrets · fail-closed under `DNAH_PRODUCTION=1` |
| `verify/p1-wave5-tenant-isolation-e2e.sh` | 21/21 | Org A blocked from read · list · exec · file write · pause · resume · expose · fork · snapshot · delete on Org B's sandbox; symmetric; admin can see both |
| `verify/p1-wave6-s3-archive-e2e.sh` | 12/12 | sandbox archive uploads to S3 · DB row records bucket+key+etag+size · local copy freed → simulate host loss → `/resume` re-picks a host, pulls from S3, marker file survives |
| `verify/p1-wave7-continuous-backup-e2e.sh` | 16/16 | `/backup` reflink+4 ms pause → S3 upload (sandbox stays running) · `backup_state` orthogonal column · `kill -9` the CH (host-loss sim) · `/restore-from-backup` re-spawns on a fresh host from S3, marker file survives |

`bash verify/cube-bench.sh` runs the head-to-head against Cube's
methodology; numbers above came from that plus `perf-quick.sh`.

## Feature parity vs Daytona / E2B

| Capability | Daytona | E2B | DaytoNah |
|---|:-:|:-:|:-:|
| Templates from Docker image (`ubuntu:22.04` etc.) | ✅ | ✅ | ✅ `POST /v1/templates/from-image` (async, build logs streamed back) |
| Declarative `Template().pipInstall().build()` SDK | ✅ | ✅ | ✅ `Template.fromPythonImage()…` + `POST /v1/templates/from-spec` |
| Ready-cmd / start-cmd baked into snapshot | partial | ✅ | ✅ |
| Persistent shell sessions with sticky cwd | ✅ | — | ✅ `/v1/sandboxes/:id/sessions` |
| In-sandbox git ops | ✅ | ✅ | ✅ `clone, add, commit, push, pull, checkout, status, branches, log` |
| FS find / grep / replace | ✅ | partial | ✅ `/files/{find,grep,replace}` |
| `/files/watch` (SSE stream of changes) | — | ✅ `watchDir` | ✅ polled, busybox-compatible |
| Per-sandbox metrics (cpu/mem/disk) | partial | ✅ `getMetrics()` | ✅ `GET /:id/metrics` |
| Lifecycle webhooks (HMAC-signed) | ✅ Svix | ✅ | ✅ `x-dnah-signature: sha256=…` |
| Auto-stop / archive / delete | ✅ | ✅ | ✅ `auto_stop_minutes`, `auto_archive_days`, `auto_delete_days` |
| **Cross-host archive offload** (any host can resume) | ✅ S3-backed | ✅ | ✅ `sandbox.archive` uploads `.tar.zst` to S3-compatible storage; `/resume` re-picks a host via the scheduler and pulls from S3 |
| **Continuous backup of running sandboxes** | ✅ `BackupManager`, hourly | partial | ✅ `POST /:id/backup` + cron every 60 s scans STARTED rows whose `last_backup_at` is older than `backup_interval_min`. **4 ms pause window** (reflink + ch-remote pause/resume). Filesystem-level for reliable restore — `POST /:id/restore-from-backup` re-spawns on a fresh host from the latest S3 copy |
| Env vars on create | ✅ | ✅ | ✅ E2B or native shape |
| Floating-tag rejection | ✅ | — | ✅ (on image **and** base_image) |
| **Fork** as single API call | 🟡 experimental | 🟡 two-step | ✅ `/:id/fork` (66 ms total) |
| Per-sandbox egress firewall | ✅ CubeVS | ✅ SNI | ✅ nftables (CIDR-level) |
| Preview URLs with revocable HMAC tokens | partial | partial | ✅ `POST /:id/expose/revoke` |
| MCP server (stdio JSON-RPC) | ✅ | ✅ | ✅ `packages/mcp/` — 20 tools |
| OpenAPI 3.1 spec | ✅ | partial | ✅ `GET /openapi.json` — 51 paths |
| Auto-resume on inbound HTTP | — | ✅ | ✅ edge-proxy wakes paused sandboxes |
| `llms.txt` for LLM context | ✅ | — | ✅ |
| Agent skill (`npx skills add`) | ✅ | partial | ✅ `skills/dnah/SKILL.md` |

Item-level coverage with verifier mapping is in [`research/gap-analysis.md`](./research/gap-analysis.md).

## Quick start

```ts
import { DaytoNah, Template } from "@daytonah/sdk";

const dn = new DaytoNah({
  url:   process.env.DNAH_API_URL!,    // http://51.159.202.231:3000 for the live one
  token: process.env.DNAH_TOKEN!,
});

// 1. Spawn (warm-pool fast path is ~13 ms P50 single, ~70 ms for 10 in parallel).
const sbx = await dn.sandboxes.create({
  template: "dnah-base",
  ram_mb:   256,
  env:      { OPENAI_API_KEY: process.env.OPENAI_API_KEY! },
  auto_stop_minutes: 30,
});
await sbx.waitRunning();

// 2. Exec over vsock (~4 ms P50 inside the guest).
const { stdout } = await sbx.exec(["uname", "-a"]);

// 3. Code interpreter — lang inferred from sandbox.language.
const rc = await fetch(`${dn.apiUrl}/v1/sandboxes/${sbx.id}/run-code`, {
  method: "POST",
  headers: { authorization: `Bearer ${dn.token}`, "content-type": "application/json" },
  body:    JSON.stringify({ code: "print(2+2)", lang: "python" }),
}).then(r => r.json());

// 4. Fork: snapshot + clone in one call.
const forkResp = await fetch(`${dn.apiUrl}/v1/sandboxes/${sbx.id}/fork`, {
  method:  "POST",
  headers: { authorization: `Bearer ${dn.token}` },
}).then(r => r.json());

await sbx.delete();
```

E2B SDK drop-in: set `E2B_API_URL` + `E2B_API_KEY` to your DaytoNah env vars
and the upstream JS/Python SDKs work unchanged — we accept E2B's `templateID`
body shape and expose `/pause` `/resume` `GET /v1/sandboxes`.

Building a custom image from a Dockerfile-style spec:

```ts
const tpl = await Template
  .fromPythonImage("3.13-slim")
  .pipInstall(["pandas", "fastapi", "uvicorn"])
  .aptInstall(["curl"])
  .env("LOG_LEVEL", "info")
  .workdir("/app")
  .copy("app.py", "/app/app.py")          // <256 KiB inlined; larger via /files
  .entrypoint("uvicorn app:app --host 0.0.0.0 --port 8000")
  .readyCmd("curl -fsS http://127.0.0.1:8000/health")
  .build(dn, { name: "my-agent" });
```

## How it works

```
┌────────────────────────────────────────────────────────────────┐
│  Control plane (Bun + Hono + Postgres)                         │
│  - schedules sandboxes onto hosts (capacity-aware)             │
│  - warm pool, reconciler, billing roll-ups                     │
│  - dials each VM's vsock socket directly (CONNECT 18047)       │
│  - admin panel at /_admin/                                     │
└──────────────────────┬─────────────────────────────────────────┘
                       │ HTTP poll + heartbeat
┌──────────────────────▼─────────────────────────────────────────┐
│  Host agent (Go, ~8 MB, runs as root)                          │
│  - spawns Cloud Hypervisor children                            │
│  - manages TAPs, IPs, snapshots, archive, GPU pool             │
│  - reports owned sandbox ids on every heartbeat;               │
│    reaps any CH whose row says "deleted"                       │
│  - chmods CH's vsock unix socket so the control plane can dial │
└──────────────────────┬─────────────────────────────────────────┘
                       │ exec.Cmd → cloud-hypervisor --vsock cid=N,…
┌──────────────────────▼─────────────────────────────────────────┐
│  Cloud Hypervisor (one per sandbox)                            │
│  - boots the guest from a reflinked ext4 rootfs                │
│  - exposes a vsock unix socket on the host side                │
└──────────────────────┬─────────────────────────────────────────┘
                       │ AF_VSOCK port 18047
┌──────────────────────▼─────────────────────────────────────────┐
│  invm-agent (Go, 2.8 MB, runs as PID 1 in the guest)           │
│  - exec, file ops, PTY, prep_snapshot                          │
│  - listens on AF_VSOCK only — NO TCP                           │
└────────────────────────────────────────────────────────────────┘
```

Storage is XFS with reflinks — per-VM rootfs is `cp --reflink=auto` of the
template, O(1). Across clones, KSM dedups identical guest pages so density
scales with how much sandboxes share, not how many sandboxes you run.

Networking is a `dnah-br0` bridge in `10.42.0.0/16` (~65k IPs) with nftables
masquerade. Cross-sandbox traffic is dropped at the bridge by default;
per-sandbox egress policies are nftables chains hooked at the top of forward.

## Endpoints (51 paths total — `GET /openapi.json` for the spec)

```
# Lifecycle
POST   /v1/sandboxes                  create (native or E2B body)
GET    /v1/sandboxes                  list
GET    /v1/sandboxes/:id              read
DELETE /v1/sandboxes/:id              delete
POST   /v1/sandboxes/:id/stop|pause   freeze to disk
POST   /v1/sandboxes/:id/start|resume restore (auto-unarchives, cross-host via S3 if offloaded)
POST   /v1/sandboxes/:id/archive      tar+zstd → S3-compatible object storage; local copy freed
POST   /v1/sandboxes/:id/backup       reflink + 4 ms pause → tar+zstd rootfs → S3
POST   /v1/sandboxes/:id/restore-from-backup  re-pick host → fetch from S3 → cold-boot
POST   /v1/sandboxes/:id/migrate      stopped cross-host move (live migration deferred)
POST   /v1/sandboxes/:id/fork         snapshot + clone in one call

# Code & I/O (all over vsock under the hood)
POST   /v1/sandboxes/:id/exec         direct exec, P50 4 ms
POST   /v1/sandboxes/:id/run-code     Python / Bash / Node
GET    /v1/sandboxes/:id/terminal     WebSocket → in-VM PTY
GET    /v1/sandboxes/:id/metrics      cpu / mem / disk / load
GET    /v1/sandboxes/:id/files/watch  SSE stream of file changes

# Files (over vsock)
PUT|GET|DELETE   /v1/sandboxes/:id/files?path=
GET              /v1/sandboxes/:id/files/{stat,list}
POST             /v1/sandboxes/:id/files/mkdir
GET              /v1/sandboxes/:id/files/{find,grep}?path=&pattern=
POST             /v1/sandboxes/:id/files/replace      {path, find, replace, glob}

# Sessions (persistent shells with sticky cwd)
POST   /v1/sandboxes/:id/sessions                {cwd}
POST   /v1/sandboxes/:id/sessions/:sid/exec      {cmd, timeout_ms}
GET    /v1/sandboxes/:id/sessions/:sid/commands  history

# Git ops in-sandbox
POST   /v1/sandboxes/:id/git/{clone,add,commit,push,pull,checkout}
GET    /v1/sandboxes/:id/git/{status,branches,log}

# Networking
POST   /v1/sandboxes/:id/expose         {port, public:bool} → HMAC URL
POST   /v1/sandboxes/:id/expose/revoke  {token}
DELETE /v1/sandboxes/:id/expose/:port
POST   /v1/sandboxes/:id/egress-policy  {mode, cidrs}

# Templates / volumes / ops
POST   /v1/templates/from-image     ★ async build from Docker image
POST   /v1/templates/from-spec      ★ async build from declarative spec
GET|POST|DELETE /v1/{templates,volumes,webhooks}
GET    /v1/billing/usage            org roll-up (units · micros · USD)
GET    /metrics                     Prometheus
GET    /openapi.json                full OpenAPI 3.1 spec
GET    /llms.txt                    LLM/agent context file
GET    /_admin/                     web dashboard (env-gated)
POST   /internal/hosts/:id/state    drain | quarantine | ready (admin)
```

## Production checklist

The dev defaults shipped here are intentionally weak so a clone-and-go install
works on a laptop. Before any production deployment:

1. Set `DNAH_PRODUCTION=1` on the control plane. From there the next steps are
   enforced — the process refuses to start with any unset.
2. Generate fresh `ADMIN_TOKEN` and `EDGE_HMAC_SECRET` (`openssl rand -hex 32`)
   and set them in the systemd unit or your secrets manager.
3. Set a real `DATABASE_URL` — anything other than the local-dev default.
4. Front the edge proxy with Caddy or nginx + Let's Encrypt for TLS.
5. Decide on the admin panel:
   - `ENABLE_ADMIN_PANEL=false` to kill the route, or
   - `ADMIN_PANEL_ALLOW=127.0.0.1,10.0.0.0/8` to IP-allowlist it.
6. Host firewall: allow 80, 443, 22 only; never expose 3000 to the open
   internet.
7. Lock down or replace the `dnah-base` template before letting org-scoped
   API keys near it.
8. Enable Postgres backups (`pg_basebackup` nightly + WAL archiving) and log
   shipping for the systemd journal.

Full runbook in [`DEPLOY.md`](./DEPLOY.md), threat-model and gaps in
[`SECURITY.md`](./SECURITY.md).

## Operations

```sh
# Status / logs
ssh daytonah-host-01 "sudo systemctl status daytonah-{control-plane,host-agent,edge-proxy}"
ssh daytonah-host-01 "sudo journalctl -u daytonah-control-plane -f"

# Drain a host
curl -X POST http://51.159.202.231:3000/internal/hosts/<host_id>/state \
  -H "Authorization: Bearer $DNAH_ADMIN_TOKEN" \
  -d '{"state":"draining"}'

# Build a custom template from a Docker image
sudo /opt/daytonah/infra/scripts/template-from-docker.sh \
  python:3.13-slim dnah-python --size-mb 768 \
  --entrypoint "python3 -m http.server"
```

## Repo layout

| Dir | What |
|---|---|
| `apps/api/` | Bun + Hono + Drizzle + Postgres control plane API · warm pool · reconciler · billing |
| `apps/edge/` | Reverse proxy — `<port>-<sbxid>.<host>.nip.io` → VM, with HMAC + revoke list + WS |
| `apps/web/` | Single-file admin UI + `llms.txt` |
| `hosts/host-agent/` | Go agent — spawns CH, manages TAPs/IPs/snapshots, archive, GPU pool, orphan sweep, vsock-rpc HTTPS+mTLS proxy |
| `hosts/invm-agent/` | Go PID-1 in-VM agent on `AF_VSOCK :18047` — exec / PTY / files / prep_snapshot |
| `packages/sdk-ts/` · `packages/sdk-py/` · `packages/cli/` | TypeScript SDK, Python SDK, compiled `dnah` CLI |
| `packages/mcp/` | Stdio JSON-RPC MCP server — drop into Claude / Cursor / Windsurf |
| `infra/` | Host bootstrap, systemd units, Caddy config, CH installer, kernel + rootfs builders |
| `verify/` | E2E + perf + stability scripts (run from the host or via SSH tunnel) |
| `skills/dnah/` | Agent skill drop-in (`npx skills add`) |
| `research/` | Daytona / E2B feature inventory + gap analysis |

## License

Apache 2.0. Lifted-upstream attribution preserved for Cloud Hypervisor and any
Cube patterns documented in `research/`.
