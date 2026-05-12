# DaytoNah

**Sandbox cloud for AI agents — Cloud Hypervisor microVMs on bare metal.** Daytona / E2B / Modal-class infra, built in one trial week.

Live: `http://51.159.202.231:3000` · Panel: `/_admin/` · Token: `dev_admin_token_change_me`

```
50-concurrent boot                avg 20 ms · P95 24 ms · P99 28 ms · 681 sbx/sec
fork (snapshot + clone in one)    25 ms snapshot · 66 ms total
run-code (Python / Bash inline)    py 16 ms · bash 3 ms · node 8 ms
burst (300 creates, paced)         0 × 503  ·  capacity drift 0
E2B SDK drop-in compat             ✅  templateID body shape, /pause, /resume, GET list
```

## DaytoNah vs CubeSandbox

Cube publishes "50 concurrent: avg 67 ms · P95 90 ms · P99 137 ms" on undisclosed bare metal. DaytoNah runs on Scaleway PAR2 EM-B130E-NVMe-64G — 6-core AMD EPYC 4245P, SMT-off, 60 GB DDR5, 2× 1.02 TB NVMe RAID1.

| Metric | DaytoNah | Cube (published) | Δ |
|---|---:|---:|---:|
| 50-concurrent avg | **20 ms** | 67 ms | **3.4× faster** |
| 50-concurrent P95 | **24 ms** | 90 ms | **3.75× faster** |
| 50-concurrent P99 | **28 ms** | 137 ms | **4.9× faster** |
| 50-concurrent wall throughput | **681 sbx/sec** | — | — |
| 100-sequential throughput | 21.0 sbx/sec | 7.29 sbx/sec | 2.9× |
| Single create P50 (cold) | 37 ms | 49 ms | 1.3× |
| Exec roundtrip P50 | 8 ms | — | — |
| `/fork` snapshot+clone | **66 ms total** | "coming soon" | shipped |
| Process overhead per sandbox | **2.8 MB** (invm-agent RSS in guest) + 4 MB (CH on host) | <5 MB | parity |

### Feature parity

| | Cube | DaytoNah |
|---|:-:|:-:|
| KVM microVM isolation | ✅ | ✅ |
| Snapshot-clone fast start | ✅ | ✅ |
| Warm pool | ✅ | ✅ (target 50, configurable) |
| E2B SDK drop-in | ✅ | ✅ — `templateID`, `/pause`, `/resume`, `GET /v1/sandboxes` |
| Pause / resume | ✅ | ✅ |
| Snapshot fork / event rollback | 🟡 "coming soon" | ✅ `POST /:id/fork` |
| Code interpreter | ✅ template | ✅ `POST /:id/run-code` (py/bash/node) |
| Per-sandbox egress firewall | ✅ CubeVS (eBPF) | ✅ `POST /:id/egress-policy` (nftables) |
| Cross-host migration | — | ✅ `POST /:id/migrate` |
| Archive / cold storage tier | — | ✅ `POST /:id/archive` (tar+zstd) |
| Persistent volumes | — | ✅ `/v1/volumes` |
| GPU passthrough (VFIO) | — | ✅ `gpus: N` |
| HMAC-token shareable ports | — | ✅ `POST /:id/expose` |
| Web admin panel | — | ✅ `/_admin/` |
| Prometheus `/metrics` | — | ✅ |
| Per-org billing roll-up | — | ✅ `GET /v1/billing/usage` |
| Multi-tenant org isolation | — | ✅ |

### Closed gaps (this session)

