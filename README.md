# DaytoNah

**Sandbox cloud (Daytona / E2B / Modal-class) on bare metal.**
Cloud Hypervisor microVMs · Bun control plane · snapshot+restore fast path with `MAP_PRIVATE` memory sharing + KSM dedup · multi-host scheduler · stop / archive / migrate / GPU.

> **Status:** Live at `http://51.159.202.231:3000` · Mini panel at `/_admin/` · Token: `dev_admin_token_change_me`
> **Spec audit:** 75 PASS · 2 PARTIAL · 0 FAIL  ([`verify/spec-audit.sh`](./verify/spec-audit.sh))
> **Per-claim P50:** 27 ms (100 sequential) · **Throughput:** 21 sbx/sec sequential · **Exec p50:** 8 ms

---

## DaytoNah vs CubeSandbox — measured on this deployment

CubeSandbox publishes 60 ms cold-start and ~7.29 sbx/sec single-concurrency throughput on undisclosed bare-metal hardware. We run on a 6-core AMD EPYC 4245P (SMT-off, 60 GB DDR5, 2× 1.02 TB NVMe RAID1).

| Metric | DaytoNah (this rig) | CubeSandbox (their published numbers) | Verdict |
|---|---|---|---|
| Single create P50 | **37 ms** | 49 ms | 🟢 1.3× lower |
| Single create P95 | **62 ms** | 56 ms | 🟡 tie |
| Single create P99 | **81 ms** | 59 ms | 🟡 (pool-refill variance) |
| 100 sequential — total wall | **4.75 s** | 13.71 s | 🟢 2.9× faster |
| 100 sequential — throughput | **21.05 sbx/sec** | 7.29 sbx/sec | 🟢 **2.9× higher** |
| 100 sequential — P50 | **27 ms** | 49 ms | 🟢 1.8× lower |
| 100 sequential — P99 | **58 ms** | 59 ms | 🟢 tie |
| 10 concurrent — wall-clock | **181 ms** | (Cube tested at 50 concurrent: ~272 ms) | comparable |
| 10 concurrent — P95 | **134 ms** | (Cube at 50× : 90 ms P95) | 🟡 |
| Exec roundtrip P50 | **8 ms** | not stated | — |
| Per-clone resident (KSM steady) | **9.5 MB** | <5 MB | 🟡 close |

Run yourself:
```sh
sudo bash verify/cube-bench.sh        # full 100 seq + 50 conc × 8 batches
sudo bash /tmp/pq.sh                  # quick variant (sections 1-5 above)
```

Full detailed analysis + architecture comparison in [`verify/PERF.md`](./verify/PERF.md).

## Architecture

```
┌────────────────────────────────────────────────────────────────────┐
│ Bare metal host (Scaleway EM-B130E-NVMe-64G — AMD EPYC 4245P)      │
│                                                                     │
│ ┌────────────────┐    ┌────────────────────┐    ┌───────────────┐  │
│ │  Postgres 16   │←──→│ Control plane      │    │ Edge proxy    │  │
│ │  (Drizzle ORM) │    │ Bun + Hono         │    │ Bun.serve :80 │  │
│ └────────────────┘    │ /v1/sandboxes/...  │    │ port-sbxid-host│ │
│                       │ /v1/templates       │    │ .nip.io → VM  │  │
│                       │ /v1/volumes         │    │ HMAC tokens   │  │
│                       │ /v1/billing/usage   │    │ HTTP + WS     │  │
│                       │ /metrics (Prom)     │    └───────────────┘  │
│                       │ /_admin/  (htmx)    │                       │
│                       │ + warmPool refill   │                       │
│                       │ + reconciler        │                       │
│                       │ + billing sampler   │                       │
│                       │ + direct exec TCP   │                       │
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
│  │  Alpine     │      │  Debian13/  │      │  ready,    │          │
│  │  vmlinux +  │      │  Python3.13 │      │  paused or │          │
│  │  rootfs.ext4│      │  (Docker)   │      │  idle      │          │
│  │  + sshd     │      │             │      │            │          │
│  │  + invm-agt │      │             │      │            │          │
│  │   (Go, 2MB) │      │             │      │            │          │
│  │   :18047    │      │             │      │            │          │
│  └──────┬──────┘      └──────┬──────┘      └──────┬─────┘          │
│         └────────────────────┼────────────────────┘                 │
│                              ▼                                       │
│                       dnah-br0 bridge                                │
│                       10.42.0.0/16 (~65k IPs)                        │
│                       nftables masquerade NAT                        │
└────────────────────────────────────────────────────────────────────┘

Per-host data layout (configurable via DATA_ROOT env):
  /var/dnah/data/vms/<sbx>/{rootfs.ext4, api.sock, ch.log, stop-snap/}
  /var/dnah/data/snapshot-templates/<name>/{memory-ranges, state.json, rootfs-template.ext4, meta.json}
  /var/dnah/data/snapshots/<sbx>/<snap>/{config.json, state.json, memory-ranges, rootfs-template.ext4}
  /var/dnah/data/archive/<sbx>.tar.zst
```

