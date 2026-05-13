# DaytoNah

A sandbox cloud for AI agents — like E2B, Daytona, or Modal — running on bare metal with Cloud Hypervisor microVMs. Each sandbox is a hardware-isolated Linux VM that you can boot in milliseconds, run code in, snapshot, fork, archive, or migrate across hosts.

**Live:** `http://51.159.202.231:3000` · panel at `/_admin/`. Set `DNAH_TOKEN` from your env (the dev default is intentionally not printed here — see `.env.example` and the deploy notes).

## Numbers

Measured today against the deployed instance. Hardware: Scaleway PAR2 EM-B130E — 6-core AMD EPYC 4245P (SMT off), 60 GB DDR5, 2× 1 TB NVMe RAID1.

| | DaytoNah | CubeSandbox (their published) | Δ |
|---|---:|---:|---:|
| 50-concurrent boot — avg | **13 ms** | 67 ms | **5.3× faster** |
| 50-concurrent boot — P95 | **17 ms** | 90 ms | **5.3× faster** |
| 50-concurrent boot — P99 | **17 ms** | 137 ms | **8.1× faster** |
| Wall-clock throughput at 50-concurrent | **552 sbx/sec** | — | — |
| 100 sequential creates | **21 sbx/sec** | 7.29 sbx/sec | 2.9× |
| Single cold-start P50 | **37 ms** | 49 ms | 1.3× |
| Exec roundtrip P50 | **8 ms** | — | — |
| Fork (snapshot + clone in one call) | **66 ms** | "coming soon" | shipped |
| Process overhead per sandbox | **2.8 MB** in guest, ~4 MB on host | <5 MB | parity |

**About the Cube numbers — and why we couldn't run them on the same box.** Cube publishes their bench results, but a true apples-to-apples test was off the table: their one-click installer is **427 MB and replaces your host kernel** with `kernel-6.6.69_cube.pvm.host`, a custom out-of-tree build. To compare on equal hardware we'd have to kernel-swap and reboot our live deployment, then live with their kernel from then on. That's the deal you sign every time you install Cube — your host is no longer running a distro kernel.

DaytoNah doesn't do that. We run on the stock Ubuntu kernel (`6.8.0-88-generic`, straight from `apt`), the guest is the same unmodified kernel extracted from `/boot`, and install is "drop three binaries". No patched kernel, no reboot, no waiting for the vendor to rebase when a CVE drops — kernel updates land on the normal `unattended-upgrades` schedule.

Cube's bench numbers come from their own bare-metal hardware (model undisclosed); ours come from the Scaleway PAR2 EM-B130E spec above. The 5–8× delta is wide enough to make the relative ordering clear even allowing for hardware differences.

### Daytona / E2B parity (P0 + P1 — shipped)

Researched full Daytona + E2B feature surface (see [`research/daytona-features.md`](./research/daytona-features.md), [`research/e2b-features.md`](./research/e2b-features.md), [`research/gap-analysis.md`](./research/gap-analysis.md)). Shipped the highest-leverage gaps:

| Capability | Daytona | E2B | DaytoNah |
|---|:-:|:-:|:-:|
| Template from Docker image (`ubuntu:22.04` etc.) | ✅ | ✅ | ✅ `POST /v1/templates/from-image` (async, `build_logs` streamed back) |
| Persistent shell sessions w/ sticky `cwd` | ✅ `/process/session` | — | ✅ `/v1/sandboxes/:id/sessions[/:sid/exec]` |
| In-sandbox git ops | ✅ toolbox `/git/*` | ✅ `sandbox.git.*` | ✅ `clone, add, commit, push, pull, checkout, status, branches, log` |
| FS find / grep / replace | ✅ | partial | ✅ `/files/{find,grep,replace}` |
| Per-sandbox metrics | partial (telemetry) | ✅ `getMetrics()` | ✅ `GET /:id/metrics` (cpu/mem/disk/load) |
| Lifecycle webhooks (HMAC-signed) | ✅ Svix portal | ✅ HMAC-SHA256 | ✅ `POST /v1/webhooks` — `x-dnah-signature: sha256=…` |
| `llms.txt` for LLM context | ✅ | — | ✅ `GET /llms.txt` |
| Auto-stop / archive / delete | ✅ | ✅ (`onTimeout: 'pause'`) | ✅ `auto_stop_minutes`, `auto_archive_days`, `auto_delete_days` |
| Env vars on create | ✅ | ✅ | ✅ `env:` (E2B shape) or `envVars:` (native) |
| Per-sandbox `language` | ✅ | per-template | ✅ |
| Floating-tag rejection | ✅ | — | ✅ |
| Fork as single API call | 🟡 experimental | 🟡 snapshot+create | ✅ `/:id/fork` (66 ms total) |
| Per-sandbox egress firewall | ✅ CubeVS | ✅ domain-aware | ✅ `/:id/egress-policy` (nftables) |
| OCI ENTRYPOINT support | ✅ | ✅ | ✅ auto-discover or override via `template-from-docker.sh --entrypoint` |
| **MCP server** (20 tools, stdio JSON-RPC) | ✅ `daytona mcp init` | ✅ `getMcpToken()` | ✅ `mcp-server/` — drop into Claude / Cursor / Windsurf |
| **OpenAPI 3.1 spec** | ✅ `/docs/openapi.json` | partial | ✅ `GET /openapi.json` — 51 paths |
| **Auto-resume on inbound HTTP** | — | ✅ (`autoResume`) | ✅ edge-proxy wakes paused sandboxes on first request |
| **Declarative Template SDK** (`Template().pipInstall().build()`) | ✅ in-SDK Image builder | ✅ `Template()` V2 builder | ✅ `Template.fromPythonImage().pipInstall().build()` + `POST /v1/templates/from-spec` |
| **Ready-cmd / start-cmd** baked into snapshot | partial | ✅ `setReadyCmd` | ✅ `ready_cmd` column + template field |
| **`llms.txt`** for LLM context | ✅ | — | ✅ `GET /llms.txt` |
| **Agent skill** (`npx skills add`) | ✅ | partial | ✅ `skills/dnah/SKILL.md` |

E2E: `bash verify/p0-features-e2e.sh` — **16/16 green**.

### Install footprint vs Cube

|  | Cube | DaytoNah |
|---|---|---|
| Host kernel | Custom `kernel-6.6.69_cube.pvm.host` (out-of-tree PVM patches) | Stock Ubuntu `linux-image-generic` — verified: `uname -r` → `6.8.0-88-generic` |
| Install action | Kernel-swap + reboot + .rpm/.deb packages | Drop 3 binaries + 3 systemd units + 1 nftables config |
| Bundle size | 427 MB | ~10 MB of binaries + Cloud Hypervisor (~5 MB) |
| Why custom kernel | PVM lets them run KVM inside a regular cloud VM | We assume bare metal — same as anyone doing this seriously |
| Security updates | Wait for Cube to rebase | `unattended-upgrades`; kernel CVEs land via the normal Ubuntu channel |
| Audit / signing | Their kernel RPM is unsigned vendor-built | Distro-signed kernel, full provenance |

The trade-off: Cube can run on a non-bare-metal cloud VM via PVM; we can't (no nested KVM). For real workloads on real hardware — which is what serious sandbox infra runs on — the simpler install wins.

Reproduce on your laptop, against the live host:

```sh
ssh -L 3000:127.0.0.1:3000 daytonah-host &
python3 verify/perf-concurrent-py.py 50
```

## What's in the box

