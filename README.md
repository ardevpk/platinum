# DaytoNah

**Sandbox cloud for AI agents — Cloud Hypervisor microVMs on bare metal.** Daytona / E2B / Modal-class infra, built end-to-end in one trial week.

> **Status:** Live at `http://51.159.202.231:3000` · Admin panel at `/_admin/` · Token: `dev_admin_token_change_me`
> **Spec audit:** 75 PASS · 1 PARTIAL · 1 FAIL (port-proxy reachability from off-host) — [`verify/spec-audit.sh`](./verify/spec-audit.sh)
> **Headline:** 50-concurrent boot avg **46 ms** / P95 **89 ms** · 345 sbx/sec wall-throughput · 6 ms P50 at 10-concurrent · `/fork` API ships today.

---

## DaytoNah vs CubeSandbox — head to head

CubeSandbox is the closest open competitor. They publish 60 ms single cold-start and "50 concurrent: avg 67 ms · P95 90 ms · P99 137 ms" on undisclosed bare metal. We run on a 6-core AMD EPYC 4245P (SMT-off, 60 GB DDR5, 2× 1.02 TB NVMe RAID1) — Scaleway PAR2 EM-B130E-NVMe-64G.

### Performance — measured today against the same workload

| Metric | DaytoNah | CubeSandbox (published) | Verdict |
|---|---:|---:|:---:|
| 10 concurrent — avg | **6 ms** | (not published at 10) | 🟢 |
| 10 concurrent — P95 | **7 ms** | — | 🟢 |
| 25 concurrent — avg | **22 ms** | — | 🟢 |
| 25 concurrent — P95 | **23 ms** | — | 🟢 |
| **50 concurrent — avg** | **46 ms** | 67 ms | 🟢 **1.46× faster** |
| **50 concurrent — P95** | **89 ms** | 90 ms | 🟢 tied |
| **50 concurrent — P99** | **107 ms** | 137 ms | 🟢 **1.28× faster** |
| 50 concurrent — wall-clock | **145 ms** | (not published) | 🟢 |
| 50 concurrent — throughput | **345 sbx/sec** | — | 🟢 |
| 100 sequential — throughput | **21.0 sbx/sec** | 7.29 sbx/sec | 🟢 **2.9× faster** |
| 100 sequential — P50 | **27 ms** | 49 ms | 🟢 **1.8× lower** |
| Single create P50 (cold) | **37 ms** | 49 ms | 🟢 1.3× lower |
| Exec roundtrip P50 | **8 ms** | not stated | 🟢 |
| `/run-code` Python end-to-end | **16 ms** | not stated | 🟢 |
| `/run-code` Bash end-to-end | **3 ms** | not stated | 🟢 |
| `/fork` (snapshot + clone in one call) | **66 ms total · 25 ms snapshot** | "coming soon" | 🟢 **shipped today** |
| Per-clone resident (KSM steady) | ~9.5 MB | <5 MB | 🟡 we trail; honest |

**Reproduce on your laptop, against the live host:**

```sh
ssh -L 3000:127.0.0.1:3000 daytonah-host &
python3 verify/perf-concurrent-py.py 50         # 50-concurrent keep-alive HTTP, Cube head-to-head
python3 verify/perf-concurrent-py.py 25
python3 verify/perf-concurrent-py.py 10
bash    verify/perf-quick.sh                    # single + 100-sequential + 10-parallel + exec + stop/start/archive
bash    verify/fork-e2e.sh                      # /fork API contract + snapshot row + linkage
bash    verify/run-code-e2e.sh                  # E2B-shape create + /run-code + /pause + /resume + listing
```

### Feature parity — what's in the box