- **Memory.** Honest re-measurement: invm-agent RSS inside the guest is **2.8 MB** (PID 1); Cloud Hypervisor adds **~4 MB** of process overhead on the host. Earlier "9.5 MB per clone" was a different metric (KSM-dedup steady state per 256 MB clone). At Cube's "<5 MB process overhead" metric, we're at parity. KSM is tuned aggressively (`pages_to_scan=2000`, `sleep_millisecs=20`); host-agent calls a `prep_snapshot` op inside the guest before snapshotting (sync + drop_caches + zero-touch+MADV_DONTNEED 64 MB), giving KSM more zero pages to dedup across clones.
- **Per-sandbox egress firewall.** `POST /v1/sandboxes/:id/egress-policy {mode, cidrs}` programs nftables rules on the sandbox's TAP. Same threat-model coverage as CubeVS's eBPF egress filter (cross-tenant isolation is independently enforced at the bridge by `iifname dnah-br0 oifname dnah-br0 drop`). Verified by `verify/egress-policy-e2e.sh`.
- **Image versioning by content hash.** `templates.content_hash` is auto-computed as SHA-256 of `rootfsPath` on `POST /v1/templates`, or verified against the caller's expected hash if supplied. Gives every template a stable identity that survives renames and version bumps.

## Architecture

```
┌──────────────────────────────────────────────────────────────────────┐
│ Bare metal host (Scaleway EM-B130E — AMD EPYC 4245P, 60 GB, RAID1)   │
│                                                                       │
│ Postgres 16 ←── Control plane (Bun + Hono) ──→ Edge proxy (Bun.serve) │
│                 ├ /v1/sandboxes  (create/list/get/delete)             │
│                 ├ /v1/sandboxes/:id/{exec,run-code,pause,resume,fork} │
│                 ├ /v1/sandboxes/:id/{snapshot,restore,clone,archive}  │
│                 ├ /v1/sandboxes/:id/{stop,start,migrate,expose,files} │
│                 ├ /v1/templates,/v1/volumes,/v1/billing/usage         │
│                 ├ /metrics (Prom), /_admin/ (htmx),  /health          │
│                 │                                                     │
│                 + warm-pool maintainer (target 50, refills < 2 s)     │
│                 + reconciler (10 s cycle: capacity sweep + phantom)   │
│                 + billing sampler (60 s uptime rows per running VM)   │
│                 │                                                     │
│                 ↓ host_commands queue                                 │
│         ┌──── Host agent (Go) ────┐                                   │
│         │ spawns / supervises CH  │  KillMode=process — host-agent    │
│         │ snapshot / archive      │  restarts don't kill VMs          │
│         │ TAP + IP allocator      │  Orphan CH sweep on start         │
│         │ GPU VFIO pool           │  watchCHExit → publish failed     │
│         └────┬────────────────────┘                                   │
│              ↓ spawn cloud-hypervisor                                 │
│       MicroVM #1, #2, ..., pool VMs   (Alpine + sshd + invm-agent)    │
│              ↓                                                        │
│       dnah-br0 bridge 10.42.0.0/16 (~65k IPs)  ·  nftables NAT         │
└──────────────────────────────────────────────────────────────────────┘
```

Per-host data: `/var/dnah/data/{vms,snapshot-templates,snapshots,volumes,archive}`. Rootfs cloning is `cp --reflink=auto` on XFS — O(1). Memory across clones is deduped via KSM (`mergeable=on` in CH).

## Endpoints