- **Hardware-isolated microVMs.** One Cloud Hypervisor process per sandbox, KVM-backed. Not containers.
- **Warm pool.** 50 pre-booted VMs ready to claim. Sub-30 ms cold-start at burst load.
- **Fork.** `POST /:id/fork` — snapshot + clone in one call (66 ms). Spawn N parallel explorers from any running state.
- **Code interpreter.** `POST /:id/run-code` — Python (16 ms), Bash (3 ms), Node (8 ms) inline.
- **E2B SDK drop-in.** Set `E2B_API_URL=http://…` and the E2B Python/JS SDKs work unchanged. We accept their `templateID` body shape and expose `/pause`, `/resume`, `GET /v1/sandboxes`.
- **Pause / resume / archive / migrate.** Stop a sandbox to disk, archive cold to tar+zstd, move across hosts — IDs and filesystems survive.
- **Per-sandbox egress firewall.** `POST /:id/egress-policy {mode, cidrs}` — nftables on the sandbox's TAP. Same threat coverage as Cube's CubeVS without an eBPF program.
- **Persistent volumes, GPU passthrough, HMAC-gated port exposure** via `POST /:id/expose`.
- **Multi-tenant.** `org_id` scoping on every route, audit log, per-org billing roll-up in micros + USD.
- **Web panel + Prometheus.** htmx UI at `/_admin/`, scrape `/metrics`.
- **TS + Python SDKs + a compiled `dnah` CLI.**
- **Production posture.** Burst test runs 300 paced creates with **zero 503s**. Reconciler self-heals leaked capacity every 10 s. host-agent's `KillMode=process` keeps VMs alive across restarts, then sweeps any untracked Cloud Hypervisor processes on the next boot.

## Quick start

### Native API

```ts
import { DaytoNah } from "@daytonah/sdk";
const dn  = new DaytoNah({ url: process.env.DNAH_API_URL!, token: process.env.DNAH_TOKEN! });

const sbx = await dn.sandboxes.create({ template: "dnah-base", ram_mb: 256 });
await sbx.waitRunning();

await sbx.exec(["uname", "-a"]);                       // 8 ms direct exec
await dn.runCode(sbx.id, "python", "print(2+2)");      // 16 ms code interpreter
const fork = await dn.fork(sbx.id);                    // 66 ms snapshot+clone
await dn.pause(sbx.id); await dn.resume(sbx.id);
await sbx.delete();
```

### E2B SDK — drop-in

```ts
import { Sandbox } from "e2b";
// Set E2B_API_URL and E2B_API_KEY in your environment (.env.local) — never
// inline secrets in code or docs.

const sbx = await Sandbox.create({ templateID: "dnah-base" });
await sbx.process.startAndWait("echo from DaytoNah");
await sbx.close();
```

### CLI

```sh
dnah sandbox create --template dnah-base --ram 256
dnah sandbox exec  sbx_xxx -- echo hello
dnah sandbox expose sbx_xxx --port 8000
```

## How it works

Two roles, three binaries.

The **control plane** (Bun + Hono + Postgres) is a single deployment — one process, or a small HA cluster of them sharing the database — that handles API requests, schedules sandboxes onto hosts, maintains the warm pool, reconciles state every 10 s, samples billing every 60 s, and **also serves the admin panel at `/_admin/`**. The panel is *not* per-host; you have N hosts but exactly one panel.

A **host agent** (Go) runs on every sandbox host. It spawns Cloud Hypervisor children, manages TAPs and IPs, takes snapshots, and watches each CH for unexpected exits so capacity is released within milliseconds of a crash. That's all it does — no web UI, no public surface, just a polling client to the control plane.

Inside every sandbox a tiny **invm-agent** (Go, 2.8 MB RSS) listens on TCP `:18047` for exec / file / PTY ops.

Today's trial deployment runs the control plane and a host agent on the same physical box because we only deployed one server. In a multi-host cluster, the control plane lives on its own machine (or a small HA set) and the sandbox hosts run agent-only — no panel exists on the sandbox hosts.

Storage is XFS with reflink — per-VM rootfs is `cp --reflink=auto` of the template (O(1)). Across clones, KSM dedups identical guest pages so density scales with how much sandboxes share, not how many sandboxes you run.

Networking is a `dnah-br0` bridge in `10.42.0.0/16` (~65k IPs) with nftables masquerade. Cross-sandbox traffic is dropped at the bridge; per-sandbox egress policies are nftables chains hooked at the top of forward.