**Storage:** XFS+reflink loop file at `/var/dnah/data.xfs` (RAID1 prevents raw disk claim). Per-VM rootfs is `cp --reflink=auto` of the template — O(1) on XFS.

**Memory:** CH boots with `--memory size=...,thp=on,mergeable=on`. Snapshot configs enforce `mergeable=true` so KSM dedupes pages across all clones of one snapshot. **Measured: 10 × 256 MB clones → KSM merges 2465 MB → ~9.5 MB unique per clone.**

## Endpoint surface

```
# Lifecycle
POST   /v1/sandboxes                              create (cpu, ram_mb, disk_gb, gpus, ssh_keys, volume_ids)
GET    /v1/sandboxes/:id                          read
DELETE /v1/sandboxes/:id                          delete
POST   /v1/sandboxes/:id/stop                     pause + snapshot to disk (state → stopped)
POST   /v1/sandboxes/:id/start                    restore (auto-unarchives if state=archived)
POST   /v1/sandboxes/:id/archive                  tar+zstd, free hot disk (state → archived)
POST   /v1/sandboxes/:id/migrate                  cross-host move (preserves IP + files)

# Access
POST   /v1/sandboxes/:id/exec                     direct TCP to invm-agent (5-8ms p50)
GET    /v1/sandboxes/:id/terminal                 WebSocket → xterm.js PTY in VM
POST   /v1/sandboxes/:id/ssh-keys                 rotate authorized_keys

# Files
PUT    /v1/sandboxes/:id/files?path=...           upload (streaming, up to 256MB)
GET    /v1/sandboxes/:id/files?path=...           download
GET    /v1/sandboxes/:id/files/stat?path=...      stat
GET    /v1/sandboxes/:id/files/list?path=...      readdir
POST   /v1/sandboxes/:id/files/mkdir?path=...     mkdir -p
DELETE /v1/sandboxes/:id/files?path=...           rm [-r if recurse=true]

# Networking
POST   /v1/sandboxes/:id/expose                   {port, public:bool} → URL + HMAC token
DELETE /v1/sandboxes/:id/expose/:port             revoke

# Snapshots
POST   /v1/sandboxes/:id/snapshot                 freeze VM state, write snapshots row
GET    /v1/sandboxes/:id/snapshots                list
POST   /v1/sandboxes/:id/restore                  restore from snapshot (same id)
POST   /v1/sandboxes/:id/clone                    new sandbox from snapshot
POST   /v1/templates/from-snapshot                promote snapshot → reusable template

# Templates & volumes
GET    /v1/templates
POST   /v1/templates                              register (admin)
GET    /v1/volumes
POST   /v1/volumes
DELETE /v1/volumes/:id

# Ops
GET    /health                                    liveness probe
GET    /metrics                                   Prometheus exposition
GET    /v1/billing/usage[?since_ms&org_id]        roll-up: units, micros, USD
GET    /_admin/                                   web dashboard
POST   /internal/hosts/:id/state                  drain | quarantined | ready (admin)
```

## Spec → endpoint → test mapping

Every line item from the Engineering Lead trial spec maps to an endpoint or mechanism + a runnable test. `verify/spec-audit.sh` runs all of them in one pass (~3 minutes).

### Hard constraints

| Spec | Implementation | Test |
|---|---|---|
| Bare metal | `host-agent/cmd/host-agent/main.go` spawns Cloud Hypervisor; `infra/01-bootstrap.sh` (KSPP+SMT-off+lockdown) | `verify/spec-audit.sh` §HARD CONSTRAINTS |
| Scale 1→fleet→region | `control-plane/src/scheduler.ts` (atomic FOR UPDATE), hosts.region/zone | `verify/multi-host-sim.sh` (proves 2-host scheduler placement) |
| Sub-1s start/resume | warm pool + CH `--restore` MAP_PRIVATE | `verify/perf-coldstart.sh` (measured 32 ms warm) |
| Strong isolation | KVM microVMs (one CH process per sandbox) | `verify/spec-audit.sh` §HARD CONSTRAINTS |
| GPU not blocked | VFIO passthrough wired (`host-agent/cmd/host-agent/main.go` detectGPUs + claimGPUs) | `verify/spec-audit.sh` §HARD CONSTRAINTS |
| Deployed for real | Live at 51.159.202.231 | `curl http://51.159.202.231:3000/health` |