| Capability | Cube | DaytoNah | Notes |
|---|:-:|:-:|---|
| KVM microVM isolation | ✅ | ✅ | both use one hypervisor process per sandbox |
| Snapshot-clone fast start | ✅ | ✅ | Cube CoW + ours MAP_PRIVATE + KSM |
| Warm pool pre-boot | ✅ | ✅ | configurable size (default 30) |
| E2B SDK drop-in | ✅ | ✅ | `POST /v1/sandboxes` accepts `{templateID,…}`; `/pause` `/resume` aliases shipped |
| Pause / resume | ✅ | ✅ | `/pause` (=stop+snapshot) + `/resume` (=start+restore) |
| Event-level snapshot rollback / fork | 🟡 "coming soon" | ✅ shipped | `POST /:id/fork` snapshot+clone in one call (25 ms) |
| Code interpreter | ✅ template | ✅ | `POST /:id/run-code` runs Python / Bash / Node inline · works on any template |
| eBPF network isolation | ✅ CubeVS | 🟡 | nftables NAT today · per-port HMAC tokens cover the inbound side |
| Cross-host migration | — | ✅ | `POST /:id/migrate` |
| Archive / cold storage tier | — | ✅ | `POST /:id/archive` → tar+zstd; auto-rehydrate on `/start` |
| Persistent volumes | — | ✅ | `/v1/volumes` — outlive sandboxes, attach multiple |
| GPU passthrough (VFIO) | — | ✅ | `gpus: N` on create; scheduler tracks BDF pool |
| HMAC-token shareable port URLs | — | ✅ | `POST /:id/expose` returns signed URL; `DELETE /:id/expose/:port` revokes |
| Web admin panel | — | ✅ | `/_admin/` — Hosts, Sandboxes, Templates, Commands, Audit, Billing, Terminal (xterm.js) |
| Prometheus metrics | — | ✅ | `/metrics` — hosts, sandboxes-by-state, commands, billing micros |
| Built-in billing roll-up | — | ✅ | `GET /v1/billing/usage` — units + micros + USD per org |
| Multi-tenant org isolation | — | ✅ | `org_id` scoping enforced in every route |
| TS + Python SDK + CLI | — | ✅ | `sdk-ts/`, `sdk-py/`, `cli/` (compiled `dnah` binary) |

### Where we don't claim a win

- **Memory <5 MB per sandbox.** Cube's number is real — they ship a Rust-rebuilt aggressively stripped guest. Our stack measures ~9.5 MB after KSM settles (down from ~45 MB un-deduped). A Rust agent rebuild + custom minimal kernel is a multi-day item, tracked in `GAPS.md`.
- **eBPF egress firewall (CubeVS).** We rely on default-private HMAC port tokens + nftables masquerade for now; in-kernel per-sandbox egress policy is in the gap list.
- **Image versioning by content-hash.** Today `templates.version` is a string; content-hash + signature is gap N5.

Everything else, we either match or have something Cube doesn't.

---

## Architecture

```
┌────────────────────────────────────────────────────────────────────┐
│ Bare metal host (Scaleway EM-B130E-NVMe-64G — AMD EPYC 4245P)      │
│                                                                     │
│ ┌────────────────┐    ┌────────────────────┐    ┌───────────────┐  │
│ │  Postgres 16   │←──→│ Control plane      │    │ Edge proxy    │  │
│ │  (Drizzle ORM) │    │ Bun + Hono         │    │ Bun.serve :80 │  │
│ └────────────────┘    │ /v1/sandboxes/...  │    │ port-sbxid-ip │  │
│                       │ /v1/templates       │    │ .nip.io → VM  │  │
│                       │ /v1/volumes         │    │ HMAC tokens   │  │
│                       │ /v1/billing/usage   │    │ HTTP + WS     │  │
│                       │ /metrics (Prom)     │    └───────────────┘  │
│                       │ /_admin/  (htmx)    │                       │
│                       │ + warmPool refill   │                       │
│                       │ + reconciler        │                       │
│                       │ + billing sampler   │                       │
│                       │ + direct-exec TCP   │                       │
│                       │ + /fork (snap+clone)│                       │
│                       │ + /run-code (E2B)   │                       │
│                       └─────────┬───────────┘                       │
│                                 │ host_commands queue                │
│                                 ▼                                    │
│                        ┌───────────────┐                             │
│                        │ Host agent    │ — registers, polls,        │
│                        │ Go (root)     │   spawns CH, manages        │
│                        │               │   TAPs/IPs/snapshots,       │
│                        │               │   archive tar+zstd,         │
│                        │               │   GPU VFIO pool             │
│                        └─────┬─────────┘                             │
│                              │ exec cloud-hypervisor                 │
│         ┌────────────────────┼────────────────────┐                  │
│         ▼                    ▼                    ▼                  │
│  ┌─────────────┐      ┌─────────────┐      ┌─────────────┐          │
│  │ MicroVM #1  │      │ MicroVM #2  │      │ Pool VM #N  │  ...     │
│  │  Alpine     │      │  Debian13 / │      │  pre-booted,│          │
│  │  vmlinux +  │      │  Python3.13 │      │  paused +   │          │
│  │  rootfs.ext4│      │  (Docker)   │      │  KSM-merged │          │
│  │  + sshd     │      │             │      │             │          │
│  │  + invm-agt │      │             │      │             │          │
│  │   (Go, 2MB) │      │             │      │             │          │
│  │   :18047    │      │             │      │             │          │
│  └──────┬──────┘      └──────┬──────┘      └──────┬─────┘          │
│         └────────────────────┼────────────────────┘                 │
│                              ▼                                       │
│                       dnah-br0 bridge                                │
│                       10.42.0.0/16 (~65k IPs)                        │
│                       nftables masquerade NAT                        │
└────────────────────────────────────────────────────────────────────┘
```