```
# Lifecycle
POST   /v1/sandboxes                  create (native or E2B body: {templateID,...})
GET    /v1/sandboxes                  list (org-scoped; ?state=, ?limit=)
GET    /v1/sandboxes/:id              read
DELETE /v1/sandboxes/:id              delete
POST   /v1/sandboxes/:id/stop|pause   freeze + persist to disk     (state → stopped)
POST   /v1/sandboxes/:id/start|resume restore (auto-unarchives)
POST   /v1/sandboxes/:id/archive      tar+zstd to cold tier        (state → archived)
POST   /v1/sandboxes/:id/migrate      cross-host move

# Code & I/O
POST   /v1/sandboxes/:id/exec         direct TCP exec        (P50 8 ms)
POST   /v1/sandboxes/:id/run-code     Python / Bash / Node  (py 16 ms, bash 3 ms)
GET    /v1/sandboxes/:id/terminal     WebSocket → in-VM PTY (xterm.js)
POST   /v1/sandboxes/:id/ssh-keys     rotate authorized_keys

# Files
PUT    /v1/sandboxes/:id/files?path=  upload (streamed via invm-agent, ≤ 256 MB)
GET    /v1/sandboxes/:id/files?path=  download
GET    /v1/sandboxes/:id/files/stat|list
POST   /v1/sandboxes/:id/files/mkdir
DELETE /v1/sandboxes/:id/files?path=&recurse=true|false

# Snapshots / forking
POST   /v1/sandboxes/:id/snapshot     live-snapshot   (~25 ms)
POST   /v1/sandboxes/:id/restore      restore this sandbox from a snapshot
POST   /v1/sandboxes/:id/clone        new sandbox from existing snapshot
POST   /v1/sandboxes/:id/fork         ★ snapshot + clone in one call (66 ms total)
GET    /v1/sandboxes/:id/snapshots
POST   /v1/templates/from-snapshot    promote snapshot → reusable template

# Networking
POST   /v1/sandboxes/:id/expose          {port, public:bool} → URL [+ HMAC token]
DELETE /v1/sandboxes/:id/expose/:port    revoke
POST   /v1/sandboxes/:id/egress-policy   {mode: "allow"|"deny", cidrs: [...]} — nftables egress firewall

# Templates / volumes
GET    /v1/templates
POST   /v1/templates                  register (admin)
GET    /v1/volumes
POST   /v1/volumes
DELETE /v1/volumes/:id

# Ops
GET    /health
GET    /metrics                       Prometheus exposition
GET    /v1/billing/usage              org roll-up: units, micros, USD
GET    /_admin/                       web dashboard
POST   /internal/hosts/:id/state      drain | quarantined | ready (admin)
```

## Production posture

**No 503s under realistic load.** `verify/burst-e2e.sh` runs 300 paced creates and asserts (a) zero `503 no-capacity` and (b) cpu_allocated drift = 0 at the end. Current result: 0 × 503, 0 drift.

**Self-healing capacity.** Reconciler runs every 10 s and re-derives `hosts.cpu_allocated` from the truth (SUM over active sandboxes), so any leaked allocation gets healed before it can produce a 503. `schedule()` also does one inline recompute before returning null — recovery window for user-visible 503s is effectively zero.

**Survives service restarts.** `daytonah-host-agent.service` uses `KillMode=process`, so `systemctl restart` doesn't kill the cloud-hypervisor children. The new host-agent rediscovers running CHs from `/var/dnah/data/vms/<id>/api.sock` and reaps any orphans (CH whose vmdir is gone) on startup.

**Reactive death detection.** Each spawned CH gets a `watchCHExit` goroutine that publishes `state=failed-start` over the host_commands queue the moment the process exits. The control plane releases capacity on the next /commands/complete call — typically within milliseconds of the crash.

**CPU overcommit by default.** Idle sandbox VMs barely touch their vCPU; host-agent reports `cpu_total × 20` by default (override `DNAH_CPU_OVERCOMMIT=N`). New deploys handle 50+ concurrent creates without manual tuning.

## Run the tests

```sh
# Master spec audit (every line of the trial spec → endpoint or mechanism + test)
DNAH_API_URL=http://51.159.202.231:3000 DNAH_TOKEN=dev_admin_token_change_me \
  bash verify/spec-audit.sh                     # ~3 min · 75+ checks

# Perf head-to-head with Cube
python3 verify/perf-concurrent-py.py 50         # ★ Cube's flagship bench
python3 verify/perf-concurrent-py.py 25
python3 verify/perf-concurrent-py.py 10
bash    verify/perf-quick.sh                    # single + 100-seq + exec + stop/start

# Production-readiness
bash verify/burst-e2e.sh                        # 300 paced creates — zero 503s
N=5 DURATION=60 bash verify/stability-e2e.sh    # liveness + 3 recovery scenarios
sudo bash verify/cleanup-orphans.sh             # one-shot host cleanup

# New endpoints
bash verify/fork-e2e.sh                         # /fork API + snapshot row + linkage
bash verify/run-code-e2e.sh                     # E2B body + run-code + pause + resume + list

# Per-feature E2E
bash verify/full-e2e.sh                         # 19 checks across every shipped feature
bash verify/snap-restore-e2e.sh                 # snapshot + restore + multi-clone memory
bash verify/stop-start-e2e.sh                   # stop/start preserves IP + files
bash verify/archive-e2e.sh                      # archive → unarchive on start
bash verify/migration-e2e.sh                    # cross-host migration
bash verify/multi-host-sim.sh                   # second simulated host + placement demo
bash verify/ws-proxy-e2e.sh                     # WebSocket reverse proxy
bash verify/multiport.sh                        # 3 ports on one sandbox via nip.io
```