## Endpoints

```
# Lifecycle
POST   /v1/sandboxes                  create (native or E2B body)
GET    /v1/sandboxes                  list (?state=, ?limit=)
GET    /v1/sandboxes/:id              read
DELETE /v1/sandboxes/:id              delete

# Run state
POST   /v1/sandboxes/:id/stop | pause   freeze to disk (state → stopped)
POST   /v1/sandboxes/:id/start | resume restore (auto-unarchives)
POST   /v1/sandboxes/:id/archive        tar+zstd to cold storage
POST   /v1/sandboxes/:id/migrate        cross-host move

# Code & I/O
POST   /v1/sandboxes/:id/exec           direct TCP exec (P50 8 ms)
POST   /v1/sandboxes/:id/run-code       Python / Bash / Node — lang falls back to sandbox.language
GET    /v1/sandboxes/:id/terminal       WebSocket → in-VM PTY (xterm.js)
POST   /v1/sandboxes/:id/ssh-keys       rotate authorized_keys
GET    /v1/sandboxes/:id/metrics        per-sandbox cpu/ram/disk/load (E2B parity)

# Persistent shell sessions (Daytona-style — cwd survives between execs)
POST   /v1/sandboxes/:id/sessions       create  (body: {cwd})
GET    /v1/sandboxes/:id/sessions       list
DELETE /v1/sandboxes/:id/sessions/:sid
POST   /v1/sandboxes/:id/sessions/:sid/exec    {cmd, timeout_ms}
GET    /v1/sandboxes/:id/sessions/:sid/commands  history

# Git ops in-sandbox (Daytona toolbox parity — shells out to git in the guest)
POST   /v1/sandboxes/:id/git/clone | add | commit | push | pull | checkout
GET    /v1/sandboxes/:id/git/status | branches | log

# Files (streamed via invm-agent)
PUT|GET|DELETE  /v1/sandboxes/:id/files?path=
GET    /v1/sandboxes/:id/files/stat | list
POST   /v1/sandboxes/:id/files/mkdir
GET    /v1/sandboxes/:id/files/find?path=&pattern=    find by glob
GET    /v1/sandboxes/:id/files/grep?path=&pattern=    recursive grep
POST   /v1/sandboxes/:id/files/replace                {path, find, replace, glob}

# Snapshot / clone / fork
POST   /v1/sandboxes/:id/snapshot       ~25 ms
POST   /v1/sandboxes/:id/restore
POST   /v1/sandboxes/:id/clone          new sandbox from existing snapshot
POST   /v1/sandboxes/:id/fork           snapshot + clone in one call
GET    /v1/sandboxes/:id/snapshots
POST   /v1/templates/from-snapshot

# Networking
POST   /v1/sandboxes/:id/expose         {port, public:bool}
DELETE /v1/sandboxes/:id/expose/:port
POST   /v1/sandboxes/:id/egress-policy  {mode: "allow"|"deny", cidrs: [...]}

# Templates / volumes / ops
GET|POST                /v1/templates                       (content_hash auto-computed)
POST                    /v1/templates/from-image            ★ build from a Docker image (ubuntu:22.04 etc.) — async
GET|POST|DELETE         /v1/volumes
GET|POST|DELETE         /v1/webhooks                         lifecycle subscriptions, HMAC-SHA256 signed
GET                     /v1/billing/usage                    org roll-up: units, micros, USD
GET                     /metrics                             Prometheus
GET                     /llms.txt                            LLM/agent context file (single-file API ref)
GET                     /_admin/                             web dashboard
POST                    /internal/hosts/:id/state            drain | quarantined | ready (admin)
```

## Tests