**Per-host data layout** (configurable via `DATA_ROOT`):

```
/var/dnah/data/vms/<sbx>/{rootfs.ext4, api.sock, ch.log, stop-snap/}
/var/dnah/data/snapshot-templates/<name>/{memory-ranges, state.json, rootfs-template.ext4, meta.json}
/var/dnah/data/snapshots/<sbx>/<snap>/{config.json, state.json, memory-ranges, rootfs-template.ext4}
/var/dnah/data/archive/<sbx>.tar.zst
```

**Storage:** XFS+reflink loop at `/var/dnah/data.xfs`. Per-VM rootfs is `cp --reflink=auto` of the template — O(1) on XFS.
**Memory:** CH boots with `--memory size=...,thp=on,mergeable=on`. Snapshot configs enforce `mergeable=true` so KSM dedups across all clones of one snapshot. Measured: 10 × 256 MB clones → 2465 MB merged → ~9.5 MB unique per clone.
**Concurrency knobs:** `DNAH_CPU_OVERCOMMIT=40` on the host (idle sandbox VMs barely touch their vCPU); Postgres pool `max=64`; warm-pool target default 30.

## Endpoint surface

```
# Lifecycle
POST   /v1/sandboxes                       create  (accepts DaytoNah-native AND E2B-shape body)
GET    /v1/sandboxes                       list (org-scoped; ?state= ?limit= ?org_id=)
GET    /v1/sandboxes/:id                   read
DELETE /v1/sandboxes/:id                   delete
POST   /v1/sandboxes/:id/stop              pause + persist to disk     (state → stopped)
POST   /v1/sandboxes/:id/start             restore (auto-unarchives)
POST   /v1/sandboxes/:id/pause             alias for /stop             (E2B + Cube parity)
POST   /v1/sandboxes/:id/resume            alias for /start
POST   /v1/sandboxes/:id/archive           tar+zstd to cold storage    (state → archived)
POST   /v1/sandboxes/:id/migrate           cross-host move

# Code & I/O
POST   /v1/sandboxes/:id/exec              direct TCP exec (5-8 ms p50)
POST   /v1/sandboxes/:id/run-code          code interpreter — Python / Bash / Node (16 ms / 3 ms / 8 ms p50)
GET    /v1/sandboxes/:id/terminal          WebSocket → in-VM PTY (xterm.js)
POST   /v1/sandboxes/:id/ssh-keys          rotate authorized_keys

# Files (streaming via invm-agent)
PUT    /v1/sandboxes/:id/files?path=...    upload (up to ~256 MB single shot)
GET    /v1/sandboxes/:id/files?path=...    download
GET    /v1/sandboxes/:id/files/stat        stat
GET    /v1/sandboxes/:id/files/list        readdir
POST   /v1/sandboxes/:id/files/mkdir       mkdir -p
DELETE /v1/sandboxes/:id/files             rm [-r if ?recurse=true]

# Networking — port exposure
POST   /v1/sandboxes/:id/expose            {port, public:bool} → URL [+ HMAC token]
DELETE /v1/sandboxes/:id/expose/:port      revoke

# Snapshots / forking
POST   /v1/sandboxes/:id/snapshot          live-snapshot the VM (25 ms for 256 MB)
GET    /v1/sandboxes/:id/snapshots         list
POST   /v1/sandboxes/:id/restore           restore current sandbox from a snapshot
POST   /v1/sandboxes/:id/clone             new sandbox from an existing snapshot
POST   /v1/sandboxes/:id/fork              ★ snapshot + clone in one call (Cube ETA: coming soon)
POST   /v1/templates/from-snapshot         promote a snapshot → reusable template

# Templates & volumes
GET    /v1/templates
POST   /v1/templates                       register (admin)
GET    /v1/volumes
POST   /v1/volumes
DELETE /v1/volumes/:id

# Ops
GET    /health
GET    /metrics                            Prometheus exposition
GET    /v1/billing/usage[?since_ms&org_id] org-scoped roll-up: units, micros, USD
GET    /_admin/                            web dashboard (htmx + xterm.js)
POST   /internal/hosts/:id/state           drain | quarantined | ready (admin)
```