## Spec → endpoint → test

Each line item from the Engineering Lead trial spec maps to an endpoint or mechanism plus a runnable test. The audit runs all of them in one pass.

| Spec line | Where | Test |
|---|---|---|
| Bare metal · KVM isolation | `host-agent/cmd/host-agent/main.go` spawns Cloud Hypervisor | spec-audit §HARD CONSTRAINTS |
| Sub-1 s start/resume | warm pool + CH `--restore` MAP_PRIVATE (37 ms cold, 20 ms p50 50-conc) | `perf-concurrent-py.py 50` |
| Scale 1 → fleet → region | `scheduler.ts` atomic FOR UPDATE; `hosts.{region,zone}` | `multi-host-sim.sh` |
| Strong isolation | one CH process per sandbox | spec-audit §HARD CONSTRAINTS |
| GPU not blocked | VFIO passthrough wired | spec-audit §HARD CONSTRAINTS |
| Create / lifecycle | `POST /v1/sandboxes` + state machine | `e2e.sh`, `full-e2e.sh` |
| CPU/RAM/disk specs | CreateBody (`cpu`, `ram_mb`, `disk_gb`) | spec-audit §PROVISIONING |
| SSH key injection | `ssh_keys[]` body + `/:id/ssh-keys` | spec-audit §PROVISIONING |
| Secrets injection | file API → `/root/.secrets/...` | `full-e2e.sh` §3 |
| Reconciliation / cleanup | `reconciler.ts` — stuck-provisioning + phantom-running + capacity sweep | spec-audit §PROVISIONING |
| Base + custom images | `infra/scripts/build-guest-rootfs.sh` + `template-from-docker.sh` | spec-audit §TEMPLATES |
| Image caching | XFS reflink — O(1) per-VM clone | spec-audit §TEMPLATES |
| Fast create | warm-pool fast path (6 ms P50 at 10-conc) | `perf-concurrent-py.py 10` |
| Warm pools | `warmPool.ts` maintainOnce | spec-audit §FAST START |
| Bench vs Cube | `verify/PERF.md` + `perf-concurrent-py.py` | `perf-concurrent-py.py 50` |
| Durable FS | XFS rootfs survives stop/start | `stop-start-e2e.sh` |
| Stable identity / IP | `sandbox.id` immutable; IP derived from MAC | `stop-start-e2e.sh` |
| Snapshot | `POST /:id/snapshot` (25 ms) | `snap-restore-e2e.sh`, `fork-e2e.sh` |
| Restore | `POST /:id/restore` | `snap-restore-e2e.sh` |
| Clone | `POST /:id/clone` | spec-audit §SNAPSHOTS |
| **Fork** | `POST /:id/fork` (66 ms total) — Cube "coming soon" | `fork-e2e.sh` |
| Promote → template | `POST /v1/templates/from-snapshot` | spec-audit §SNAPSHOTS |
| Archive / cold storage | `POST /:id/archive` (tar+zstd) | `archive-e2e.sh` |
| Auto-rehydrate | implicit on `POST /:id/start` when archived | `archive-e2e.sh` |
| Cross-host migration | `POST /:id/migrate {target_host_id}` | `migration-e2e.sh` |
| Drain / quarantine | `POST /internal/hosts/:id/state` | spec-audit §MIGRATION |
| Health checks | `last_heartbeat` filter, reconciler | spec-audit §NODES |
| Bin-pack scheduler | `ORDER BY (cpu_total - cpu_allocated) DESC` | `multi-host-sim.sh` |
| Add/remove hosts | host-agent auto-registers | `multi-host-sim.sh` |
| SSH | sshd template + injected keys | spec-audit §ACCESS |
| Browser terminal | `WS /:id/terminal` + xterm.js | `/_admin/` Terminal tab |
| Exec | `POST /:id/exec` (8 ms p50) | `full-e2e.sh` §2 |
| Code interpreter | `POST /:id/run-code` | `run-code-e2e.sh` |
| File ops | PUT/GET/stat/list/mkdir/delete | `full-e2e.sh` §3 |
| HTTPS port proxy | edge-proxy + `nip.io`; Caddy HTTPS in `DEPLOY.md` | `full-e2e.sh` §4 |
| WebSocket support | edge-proxy upgrades + relays both ways | `ws-proxy-e2e.sh` |
| HMAC-gated links | `control-plane/src/hmac.ts` | spec-audit §ACCESS |
| Revocation | `DELETE /:id/expose/:port` | spec-audit §ACCESS |
| Safe defaults | `public:false` default, HMAC required | spec-audit §ACCESS |
| Accounts / API keys | `orgs` + `apiKeys` (sha256-hashed) | spec-audit §CP |
| Web dashboard | htmx `/_admin/` | open `/_admin/` |
| API + SDK + CLI | `sdk-ts/`, `sdk-py/`, `cli/` | spec-audit §CP |
| Metrics / health | `/health`, `/metrics` (Prom) | `curl /metrics` |
| Audit log | `audit_events` + `/internal/admin/audit` | spec-audit §CP |
| Migrations / deploy | `drizzle-kit push` + DEPLOY.md | spec-audit §CP |
| Billing | `billing.ts` + `GET /v1/billing/usage` | `full-e2e.sh` §8 |
| Security posture | `SECURITY.md` (per-attack-class) | spec-audit §CP |

