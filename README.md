<h1 align="center">DaytoNah</h1>

<p align="center">
  <b>Hardware-isolated sandboxes for developers and AI agents.</b><br/>
  Bare-metal, self-hosted, microVM-per-sandbox. <b>14 ms warm-start</b> · 4 ms exec roundtrip · cross-host snapshot/restore.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#performance">Performance</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#features">Features</a> ·
  <a href="#lifecycle">Lifecycle</a> ·
  <a href="DEPLOY.md">Deploy</a> ·
  <a href="SECURITY.md">Security</a>
</p>

---

DaytoNah is a drop-in for [E2B](https://e2b.dev/), [Daytona](https://daytona.io/), and [Modal](https://modal.com/) you run on your own metal. Each sandbox is a [Cloud Hypervisor](https://www.cloudhypervisor.org/) microVM on stock KVM. Control plane is one Bun process, host agent is one Go binary, in-VM agent is a 2.8 MB static Go daemon next to whatever PID 1 your image expects.

```bash
$ time curl -X POST https://api.example.com/v1/sandboxes \
       -H "Authorization: Bearer $DNAH_TOKEN" \
       -d '{"template":"dnah-base","type":"ephemeral","region":"fr-par"}'
{"id":"sbx_01KRG…","state":"running","warm":true}
real    0m0.014s
```

That's the warm path — a Postgres row flip claiming a pool VM. Cold spawn (pool empty) is **98 ms P50**.

## Why DaytoNah

| | |
|---|---|
| **Real isolation** | One Cloud Hypervisor microVM per sandbox. KVM is the boundary. Not gVisor, not Firecracker-in-a-container, not a chroot. |
| **No kernel mods** | Stock distro kernel. Secure Boot works. |
| **vsock-only guest** | The in-VM agent listens on `AF_VSOCK` only — neighbour sandbox can't reach it. |
| **Cross-host by default** | Pause in one host, resume on another. Continuous backup with a 4 ms pause window. Auto-pinned to original host on unarchive (CPU-flag safe across heterogeneous fleets). |
| **Multi-region** | Templates + sandboxes pin a `region`. Scheduler shards, warm pool filters. |
| **Signed snapshots** | Ed25519 over `(sandbox_id, snapshot_id, manifest_hash, size, ts)`. Restore rejects unsigned / tampered. Public key at `/.well-known/dnah-snapshot-key.json`. |
| **Hot volumes** | `POST /v1/volumes/:id/attach` does virtio-blk add-disk + guest mount in ~300 ms. Detach flushes through host page cache before yanking. |
| **Ephemeral or persistent** | Pick `type` at create; ephemeral defaults to Daytona's 15 min idle / 7 d archive / 30 d delete. |
| **Add a host from the dashboard** | Mint a one-time bootstrap token, paste `curl /install.sh \| sudo bash -s -- <TOKEN>` on a fresh Ubuntu box, host self-registers. |
| **Daytona / E2B SDK parity** | Their SDKs work unchanged. We accept E2B's `templateID` body, ship `/pause`, `/resume`, `/files/watch`, `/sessions`, `/git/*`. |
| **Agent-native** | OpenAPI 3.1, `llms.txt`, MCP server, Claude Code skill — `npx skills add daytonah/dnah`. |
| **Self-hostable** | Apache 2.0. Single clone. `infra/01-bootstrap.sh` → ~30 minutes to a running cluster. |

## Performance

Host-side, `verify/perf-quick.sh` on Scaleway PAR2 `EM-B130E-NVMe-64G` (6c AMD EPYC, 60 GB DDR5, NVMe RAID).

| Path | What's happening | P50 | P95 |
|---|---|---:|---:|
| **Warm allocation** | Pool claim — Postgres row flip, no spawn | **14 ms** | 24 ms |
| **Cold spawn** | Reflink rootfs · TAP · CH boot · vsock RPC up | **98 ms** | 313 ms |
| **First exec (warm)** | `POST /sandboxes` → `/:id/exec` exit_code=0 | **22 ms** | 39 ms |
| **`/exec` roundtrip** | Framed-JSON RPC over CH's vsock | **4 ms** | 5 ms |
| **`/start` resume from stop-snap** | Memory + disk restore, identity preserved | **309 ms** | — |
| **Restore from named snapshot** | Verify Ed25519 sig · CH `--restore` · resume | **1.0 s** | — |
| **Fork** (snapshot + clone) | Both legs via vsock | **66 ms** | — |
| **100× sequential** | Pool refills between iterations | **26.3 sbx/s** | — |
| **In-VM disk write** | `dd bs=1M count=64` virtio-blk + ext4 | **574 MB/s** | — |
| **KSM dedup, 60 clones same parent** | Resident per VM vs 4 GiB nominal | **~500 MB** | — |

Real workload — Suna `kortix/computer:0.8.44` (13.6 GB image → 18 GiB ext4): warm-claim → `/kortix/health=200` in **~860 ms** end-to-end. Pool exhaustion is the honest limit (~26 sbx/s sustained, drops to ~1 sbx/s on cold).

## Quick start

### 1 · Get a token

Dashboard → **Account → API keys**, copy the `dnah_live_…` (shown once). Need a shared workspace? **Account → Organizations → create + switch**.

### 2 · Use the SDK

```bash
npm i @daytonah/sdk     # or:  pip install daytonah-sdk
```

```ts
import { DaytoNah, Template } from "@daytonah/sdk";

const dn = new DaytoNah({ url: process.env.DNAH_API_URL!, token: process.env.DNAH_TOKEN! });

const sbx = await dn.sandboxes.create({
  template: "dnah-base",
  type:     "ephemeral",       // auto-stop 15 min idle · auto-archive 7d · auto-delete 30d
  ram_mb:   256,
  region:   "fr-par",          // optional pin
  env:      { OPENAI_API_KEY: process.env.OPENAI_API_KEY! },
});
await sbx.waitRunning();

const { stdout } = await sbx.exec(["uname", "-a"]);   // ~4 ms in-guest
await sbx.runCode("print(2+2)", { lang: "python" });

const snap  = await sbx.snapshot();                    // signed Ed25519
const clone = await sbx.fork();                        // ~66 ms

const vol = await dn.volumes.create({ size_gb: 10 });
await vol.attach(sbx.id, "/data");                     // hot-attach ~300 ms

await sbx.delete();
```

**E2B drop-in:** set `E2B_API_URL=$DNAH_API_URL` + `E2B_API_KEY=$DNAH_TOKEN` — the upstream `@e2b/code-interpreter` SDKs work unchanged.

### 3 · Build a custom template

```ts
const tpl = await Template
  .fromPythonImage("3.13-slim")
  .pipInstall(["pandas", "fastapi", "uvicorn"])
  .copy("app.py", "/app/app.py")
  .entrypoint("uvicorn app:app --host 0.0.0.0 --port 8000")
  .readyCmd("curl -fsS http://127.0.0.1:8000/health")
  .region("fr-par")
  .build(dn, { name: "my-agent" });
```

### 4 · Add a sandbox host from the dashboard

Super-admin → **Cluster → + add host** → mint a one-time bootstrap token → on a fresh Ubuntu 24.04 box with `/dev/kvm`:

```bash
curl -fsSL https://api.example.com/install.sh | sudo bash -s -- htok_… https://api.example.com
```

Host self-registers within ~5 s. (Provider-managed via Scaleway bare-metal: design in [`docs/SCALEWAY-INTEGRATION.md`](docs/SCALEWAY-INTEGRATION.md).)

### 5 · Stand up your own cluster

```bash
git clone https://github.com/kubet/daytonah /opt/daytonah
cd /opt/daytonah/infra
sudo ./01-bootstrap.sh && sudo reboot
sudo ./02-verify.sh && sudo ./03-network.sh && sudo ./ch/install.sh
```

Full guide + split-box topology in [`DEPLOY.md`](DEPLOY.md).

## Architecture

```
┌──────────────────── CP box ────────────────────┐
│  Caddy :443 ──TLS──▶ Bun control plane :3000   │
│   ├─ scheduler (capacity + region/zone)        │
│   ├─ warm pool (per-host snapshot templates)   │
│   ├─ reconciler · billing · webhook retry loop │
│   ├─ snapshot signer (Ed25519, JWK published)  │
│   └─ Postgres (orgs · sandboxes · audit · …)   │
└────┬───────────────────────────────────────────┘
     │ HTTPS · mTLS · nft IP-allowlist
┌────▼─────────────────────────── sandbox host ──┐
│  edge-proxy :80 — <port>-<sbx>.sbx.<dom>       │
│  host-agent (Go, root) — spawns cloud-hyper-   │
│   visor per sandbox · TAP/IP on dnah-br0       │
│   (10.42/16) · XFS reflink + KSM · S3 archive  │
│   + hot volume attach · GPU VFIO passthrough · │
│   vsock-rpc proxy :18048 (TLS+mTLS+bearer)     │
│                                                │
│  cloud-hypervisor → AF_VSOCK :18047 →          │
│  invm-agent (Go, 2.8 MB) next to image's PID 1 │
└────────────────────────────────────────────────┘
```

**Storage:** XFS reflinks — per-VM rootfs is `cp --reflink=auto`, O(1). KSM dedupes identical guest pages — density scales with sandbox similarity.
**Networking:** `dnah-br0` bridge in `10.42.0.0/16` (~65k IPs). nftables masquerade out, per-sandbox egress chains, cross-sandbox L2 drop.
**Scale:** per-host warm pools · per-region scheduler shards · S3-backed archive for cross-host portability · `DNAH_CPU_OVERCOMMIT` (default 20×) for density.

## Features

| | Daytona | E2B | Modal | DaytoNah |
|---|:-:|:-:|:-:|:-:|
| Templates from Docker image, async build | ✅ | ✅ | ✅ | ✅ |
| Declarative `Template().pipInstall().build()` | ✅ | ✅ | ✅ | ✅ |
| Region pin (templates + sandboxes) | ✅ | ✅ | ✅ | ✅ |
| Persistent shell sessions, sticky cwd | ✅ | — | — | ✅ |
| In-sandbox git ops | ✅ | ✅ | — | ✅ |
| FS find / grep / replace / watch (SSE) | ✅ | partial | — | ✅ |
| Per-sandbox CPU / mem / disk metrics | partial | ✅ | ✅ | ✅ |
| Lifecycle webhooks, HMAC-signed | ✅ Svix | ✅ | ✅ | ✅ |
| Webhook delivery log + retry | ✅ | ✅ | ✅ | ✅ (5 attempts, exp backoff) |
| Cross-host archive offload (S3) | ✅ | ✅ | ✅ | ✅ |
| Continuous backup of running VM | ✅ hourly | partial | ✅ | ✅ (4 ms pause) |
| Restore from S3 on host loss | ✅ | — | ✅ | ✅ |
| Fork in one call (snapshot + clone) | 🟡 | 🟡 | 🟡 | ✅ ~66 ms |
| Signed snapshots (Ed25519) | — | — | — | ✅ |
| Hot volume attach (virtio-blk add-disk) | — | — | partial | ✅ ~300 ms |
| Ephemeral or persistent lifecycle | ✅ | ✅ timeoutMs | ✅ | ✅ `type:` field |
| Add hosts from dashboard | partial | — | n/a | ✅ bootstrap-token + /install.sh |
| Per-sandbox egress firewall (CIDR) | ✅ | ✅ SNI | partial | ✅ nftables |
| Preview URLs, revocable HMAC tokens | partial | partial | ✅ | ✅ generation-bumped |
| MCP server (stdio JSON-RPC) | ✅ | ✅ | ✅ | ✅ — 20 tools |
| OpenAPI 3.1 · `llms.txt` · agent skill | ✅ | partial | partial | ✅ all three |
| Multi-tenant org isolation, every endpoint | ✅ | ✅ | ✅ | ✅ (21/21 verified) |

## Lifecycle

Two types control auto-pause / archive / delete. Specify at create; pure conveniences over the underlying `auto_stop_minutes` / `auto_archive_days` / `auto_delete_days` columns — explicit values always win.

| Type | auto_stop | auto_archive | auto_delete |
|---|---:|---:|---:|
| `persistent` (default) | 0 — never | 0 | 0 |
| `ephemeral` | **15 min idle** | **7 d stopped** | **30 d archived** |

The auto-stop timer ticks from `last_activity_at`, falling back to `created_at` if the sandbox never saw user activity. **Activity = any route that touches the guest**:

| Resets timer | Doesn't reset |
|---|---|
| `/exec` `/run-code` `/files/*` `/sessions/:sid/exec` `/git/*` `/metrics` `/terminal` `/snapshot` `/ssh-keys` | `GET /:id` (detail read) · `GET /sandboxes` (list) · `/snapshots` list · `/billing/usage` · webhook deliveries scrape · admin/operator panels |

**Reconciler precedence** (10s loop): `auto-stop` fires from state=`running` only; `auto-archive` from `stopped`; `auto-delete` from `archived`. Pool VMs (`metadata.pool='true'`) are immune from auto-stop even when `auto_stop_minutes > 0`. State changes mid-flight (`stopping`/`resuming`/`failed-start`) are left alone.

## Dashboard

Single React app at `/dashboard`, cookie auth.

| Tab | Surfaces |
|---|---|
| **Sandboxes** | List · spawn (region + persistent/ephemeral picker) · shell · ports · snapshot modal · fork · pause/resume · delete |
| **Templates** | Scope (global / this org / other org) · build from Docker / spec · region badge |
| **Volumes** | Create · hot-attach modal (filters to same-host running sandboxes) · detach · delete |
| **Webhooks** | Subscribe · deliveries modal (real-time HTTP code/error/payload, retry-now button) |
| **Billing** | Per-org last-24h roll-up (cpu·sec · ram·MB·sec · USD) |
| **Account** | Profile · password · API keys (mint/revoke) · org members + invites · org switcher |
| **Cluster** (admin) | Host fleet · state controls · **+ add host** (bootstrap token + install command) · **buy scaleway** · active tokens |

## Verification

Every shipped feature has an e2e check under `verify/`:

```bash
verify/p2-hosts-and-types-e2e.sh      # 102 checks — host bootstrap + type + activity tracking + reconciler edge cases
verify/spec-audit.sh                  # one PASS/FAIL per trial-spec bullet
verify/perf-quick.sh                  # warm-claim P50/P95
verify/perf-breakdown.sh              # per-phase: reflink · TAP · CH boot · vsock RPC
verify/stability-e2e.sh               # burst churn
verify/p1-wave5-tenant-isolation-e2e.sh    # cross-org rejection on every endpoint (21/21)
verify/p1-wave6-s3-archive-e2e.sh          # archive → S3 → simulate host loss → resume cross-host
verify/p1-wave7-continuous-backup-e2e.sh   # backup running VM · kill -9 CH · /restore-from-backup
verify/p1-wave8-bounty-audit.sh            # port scan · token forgery · vsock-rpc L4 drop
```

Live: `GET /health`, `GET /metrics` (Prometheus).

## Security

Full threat model in [`SECURITY.md`](SECURITY.md).

| Surface | Protection |
|---|---|
| Public API | Caddy `:443` → Bun `:3000` · auto Let's Encrypt |
| Auth | argon2id passwords · sliding cookie sessions · per-user `dnah_live_…` keys · ADMIN_TOKEN (fail-closed under `DNAH_PRODUCTION=1`) |
| Signup | 4 modes (`open`/`allowlist`/`invite-only`/`closed`) · invite-only verifies the code, not just email |
| Org isolation | Every sandbox / template / volume / API key carries `org_id` · cookie-session admins scope to active org |
| CP → host RPC | nft IP-allowlist · TLS server cert · mTLS client cert · bearer · per-request `sbx_<ulid>` scope |
| Preview URLs | HMAC-SHA256, per-`(sandbox, port)` generation · revoke bumps generation → old tokens 401 |
| Snapshots | Ed25519-signed manifest verified before `/restore` (`DNAH_SIG_REQUIRED=1`) · rotation-tolerant via `kid` |
| Webhooks | Outbound HMAC-SHA256 `x-dnah-signature` · delivery log + retry loop |
| Host bootstrap | One-time `htok_…` tokens, sha256-hashed at rest, single-use, 1h TTL default · admin-only |
| In-VM | `AF_VSOCK` only · path-traversal sanitised · env-var newline injection guarded |

## Repo

```
apps/api/        Bun + Hono + Drizzle + Postgres control plane
apps/edge/       Per-host reverse proxy (HMAC tokens · WS upgrade)
apps/web/        React dashboard (single file, no build step) + admin panel
hosts/host-agent/  Go — CH lifecycle · TAP/snapshot/archive/volume/GPU · vsock-rpc proxy
hosts/invm-agent/  Go (2.8 MB) — exec · PTY · files · snapshot via AF_VSOCK
packages/{sdk-ts,sdk-py,cli,mcp}/  client libraries
infra/           01-bootstrap.sh · 02-verify.sh · 03-network.sh · ch/install.sh · Caddyfile · systemd units
verify/          15 e2e + perf + stability + security scripts
docs/            quickstart · sandboxes · templates · networking · git · sdks · LIMITATIONS · SCALEWAY-INTEGRATION
research/        22 design docs
skills/dnah/     Agent skill drop-in
```

Apache 2.0. Upstream attribution preserved for Cloud Hypervisor and any reference patterns in [`research/`](research/).