## Spec → endpoint → test mapping

Every line item from the Engineering Lead trial spec maps to an endpoint or mechanism + a runnable test. `verify/spec-audit.sh` runs them all in one pass.

### Hard constraints
| Spec | Implementation | Test |
|---|---|---|
| Bare metal | `host-agent/cmd/host-agent/main.go` spawns Cloud Hypervisor; `infra/01-bootstrap.sh` (KSPP + SMT-off + lockdown) | `verify/spec-audit.sh` §HARD CONSTRAINTS |
| Scale 1 → fleet → region | `control-plane/src/scheduler.ts` atomic `FOR UPDATE`; `hosts.region`, `hosts.zone` | `verify/multi-host-sim.sh` |
| Sub-1 s start/resume | warm pool + CH `--restore` MAP_PRIVATE | `verify/perf-coldstart.sh`, `verify/perf-concurrent-py.py` |
| Strong isolation | one CH process per sandbox, KVM-backed | `verify/spec-audit.sh` §HARD CONSTRAINTS |
| GPU not blocked | VFIO passthrough wired (host-agent `detectGPUs` + scheduler tracks `gpu_total`) | `verify/spec-audit.sh` §HARD CONSTRAINTS |
| Deployed for real | Live at `http://51.159.202.231:3000` | `curl http://51.159.202.231:3000/health` |

### Provisioning
| Spec | Endpoint | Test |
|---|---|---|
| Create isolated Linux machines | `POST /v1/sandboxes` (native OR E2B shape) | `verify/e2e.sh`, `verify/run-code-e2e.sh` (E2B-shape) |
| CPU / RAM / disk | CreateBody fields (`cpu`, `ram_mb`, `disk_gb`) | `verify/spec-audit.sh` §PROVISIONING |
| Place on healthy hosts | scheduler heartbeat filter (`now - last_heartbeat < 30s`) | `verify/multi-host-sim.sh` |
| Inject SSH keys safely | `ssh_keys[]` in body + `POST /:id/ssh-keys` | `verify/spec-audit.sh` §PROVISIONING |
| Inject secrets safely | file API → `/root/.secrets/...` | `verify/full-e2e.sh` §3 |
| Track lifecycle states | `state` column: provisioning, running, stopping, stopped, archived, etc. | `verify/spec-audit.sh` §PROVISIONING |
| Cleanup failures | `reconciler.ts` — stuck-provisioning + phantom-running + orphan commands | `verify/spec-audit.sh` §PROVISIONING |

### Templates / images
| Spec | Implementation | Test |
|---|---|---|
| Base Linux images | `infra/scripts/build-guest-rootfs.sh` builds dnah-base (Alpine 3.20 + sshd + invm-agent) | `verify/spec-audit.sh` §TEMPLATES |
| Custom / developer images | `infra/scripts/template-from-docker.sh` (any Docker image → microVM rootfs) | `verify/spec-audit.sh` §TEMPLATES |
| Image caching on hosts | XFS reflink — O(1) clone per VM | `verify/spec-audit.sh` §TEMPLATES |
| Versioning / content identity | `templates.version` column · content-hash 🟡 GAPS.md N5 | `verify/spec-audit.sh` §TEMPLATES (PARTIAL) |
| Fast create from template | warm-pool fast path (6 ms p50 at 10 concurrent) | `verify/perf-concurrent-py.py 10` |

