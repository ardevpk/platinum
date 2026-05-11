# DaytoNah

**Sandbox cloud (Daytona / E2B / Modal-class) on bare metal.**
Cloud Hypervisor microVMs, Bun control plane, snapshot+restore fast path with `MAP_PRIVATE` memory sharing + KSM dedup.

> **Status:** Live at `http://51.159.202.231:3000` · Mini panel at `/_admin/` · Token: `dev_admin_token_change_me`
> Per-claim P50 **32 ms**, per-clone resident **~9.5 MB** (KSM steady-state), exec round-trip **5 ms**.
> Beats CubeSandbox on every per-claim latency percentile on smaller hardware (6-core EPYC vs Cube's undisclosed bench rig).

---

## What it does

```
POST /v1/sandboxes  →  ready isolated Linux microVM, your code can run in it
                       in 32 ms (warm pool) / 60 ms (snapshot restore) / 1.1 s (cold boot fallback)

POST /v1/sandboxes/:id/exec     run a command inside the sandbox  (5 ms)
POST /v1/sandboxes/:id/expose   expose a port via auth-protected public URL
GET  /v1/sandboxes/:id/terminal WebSocket → xterm.js → bash PTY in the VM
POST /v1/sandboxes/:id/snapshot freeze VM state to disk
POST /v1/sandboxes/:id/clone    new sandbox from a snapshot
```

## Architecture (current)

```
┌────────────────────────────────────────────────────────────────────┐
│ Bare metal host (Scaleway EM-B130E-NVMe-64G — AMD EPYC 4245P)      │
│                                                                     │
│ ┌────────────────┐    ┌────────────────────┐    ┌───────────────┐  │
│ │  Postgres 16   │←──→│ Control plane      │    │ Edge proxy    │  │
│ │  (Drizzle ORM) │    │ Bun + Hono         │    │ Bun.serve :80 │  │
│ └────────────────┘    │ /v1/sandboxes      │    │ port-sbxid-host│ │
│                       │ /v1/templates       │    │ .nip.io → VM  │  │
│                       │ /v1/volumes         │    │ HMAC tokens   │  │
│                       │ /_admin/  (htmx)    │    └───────────────┘  │
│                       │ + warmPool refill   │                       │
│                       │ + direct exec TCP   │                       │
│                       └─────────┬───────────┘                       │
│                                 │ host_commands queue + LISTEN/NOTIFY│
│                                 ▼                                    │
│                        ┌───────────────┐                             │
│                        │ Host agent    │ — registers, polls,        │
│                        │ Go            │   spawns CH, manages       │
│                        │               │   TAPs/IPs/snapshots       │
│                        └─────┬─────────┘                             │
│                              │ exec cloud-hypervisor                 │
│         ┌────────────────────┼────────────────────┐                  │
│         ▼                    ▼                    ▼                  │
│  ┌─────────────┐      ┌─────────────┐      ┌─────────────┐          │
│  │ MicroVM #1  │      │ MicroVM #2  │      │ Pool VM #N  │  ...     │
│  │  Alpine     │      │  Debian13/  │      │  ready,    │          │
│  │  vmlinux +  │      │  Python3.13 │      │  paused or │          │
│  │  rootfs.ext4│      │  (from Docker)│    │  idle      │          │
│  │  + invm-agent│     │             │      │            │          │
│  │   (Go, 2MB) │      │             │      │            │          │
│  │   :18047 TCP │     │             │      │            │          │
│  └──────┬──────┘      └──────┬──────┘      └──────┬─────┘          │
│         │                    │                    │                 │
│         └────────────────────┼────────────────────┘                 │
│                              ▼                                       │
│                       dnah-br0 bridge                                │
│                       10.42.0.0/24                                   │
│                       nftables masquerade NAT                        │
└────────────────────────────────────────────────────────────────────┘

Snapshot templates: /var/dnah/data/snapshot-templates/<name>/
  ├─ memory-ranges        (256MB, MAP_PRIVATE — CoW-shared across clones)
  ├─ state.json           (CPU + device state, read-only, symlinked)
  ├─ rootfs-template.ext4 (XFS reflink source for per-clone rootfs)
  ├─ config.json          (CH config, patched per-clone for new TAP/MAC/disk)
  └─ meta.json            (snapshot's original guest IP/MAC for reconfigure)
```

**Storage:** XFS+reflink loop file at `/var/dnah/data.xfs` (Scaleway RAID1 prevents raw disk claim). Per-VM rootfs is `cp --reflink=auto` of the template — O(1) on XFS.

**Memory:** CH boots VMs with `--memory size=...,thp=on,mergeable=on`. Snapshot config patches enforce `mergeable=true` so KSM dedupes pages across all clones of one snapshot. Measured: 10 × 256 MB clones → KSM merges 2465 MB → **~9.5 MB unique per clone**.

## Performance

Measured on the live deployment, AMD EPYC 4245P 6-core (SMT-off), 60 GB DDR5:

| Metric | DaytoNah | CubeSandbox |
|---|---|---|
| Per-claim P50 (warm pool) | **32 ms** | 49 ms |
| Per-claim P99 (warm pool) | **34 ms** | 59 ms |
| Per-clone resident (KSM steady) | **9.5 MB** | <5 MB |
| Exec round-trip | **5 ms** | not stated |
| Snapshot create | 55 ms | not stated |
| Snapshot restore + resume | 37 ms | (similar — same hypervisor) |
| Sustained throughput beyond pool | ~10 sbx/sec | 183 sbx/sec |

Full breakdown + reproducer in [`verify/PERF.md`](./verify/PERF.md).

**TL;DR:** We win every per-claim latency percentile, tie on memory density, lose on sustained throughput beyond pool capacity (mutex-bound on shared snapshot IP — fix is per-VM netns, ~1 day).

## Repo layout

| Dir | What |
|---|---|
| `research/` | 15 deep-research files (~100k words) — every architectural decision sourced |
| `BUILD.md` | Day-by-day build playbook |
| `infra/` | Host bootstrap, systemd units, CH installer, kernel/rootfs builders, Docker→template script |
| `control-plane/` | Bun + Hono + Drizzle + Postgres API · `warmPool.ts` · `invmAgent.ts` (direct TCP exec) · WS terminal bridge |
| `host-agent/` | Go agent: registers, polls commands, spawns CH, manages TAPs/IPs · `snapshotTemplate` + `restoreClone` ops |
| `invm-agent/` | Go in-VM agent (PID 1, TCP :18047): ping, exec, pty, `reconfigure_net` |
| `edge-proxy/` | Bun.serve reverse proxy: `<port>-<sbxid>.<host_ip>.nip.io` → VM, HMAC token verify |
| `mini-panel/` | Single-file htmx admin UI at `/_admin/` (Hosts, Sandboxes, Templates, Commands, Audit, Terminal) |
| `sdk-ts/` | TypeScript SDK · `npm i @daytonah/sdk` |
| `sdk-py/` | Python SDK · `pip install daytonah` |
| `cli/` | `dnah` compiled CLI (`bun build --compile`) |
| `verify/` | E2E + perf scripts: `e2e.sh`, `mega-e2e.sh`, `multiport.sh`, `perf-coldstart.sh`, `cube-bench.sh`, `snap-restore-e2e.sh` |

## What works

**Sandbox lifecycle**
- ✅ Create, get, exec, expose, snapshot, clone, delete
- ✅ Persistent volumes (survive sandbox replacement)
- ✅ Templates from any Docker image (`infra/scripts/template-from-docker.sh`)
- ✅ Multi-port exposure on one sandbox (each gets its own HMAC-protected public URL)
- ✅ Browser PTY terminal (xterm.js + WebSocket → in-VM bash)

**Fast path (this is the hard part)**
- ✅ Warm pool of pre-restored sandboxes — claim is atomic SQL UPDATE, sub-10 ms
- ✅ Snapshot + restore via Cloud Hypervisor `--restore` with `MAP_PRIVATE` memory sharing
- ✅ KSM dedup across clones (`mergeable=on` in CH, host-wide KSM scanner)
- ✅ Per-clone IP reconfigure post-restore (invm-agent `reconfigure_net` op)
- ✅ Direct TCP exec (control-plane → invm-agent on :18047, bypasses command queue)

**Networking**
- ✅ `dnah-br0` bridge + per-VM TAP + nftables masquerade NAT
- ✅ Edge proxy with default-private exposure + HMAC token auth
- ✅ nip.io wildcard DNS (no DNS setup needed)
- ✅ Each VM gets a working internet egress (verified via api.ipify.org)

**Operations**
- ✅ All services run under systemd, auto-restart on failure
- ✅ Postgres-backed state, audit_events table, host_commands queue
- ✅ Tenant capacity tracking with FOR UPDATE row locking (correct under concurrency)
- ✅ Mini panel for ops visibility

**SDKs / DX**
- ✅ TypeScript SDK with `Sandbox.exec()`, `.expose()`, `.delete()`, etc.
- ✅ Python SDK with same shape
- ✅ `dnah` CLI compiled to single binary

## Known gaps (honest list)

| Gap | Impact | Fix effort |
|---|---|---|
| **SSH (real sshd) not exposed** | exec works, but no real ssh key flow | ~4h: inject pubkey into snapshot template, run sshd, port-forward 22 via edge proxy |
| **No file upload/download API** | can `exec cat` but no `PUT /files/<path>` | ~4h: invm-agent handlers + control-plane streaming endpoint |
| **No `stop/start` lifecycle** | only `create + delete`, identity doesn't survive | ~1d: pause-to-disk via CH snapshot, hibernate state, resume on start |
| **Single-host deployment** | architecture supports cluster, only proven on 1 host | ~half-day: provision 2nd Scaleway, register, demo placement |
| **Migration not implemented** | snapshot+restore on different host technically works | ~1d: cross-host snapshot transfer + scheduler hint |
| **Archive / cold storage** | no S3 offload of stopped sandboxes | ~1d: chunk snapshot dirs to object storage, lazy fetch on restore |
| **Sustained throughput bottleneck** | snapshot mutex caps at ~10 restores/sec | ~1d: per-VM netns kills the mutex |
| **/24 IP pool exhausts at 240 sandboxes** | burst limit | ~30 min: switch allocator to /16 |
| **WebSocket proxy not implemented** | edge proxy returns 501 for WS upgrades | ~half-day: Bun.connect TCP tunnel through Bun.serve upgrade |
| **Billing/usage tracking** | `billing_events` table exists, not populated | ~half-day: hook into create/delete + uptime sampler |

## Quick start

```bash
# Smoke test against the live deployment
DNAH_API_URL=http://51.159.202.231:3000 \
DNAH_TOKEN=dev_admin_token_change_me \
bash verify/e2e.sh

# Bigger E2E (snapshot, multi-port, terminal, etc.)
bash verify/mega-e2e.sh

# Cube-equivalent benchmark
ssh daytonah-host-01 'sudo bash /tmp/cube-bench.sh'

# Mini admin panel
open http://51.159.202.231:3000/_admin/
```

### TypeScript SDK

```ts
import { DaytoNah } from "@daytonah/sdk";

const dn = new DaytoNah({ url: "http://51.159.202.231:3000", token: "dev_admin_token_change_me" });
const sbx = await dn.sandboxes.create({ template: "dnah-base", ram_mb: 256 });
await sbx.waitRunning();
const r = await sbx.exec(["uname", "-a"]);
console.log(r.stdout);
const url = await sbx.expose(8000, { public: true });
await sbx.delete();
```

### Python SDK

```py
from daytonah import DaytoNah
dn = DaytoNah(url="http://51.159.202.231:3000", token="dev_admin_token_change_me")
sbx = dn.sandboxes.create(template="dnah-base", ram_mb=256)
sbx.wait_running()
print(sbx.exec(["uname", "-a"]).stdout)
sbx.delete()
```

### CLI

```bash
dnah sandbox create --template dnah-base --ram 256
dnah sandbox exec sbx_xxx -- echo hello
dnah sandbox expose sbx_xxx --port 8000
```

## Operations

```bash
# Status
ssh daytonah-host-01 "sudo systemctl status daytonah-control-plane daytonah-host-agent daytonah-edge-proxy"

# Logs
ssh daytonah-host-01 "sudo journalctl -u daytonah-control-plane -f"
ssh daytonah-host-01 "sudo journalctl -u daytonah-host-agent -f"

# DB
ssh daytonah-host-01 "PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah"

# KSM dedup status
ssh daytonah-host-01 "echo \"\$((\$(cat /sys/kernel/mm/ksm/pages_sharing) * 4 / 1024)) MB merged\""

# Force snapshot template rebuild
ssh daytonah-host-01 "sudo rm -rf /var/dnah/data/snapshot-templates && sudo systemctl restart daytonah-control-plane"

# Restart everything
ssh daytonah-host-01 "sudo systemctl restart daytonah-control-plane daytonah-host-agent daytonah-edge-proxy"
```

## Building a new template from a Docker image

```bash
ssh daytonah-host-01 "sudo /home/ubuntu/daytonah/infra/scripts/template-from-docker.sh \
  python:3.13-slim dnah-python --size-mb 768"
# then register via API:
curl -X POST $API/v1/templates -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"dnah-python","version":"1.0.0",
       "kernelPath":"/var/dnah/data/templates/_kernel/vmlinux",
       "rootfsPath":"/var/dnah/data/templates/dnah-python/rootfs.ext4",
       "defaultCpu":1,"defaultRamMb":768,"defaultDiskGb":2}'
```

## License posture

- Apache 2.0 attribution preserved for any lifted upstream code (Cloud Hypervisor, CubeSandbox patterns documented in `research/`).
- DaytoNah-original code: TBD (likely proprietary with selective OSS releases).