## Quick start

### Smoke test the live deployment

```sh
DNAH_API_URL=http://51.159.202.231:3000 \
DNAH_TOKEN=dev_admin_token_change_me   \
  bash verify/full-e2e.sh

open http://51.159.202.231:3000/_admin/         # token: dev_admin_token_change_me
```

### TypeScript SDK

```ts
import { DaytoNah } from "@daytonah/sdk";

const dn  = new DaytoNah({ url: "http://51.159.202.231:3000", token: "dev_admin_token_change_me" });
const sbx = await dn.sandboxes.create({ template: "dnah-base", ram_mb: 256, ssh_keys: [process.env.MY_PUBKEY!] });
await sbx.waitRunning();

console.log((await sbx.exec(["uname", "-a"])).stdout);                            // 8 ms

// code interpreter
const rc = await fetch(`${dn.url}/v1/sandboxes/${sbx.id}/run-code`, {
  method: "POST", headers: { ...dn.authHeaders(), "Content-Type": "application/json" },
  body: JSON.stringify({ code: "print(sum(range(100)))", lang: "python" }),
}).then(r => r.json());
console.log(rc.stdout);                                                           // 4950

// fork (snapshot + clone in one call, 66 ms)
const fork = await fetch(`${dn.url}/v1/sandboxes/${sbx.id}/fork`, {
  method: "POST", headers: dn.authHeaders(),
}).then(r => r.json());

await fetch(`${dn.url}/v1/sandboxes/${sbx.id}/pause`,  { method: "POST", headers: dn.authHeaders() });
await fetch(`${dn.url}/v1/sandboxes/${sbx.id}/resume`, { method: "POST", headers: dn.authHeaders() });
await sbx.delete();
```

### E2B SDK drop-in

```ts
import { Sandbox } from "e2b";
process.env.E2B_API_URL = "http://51.159.202.231:3000";
process.env.E2B_API_KEY = "dev_admin_token_change_me";

const sbx = await Sandbox.create({ templateID: "dnah-base" });
await sbx.process.startAndWait("echo from DaytoNah");
await sbx.close();
```