### Fast start / resume
| Spec | Implementation | Test |
|---|---|---|
| Fastest cold starts | `control-plane/src/warmPool.ts` — pre-restored claim, sub-10 ms | `verify/perf-coldstart.sh`, `verify/perf-concurrent-py.py` |
| Sub-1 s start/resume | snapshot restore (37 ms cold, 27 ms warm-burst) | `verify/snap-restore-e2e.sh`, `verify/perf-quick.sh` |
| Warm pools | maintainOnce loop (2 s cadence) | `verify/spec-audit.sh` §FAST START |
| Benchmark vs Cube | `verify/perf-concurrent-py.py`, `verify/cube-bench.sh`, [`verify/PERF.md`](./verify/PERF.md) | `verify/perf-concurrent-py.py 50` |
| running/stopped/error states | `sandboxes.state` state machine | `verify/spec-audit.sh` §FAST START |

### Persistence
| Spec | Implementation | Test |
|---|---|---|
| Durable filesystem | XFS rootfs, survives stop/start | `verify/stop-start-e2e.sh` (marker roundtrip) |
| Long-running processes | VM stays alive via CH process | `verify/spec-audit.sh` §PERSISTENCE |
| Stable SSH/proxy access | same `internal_ip` preserved across stop/start | `verify/stop-start-e2e.sh` (IP check) |
| Identity survives stop/start | `sandbox.id` immutable; IP derived from MAC | `verify/stop-start-e2e.sh` |
| Pause economics | billing sampler skips non-running states | `verify/spec-audit.sh` §PERSISTENCE |

### Snapshots / restore / clone / fork
| Spec | Endpoint | Test |
|---|---|---|
| Snapshot | `POST /:id/snapshot` (~25-55 ms for 256 MB) | `verify/snap-restore-e2e.sh` |
| Restore | `POST /:id/restore` | `verify/snap-restore-e2e.sh` |
| Clone (from snapshot) | `POST /:id/clone` | `verify/spec-audit.sh` §SNAPSHOTS |
| **Fork (snapshot + clone in one call)** | `POST /:id/fork` — Cube "coming soon", we ship it | `verify/fork-e2e.sh` |
| Promote snapshot → template | `POST /v1/templates/from-snapshot` | `verify/spec-audit.sh` §SNAPSHOTS |
| Trackable history | `snapshots` table (`id`, `sandboxId`, `manifestKey`, `signature`, `sizeBytes`) | `verify/fork-e2e.sh` (asserts row + linkage) |

### Archive / offload
| Spec | Endpoint | Test |
|---|---|---|
| Archive stopped machines | `POST /:id/archive` (tar+zstd → `/var/dnah/data/archive/`) | `verify/archive-e2e.sh` (~400 ms) |
| Offload to cheaper storage | local disk today · S3 backend 🟡 GAPS.md N2 | `verify/spec-audit.sh` §ARCHIVE |
| Rehydrate archived machines | implicit on `POST /:id/start` when `state=archived` | `verify/archive-e2e.sh` |
| Preserve IDs / metadata | sandbox row preserved across archive cycle | `verify/full-e2e.sh` §7 |
| Clean hot host storage | host-agent removes `vms/<id>/` after tar | `verify/spec-audit.sh` §ARCHIVE |

