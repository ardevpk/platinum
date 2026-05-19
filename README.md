<p align="center">
  <img src="dnah-cover.png" alt="DaytoNah" width="100%" />
</p>

<h1 align="center">DaytoNah</h1>

<p align="center">
  <b>Hardware-isolated sandboxes for developers and AI agents.</b><br/>
  Bare-metal · self-hosted · one Cloud Hypervisor microVM per sandbox.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#performance">Performance</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#features">Features</a> ·
  <a href="#lifecycle">Lifecycle</a> ·
  <a href="#security--transparency">Security</a> ·
  <a href="DEPLOY.md">Deploy</a>
</p>

---

DaytoNah is a drop-in for [E2B](https://e2b.dev/), [Daytona](https://daytona.io/), and [Modal](https://modal.com/) you run on your own metal. Each sandbox is a [Cloud Hypervisor](https://www.cloudhypervisor.org/) microVM on stock KVM — the boundary is the hypervisor, not a container runtime. Control plane is one Bun process. Host agent is one Go binary. In-VM agent is a 2.8 MB static Go daemon next to whatever PID 1 your image expects.

### Small enough to hold in your head

| Component | Lines | Form |
|---|---:|---|
| Control plane (Bun + Hono + Drizzle, single process) | **8.8 k TS** | one binary |
| Host agent (Go, root, one per sandbox host) | **3.9 k Go** | one binary |
| Edge proxy (per-host reverse proxy, HMAC preview URLs) | **0.4 k TS** | one binary |
| In-VM agent (vsock RPC for exec/files/snapshot) | **0.5 k Go** | one binary, 2.8 MB static |
| **Total product code** | **≈ 13.6 k** | 4 binaries |
| End-to-end test scripts (one PASS/FAIL per behaviour) | 4.7 k bash | reproducible |

No queue broker, no service mesh, no Kubernetes. Postgres is the queue (`FOR UPDATE SKIP LOCKED`), `cp --reflink=auto` is the storage system, `systemd-run --scope` is the per-VM isolation. The whole product fits in [`apps/`](apps/) + [`hosts/`](hosts/) — about a day of reading.

```bash
$ time curl -X POST https://api.example.com/v1/sandboxes \
       -H "Authorization: Bearer $DNAH_TOKEN" \
       -d '{"template":"dnah-base","type":"ephemeral","region":"fr-par"}'
{"id":"sbx_01KRG…","state":"running","warm":true}
real    0m0.014s
```

## Performance

`verify/perf-quick.sh` on Scaleway PAR2 `EM-B130E-NVMe-64G` (6c AMD EPYC, 60 GB DDR5, NVMe RAID). Numbers are host-side, reproducible — run the script yourself.

| Path | P50 | P95 |
|---|---:|---:|
| Warm allocation (pool claim) | **14 ms** | 24 ms |
| Cold spawn (reflink · TAP · CH boot · vsock RPC up) | **98 ms** | 313 ms |
| First exec, warm path end-to-end | **22 ms** | 39 ms |
| `/exec` roundtrip (vsock framed-JSON) | **4 ms** | 5 ms |
| Resume from stop-snap | **309 ms** | — |
| Restore from signed snapshot (Ed25519 verify · CH `--restore`) | **1.0 s** | — |
| Fork (snapshot + clone, both legs vsock) | **66 ms** | — |
| 100× sequential, pool refilling | **26.3 sbx/s** | — |

Real workload — Suna `kortix/computer:0.8.44` (13.6 GB image → 18 GiB ext4): warm-claim → `/kortix/health=200` in **~860 ms** end-to-end. Pool exhaustion is the honest limit — ~26 sbx/s sustained, ~1 sbx/s if you outrun cold spawn.

## Quick start

### Get a token

Dashboard → **Account → API keys**, copy the `dnah_live_…` (shown once).

### Use the SDK

```bash
npm i @daytonah/sdk     # or:  pip install daytonah-sdk
```

```ts
import { DaytoNah, Template } from "@daytonah/sdk";

const dn = new DaytoNah({ url: process.env.DNAH_API_URL!, token: process.env.DNAH_TOKEN! });

const sbx = await dn.sandboxes.create({
  template: "dnah-base",
  type:     "ephemeral",       // auto-stop 15 min · archive 7 d · delete 30 d
  ram_mb:   256,
  region:   "fr-par",          // optional pin
});
await sbx.waitRunning();

await sbx.exec(["uname", "-a"]);                       // ~4 ms in-guest
await sbx.runCode("print(2+2)", { lang: "python" });

const snap  = await sbx.snapshot();                    // signed Ed25519
const clone = await sbx.fork();                        // ~66 ms

const vol = await dn.volumes.create({ size_gb: 10 });
await vol.attach(sbx.id, "/data");                     // hot-attach ~300 ms

await sbx.delete();
```

**E2B drop-in:** set `E2B_API_URL=$DNAH_API_URL` + `E2B_API_KEY=$DNAH_TOKEN` — the upstream `@e2b/code-interpreter` SDKs work unchanged.

### Add a sandbox host from the dashboard

Super-admin → **Cluster → + add host** → mint a one-time bootstrap token → on a fresh Ubuntu 24.04 box with `/dev/kvm`:

```bash
curl -fsSL https://api.example.com/install.sh | sudo bash -s -- htok_… https://api.example.com
```

Host self-registers within ~5 s. Provider-managed via Scaleway bare-metal: design in [`docs/SCALEWAY-INTEGRATION.md`](docs/SCALEWAY-INTEGRATION.md).

### Stand up your own cluster

```bash
# 1. clone + bootstrap (installs Postgres, nft, KVM, Bun; generates a per-host
#    DB password into /etc/dnah/postgres-password; configures grub/sysctl)
git clone https://github.com/kubet/daytonah /opt/daytonah
cd /opt/daytonah
sudo bash infra/01-bootstrap.sh
sudo reboot

# 2. after reboot — verify hardening took effect, then bring up networking
#    + cloud-hypervisor + virtiofsd
sudo bash infra/02-verify.sh
sudo bash infra/03-network.sh
sudo bash infra/ch/install.sh

# 3. apply the schema
sudo bash infra/migrate.sh

# 4. write the per-deployment env file (template inside each .service file)
sudo install -d -m 0750 -o root -g root /etc/dnah
# … fill in /etc/dnah/control-plane.env, /etc/dnah/edge-proxy.env, /etc/dnah/host-agent.env …

# 5. install + start the services
sudo cp infra/systemd/*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now daytonah-network daytonah-control-plane \
                            daytonah-host-agent daytonah-edge-proxy
```

Full guide + split-box topology + Caddy/TLS in [`DEPLOY.md`](DEPLOY.md).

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

**Guest data plane:** `AF_VSOCK :18047` for in-VM control RPC (exec, exec sessions, snapshot, port watch — no TCP path to the agent, so the L2 neighbour can't reach it). `virtio-blk` for the rootfs + hot-attached volumes (live `add-disk`, image_type=raw). `virtio-net` on `dnah-br0`. **`virtio-fs` per-sandbox share** mounted at `/mnt/dnah-share` in the guest, backed by host directory `<jailDir>/share`, served by `virtiofsd` — `/v1/sandboxes/:id/share/{list,stat,get,put,mkdir,delete}` hits this directly and skips vsock entirely (large files go through host page cache, not framed-JSON).
**Storage:** XFS reflinks — per-VM rootfs is `cp --reflink=auto`, O(1). KSM dedupes identical guest pages.
**Networking:** `dnah-br0` bridge in `10.42.0.0/16`. nftables masquerade out, per-sandbox egress chains, cross-sandbox L2 drop.
**Scale:** per-host warm pools · per-region scheduler shards · S3-backed archive for cross-host portability · `DNAH_CPU_OVERCOMMIT` (default 20×).

## Security & transparency

Full threat model in [`SECURITY.md`](SECURITY.md). The numbers above are reproducible and the security claims are verifiable — **we publish the test methodology**, not just the conclusions. Every script under [`verify/`](verify/) is what we run ourselves.

| Surface | Protection |
|---|---|
| Public API | Caddy `:443` → Bun `:3000` · auto Let's Encrypt |
| Auth | argon2id · sliding cookie sessions · per-user `dnah_live_…` keys · ADMIN_TOKEN (fail-closed under `DNAH_PRODUCTION=1`) |
| Signup | 4 modes (`open` / `allowlist` / `invite-only` / `closed`) · invite-only verifies the code, not just email |
| Org isolation | Every sandbox / template / volume / API key carries `org_id` — verified end-to-end on 21 endpoints |
| CP → host RPC | nft IP-allowlist · TLS server cert · mTLS client cert · bearer · per-request `sbx_<ulid>` scope |
| Preview URLs | HMAC-SHA256, per-`(sandbox, port)` generation · revoke bumps generation → old tokens 401 |
| Snapshots | Ed25519-signed manifest verified before `/restore` (`DNAH_SIG_REQUIRED=1`) · rotation-tolerant via `kid` |
| Webhooks | Outbound HMAC-SHA256 `x-dnah-signature` · delivery log + retry loop (5 attempts, exp backoff → dead-letter) |
| Host bootstrap | One-time `htok_…` tokens, sha256-hashed at rest, single-use, 1h TTL · admin-only |
| In-VM | `AF_VSOCK` only — neighbour sandbox can't reach the agent · path-traversal sanitised · env-var newline injection guarded |

### Published methodology

```bash
verify/p2-hosts-and-types-e2e.sh        # 102 checks — host bootstrap · type · activity tracking · reconciler edges
verify/p3-virtiofs-share-e2e.sh         # virtio-fs share — 100 MiB round-trip · pause-survival · traversal
verify/p1-wave5-tenant-isolation-e2e.sh # cross-org rejection on every endpoint (21/21)
verify/p1-wave6-s3-archive-e2e.sh       # archive → S3 → simulate host loss → resume cross-host
verify/p1-wave7-continuous-backup-e2e.sh # backup running VM · kill -9 CH · /restore-from-backup
verify/p1-wave8-bounty-audit.sh         # port scan · token forgery · vsock-rpc L4 drop
verify/spec-audit.sh                    # one PASS/FAIL per trial-spec bullet
verify/perf-quick.sh                    # warm-claim P50/P95
verify/perf-breakdown.sh                # per-phase: reflink · TAP · CH boot · vsock RPC
verify/stability-e2e.sh                 # burst churn
```

If you find a regression we missed, the script that should have caught it is on disk — file an issue.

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
| Webhook delivery log + retry | ✅ | ✅ | ✅ | ✅ exp backoff |
| Cross-host archive offload (S3) | ✅ | ✅ | ✅ | ✅ any S3-compatible (Scaleway · R2 · MinIO · AWS) |
| Continuous backup of running VM | ✅ hourly | partial | ✅ | ✅ 4 ms pause |
| Restore from S3 on host loss | ✅ | — | ✅ | ✅ |
| Fork (snapshot + clone) | 🟡 | 🟡 | 🟡 | ✅ ~66 ms |
| Signed snapshots (Ed25519) | — | — | — | ✅ |
| Hot volume attach (virtio-blk add-disk) | — | — | partial | ✅ ~300 ms |
| Host↔guest shared FS (virtio-fs) | — | — | — | ✅ per-sandbox at `/mnt/dnah-share` |
| Ephemeral or persistent lifecycle | ✅ | ✅ | ✅ | ✅ `type:` field |
| Add hosts from dashboard | partial | — | n/a | ✅ bootstrap-token + /install.sh |
| Per-sandbox egress firewall (CIDR) | ✅ | ✅ SNI | partial | ✅ nftables |
| MCP server (stdio JSON-RPC) | ✅ | ✅ | ✅ | ✅ — 20 tools |
| OpenAPI 3.1 · `llms.txt` · agent skill | ✅ | partial | partial | ✅ all three |
| Multi-tenant org isolation, every endpoint | ✅ | ✅ | ✅ | ✅ (21/21 verified) |

## Lifecycle

`type` at create. Pure conveniences over `auto_stop_minutes` / `auto_archive_days` / `auto_delete_days` — explicit values always win.

| `type` | auto_stop | auto_archive | auto_delete |
|---|---:|---:|---:|
| `persistent` (default) | 0 | 0 | 0 |
| `ephemeral` | 15 min idle | 7 d stopped | 30 d archived |

Auto-stop ticks from `last_activity_at`. Activity = any route that touches the guest (`/exec`, `/run-code`, `/files/*`, `/sessions/:sid/exec`, `/git/*`, `/metrics`, `/terminal`, `/snapshot`, `/ssh-keys`); detail reads, listings and admin dashboards don't count. Reconciler 10s loop: `auto-stop` from `running` only, `auto-archive` from `stopped`, `auto-delete` from `archived`. Pool VMs are immune. Covered end-to-end in [`verify/p2-hosts-and-types-e2e.sh`](verify/p2-hosts-and-types-e2e.sh) (102 checks).

## Repo

```
apps/api/          Bun + Hono + Drizzle + Postgres control plane (26 files · 8.8 k LOC)
apps/edge/         Per-host reverse proxy (HMAC tokens · WS upgrade) (1 file · 0.4 k LOC)
apps/web/          React dashboard + operator/admin panel (single file, no build step)
hosts/host-agent/  Go — CH lifecycle · TAP · snapshot · archive · volume · GPU · vsock-rpc proxy (8 files · 3.9 k LOC)
hosts/invm-agent/  Go (2.8 MB) — exec · PTY · files · snapshot via AF_VSOCK (0.5 k LOC)
packages/          sdk-ts · sdk-py · cli · mcp
infra/             bootstrap · verify · network · CH install · Caddyfile · systemd units
verify/            e2e + perf + stability + security scripts (4.7 k LOC, all reproducible)
docs/              quickstart · sandboxes · templates · networking · git · sdks · LIMITATIONS · SCALEWAY-INTEGRATION
skills/dnah/       Agent skill drop-in
```

See [`docs/POSITIONING.md`](docs/POSITIONING.md) for where DaytoNah sits in the sandbox-cloud market and the use cases it's built for.

Apache 2.0. Upstream attribution preserved for Cloud Hypervisor, virtiofsd, and the Linux microVM kernel.