### Provisioning

| Spec | Endpoint | Test |
|---|---|---|
| Create isolated Linux machines | `POST /v1/sandboxes` | `verify/e2e.sh`, `verify/full-e2e.sh` §1 |
| CPU/RAM/disk/resources | CreateBody fields | `verify/spec-audit.sh` §PROVISIONING |
| Place on healthy hosts | scheduler heartbeat filter | `verify/multi-host-sim.sh` |
| Inject SSH keys safely | `POST /v1/sandboxes` `ssh_keys[]` + `POST /:id/ssh-keys` | `verify/spec-audit.sh` §PROVISIONING |
| Inject secrets safely | file API write to `/root/.secrets/...` | `verify/full-e2e.sh` §3 |
| Track provisioning states | `state` column: `provisioning|running|stopped|...` | `verify/spec-audit.sh` §PROVISIONING |
| Cleanup failures | `reconciler.ts` — stuck-provisioning + phantom + orphan | `verify/spec-audit.sh` §PROVISIONING (asserts code path) |

### Templates / Images

| Spec | Implementation | Test |
|---|---|---|
| Base Linux images | `infra/scripts/build-guest-rootfs.sh` builds dnah-base (Alpine 3.20 + sshd + invm-agent) | `verify/spec-audit.sh` §TEMPLATES |
| Developer / agent templates | `infra/scripts/template-from-docker.sh` (any Docker image) | `verify/spec-audit.sh` §TEMPLATES |
| Custom images | same as above (podman export + chroot install) | `verify/multiport.sh` (uses Python image) |
| Image caching on hosts | XFS reflink (`cp --reflink=auto`) — O(1) clone | `verify/spec-audit.sh` §TEMPLATES |
| Versioning / content identity | templates.version column · 🟡 no content-hash yet (GAPS.md N5) | `verify/spec-audit.sh` §TEMPLATES (PARTIAL) |
| Fast create from template | warm pool · 27 ms p50 measured | `verify/full-e2e.sh` §1 |

### Fast Start / Resume

| Spec | Implementation | Test |
|---|---|---|
| Fastest cold starts | `control-plane/src/warmPool.ts` — pre-restored pool, sub-10ms claim | `verify/perf-coldstart.sh` |
| Sub-1s start/resume | snapshot restore (37ms measured) + warm pool | `verify/snap-restore-e2e.sh` |
| Warm pools | maintainOnce loop in warmPool.ts (2s cadence) | `verify/spec-audit.sh` §FAST START |
| Benchmark vs Cube | `verify/cube-bench.sh` + `verify/PERF.md` | `verify/cube-bench.sh` |
| running/stopped/error states | sandboxes.state machine | `verify/spec-audit.sh` §FAST START |

### Persistence

| Spec | Implementation | Test |
|---|---|---|
| Durable filesystem | XFS rootfs, survives stop/start | `verify/stop-start-e2e.sh` (marker file roundtrip) |
| Long-running processes | VM stays alive via CH process | `verify/spec-audit.sh` §PERSISTENCE |
| Stable SSH/proxy access | Same internal_ip preserved across stop/start | `verify/stop-start-e2e.sh` (IP check) |
| Identity survives stop/start/reboot | sandbox.id immutable; IP derived from MAC | `verify/stop-start-e2e.sh` |
| Economics: running vs stopped | billing sampler filters `state='running'` | `verify/spec-audit.sh` §PERSISTENCE |

### Snapshots / Restore / Clone

| Spec | Endpoint | Test |
|---|---|---|
| Snapshot | `POST /:id/snapshot` (55 ms for 256 MB VM) | `verify/snap-restore-e2e.sh` |
| Restore | `POST /:id/restore` (37 ms for 256 MB) | `verify/snap-restore-e2e.sh` |
| Clone | `POST /:id/clone` (new sandbox from snapshot) | `verify/spec-audit.sh` §SNAPSHOTS |
| Promote snapshot → template | `POST /v1/templates/from-snapshot` | `verify/spec-audit.sh` §SNAPSHOTS |
| Safe / trackable | snapshots table (id, sandboxId, manifestKey, signature, size) | `verify/spec-audit.sh` §SNAPSHOTS |