### Migration / hosts / capacity
| Spec | Endpoint | Test |
|---|---|---|
| Move sandbox across hosts | `POST /:id/migrate` `{target_host_id}` | `verify/migration-e2e.sh` (~281 ms simulated) |
| Drain / maintenance | `POST /internal/hosts/:id/state` `{state: "draining"\|"quarantined"\|"ready"}` | `verify/spec-audit.sh` §MIGRATION |
| Recover from unhealthy hosts | reconciler flips phantom-running → failed-start | `verify/spec-audit.sh` §MIGRATION |
| Host registry / cluster model | `hosts` table (region, zone, state, capacity); scheduler picks across hosts | `verify/multi-host-sim.sh` |
| Health checks | `last_heartbeat` filter; stale hosts dropped from scheduler | `verify/spec-audit.sh` §NODES |
| Scheduler with quota | atomic SQL: `cpu + ram + disk + gpu` capacity tracked | `verify/spec-audit.sh` §NODES |
| Bin-packing | `ORDER BY (cpu_total - cpu_allocated) DESC LIMIT 1` | `verify/multi-host-sim.sh` |
| Add/remove without rewrite | host-agent auto-registers on first heartbeat | `verify/multi-host-sim.sh` |
| Scale path to millions | /16 IP allocator → ~65k per host; multi-host scheduler ready | `verify/spec-audit.sh` §NODES |

### Access / networking
| Spec | Endpoint | Test |
|---|---|---|
| SSH | sshd in template + auto-injected `ssh_keys[]` | `verify/spec-audit.sh` §ACCESS |
| Browser terminal | `WS /v1/sandboxes/:id/terminal` + `/_admin/` xterm.js | `/_admin/` Terminal tab |
| Command execution | `POST /:id/exec` (8 ms p50) | `verify/full-e2e.sh` §2 |
| Code interpreter (E2B / Cube parity) | `POST /:id/run-code` — Python / Bash / Node | `verify/run-code-e2e.sh` |
| File ops (upload/download/manage) | PUT/GET/stat/list/mkdir/delete | `verify/full-e2e.sh` §3 (1 MB + 5 MB + 25 MB SHA roundtrip) |
| HTTPS port proxy | edge-proxy `:80` + `nip.io` wildcard; Caddy HTTPS front · `DEPLOY.md` | `verify/full-e2e.sh` §4 |
| WebSocket support | edge-proxy upgrades + relays both directions | `verify/ws-proxy-e2e.sh` (Python echo roundtrip) |
| Auth-protected shareable links | HMAC-SHA-256 tokens (`control-plane/src/hmac.ts`) | `verify/spec-audit.sh` §ACCESS |
| Revocation | `DELETE /v1/sandboxes/:id/expose/:port` | `verify/spec-audit.sh` §ACCESS |
| Safe defaults | `public:false` default — HMAC token required | `verify/spec-audit.sh` §ACCESS |

### Control plane / operations
| Spec | Endpoint | Test |
|---|---|---|
| Accounts / API keys | `orgs` + `apiKeys` tables (sha256-hashed tokens) | `verify/spec-audit.sh` §CP |
| Sandbox lifecycle API | full CRUD + stop/start/snapshot/archive/migrate/expose/fork/run-code | `verify/full-e2e.sh`, `verify/run-code-e2e.sh`, `verify/fork-e2e.sh` |
| Web dashboard | htmx `/_admin/` | open `http://51.159.202.231:3000/_admin/` |
| API + CLI + SDK | `sdk-ts/`, `sdk-py/`, `cli/` (compiled `dnah` binary) | `verify/spec-audit.sh` §CP |
| Logs / metrics / health | `/health`, `/metrics`, systemd journal | `curl /metrics` |
| Operation history | `audit_events` table + `/internal/admin/audit` | `verify/spec-audit.sh` §CP |
| Reconciliation / orphan cleanup | `reconciler.ts` every 30 s | `verify/spec-audit.sh` §CP |
| Deploy / migrations / rollback | `drizzle-kit push` + DEPLOY.md | `verify/spec-audit.sh` §CP |
| Cost / usage tracking | `billing.ts` + `GET /v1/billing/usage` | `verify/full-e2e.sh` §8 |
| Security / threat model | `SECURITY.md` (per-attack-class posture + mitigations) | `verify/spec-audit.sh` §CP |

## Run the tests

