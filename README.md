<h1 align="center">DaytoNah</h1>

<p align="center">
  <b>Hardware-isolated sandboxes for AI agents.</b><br/>
  Bare-metal, self-hosted, microVM-per-sandbox. <b>14 ms warm-start</b>, 4 ms exec roundtrip.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#performance">Performance</a> ·
  <a href="DEPLOY.md">Deploy</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="docs/LIMITATIONS.md">Limitations</a>
</p>

---

DaytoNah is a drop-in replacement for [E2B](https://e2b.dev/) and [Daytona](https://daytona.io/) you run on your own metal. Each sandbox is a [Cloud Hypervisor](https://www.cloudhypervisor.org/) microVM on stock KVM — kernel CVE blast radius stops at the VM boundary, no out-of-tree drivers, no kernel replacement. The control plane is one Bun process, the host agent is one Go binary, the in-VM agent is one 2.8 MB static Go binary that runs as PID 1.

```
$ time curl -X POST https://api.example.com/v1/sandboxes \
       -H "Authorization: Bearer $DNAH_TOKEN" \
       -d '{"template":"dnah-base","ram_mb":256}'
{"id":"sbx_01KRG…","state":"running",…}
real    0m0.014s
```

That's the warm path: a row flip in Postgres claiming a pool VM. Cold spawn, when the pool is empty, is **98 ms P50** (rootfs reflink + TAP + CH boot + vsock RPC up).

## Why DaytoNah

| | |
|---|---|
| **Real isolation** | One Cloud Hypervisor microVM per sandbox. Not gVisor, not Firecracker-in-a-container, not a chroot. KVM is the boundary. |
| **No kernel mods** | Stock distro kernel. No DKMS, no out-of-tree drivers, no signed-module dance. You can boot the host with Secure Boot on. |
| **vsock-only guest** | The in-VM agent listens on `AF_VSOCK` only. A compromised sandbox can't reach its neighbour's `/exec` — no TCP, no bridge, no shared L2. |
| **Self-hostable** | Apache 2.0, single git clone, `infra/01-bootstrap.sh`, ~30 minutes from a bare Ubuntu box to a running cluster. |
| **Cross-host by default** | Pause a sandbox in PAR1, resume it in PAR2 — archive on S3-compatible storage, scheduler re-picks a host. Continuous backup with a 4 ms pause window. |
| **E2B / Daytona API parity** | Their SDKs work against DaytoNah unchanged. We accept E2B's `templateID` body shape and expose `/pause`, `/resume`, `/files/watch`, etc. |
| **Agent-native** | Built-in MCP server, `llms.txt`, OpenAPI 3.1 spec, agent skill (`skills/dnah/`). Drop into Claude Code, Cursor, Windsurf in one line. |

## Performance

Measured on Scaleway PAR2 `EM-B130E-NVMe-64G` (6c AMD EPYC 4245P, SMT off, 60 GB DDR5, 2× 1 TB NVMe RAID1). Reproduce with `bash verify/perf-quick.sh` against your own cluster.

| Path | What's actually happening | P50 | P95 |
|---|---|---:|---:|
| **Warm allocation** | Pool claim — pure Postgres row flip, no spawn | **14 ms** | 24 ms |
| **Cold spawn** | Reflink rootfs · TAP up · `cloud-hypervisor` boot · vsock RPC up | **98 ms** | 313 ms |
| **First exec (warm)** | `POST /sandboxes` → `POST /:id/exec` returning `exit_code=0` | **22 ms** | 39 ms |
| **`/exec` roundtrip** | Framed-JSON RPC over CH's vsock unix socket | **4 ms** | 5 ms |
| **Resume from paused** | `pause` → `resume` → `running` (memory + disk restore) | **104 ms** | 104 ms |
| **Fork** (snapshot + clone) | Both legs via vsock | **66 ms** | — |
| **100× sequential** | wall throughput, pool refills between iterations | **26.3 sbx/s** | — |
| **10× parallel** | wall to last completion | **70 ms** | — |

Pool exhaustion is the honest limit: with a 25-slot RAM-bound pool on a 60 GB box, sustained burst above 26 sbx/s drops to ~1 sbx/s as cold spawns serialise on TAP setup. See [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md) for the full breakdown.

### Real-world workload — `kortix/computer:0.8.44`

13.6 GB image → 16 GiB ext4 rootfs, mass-spawned on a 2-host cluster (`dnah-h1` 16c EPYC / 64 GB · `dnah-h2` 40c Xeon / 188 GB · 252 GB total). All cold (no warm pool for this template). Reproduce with `infra/scripts/dnah_stress.py`.

| | Result |
|---|---:|
| Template build (cached pull · extract · mkfs.ext4 16 GiB) | **2m 48s** |
| Cold-spawn, single | **2.9 s** |
| Cold-spawn, 30 parallel — P50 / P95 | **5.2 s / 6.9 s** |
| Sustained create→running→delete (30 s, ≤8 in flight) | **3.0 sbx/s** · 90 / 90 |
| `/exec` fan-out, 100 parallel across 50 sbx | **94 / 100** · P95 1.04 s |
| Pause / resume ack | **<300 ms** each direction |
| In-VM disk write (`dd bs=1M count=64`) | **574 MB/s** |
| `PUT /:id/files`, 1 MB | **2.24 s**, 200 OK |
| `POST /:id/fork`, 6 parallel from same parent | **6 / 6** unique IPs · last ready +5 s |
| CH SIGKILL → state=`failed-start` | **<1 s** |
| `systemctl stop` host-agent for 16 s | VM survives, `/exec` works on restart |
| Saturation at 98 % RAM (60 sbx × 4 GiB nominal) | 4 / 5 extra POSTs rejected `no capacity` |
| KSM dedup across 60 clones | 3.6 GB shared h1 / 10.3 GB h2 → ~500 MB resident per sbx |

### Defects fixed during the audit

| | What broke | Fix |
|---|---|---|
| 1 | `/fork` × N parallel: clones reused parent's TAP/MAC/IP, only first survived; snapshot races on `ch-remote pause` returned `InvalidStateTransition` for all but one | `restoreVM(clone=true)` allocates fresh IP/TAP/MAC + patches snapshot config; redundant `--kernel/--net` flags dropped (CH 51 silently ignored `--restore`); per-source mutex around `sandbox.snapshot` |
| 2 | `PUT /:id/files` 502'd on multi-host: `DNAH_VSOCK_PROXY_URL` was a single stale IP | Per-sandbox lookup `vsockProxyURLFor()` joins `sandboxes` × `hosts.public_ip`, 5 s cache; CP CA bundle now concatenates every host's cert |
| 3 | s6-overlay refused PID-1 check (`invm-agent` was PID 1) | `dnah-init` execs the image entrypoint instead of `invm-agent`. Image becomes PID 1 like in Docker; `invm-agent` runs as a backgrounded daemon. No `unshare`, no namespace gymnastics. |
| 4 | dockerd-in-dockerd: `Devices cgroup isn't mounted` | `dnah-init` mounts `cgroup2` unified hierarchy at `/sys/fs/cgroup` |
| 5 | `template-from-docker.sh` `copy_mod 'X.ko'` glob produced `X.ko.ko*` → vsock modules silently absent from rootfs | Fixed glob; pre-decompress `.ko.zst` → `.ko` so `invm-agent`'s `init_module(2)` loader works without zstd tooling in the guest; `/sbin/dnah-ip` fallback for images stripping iproute2 |
| 6 | vsock-rpc proxy bearer compare with `!=` (timing attack) | `crypto/subtle.ConstantTimeCompare` |
| 7 | `/run-code` env var injection: user K=V values starting with `-` interpreted by `env(1)` as flags | Validate keys against `[A-Za-z_]\w*`, prepend `--` end-of-options sentinel |
| 8 | `build_logs` could leak registry creds, GitHub PATs, Slack tokens | `redactSecrets()` runs before persist/return |
| 9 | `/files/find\|grep\|replace\|watch?path=../../etc` reached arbitrary guest paths | `sanitiseGuestPath()` rejects NUL + `..` segments |
| 10 | `invm-agent` `reconfigure_net` accepted unvalidated IP/iface/gateway | `net.ParseIP` + iface regex + mask range-check |
| 11 | `vsockCid` collision on same host — control-plane picked at random with no check | `startVM` rejects if CID already in `vms` map |

Honest remaining gaps:

- `vsock-rpc` proxy doesn't independently verify the calling org owns the `sandboxId` — relies on CP. mTLS + bearer keep it CP-only on the wire; HMAC-envelope `(sandboxId, orgId, ts)` is the real fix.
- In-VM agent caps framed messages at 16 MB. `PUT /files` over 16 MB needs streaming.
- Stale `running` rows (CH up, DB row deleted) take ~30 s to reap via reconciler vs <1 s for the inverse path.

## Quick start

### Use the SDK against a running cluster

```bash
npm i @daytonah/sdk
```

```ts
import { DaytoNah, Template } from "@daytonah/sdk";

const dn = new DaytoNah({ url: process.env.DNAH_API_URL!, token: process.env.DNAH_TOKEN! });

// Spawn — claims a warm pool VM, ~14 ms P50
const sbx = await dn.sandboxes.create({
  template: "dnah-base",
  ram_mb:   256,
  env:      { OPENAI_API_KEY: process.env.OPENAI_API_KEY! },
  auto_stop_minutes: 30,
});
await sbx.waitRunning();

// Exec over vsock — ~4 ms inside the guest
const { stdout } = await sbx.exec(["uname", "-a"]);

// Code interpreter — language inferred from sandbox.language
const rc = await sbx.runCode("print(2+2)", { lang: "python" });

// Fork: snapshot + clone in one call, ~66 ms
const clone = await sbx.fork();

await sbx.delete();
```

E2B drop-in: set `E2B_API_URL=$DNAH_API_URL` and `E2B_API_KEY=$DNAH_TOKEN`; the upstream `@e2b/code-interpreter` JS/Python SDKs work unchanged.

### Build a custom template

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
  .build(dn, { name: "my-agent" });
```

### Wire it into Claude / Cursor / Windsurf

```bash
npx skills add daytonah/dnah   # adds skills/dnah/SKILL.md to your agent
```

Or use the MCP server directly — `packages/mcp/index.ts` is a stdio JSON-RPC MCP server with 20 tools (`sandbox_create`, `sandbox_exec`, `sandbox_fork`, …).

### Stand up your own cluster

```bash
# On a bare-metal Ubuntu 24.04 box with /dev/kvm
git clone https://github.com/kubet/daytonah /opt/daytonah
cd /opt/daytonah/infra
sudo ./01-bootstrap.sh && sudo reboot
sudo ./02-verify.sh && sudo ./03-network.sh && sudo ./ch/install.sh
```

Full guide in [`DEPLOY.md`](DEPLOY.md), including the **split-box topology** (control plane on its own machine, N sandbox hosts) with mTLS-pinned vsock-RPC and Caddy-fronted HTTPS.

## Architecture

DaytoNah deploys in two topologies. The single-box layout co-locates everything; split-box puts the control plane on its own machine so it can manage a fleet of sandbox hosts.

```
┌─────────────────────────────── CP box ───────────────────────────────┐
│  Caddy :443  ──TLS──▶  Bun control plane :3000                       │
│                        ├─ scheduler (capacity-aware, region/zone)    │
│                        ├─ warm pool · reconciler · billing           │
│                        ├─ admin panel /_admin/ (IP-allowlisted)      │
│                        └─ Postgres (orgs · sandboxes · audit · …)    │
└──────────────────────┬───────────────────────────────────────────────┘
                       │ HTTPS (mTLS, bearer, nft IP-allowlist)
                       │   POST /v1/vsock-rpc/<sbx>        — single shot
                       │   POST /v1/vsock-rpc-stream/<sbx> — readFile etc.
┌──────────────────────▼─────────────────────────── sandbox host(s) ───┐
│  edge-proxy :80                                                      │
│    <port>-<sbx>.<host>.nip.io  ──HMAC + revoke list──▶ guest port    │
│                                                                      │
│  host-agent (Go, ~10 MB, root)                                       │
│    ├─ spawns cloud-hypervisor per sandbox                            │
│    ├─ TAP/IP allocator on dnah-br0 (10.42.0.0/16)                    │
│    ├─ archive/backup to S3-compatible storage                        │
│    ├─ GPU pool (VFIO-PCI passthrough)                                │
│    └─ vsock-rpc proxy :18048   (TLS + mTLS + bearer + sbx-id scope)  │
│                                                                      │
│  cloud-hypervisor → AF_VSOCK :18047 → invm-agent (Go, PID 1, 2.8 MB) │
│                                       exec · PTY · files · snapshot  │
└──────────────────────────────────────────────────────────────────────┘
```

**Storage** is XFS with reflinks — per-VM rootfs is `cp --reflink=auto` of the template, O(1). KSM dedupes identical guest pages, so density scales with sandbox similarity, not sandbox count.

**Networking** is a `dnah-br0` bridge in `10.42.0.0/16` (~65k IPs) with nftables masquerade. Cross-sandbox L2 traffic is dropped by default; per-sandbox egress policies are nftables chains hooked at the top of `forward`.

## Feature parity

Every row maps to a verifier in [`research/gap-analysis.md`](research/gap-analysis.md).

| Capability | Daytona | E2B | DaytoNah |
|---|:-:|:-:|:-:|
| Templates from Docker image | ✅ | ✅ | ✅ `POST /v1/templates/from-image` (async, build logs streamed) |
| Declarative `Template().pipInstall().build()` | ✅ | ✅ | ✅ |
| Persistent shell sessions with sticky cwd | ✅ | — | ✅ `/v1/sandboxes/:id/sessions` |
| In-sandbox git ops (clone/commit/push/…) | ✅ | ✅ | ✅ |
| FS find / grep / replace | ✅ | partial | ✅ |
| `/files/watch` SSE stream | — | ✅ | ✅ |
| Per-sandbox CPU / mem / disk metrics | partial | ✅ | ✅ |
| Lifecycle webhooks (HMAC-signed) | ✅ Svix | ✅ | ✅ `x-dnah-signature: sha256=…` |
| Auto-stop · archive · delete | ✅ | ✅ | ✅ |
| **Cross-host archive offload** | ✅ S3-backed | ✅ | ✅ archive → S3 → resume on any host |
| **Continuous backup (running VM)** | ✅ hourly | partial | ✅ reflink + **4 ms** CH pause → tar+zstd → S3 |
| **Restore from S3 on host loss** | ✅ | — | ✅ `POST /:id/restore-from-backup` re-spawns on a fresh host |
| **Fork** as single API call | 🟡 experimental | 🟡 two-step | ✅ `/:id/fork` (66 ms) |
| Per-sandbox egress firewall | ✅ CubeVS | ✅ SNI | ✅ nftables (CIDR + tcp/udp) |
| Preview URLs · revocable HMAC tokens | partial | partial | ✅ `POST /:id/expose/revoke` |
| Auto-resume on inbound HTTP | — | ✅ | ✅ edge-proxy wakes paused sandboxes |
| MCP server (stdio JSON-RPC) | ✅ | ✅ | ✅ `packages/mcp/` — 20 tools |
| OpenAPI 3.1 spec · `llms.txt` · agent skill | ✅ | partial | ✅ all three |
| Multi-tenant org isolation enforced at every endpoint | ✅ | ✅ | ✅ verified by `verify/p1-wave5-tenant-isolation-e2e.sh` (21/21) |

## Security

Full threat model in [`SECURITY.md`](SECURITY.md). The defence-in-depth posture for production deploys:

| Surface | How it's protected |
|---|---|
| **Public API** (`:443`) | Caddy in front of Bun on `:3000` · TLS terminates here · auto Let's Encrypt for a real domain or internal CA for IP-only deploys |
| **Auth** | Bearer tokens (org-scoped or admin) · SHA-256 hashed in Postgres · revocable · fail-closed under `DNAH_PRODUCTION=1` if any default secret is still in place |
| **Admin panel** (`/_admin/`) | Fail-closed in production unless `ADMIN_PANEL_ALLOW` lists explicit IPs/CIDRs · `X-Real-IP` only trusted from a loopback peer (no `Bun.serve.requestIP` spoofing) |
| **Sandbox isolation** | Cloud Hypervisor microVM + KVM · in-VM agent on `AF_VSOCK` only (no TCP on the bridge) · per-sandbox egress nftables chain · cross-sandbox L2 drop |
| **CP → sandbox-host RPC** (`:18048`) | Five layers: nft IP-allowlist (CP IP only) · TLS server cert pin · **mTLS client cert** · bearer · per-request `sbx_<ulid>` scope |
| **Preview URLs** (`<port>-<sbx>.<host>.nip.io`) | HMAC-SHA256 tokens · revocation list refreshed by edge-proxy every 5 s |
| **Webhooks** | Outbound POSTs HMAC-signed with `x-dnah-signature: sha256=<hex>` |

### Verifiers — every shipped feature has an E2E test

| Suite | Cases | Covers |
|---|---:|---|
| `verify/p0-features-e2e.sh` | 16 | lifecycle · run-code · metrics · sessions · fs find/grep/replace · webhooks · templates-from-Docker |
| `verify/p1-features-e2e.sh` | 10 | `llms.txt` · OpenAPI 3.1 · MCP JSON-RPC · auto-resume on HTTP |
| `verify/p1-wave2-e2e.sh` | 6 | declarative `Template` builder · `ready_cmd` · agent skill |
| `verify/p1-wave3-e2e.sh` | 8 | revocable preview-URL tokens · `/files/watch` SSE |
| `verify/p1-wave4-security-e2e.sh` | 13 | vsock-only guest · TCP :18047 unreachable from bridge · `DNAH_PRODUCTION=1` trip wire |
| `verify/p1-wave5-tenant-isolation-e2e.sh` | 21 | every sandbox-touching endpoint refuses cross-org access |
| `verify/p1-wave6-s3-archive-e2e.sh` | 14 | archive → S3 → simulate host loss → `/resume` cross-host, marker file survives |
| `verify/p1-wave7-continuous-backup-e2e.sh` | 17 | running-VM backup with 4 ms pause window · `kill -9 CH` → `/restore-from-backup` → marker survives |
| `verify/p1-wave8-bounty-audit.sh` | 50 | external-vantage port scan · unauth route deny · token forgery · vsock-rpc L4 drop · admin-panel exposure |

## API surface

51 paths total — `GET /openapi.json` for the canonical OpenAPI 3.1 spec.

<details>
<summary><b>Lifecycle · I/O · networking</b> (click to expand)</summary>

```
# Lifecycle
POST   /v1/sandboxes                  create (native or E2B body)
GET    /v1/sandboxes                  list
GET    /v1/sandboxes/:id              read
DELETE /v1/sandboxes/:id              delete
POST   /v1/sandboxes/:id/stop|pause   freeze to disk
POST   /v1/sandboxes/:id/start|resume restore (auto-unarchives, cross-host via S3 if offloaded)
POST   /v1/sandboxes/:id/archive      tar+zstd → S3; local copy freed
POST   /v1/sandboxes/:id/backup       reflink + 4 ms pause → tar+zstd rootfs → S3
POST   /v1/sandboxes/:id/restore-from-backup   re-pick host → fetch from S3 → cold-boot
POST   /v1/sandboxes/:id/migrate      stopped cross-host move (live migration deferred)
POST   /v1/sandboxes/:id/fork         snapshot + clone in one call

# Code & I/O (all via vsock under the hood)
POST   /v1/sandboxes/:id/exec         direct exec, P50 4 ms
POST   /v1/sandboxes/:id/run-code     Python · Bash · Node
GET    /v1/sandboxes/:id/terminal     WebSocket → in-VM PTY
GET    /v1/sandboxes/:id/metrics      cpu · mem · disk · load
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

# Templates · volumes · ops
POST   /v1/templates/from-image     async build from Docker image
POST   /v1/templates/from-spec      async build from declarative spec
GET|POST|DELETE  /v1/{templates,volumes,webhooks}
GET    /v1/billing/usage            org roll-up (units · micros · USD)
GET    /metrics                     Prometheus
GET    /openapi.json                full OpenAPI 3.1 spec
GET    /llms.txt                    LLM/agent context file
POST   /internal/hosts/:id/state    drain | quarantine | ready (admin)
```

</details>

## Repo layout

```
apps/
  api/           Bun + Hono + Drizzle + Postgres control plane
  edge/          Reverse proxy — <port>-<sbx>.<host>.nip.io with HMAC + WS upgrade
  web/           Single-file admin UI + llms.txt
hosts/
  host-agent/    Go agent — spawns CH, manages TAPs/snapshots/archives/GPUs,
                 vsock-rpc HTTPS+mTLS proxy
  invm-agent/    Go PID-1 in-VM agent on AF_VSOCK :18047
packages/
  sdk-ts/        TypeScript SDK
  sdk-py/        Python SDK
  cli/           dnah CLI
  mcp/           Stdio JSON-RPC MCP server (20 tools)
infra/
  01-bootstrap.sh · 02-verify.sh · 03-network.sh   host setup
  ch/install.sh                                    Cloud Hypervisor installer
  caddy/Caddyfile                                  TLS reverse proxy config
  systemd/                                         service units
  scripts/                                         kernel + rootfs + template builders
verify/          E2E + perf + stability + security audits
docs/            LIMITATIONS, runbooks
research/        Daytona / E2B feature inventory + gap analysis
skills/dnah/     Agent skill drop-in (npx skills add)
```

## Production checklist

The dev defaults are intentionally weak so a clone-and-go install works on a laptop. Before any production deploy:

1. **`DNAH_PRODUCTION=1`** on the control plane — from here, the trip wires below are enforced.
2. **Generate fresh secrets** — `openssl rand -hex 32` for both `ADMIN_TOKEN` and `EDGE_HMAC_SECRET`.
3. **Real `DATABASE_URL`** — anything other than the local-dev password.
4. **Caddy in front of `:3000`** — `infra/caddy/Caddyfile` ships ready-to-go; auto Let's Encrypt with a real domain.
5. **mTLS for split-box** — generate the CA + CP-client cert (see `DEPLOY.md`), set `DNAH_VSOCK_RPC_CLIENT_CA` on every sandbox host.
6. **Admin panel posture** — `ADMIN_PANEL_ALLOW=<operator-ip>,...` or `ENABLE_ADMIN_PANEL=false` for CLI-only ops.
7. **Host firewall** — sandbox hosts: open `22, 80` to internet, `:18048` to CP IP only (`nft add rule … saddr <CP_IP> accept; … drop`). CP box: open `22, 443` to internet, `5432` to sandbox-host IPs only.
8. **Postgres backups** — `pg_basebackup` nightly + WAL archiving; ship the systemd journal somewhere durable.

Full runbook in [`DEPLOY.md`](DEPLOY.md).

## License

Apache 2.0. Upstream attribution preserved for Cloud Hypervisor and any Cube patterns documented in [`research/`](research/).