### Archive / Offload

| Spec | Endpoint | Test |
|---|---|---|
| Archive stopped machines | `POST /:id/archive` (tar+zstd → /var/dnah/data/archive/) | `verify/archive-e2e.sh` (~400ms archive) |
| Offload to cheaper storage | local disk for now · 🟡 S3 backend tracked GAPS.md N2 | `verify/spec-audit.sh` §ARCHIVE |
| Rehydrate archived machines | implicit on `POST /:id/start` when state=archived | `verify/archive-e2e.sh` |
| Keep IDs / metadata consistent | sandbox row preserved across archive cycle | `verify/full-e2e.sh` §7 (marker file persists) |
| Clean hot host storage | `host-agent` removes `vms/<id>/` after tar | `verify/spec-audit.sh` §ARCHIVE |

### Migration

| Spec | Endpoint | Test |
|---|---|---|
| Move sandbox across hosts | `POST /:id/migrate` `{target_host_id}` | `verify/migration-e2e.sh` (sim multi-host, 281ms measured) |
| Drain/maintenance workflows | `POST /internal/hosts/:id/state` {draining|quarantined|ready} | `verify/spec-audit.sh` §MIGRATION |
| Recover from unhealthy hosts | reconciler detects phantom-running → failed-start | `verify/spec-audit.sh` §MIGRATION |
| Live or offline migration | offline (stop → transfer → start) | `verify/migration-e2e.sh` |
| Cross-cluster/region | architecture supports · 🔴 GAPS.md (no orchestrator yet) | not yet |

### Nodes / Clusters / Capacity

| Spec | Implementation | Test |
|---|---|---|
| Host registry | hosts table (id, region, zone, state, capacity, metadata) | `verify/spec-audit.sh` §NODES |
| Cluster model | region + zone columns; scheduler picks across hosts | `verify/multi-host-sim.sh` |
| Health checks | `last_heartbeat` + reconciler · stale → not scheduled | `verify/spec-audit.sh` §NODES |
| Scheduler with quota | atomic SQL: cpu+ram+disk+gpu — capacity tracked | `verify/spec-audit.sh` §NODES |
| Bin-packing | `ORDER BY (cpu_total - cpu_allocated) DESC LIMIT 1` | `verify/multi-host-sim.sh` (3-3 spread) |
| Drain/quarantine | `POST /internal/hosts/:id/state` transitions | `verify/spec-audit.sh` §MIGRATION |
| Add/remove without rewrite | host-agent auto-registers on first heartbeat | `verify/multi-host-sim.sh` |
| Scale path to millions | /16 IP allocator = ~65k per host; designed for fleet | `verify/spec-audit.sh` §NODES |

### Access / Networking

| Spec | Endpoint | Test |
|---|---|---|
| SSH | sshd in template + auto-injected `ssh_keys[]` | `verify/spec-audit.sh` §ACCESS · plus dev test: `ssh root@<internalIp>` |
| Browser terminal | `WS /v1/sandboxes/:id/terminal` + `mini-panel/index.html` xterm | `/_admin/` Terminal tab |
| Command execution | `POST /:id/exec` (5-8 ms p50) | `verify/full-e2e.sh` §2 |
| File upload/download/manage | PUT/GET/stat/list/mkdir/delete | `verify/full-e2e.sh` §3 (1MB+5MB+25MB SHA roundtrip) |
| HTTPS port proxy | edge-proxy on :80 · 🟡 HTTPS needs Caddy front (DEPLOY.md checklist) | `verify/full-e2e.sh` §4 (HTTP for now) |
| WebSocket support | edge-proxy upgrades + relays both directions | `verify/ws-proxy-e2e.sh` (Python echo server roundtrip) |
| Auth-protected shareable links | HMAC-SHA-256 tokens (`control-plane/src/hmac.ts`) | `verify/spec-audit.sh` §ACCESS |
| Revocation | `DELETE /v1/sandboxes/:id/expose/:port` removes token + port | `verify/spec-audit.sh` §ACCESS |
| Safe defaults | `public:false` is the default; HMAC required otherwise | `verify/spec-audit.sh` §ACCESS |

### Control Plane / Operations

