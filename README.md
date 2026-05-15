<h1 align="center">DaytoNah</h1>

<p align="center">
  <b>Hardware-isolated sandboxes for developers and AI agents.</b><br/>
  Bare-metal, self-hosted, microVM-per-sandbox. <b>14 ms warm-start</b> · 4 ms exec roundtrip · cross-host snapshot/restore.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#performance">Performance</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#feature-parity">Features</a> ·
  <a href="DEPLOY.md">Deploy</a> ·
  <a href="SECURITY.md">Security</a>
</p>

---

DaytoNah is a drop-in for [E2B](https://e2b.dev/), [Daytona](https://daytona.io/), and [Modal](https://modal.com/) you run on your own metal. Each sandbox is a [Cloud Hypervisor](https://www.cloudhypervisor.org/) microVM on stock KVM — kernel CVE blast radius stops at the VM boundary, no out-of-tree drivers. Control plane is one Bun process, host agent is one Go binary, in-VM agent is a 2.8 MB static Go daemon that runs next to whatever PID 1 the image expects.

```bash
$ time curl -X POST https://api.example.com/v1/sandboxes \
       -H "Authorization: Bearer $DNAH_TOKEN" \
       -d '{"template":"dnah-base","ram_mb":256,"region":"fr-par"}'
{"id":"sbx_01KRG…","state":"running","host_id":"…","warm":true}
real    0m0.014s
```

That's the warm path: a row flip in Postgres claiming a pool VM. Cold spawn (when the pool is empty) is **98 ms P50** — reflink rootfs + TAP up + CH boot + vsock RPC up.

## Why DaytoNah

| | |
|---|---|
| **Real isolation** | One Cloud Hypervisor microVM per sandbox. KVM is the boundary. Not gVisor, not Firecracker-in-a-container, not a chroot. |
| **No kernel mods** | Stock distro kernel. No DKMS, no out-of-tree drivers. Boot the host with Secure Boot on. |
| **vsock-only guest** | The in-VM agent listens on `AF_VSOCK` only. A compromised sandbox can't reach its neighbour's `/exec` — no TCP, no bridge, no shared L2. |
| **Cross-host by default** | Pause in one host, resume on another. Continuous backup with a 4 ms pause window. Auto-pinned to the original host on unarchive (CPU-flag safe across heterogeneous fleets). |
| **Multi-region pin** | Templates and sandboxes carry a `region`. Scheduler shards. Warm pool filters per region. |
| **Signed snapshots** | Ed25519 over `(sandbox_id, snapshot_id, manifest_hash, size, ts)`. Restore verifies before booting. Public key at `/.well-known/dnah-snapshot-key.json`. |
| **Hot volumes** | `POST /v1/volumes/:id/attach` does CH virtio-blk add-disk + guest mount in ~300 ms. Detach flushes through host page cache before yanking. |
| **Daytona / E2B SDK parity** | Their SDKs work against DaytoNah unchanged. We accept E2B's `templateID` body shape and ship `/pause`, `/resume`, `/files/watch`, `/sessions`, `/git/*`, all of it. |
| **Agent-native** | Built-in MCP server, `llms.txt`, OpenAPI 3.1, Claude Code skill (`skills/dnah/`). One `npx skills add` and your agent has 20 sandbox tools. |
| **Self-hostable** | Apache 2.0, single git clone, `infra/01-bootstrap.sh`, ~30 minutes from bare Ubuntu to a running cluster. |

## Performance

Host-side (loopback to the CP), measured with `verify/perf-quick.sh` on Scaleway PAR2 `EM-B130E-NVMe-64G` (6c AMD EPYC 4245P, 60 GB DDR5, 2× 1 TB NVMe RAID1).

| Path | What's actually happening | P50 | P95 |
|---|---|---:|---:|
| **Warm allocation** | Pool claim — Postgres row flip, no spawn | **14 ms** | 24 ms |
| **Cold spawn** | Reflink rootfs · TAP · `cloud-hypervisor` boot · vsock RPC up | **98 ms** | 313 ms |
| **First exec (warm)** | `POST /sandboxes` → `POST /:id/exec` returning `exit_code=0` | **22 ms** | 39 ms |
| **`/exec` roundtrip** | Framed-JSON RPC over CH's vsock unix socket | **4 ms** | 5 ms |
| **`/start` resume from stop-snap** | Memory + disk restore, identity preserved (same IP/MAC/CID) | **309 ms** | — |
| **Restore from named snapshot** | Verify Ed25519 sig · CH `--restore` · resume | **1.0 s** | — |
| **Fork** (snapshot + clone) | Both legs via vsock | **66 ms** | — |
| **100× sequential** | Wall throughput, pool refills between iterations | **26.3 sbx/s** | — |
| **30× parallel cold spawns** | Wall to last completion (heavy 8 GiB image) | **5.2 s** | 6.9 s |
| **In-VM disk write** (`dd bs=1M count=64`) | virtio-blk + ext4 | **574 MB/s** | — |
| **KSM dedup, 60 clones same parent** | Resident per VM after dedup vs nominal 4 GiB | **~500 MB** | — |

### Real workload — `kortix/computer:0.8.44`

13.6 GB Suna image → 18 GiB ext4. End-to-end: `POST /v1/sandboxes` → wait `state=running` → wait `GET /kortix/health` returns `{"runtimeReady":true}`.

| | Result |
|---|---:|
| Template build (`podman pull` cached · tar extract · mkfs.ext4 18 GiB) | **~6 min** (one-shot) |
| Warm-pool snapshot template build (boot + s6 + readiness probe + snapshot) | **~40 s** (one-shot) |
| **Warm-claim → /kortix/health=200** (pool-fed) | **~860 ms** |
| **Cold-spawn → state=running** (no warm pool) | **~2 s** |
| **Cold-spawn → /kortix/health=200** (no pool, full snapshot mmap) | **~5 s** |
| Snapshot of fully-booted VM (8 GiB RAM dump) | **~1.2 s** on host |
| Pause / resume ack | **<300 ms** each direction |

Pool exhaustion is the honest limit: a 25-slot RAM-bound pool on a 60 GB box sustains 26 sbx/s warm; sustained burst above that drops to ~1 sbx/s as cold spawns serialise on TAP setup. See [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md).

## Quick start

### 1. Sign up + grab a token (UI)

Open the dashboard, click **Sign up**, give email + password. You're auto-dropped into a personal org as owner.
**Account → API keys**, mint a `dnah_live_…` token (shown once). Need a shared workspace? **Account → Organizations → create + switch**.

### 2. Use the SDK

```bash
npm i @daytonah/sdk     # or:  pip install daytonah-sdk
```

```ts
import { DaytoNah, Template } from "@daytonah/sdk";

const dn = new DaytoNah({ url: process.env.DNAH_API_URL!, token: process.env.DNAH_TOKEN! });

// Spawn — claims a warm pool VM, ~14 ms host-side
const sbx = await dn.sandboxes.create({
  template: "dnah-base",
  ram_mb:   256,
  env:      { OPENAI_API_KEY: process.env.OPENAI_API_KEY! },
  region:   "fr-par",         // optional pin
  auto_stop_minutes: 30,
});
await sbx.waitRunning();

// Exec over vsock — ~4 ms inside the guest
const { stdout } = await sbx.exec(["uname", "-a"]);

// Code interpreter — language inferred from sandbox
const rc = await sbx.runCode("print(2+2)", { lang: "python" });

// Snapshot, sign, fork
const snap  = await sbx.snapshot();    // signed Ed25519
const clone = await sbx.fork();         // ~66 ms

// Persistent storage
const vol = await dn.volumes.create({ size_gb: 10 });
await vol.attach(sbx.id, "/data");      // hot-attach, ~300 ms

await sbx.delete();
```

**E2B drop-in:** set `E2B_API_URL=$DNAH_API_URL` and `E2B_API_KEY=$DNAH_TOKEN` — the upstream `@e2b/code-interpreter` JS/Python SDKs work unchanged.

### 3. Build a custom template

```ts
const tpl = await Template
  .fromPythonImage("3.13-slim")
  .pipInstall(["pandas", "fastapi", "uvicorn"])
  .aptInstall(["curl"])
  .env("LOG_LEVEL", "info")
  .workdir("/app")
  .copy("app.py", "/app/app.py")
  .entrypoint("uvicorn app:app --host 0.0.0.0 --port 8000")
  .readyCmd("curl -fsS http://127.0.0.1:8000/health")
  .region("fr-par")           // pin the build host
  .build(dn, { name: "my-agent" });
```

### 4. Wire it into your agent

```bash
npx skills add daytonah/dnah   # adds skills/dnah/SKILL.md
```

Or use the MCP server directly — `packages/mcp/index.ts` is a stdio JSON-RPC MCP server with 20 tools (`sandbox_create`, `sandbox_exec`, `sandbox_fork`, `volume_attach`, …).

### 5. Stand up your own cluster

```bash
# Bare-metal Ubuntu 24.04 with /dev/kvm
git clone https://github.com/kubet/daytonah /opt/daytonah
cd /opt/daytonah/infra
sudo ./01-bootstrap.sh && sudo reboot
sudo ./02-verify.sh && sudo ./03-network.sh && sudo ./ch/install.sh
```

Full guide in [`DEPLOY.md`](DEPLOY.md), including the **split-box topology** (control plane on its own machine, N sandbox hosts) with mTLS-pinned vsock-RPC.

## Architecture

Two topologies — single-box co-locates everything; split-box puts the CP on its own machine and N sandbox hosts behind it.

```
┌─────────────────────────────── CP box ───────────────────────────────┐
│  Caddy :443  ──TLS──▶  Bun control plane :3000                       │
│                        ├─ scheduler (capacity + region/zone aware)   │
│                        ├─ warm pool (per-host snapshot templates)    │
│                        ├─ reconciler · billing · webhook retry loop  │
│                        ├─ admin panel /_admin/ (IP-allowlisted)      │
│                        ├─ snapshot signer (Ed25519, JWK published)   │
│                        └─ Postgres (orgs · sandboxes · audit · …)    │
└──────────────────────┬───────────────────────────────────────────────┘
                       │ HTTPS (mTLS · bearer · nft IP-allowlist)
                       │
┌──────────────────────▼─────────────────────────── sandbox host(s) ───┐
│  edge-proxy :80                                                      │
│    <port>-<sbx>.sbx.<your-domain>  ──HMAC + revoke list──▶ guest    │
│                                                                      │
│  host-agent (Go, ~10 MB, root)                                       │
│    ├─ spawns cloud-hypervisor per sandbox                            │
│    ├─ TAP/IP allocator on dnah-br0 (10.42.0.0/16)                    │
│    ├─ XFS reflink rootfs · KSM dedup tuned                           │
│    ├─ archive/backup → S3 · hot volume attach (virtio-blk add-disk)  │
│    ├─ GPU pool (VFIO-PCI passthrough, atomic claim)                  │
│    └─ vsock-rpc proxy :18048   (TLS · mTLS · bearer · sbx-id scope)  │
│                                                                      │
│  cloud-hypervisor → AF_VSOCK :18047 → invm-agent (Go, daemon, 2.8MB) │
│      next to the image's PID 1 — exec · PTY · files · snapshot       │
└──────────────────────────────────────────────────────────────────────┘
```

**Storage**: XFS with reflinks — per-VM rootfs is `cp --reflink=auto` of the template, O(1). KSM dedupes identical guest pages, so density scales with sandbox similarity, not sandbox count.

**Networking**: `dnah-br0` bridge in `10.42.0.0/16` (~65k IPs) with nftables masquerade. Cross-sandbox L2 is dropped by default; per-sandbox egress policies are nftables chains hooked at the top of `forward`. `IP_OFFSET` env gives each host a disjoint range so the bridge can span the cluster without collision.

**Scaling path**: per-host warm-pool builds → per-region scheduler shards → `IP_OFFSET` for IPAM → S3-backed archive for cross-host portability → `DNAH_CPU_OVERCOMMIT` (default 20×) for density. 10 → 100 → 100k → 1M sandboxes is a question of fleet size, not architecture.

## Feature parity

| Capability | Daytona | E2B | Modal | DaytoNah |
|---|:-:|:-:|:-:|:-:|
| Templates from Docker image | ✅ | ✅ | ✅ | ✅ `POST /v1/templates/from-image` (async, build logs) |
| Declarative `Template().pipInstall().build()` | ✅ | ✅ | ✅ | ✅ |
| Region pin on templates + sandboxes | ✅ | ✅ | ✅ | ✅ `region` column on both, scheduler filters |
| Persistent shell sessions with sticky cwd | ✅ | — | — | ✅ `/v1/sandboxes/:id/sessions` |
| In-sandbox git ops (clone/commit/push/…) | ✅ | ✅ | — | ✅ `/v1/sandboxes/:id/git/*` |
| FS find / grep / replace / watch | ✅ | partial | — | ✅ + SSE `/files/watch` |
| Per-sandbox CPU / mem / disk metrics | partial | ✅ | ✅ | ✅ `/v1/sandboxes/:id/metrics` |
| Lifecycle webhooks (HMAC-signed) | ✅ Svix | ✅ | ✅ | ✅ `x-dnah-signature: sha256=…` |
| **Webhook delivery log + retry** | ✅ | ✅ | ✅ | ✅ exp backoff 30s→2m→10m→1h→6h→dead_letter |
| Auto-stop · archive · delete | ✅ | ✅ | ✅ | ✅ all three with reconciler enforcement |
| **Cross-host archive offload (S3)** | ✅ | ✅ | ✅ | ✅ archive → S3 → resume on any host (CPU-pinned for safety) |
| **Continuous backup of running VM** | ✅ hourly | partial | ✅ | ✅ reflink + 4 ms CH pause → tar+zstd → S3 |
| **Restore from S3 on host loss** | ✅ | — | ✅ | ✅ `POST /:id/restore-from-backup` re-spawns on a fresh host |
| **Fork** as a single API call | 🟡 | 🟡 | 🟡 | ✅ `/:id/fork` (snapshot + clone, ~66 ms) |
| **Signed snapshots** (Ed25519) | — | — | — | ✅ verified before /restore; public key at `/.well-known/` |
| **Hot volume attach** (virtio-blk add-disk) | — | — | partial | ✅ ~300 ms attach + guest mount + host fsync on detach |
| Per-sandbox egress firewall | ✅ | ✅ SNI | partial | ✅ nftables (CIDR + tcp/udp) |
| Preview URLs · revocable HMAC tokens | partial | partial | ✅ | ✅ generation-bumped revoke |
| Auto-resume on inbound HTTP | — | ✅ | ✅ | ✅ edge-proxy wakes paused sandboxes |
| MCP server (stdio JSON-RPC) | ✅ | ✅ | ✅ | ✅ `packages/mcp/` — 20 tools |
| OpenAPI 3.1 · `llms.txt` · agent skill | ✅ | partial | partial | ✅ all three |
| Multi-tenant org isolation, every endpoint | ✅ | ✅ | ✅ | ✅ verified by `verify/p1-wave5-tenant-isolation-e2e.sh` (21/21) |

## Dashboard

Single React app at `https://web.<your-domain>/dashboard` — cookie auth, no client-stored tokens.

| Tab | What it does |
|---|---|
| **Sandboxes** | List · spawn (with region pin + advanced specs) · open shell · expose ports · snapshot modal (take/restore/delete) · fork · pause/resume · delete |
| **Templates** | List with scope (global / this org / other org) · build from Docker image · build from spec · region badge |
| **Volumes** | Create (size in GB) · hot-attach (modal picks running sandbox on the volume's host) · detach · delete |
| **Webhooks** | Subscribe (URL + events) · deliveries modal (real-time log of every attempt with HTTP code + error + sample body, manual "retry now" on failed/dead-letter) |
| **Billing** | Per-org usage roll-up (cpu·sec · ram·MB·sec · USD) — last 24 h |
| **Account** | Profile · password · API keys (mint/revoke) · org members + invites · org switcher |
| **Admin** (`/_admin/`) | Hosts · sandboxes · billing · audit · capacity (operator IPs only, fail-closed) |

## Security

Full threat model in [`SECURITY.md`](SECURITY.md). Defence-in-depth posture:

| Surface | Protection |
|---|---|
| **Public API** | Caddy `:443` in front of Bun `:3000` · auto Let's Encrypt |
| **Auth** | argon2id passwords · cookie sessions (HttpOnly · SameSite=Lax · sliding refresh + hourly GC) · per-user `dnah_live_…` API keys · ADMIN_TOKEN super-admin (fail-closed under `DNAH_PRODUCTION=1` if still default) |
| **Signup** | 4 modes (`open`/`allowlist`/`invite-only`/`closed`) · per-IP throttle · invite-only requires + verifies the code (not just email) |
| **Org isolation** | Every sandbox / template / volume / API key carries `org_id` · cookie-session admins scope to active org · only bare ADMIN_TOKEN bypasses |
| **Admin panel** (`/_admin/`) | `ENABLE_ADMIN_PANEL=true` + `ADMIN_PANEL_ALLOW=<CIDRs>` · `X-Real-IP` only trusted from loopback peer |
| **Sandbox isolation** | Cloud Hypervisor + KVM · `--seccomp true` · per-sandbox nftables egress chain · cross-sandbox L2 drop |
| **CP → host-agent RPC** (`:18048`) | Five layers: nft IP-allowlist · TLS server cert · mTLS client cert · bearer · per-request `sbx_<ulid>` scope |
| **Preview URLs** | Wildcard `<port>-<sbx>.sbx.<domain>` · HMAC-SHA256 access tokens with per-(sandbox,port) generation · revoke bumps generation, old tokens 401 |
| **Snapshots** | Ed25519-signed manifest (`{sandbox_id, snapshot_id, manifest_hash, size, ts}`) · `/restore` rejects unsigned + invalid · rotation-tolerant via `kid` |
| **Webhooks** | Outbound HMAC-SHA256 (`x-dnah-signature: sha256=…`) · delivery log + retry loop |
| **In-VM** | `AF_VSOCK` only · in-VM agent never opens TCP · file paths sanitised against `..` traversal · env-var writes guarded against newline injection |

## Verification

Every shipped feature has an E2E test under `verify/`. Most useful entry points:

```bash
verify/spec-audit.sh                      # one PASS/FAIL line per spec bullet
verify/perf-quick.sh                      # warm-claim p50/p95
verify/perf-breakdown.sh                  # per-phase: rootfs reflink · TAP · CH boot · vsock RPC up
verify/stability-e2e.sh                   # burst churn (concurrent create/exec/delete)
verify/p1-wave5-tenant-isolation-e2e.sh   # cross-org rejection on every sandbox-touching endpoint
verify/p1-wave6-s3-archive-e2e.sh         # archive → S3 → simulate host loss → resume cross-host
verify/p1-wave7-continuous-backup-e2e.sh  # backup running VM · kill -9 CH · /restore-from-backup
verify/p1-wave8-bounty-audit.sh           # external port scan · token forgery · vsock-rpc L4 drop
```

Live: `GET /health` (DB ping) · `GET /metrics` (Prometheus — hosts/sandboxes/commands/billing).

## API surface

51 paths total. Canonical spec: `GET /openapi.json`.

<details>
<summary><b>Lifecycle · I/O · networking · volumes · templates · ops</b></summary>

```
# Lifecycle
POST   /v1/sandboxes                  create (native + E2B body)
GET    /v1/sandboxes                  list (paginated)
GET    /v1/sandboxes/:id              read
DELETE /v1/sandboxes/:id              delete
POST   /v1/sandboxes/:id/stop|pause   freeze to disk (memory + disk)
POST   /v1/sandboxes/:id/start|resume restore (auto-unarchive, original-host pinned)
POST   /v1/sandboxes/:id/archive      tar+zstd → S3
POST   /v1/sandboxes/:id/backup       reflink + 4 ms pause → tar+zstd → S3
POST   /v1/sandboxes/:id/restore-from-backup   re-pick host → S3 → cold-boot
POST   /v1/sandboxes/:id/migrate      cross-host move (offline)
POST   /v1/sandboxes/:id/fork         snapshot + clone in one call

# Snapshots
POST   /v1/sandboxes/:id/snapshot          take (Ed25519-signed manifest)
GET    /v1/sandboxes/:id/snapshots         list
DELETE /v1/sandboxes/:id/snapshots/:sid    free disk
POST   /v1/sandboxes/:id/restore           restore (verifies signature)
GET    /.well-known/dnah-snapshot-key.json public key for independent verify

# Code & I/O (all over vsock)
POST   /v1/sandboxes/:id/exec         direct exec, P50 4 ms · cmd: string|array
POST   /v1/sandboxes/:id/run-code     python · bash · node
GET    /v1/sandboxes/:id/terminal     WebSocket → in-VM PTY
GET    /v1/sandboxes/:id/metrics      cpu · mem · disk · load
GET    /v1/sandboxes/:id/files/watch  SSE stream of file changes

# Files (over vsock)
PUT|GET|DELETE   /v1/sandboxes/:id/files?path=
GET              /v1/sandboxes/:id/files/{stat,list}
POST             /v1/sandboxes/:id/files/mkdir
GET              /v1/sandboxes/:id/files/{find,grep}?path=&pattern=
POST             /v1/sandboxes/:id/files/replace      {path, find, replace, glob}

# Sessions (persistent shells, sticky cwd)
POST   /v1/sandboxes/:id/sessions                {cwd}
POST   /v1/sandboxes/:id/sessions/:sid/exec      {cmd, timeout_ms}
GET    /v1/sandboxes/:id/sessions/:sid/commands  history

# Git
POST   /v1/sandboxes/:id/git/{clone,add,commit,push,pull,checkout}
GET    /v1/sandboxes/:id/git/{status,branches,log}

# Networking
POST   /v1/sandboxes/:id/expose              {port, public}
DELETE /v1/sandboxes/:id/expose/:port        revoke (bumps generation)
POST   /v1/sandboxes/:id/egress-policy       {mode, cidrs}

# Volumes
POST   /v1/volumes                            {size_gb, mount_path}
GET    /v1/volumes
POST   /v1/volumes/:id/attach                 {sandbox_id, mount_path}    hot-attach
POST   /v1/volumes/:id/detach                 host-fsync + umount
DELETE /v1/volumes/:id

# Templates
POST   /v1/templates                          register pre-built
POST   /v1/templates/from-image               async build from Docker image
POST   /v1/templates/from-spec                async build from declarative spec
POST   /v1/templates/from-snapshot            promote a sandbox snapshot
GET|DELETE /v1/templates/:id

# Webhooks
POST   /v1/webhooks                                  {url, events}
GET    /v1/webhooks
DELETE /v1/webhooks/:id
GET    /v1/webhooks/:id/deliveries                   {status?, limit, offset}
POST   /v1/webhooks/:id/deliveries/:dlvId/retry      force retry now

# Auth · orgs · API keys
POST   /v1/auth/{signup,login,logout,password-reset/{request,confirm},change-password}
GET    /v1/auth/me
GET|POST /v1/auth/orgs                       list / create
POST   /v1/auth/orgs/switch                  active org
GET    /v1/auth/orgs/{members,invites}
POST   /v1/auth/orgs/members/invite          7-day code
POST   /v1/auth/orgs/invites/accept          requires code + matching email
GET|POST|DELETE /v1/auth/api-keys

# Operations
GET    /v1/billing/usage                     org roll-up (units · micros · USD)
GET    /metrics                              Prometheus exposition
GET    /openapi.json                         OpenAPI 3.1
GET    /llms.txt                             LLM/agent context
POST   /internal/hosts/:id/state             drain | quarantine | ready (admin)
```

</details>

## Repo layout

```
apps/
  api/           Bun + Hono + Drizzle + Postgres control plane
                 (auth · orgs · sandboxes · templates · billing · sandboxProxy)
  edge/          Per-host reverse proxy (HMAC tokens · WS upgrade · revoke list)
  web/           Single-file React dashboard (no build step, esm.sh)
hosts/
  host-agent/    Go agent — spawns CH · TAP/snapshot/archive/volume/GPU
                 vsock-rpc HTTPS+mTLS proxy · patches snapshot configs
  invm-agent/    Go in-VM agent (AF_VSOCK :18047) — exec · PTY · files · snapshot
packages/
  sdk-ts/        TypeScript SDK
  sdk-py/        Python SDK
  cli/           dnah CLI
  mcp/           Stdio JSON-RPC MCP server (20 tools)
infra/
  01-bootstrap.sh · 02-verify.sh · 03-network.sh   host setup
  ch/install.sh                                    Cloud Hypervisor installer
  caddy/Caddyfile                                  TLS reverse proxy
  systemd/                                         service units
  scripts/                                         kernel + rootfs + template builders
verify/          E2E + perf + stability + security audits (15 scripts)
docs/            quickstart · sandboxes · templates · networking · git · sdks · LIMITATIONS
research/        Daytona / E2B / Modal feature inventory + design notes (22 docs)
skills/dnah/     Agent skill drop-in (npx skills add)
```

## Production checklist

Dev defaults are intentionally weak so a clone-and-go install works on a laptop. Before any production deploy:

1. **`DNAH_PRODUCTION=1`** on the control plane — trip wires below are now enforced.
2. **Fresh secrets** — `openssl rand -hex 32` for `ADMIN_TOKEN`, `EDGE_HMAC_SECRET`, `EDGE_HINT_SECRET`.
3. **Fresh Ed25519 signing key** — `openssl rand 32 | base64 | tr '/+' '_-' | tr -d '='` → `DNAH_SIG_PRIVATE_KEY` + `DNAH_SIG_REQUIRED=1`.
4. **Real `DATABASE_URL`** — anything other than the local-dev password.
5. **Caddy in front of `:3000`** — `infra/caddy/Caddyfile` ships ready, auto LE on a real domain.
6. **mTLS for split-box** — generate the CA + CP-client cert (see `DEPLOY.md`), set `DNAH_VSOCK_RPC_CLIENT_CA` on every sandbox host.
7. **Admin panel posture** — `ADMIN_PANEL_ALLOW=<operator-CIDR>` or `ENABLE_ADMIN_PANEL=false` for CLI-only ops.
8. **Host firewall** — sandbox hosts: open `22, 80` to internet, `:18048` to CP IP only. CP box: open `22, 443` to internet, `5432` to sandbox-host IPs only.
9. **Postgres backups** — `pg_basebackup` nightly + WAL archiving · ship the systemd journal somewhere durable.
10. **`DNAH_SIGNUP_MODE`** — `closed` after onboarding ends, or `invite-only` for controlled growth.

Full runbook in [`DEPLOY.md`](DEPLOY.md).

## License

Apache 2.0. Upstream attribution preserved for Cloud Hypervisor and any reference patterns documented in [`research/`](research/).