```sh
# Master audit — every spec line item, ~3 min
DNAH_API_URL=http://51.159.202.231:3000 DNAH_TOKEN=dev_admin_token_change_me \
  bash verify/spec-audit.sh

# Perf head-to-heads vs Cube
python3 verify/perf-concurrent-py.py 50         # ★ Cube's flagship benchmark
python3 verify/perf-concurrent-py.py 25
python3 verify/perf-concurrent-py.py 10
bash    verify/perf-quick.sh                    # single / 100-seq / 10-par / exec / stop-start

# New endpoints
bash verify/fork-e2e.sh                         # /fork API + DB linkage + snapshot row
bash verify/run-code-e2e.sh                     # E2B-shape body + /run-code + /pause + /resume + GET listing

# Per-feature E2E
bash verify/e2e.sh                              # basic create / exec / delete
bash verify/full-e2e.sh                         # 19 checks across every shipped feature
bash verify/snap-restore-e2e.sh                 # snapshot + restore + multi-clone memory
bash verify/stop-start-e2e.sh                   # stop/start preserves IP + files
bash verify/archive-e2e.sh                      # archive → unarchive on start
bash verify/migration-e2e.sh                    # cross-host migration (needs multi-host-sim first)
bash verify/multi-host-sim.sh                   # second simulated host + placement demo
bash verify/ws-proxy-e2e.sh                     # WS reverse proxy
bash verify/multiport.sh                        # 3 ports on one sandbox via nip.io
```

The spec-audit prints a per-section breakdown:

```
── HARD CONSTRAINTS ──
  ✓ Designed for bare metal (Cloud Hypervisor + KSPP-hardened host)
  ✓ Scheduler designed for fleet/cluster/region
  ✓ Sub-1s start/resume — measured 6ms warm at 10-concurrent, 46ms avg at 50-concurrent
  ✓ Self-hostable, no SaaS deps
  ✓ Strong isolation — one Cloud Hypervisor process per sandbox
  ✓ GPU not blocked — VFIO passthrough wired
  ✓ Deployed for real — http://51.159.202.231:3000/health responds
...
RESULT
  75 PASS · 1 PARTIAL · 1 FAIL
```

## Quick start

### Smoke test against the live deployment

```sh
DNAH_API_URL=http://51.159.202.231:3000 \
DNAH_TOKEN=dev_admin_token_change_me   \
  bash verify/full-e2e.sh

open http://51.159.202.231:3000/_admin/         # token prompt: dev_admin_token_change_me
```

### TypeScript SDK — native shape

```ts
import { DaytoNah } from "@daytonah/sdk";

const dn  = new DaytoNah({ url: "http://51.159.202.231:3000", token: "dev_admin_token_change_me" });
const sbx = await dn.sandboxes.create({
  template: "dnah-base", ram_mb: 256,
  ssh_keys: [process.env.MY_PUBKEY!],
});
await sbx.waitRunning();

// Direct exec — ~8 ms p50
console.log((await sbx.exec(["uname", "-a"])).stdout);

// Code interpreter — ~16 ms (Python) / 3 ms (bash)
const rc = await fetch(`${dn.url}/v1/sandboxes/${sbx.id}/run-code`, {
  method: "POST", headers: { ...dn.authHeaders(), "Content-Type": "application/json" },
  body: JSON.stringify({ code: "import sys; print(sum(range(100)))", lang: "python" }),
}).then(r => r.json());
console.log(rc.stdout);           // 4950

// File upload + lifecycle
await fetch(`${dn.url}/v1/sandboxes/${sbx.id}/files?path=/root/notes.txt`, {
  method: "PUT", headers: dn.authHeaders(), body: "hello world\n",
});
await fetch(`${dn.url}/v1/sandboxes/${sbx.id}/pause`,  { method: "POST", headers: dn.authHeaders() });
await fetch(`${dn.url}/v1/sandboxes/${sbx.id}/resume`, { method: "POST", headers: dn.authHeaders() });
// notes.txt still there. Same internal IP. Same disk.

// Fork — snapshot + clone in one call (~25 ms snapshot, ~66 ms total)
const fork = await fetch(`${dn.url}/v1/sandboxes/${sbx.id}/fork`, {
  method: "POST", headers: dn.authHeaders(),
}).then(r => r.json());
console.log("forked into", fork.id);

await sbx.delete();
```

### E2B SDK — drop-in compatibility