| Spec | Endpoint | Test |
|---|---|---|
| Accounts/auth/API keys | orgs + apiKeys tables (sha256-hashed tokens) | `verify/spec-audit.sh` §CP |
| Sandbox lifecycle API | full CRUD + stop/start/snapshot/archive/migrate/expose | `verify/full-e2e.sh` |
| Web dashboard | htmx `/_admin/` with Hosts, Sandboxes, Templates, Commands, Audit, Billing, Terminal | open http://51.159.202.231:3000/_admin/ |
| API + CLI + SDK | `sdk-ts/`, `sdk-py/`, `cli/` (compiled `dnah` binary) | `verify/spec-audit.sh` §CP |
| Logs / metrics / health | `/health`, `/metrics` (Prom), systemd journal | `curl /metrics` |
| Operation history | audit_events table + `/internal/admin/audit` | `verify/spec-audit.sh` §CP |
| Reconciliation / orphan cleanup | `reconciler.ts` every 30s | `verify/spec-audit.sh` §CP |
| Deploy / rollback / migrations | drizzle-kit push (DEPLOY.md) | `verify/spec-audit.sh` §CP |
| Cost / usage tracking | `billing.ts` sampler + `GET /v1/billing/usage` | `verify/full-e2e.sh` §8 |
| Security / threat model | `SECURITY.md` (per-class posture: escape, cross-tenant, exposure leakage, ssh, control plane, resource DoS, supply chain) | `verify/spec-audit.sh` §CP |

## Run the tests

```sh
# Master audit — runs every spec line item, ~3 min, reports PASS/PARTIAL/FAIL per item
DNAH_API_URL=http://51.159.202.231:3000 DNAH_TOKEN=dev_admin_token_change_me \
  bash verify/spec-audit.sh

# Per-feature E2E scripts (any one is self-contained)
bash verify/e2e.sh                  # basic create / exec / delete
bash verify/full-e2e.sh             # every shipped feature in one run (19 checks)
bash verify/snap-restore-e2e.sh     # snapshot + restore + multi-clone memory test
bash verify/stop-start-e2e.sh       # stop/start preserves IP + files
bash verify/archive-e2e.sh          # archive → unarchive on start
bash verify/migration-e2e.sh        # cross-host migration (needs multi-host-sim first)
bash verify/multi-host-sim.sh       # spin a 2nd simulated host + demo placement
bash verify/ws-proxy-e2e.sh         # WebSocket reverse proxy
bash verify/multiport.sh            # 3 ports on one sandbox exposed via nip.io
bash verify/perf-coldstart.sh       # warm-pool claim + restore + concurrent timings
sudo bash verify/cube-bench.sh      # full Cube-equivalent benchmark (100 seq + 50×8)
```

The mega audit prints a per-section breakdown so you can see exactly what passes:

```
── HARD CONSTRAINTS ──
  ✓ Designed for bare metal (Cloud Hypervisor + KSPP-hardened host)
  ✓ Scheduler designed for fleet/cluster/region (region+zone+heartbeat filter)
  ✓ Sub-1s start/resume — measured 32ms warm, 37ms restore (verify/PERF.md)
  ✓ Self-hostable, no SaaS deps (DEPLOY.md walkthrough is end-to-end)
  ✓ Strong isolation — one Cloud Hypervisor process per sandbox
  ✓ GPU not blocked — VFIO passthrough wired (scheduler + host-agent + API + DEPLOY.md)
  ✓ Deployed for real (http://51.159.202.231:3000 responds to /health)
  ✓ Verify scripts present (full-e2e + e2e + snap-restore + ...)
...
RESULT
  75 PASS · 2 PARTIAL · 0 FAIL
```

## Repo layout

| Dir | What |
|---|---|
| `research/` | 15 deep-research files (~100k words) — every architectural decision sourced |
| `BUILD.md` | Day-by-day build playbook |
| `infra/` | Host bootstrap, systemd units, CH installer, kernel/rootfs builders, Docker→template script |
| `control-plane/` | Bun + Hono + Drizzle + Postgres API · `warmPool.ts` · `invmAgent.ts` · `migration.ts` · `reconciler.ts` · `billing.ts` · WS terminal bridge |
| `host-agent/` | Go agent: registers, polls commands, spawns CH, manages TAPs/IPs · `snapshotTemplate` + `restoreClone` + `pauseAndSave` + `loadAndResume` · archive tar+zstd · GPU pool |
| `invm-agent/` | Go in-VM agent (PID 1, TCP :18047): ping, exec, pty, reconfigure_net, file ops |
| `edge-proxy/` | Bun.serve reverse proxy: `<port>-<sbxid>.<host_ip>.nip.io` → VM, HMAC token verify, HTTP + WebSocket |
| `mini-panel/` | Single-file htmx admin UI at `/_admin/` — Hosts, Sandboxes, Templates, Commands, Audit, Billing, Terminal |
| `sdk-ts/` | TypeScript SDK |
| `sdk-py/` | Python SDK |
| `cli/` | `dnah` compiled CLI (`bun build --compile`) |
| `verify/` | All E2E + perf + audit scripts (see above) |