```sh
# Spec audit — every line of the trial spec → endpoint + test
bash verify/spec-audit.sh

# Perf head-to-head with Cube
python3 verify/perf-concurrent-py.py 50
bash    verify/perf-quick.sh

# Production readiness
bash verify/burst-e2e.sh           # 300 paced creates — zero 503s
bash verify/stability-e2e.sh       # liveness + control-plane / host-agent / CH-death recovery
sudo bash verify/cleanup-orphans.sh

# Per-feature E2E
bash verify/fork-e2e.sh
bash verify/run-code-e2e.sh
bash verify/egress-policy-e2e.sh
bash verify/snap-restore-e2e.sh
bash verify/stop-start-e2e.sh
bash verify/archive-e2e.sh
bash verify/migration-e2e.sh
bash verify/multi-host-sim.sh
bash verify/ws-proxy-e2e.sh
bash verify/multiport.sh
bash verify/full-e2e.sh            # 19 checks across every shipped feature
```

## Admin panel — production posture

The panel is dev-convenient by default: served on `:3000/_admin/`, gated by a bearer token. For anything beyond a trial deployment, lock it down with one of:

- `ENABLE_ADMIN_PANEL=false` — kill the route entirely. Operators talk to the control plane through the `dnah` CLI and the API. This is the right default for a production control plane on the open internet.
- `ADMIN_PANEL_ALLOW=127.0.0.1,10.0.0.0/8` — IP-allowlist the route. Anything outside the CIDRs gets a 404 (we don't even leak the route's existence). Operators reach it via `ssh -L 3000:127.0.0.1:3000 cp-host` or a VPN.

Both env vars are read by the control plane at boot; flip them in `infra/systemd/daytonah-control-plane.service` or via `systemctl edit`. The token gate stays on top of either of these — the IP allowlist is defense-in-depth, not a replacement for the token.

## Operations

```sh
# Status / logs
ssh daytonah-host-01 "sudo systemctl status daytonah-control-plane daytonah-host-agent daytonah-edge-proxy"
ssh daytonah-host-01 "sudo journalctl -u daytonah-control-plane -f"

# Metrics
curl http://51.159.202.231:3000/metrics

# Drain a host
curl -X POST http://51.159.202.231:3000/internal/hosts/<host_id>/state \
  -H "Authorization: Bearer $DNAH_ADMIN_TOKEN" \
  -d '{"state":"draining"}'
```

Full runbook in [`DEPLOY.md`](./DEPLOY.md). Building a custom template from a Docker image: `sudo /home/ubuntu/daytonah/infra/scripts/template-from-docker.sh python:3.13-slim dnah-python --size-mb 768` then `POST /v1/templates`.

## Repo layout

| Dir | What |
|---|---|
| `control-plane/` | Bun + Hono + Drizzle + Postgres API · warmPool · reconciler · billing · WS terminal bridge |
| `host-agent/` | Go agent — spawns CH, manages TAPs/IPs/snapshots, archive, GPU pool, orphan sweep |
| `invm-agent/` | Go PID-1 in-VM agent on TCP `:18047` — exec / pty / files / prep_snapshot |
| `edge-proxy/` | Reverse proxy: `<port>-<sbxid>.<host>.nip.io` → VM (HMAC + WS) |
| `mini-panel/` | Single-file htmx admin UI |
| `sdk-ts/` · `sdk-py/` · `cli/` | TypeScript SDK, Python SDK, compiled `dnah` CLI |
| `infra/` | Host bootstrap, systemd units, CH installer, kernel + rootfs builders |
| `verify/` | E2E + perf + stability scripts |
| `research/` | Architectural decisions sourced from prior art |

## Docs

- [`GAPS.md`](./GAPS.md) — remaining work + effort estimates
- [`SECURITY.md`](./SECURITY.md) — threat model, per-attack-class posture
- [`DEPLOY.md`](./DEPLOY.md) — fresh-host provisioning, GPU section, hardening
- [`verify/PERF.md`](./verify/PERF.md) — benchmark methodology + numbers
- `BUILD.md` · `research/` — day-by-day build playbook and architectural notes

## License

Apache 2.0 attribution preserved for any lifted upstream (Cloud Hypervisor, Cube patterns documented in `research/`). DaytoNah-original code: TBD.