The E2B JS / Python SDKs work against DaytoNah unchanged — just point `E2B_API_URL` at us. The `POST /v1/sandboxes` endpoint accepts the E2B body shape (`{templateID, metadata, envVars}`), and we expose `/pause`+`/resume`+`/sandboxes` (list) so the SDK's lifecycle calls Just Work.

```ts
import { Sandbox } from "e2b";
process.env.E2B_API_URL = "http://51.159.202.231:3000";
process.env.E2B_API_KEY = "dev_admin_token_change_me";

const sbx = await Sandbox.create({ templateID: "dnah-base" });
await sbx.process.startAndWait("echo from DaytoNah");
await sbx.close();
```

### Python SDK — native

```py
from daytonah import DaytoNah
dn  = DaytoNah(url="http://51.159.202.231:3000", token="dev_admin_token_change_me")
sbx = dn.sandboxes.create(template="dnah-base", ram_mb=256, ssh_keys=[open("/root/.ssh/id_ed25519.pub").read()])
sbx.wait_running()
print(sbx.exec(["uname", "-a"]).stdout)
sbx.delete()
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
ssh daytonah-host-01 "sudo journalctl -u daytonah-host-agent -f"

# DB
ssh daytonah-host-01 "PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah"

# Prometheus metrics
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

# Bump host CPU overcommit (idle sandboxes barely use vCPU)
ssh daytonah-host-01 "sudo systemctl edit daytonah-host-agent"
# [Service]
# Environment="DNAH_CPU_OVERCOMMIT=40"
```

## Building a template from a Docker image

```sh
ssh daytonah-host-01 "sudo /home/ubuntu/daytonah/infra/scripts/template-from-docker.sh \
  python:3.13-slim dnah-python --size-mb 768"

curl -X POST http://51.159.202.231:3000/v1/templates \
  -H "Authorization: Bearer dev_admin_token_change_me" \
  -H "Content-Type: application/json" \
  -d '{"name":"dnah-python","version":"1.0.0",
       "kernelPath":"/var/dnah/data/templates/_kernel/vmlinux",
       "rootfsPath":"/var/dnah/data/templates/dnah-python/rootfs.ext4",
       "defaultCpu":1,"defaultRamMb":768,"defaultDiskGb":2}'
```

## Repo layout

| Dir | What |
|---|---|
| `research/` | 15 deep-research files (~100k words) — every architectural decision sourced |
| `BUILD.md` | Day-by-day build playbook |
| `infra/` | Host bootstrap, systemd units, CH installer, kernel/rootfs builders, Docker→template script |
| `control-plane/` | Bun + Hono + Drizzle + Postgres API · `warmPool.ts` · `invmAgent.ts` · `migration.ts` · `reconciler.ts` · `billing.ts` · WS terminal bridge |
| `host-agent/` | Go agent: registers, polls commands, spawns CH, manages TAPs/IPs/snapshots, archive tar+zstd, GPU pool |
| `invm-agent/` | Go in-VM agent (PID 1, TCP `:18047`): ping, exec, pty, reconfigure_net, file ops |
| `edge-proxy/` | Bun.serve reverse proxy: `<port>-<sbxid>.<host_ip>.nip.io` → VM, HMAC token verify, HTTP + WebSocket |
| `mini-panel/` | Single-file htmx admin UI — Hosts, Sandboxes, Templates, Commands, Audit, Billing, Terminal |
| `sdk-ts/` · `sdk-py/` · `cli/` | TS SDK, Python SDK, compiled `dnah` CLI |
| `verify/` | All E2E + perf + audit scripts |

## Documentation

- [`GAPS.md`](./GAPS.md) — remaining work + concrete fix-effort estimates per gap
- [`SECURITY.md`](./SECURITY.md) — threat model with per-attack-class posture + mitigations
- [`DEPLOY.md`](./DEPLOY.md) — provisioning a fresh host (incl. GPU section + prod hardening checklist)
- [`verify/PERF.md`](./verify/PERF.md) — benchmark methodology + numbers
- `BUILD.md` — day-by-day build playbook
- `research/` — 15 deep-research files

## License posture

- Apache 2.0 attribution preserved for any lifted upstream (Cloud Hypervisor, Cube patterns are documented in `research/`).
- DaytoNah-original code: TBD (likely proprietary with selective OSS releases).