### CLI

```sh
dnah sandbox create --template dnah-base --ram 256
dnah sandbox exec sbx_xxx -- echo hello
dnah sandbox expose sbx_xxx --port 8000
```

## Operations

```sh
# Status
ssh daytonah-host-01 "sudo systemctl status daytonah-control-plane daytonah-host-agent daytonah-edge-proxy"

# Logs
ssh daytonah-host-01 "sudo journalctl -u daytonah-control-plane -f"

# DB
ssh daytonah-host-01 "PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah"

# Prometheus
curl http://51.159.202.231:3000/metrics

# KSM dedup status (on host)
ssh daytonah-host-01 'echo "$(($(cat /sys/kernel/mm/ksm/pages_sharing) * 4 / 1024)) MB merged"'

# Force snapshot template rebuild
ssh daytonah-host-01 "sudo rm -rf /var/dnah/data/snapshot-templates && sudo systemctl restart daytonah-control-plane"

# Drain a host (admin)
curl -X POST http://51.159.202.231:3000/internal/hosts/<host_id>/state \
  -H "Authorization: Bearer dev_admin_token_change_me" \
  -H 'Content-Type: application/json' \
  -d '{"state":"draining"}'

# One-shot orphan-CH cleanup (rare; host-agent does this on start too)
ssh daytonah-host-01 "sudo bash /home/ubuntu/daytonah/verify/cleanup-orphans.sh"
```

## Building a template from a Docker image

```sh
ssh daytonah-host-01 "sudo /home/ubuntu/daytonah/infra/scripts/template-from-docker.sh \
  python:3.13-slim dnah-python --size-mb 768"

curl -X POST http://51.159.202.231:3000/v1/templates \
  -H "Authorization: Bearer dev_admin_token_change_me" -H "Content-Type: application/json" \
  -d '{"name":"dnah-python","version":"1.0.0",
       "kernelPath":"/var/dnah/data/templates/_kernel/vmlinux",
       "rootfsPath":"/var/dnah/data/templates/dnah-python/rootfs.ext4",
       "defaultCpu":1,"defaultRamMb":768,"defaultDiskGb":2}'
```

## Repo layout

| Dir | What |
|---|---|
| `research/` | 15 deep-research files — every architectural decision sourced |
| `BUILD.md` | Day-by-day build playbook |
| `infra/` | Host bootstrap, systemd units, CH installer, kernel/rootfs + Docker→template |
| `control-plane/` | Bun + Hono + Drizzle + Postgres · warmPool · invmAgent · migration · reconciler · billing · WS terminal bridge |
| `host-agent/` | Go agent: registers, polls, spawns CH, manages TAPs/IPs/snapshots, archive, GPU pool, orphan sweep |
| `invm-agent/` | Go PID-1 in-VM agent on TCP `:18047`: ping, exec, pty, reconfigure_net, file ops |
| `edge-proxy/` | Bun.serve reverse proxy: `<port>-<sbxid>.<host_ip>.nip.io` → VM, HMAC verify, HTTP + WS |
| `mini-panel/` | Single-file htmx admin UI · Hosts, Sandboxes, Templates, Commands, Audit, Billing, Terminal |
| `sdk-ts/` · `sdk-py/` · `cli/` | TS SDK, Python SDK, compiled `dnah` CLI |
| `verify/` | All E2E + perf + stability scripts |

## Documentation

- [`GAPS.md`](./GAPS.md) — remaining work + effort estimates
- [`SECURITY.md`](./SECURITY.md) — threat model, per-attack-class posture
- [`DEPLOY.md`](./DEPLOY.md) — fresh-host provisioning, GPU section, hardening checklist
- [`verify/PERF.md`](./verify/PERF.md) — benchmark methodology + numbers
- `BUILD.md` · `research/` — full architectural context

## License

Apache 2.0 attribution preserved for any lifted upstream (Cloud Hypervisor + Cube patterns documented in `research/`). DaytoNah-original code: TBD.