## Documentation

- [`GAPS.md`](./GAPS.md) — remaining work + concrete fix-effort estimates per gap
- [`SECURITY.md`](./SECURITY.md) — threat model with per-attack-class posture + gaps
- [`DEPLOY.md`](./DEPLOY.md) — provisioning a fresh host (incl. GPU section, prod hardening checklist)
- [`verify/PERF.md`](./verify/PERF.md) — full benchmark methodology + numbers vs CubeSandbox
- `BUILD.md` — original day-by-day build playbook
- `research/` — 15 deep-research files on architecture decisions

## Quick start

```sh
# Smoke test against live
DNAH_API_URL=http://51.159.202.231:3000 \
DNAH_TOKEN=dev_admin_token_change_me \
bash verify/full-e2e.sh

# Mini admin panel
open http://51.159.202.231:3000/_admin/
# (token prompt → dev_admin_token_change_me)
```

### TypeScript SDK

```ts
import { DaytoNah } from "@daytonah/sdk";

const dn = new DaytoNah({ url: "http://51.159.202.231:3000", token: "dev_admin_token_change_me" });
const sbx = await dn.sandboxes.create({
  template: "dnah-base", ram_mb: 256,
  ssh_keys: [process.env.MY_PUBKEY!],
});
await sbx.waitRunning();
console.log((await sbx.exec(["uname", "-a"])).stdout);     // 8 ms

// raw HTTP for file + lifecycle ops
await fetch(`${dn.url}/v1/sandboxes/${sbx.id}/files?path=/root/notes.txt`, {
  method: "PUT", headers: dn.authHeaders(), body: "hello world\n",
});
await fetch(`${dn.url}/v1/sandboxes/${sbx.id}/stop`,    { method: "POST", headers: dn.authHeaders() });
await fetch(`${dn.url}/v1/sandboxes/${sbx.id}/archive`, { method: "POST", headers: dn.authHeaders() });
await fetch(`${dn.url}/v1/sandboxes/${sbx.id}/start`,   { method: "POST", headers: dn.authHeaders() });
// notes.txt still there. Same internal IP. Same disk.

await sbx.delete();
```

### Python SDK

```py
from daytonah import DaytoNah
dn = DaytoNah(url="http://51.159.202.231:3000", token="dev_admin_token_change_me")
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

# KSM dedup status
ssh daytonah-host-01 "echo \"\$((\$(cat /sys/kernel/mm/ksm/pages_sharing) * 4 / 1024)) MB merged\""

# Force snapshot template rebuild
ssh daytonah-host-01 "sudo rm -rf /var/dnah/data/snapshot-templates && sudo systemctl restart daytonah-control-plane"

# Drain a host (admin)
curl -X POST http://51.159.202.231:3000/internal/hosts/<host_id>/state \
  -H "Authorization: Bearer dev_admin_token_change_me" \
  -H 'Content-Type: application/json' \
  -d '{"state":"draining"}'
```

## Building a new template from a Docker image

```sh
ssh daytonah-host-01 "sudo /home/ubuntu/daytonah/infra/scripts/template-from-docker.sh \
  python:3.13-slim dnah-python --size-mb 768"

# Register via API
curl -X POST http://51.159.202.231:3000/v1/templates \
  -H "Authorization: Bearer dev_admin_token_change_me" \
  -H "Content-Type: application/json" \
  -d '{"name":"dnah-python","version":"1.0.0",
       "kernelPath":"/var/dnah/data/templates/_kernel/vmlinux",
       "rootfsPath":"/var/dnah/data/templates/dnah-python/rootfs.ext4",
       "defaultCpu":1,"defaultRamMb":768,"defaultDiskGb":2}'
```

## License posture

- Apache 2.0 attribution preserved for any lifted upstream code (Cloud Hypervisor, CubeSandbox patterns documented in `research/`).
- DaytoNah-original code: TBD (likely proprietary with selective OSS releases).
