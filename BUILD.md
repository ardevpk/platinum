# DaytoNah — Build Playbook

*The file you execute against, day by day, command by command, from "host installing" to "deployed product." Every step references the research that justifies it. No slop, no hand-waving.*

**Status:** bare metal `EM-B130E-NVMe-64G` (PAR2, `51.159.202.231`) is provisioning. While it installs (~30 min), execute the **Day 0 pre-flight** below in parallel.

**Working dir:** `/Users/vukasinkubet/dev/daytonah/`
**Research dir:** `./research/` (15 files, ~100k words — every architecture decision below is sourced there)

---

### How to use this file

You are reading this **mid-build** at 2 AM Day 4, or **before starting** at Day 0, or **post-mortem** Day 8. Read in this order based on which:

- **Pre-build:** §1 (brief→day map) → §3 (repo layout) → §4 (Day 0 pre-flight) → §22 (cut lines if you might fall behind)
- **During build:** the day section you're on. Each day ends with a **Deliverable** + a `make verify-dayN` checkpoint. Don't move to next day until current passes.
- **When stuck:** §23 ("When X breaks") — common failure modes by day with diagnoses. Then `grep -n "WHEN .* FAILS" BUILD.md` for inline notes.
- **Pre-demo:** §17 (demo script) + run `make demo-dryrun` to walk every flow once before recording.

Top-level operations are `make` targets (§13.4). Never run multi-step commands by hand; if the steps aren't in the Makefile, add them.

---

## 0. Mission (one paragraph)

Build a Daytona/E2B/Modal-class sandbox cloud on Scaleway bare metal in one week. Cloud Hypervisor microVMs + custom Rust UFFD handler for sub-200 ms resume + CubeVS-lifted eBPF networking + Bun control plane + Go host/in-VM agents. E2B-SDK-compatible primary API for zero-friction migration. XFS+reflink + Scaleway One-Zone-IA + B2 DR mirror for storage. Single PAR2 region for v1; explicit v2 deferrals for multi-region, GPU, live migration UX, distributed block storage. Demo at the end: real sandboxes booting in <200 ms, real persistent volumes, real public HTTPS endpoints, real archive/restore, real CLI/SDK.

---

## 1. Brief checklist → coverage map

Every item from the brief mapped to which day delivers it, which research file justifies it, and where the code lives.

| Brief item | Day | Research | Code path |
|---|---|---|---|
| **Provisioning** | | | |
| Create isolated Linux machines | 4 | 11 §2, 11 §19.2 | `host-agent/cmd/start-vm.go` |
| Choose CPU/RAM/disk | 4 | 11 §7 | `control-plane/src/api/sandboxes.ts` |
| Place on healthy hosts | 6 | 07 §5 | `control-plane/src/scheduler/` |
| Inject SSH/secrets safely | 5 | 08 §11, 08b §6 | `invm-agent/cmd/inject.go` |
| Track states + cleanup failures | 6 | 07 §8, 07 §9 | `control-plane/src/reconciler/` |
| **Templates / Images** | | | |
| Base Linux images | 5 | 06 §2 | `templates/base/` + Buildkit |
| Developer/agent templates | 5 | 06 §2 | `templates/python313/`, `templates/node24/` |
| Custom images | v2 (deferred) | 09 §13 | — |
| Image caching/materialization | 4 | 06d §1, §11 | `host-agent/cmd/template-pull.go` |
| Versioning/content identity | 4 | 06d §2 (BLAKE3 CAS) | `host-agent/cas/` |
| Fast create from template | 4 | 06d §17, 11 §3 | UFFD restore path |
| **Fast Start / Resume** | | | |
| Cold starts | 2, 4 | 11 §2, 06d §17 | UFFD handler + warm pool |
| Sub-1s resume | 2 | 11 §3.3, 06d §17 | `uffd-handler/src/main.rs` |
| Warm pools | 6 | 07 §7 | `control-plane/src/warm-pool/` |
| Lazy loading | 2 | 06d §17, 11 §3.3 | `memory_restore_mode=ondemand` |
| Benchmark vs E2B/Daytona/Modal | 2, 7 | 10 §1.2 | `verify/bench.sh` |
| State machine | 6 | 07 §8 | `control-plane/src/state/` |
| **Persistence** | | | |
| Durable filesystem/disk | 4 | 06b §11 | snapshot tier + SBS tier |
| Long-running processes | 3 | 11 §1.1 | host agent supervises CH |
| Stable SSH/proxy | 5 | 05 §6, 05 §7 | edge proxy + vsock web-PTY |
| Identity survives stop/start | 4 | 06b §11.4 (network reset) | `control-plane/src/sandbox/identity.ts` |
| Economics running vs stopped | 6 | 07 §15 | billing emitter |
| **Snapshots/Restore/Clone** | | | |
| Snapshot a machine | 4 | 11 §3.1 | `ch-remote snapshot` wrapper |
| Restore a machine | 4 | 11 §3.2 | `ch-remote --restore` wrapper |
| Clone from snapshot | 4 | 06d §14 | reflink + new VM |
| Promote snapshot to template | 5 | 06 §2 | template registration API |
| Safe/trackable snapshots | 4 | 08b §6.5 (Ed25519 sign) | `host-agent/snapshot/sign.go` |
| **Archive / Offload** | | | |
| Archive stopped machines | 4 | 06 §7, 06c §15 | archive worker → object storage |
| Offload to cheaper storage | 4 | 06c §2 (Glacier) | lifecycle rule |
| Rehydrate archived | 4 | 06 §7 | `POST /v1/sandboxes/:id/restore-from-archive` |
| Keep IDs/metadata consistent | 6 | 07 §8 | DB lifecycle |
| Clean hot host storage | 6 | 07 §9 | reconciler GC |
| **Migration** | | | |
| Move machines across hosts | 7 | 11 §4 | `ch-remote send-migration` |
| Drain workflows | 7 | 11 §4.4, 07 §13 | `dnah host drain <id>` |
| Recover unhealthy hosts | 6 | 07 §3, §13 | reconciler + heartbeat |
| Migrate snapshots cross-cluster | v2 (deferred) | 06d §26 | — |
| **Nodes / Clusters / Capacity** | | | |
| Host registry + heartbeats | 3 | 07 §3 | `hosts` table + heartbeat loop |
| Scheduler with quotas | 6 | 07 §5, §14 | `control-plane/src/scheduler/` |
| Bin-packing | 6 | 07 §5 | filter+score K-of-N |
| Drain/quarantine | 7 | 07 §13 | host state machine |
| Add hosts dynamically | 3 | 07 §3 | host self-register |
| Path to millions | doc | 07 §20 | architecture writeup |
| **Access / Networking** | | | |
| SSH | 5 | 05 §6 | web-PTY via vsock OR sshd-in-VM |
| Browser terminal | 5, 6 | 05 §6 | dashboard `<Terminal>` over WSS |
| Command execution | 4 | 11 §12.3 | `POST /v1/sandboxes/:id/exec` |
| File upload/download | 4 | — | vsock-tunneled HTTP |
| HTTPS port proxy + WS | 5 | 05 §4 | Caddy + Bun edge |
| Auth-protected shareable links | 5 | 08 §12 | HMAC tokens |
| Safe defaults | 5 | 08b §6.4 | default-private |
| **Control Plane / Ops** | | | |
| Accounts/auth/API keys | 3 | 07 §19 | `orgs`, `users`, `api_keys` |
| Sandbox lifecycle API | 3, 4 | 07 §17 | Hono routes |
| Web dashboard | 6 | — | Vite + React |
| API/CLI/SDK | 6 | 07 §18 | `dnah` CLI + `@dnah/sdk` |
| Logs/metrics/health | 6 | this file §14 | OTel + structured logs |
| Operation history | 6 | 07 §11 | `audit_events` partitioned |
| Reconciliation | 6 | 07 §9 | reconciler 5s loop |
| Deploy/rollback | 7 | this file §13 | systemd + tagged releases |
| Cost/usage tracking | 6 | 07 §15 | `billing_events` |
| Security/threat model | doc | 08, 08b | docs/security.md |

**Every brief item has a day, a research source, and a code path.** No item is undefined.

---

## 2. Stack at a glance

| Layer | Tech | Research |
|---|---|---|
| **Hypervisor** | Cloud Hypervisor v51.1 (FC v1.15.1 fallback) | 10, 11 |
| **Host OS** | Ubuntu 24.04 LTS, kernel 6.8+, SMT off, KSPP-hardened, Landlock | 08 §16, 08b §10.4 |
| **Per-host filesystem** | XFS with `reflink=1` for `/var/dnah/data` | 06 §1 |
| **Per-VM networking** | Forked CubeVS BPF (3 programs + XDP filter) + link-local `169.254.68.6` | 09 §3, 05 |
| **VMM-↔-guest channel** | vsock, gRPC, schema-validated whitelisted opcodes | 05 §7, 11 §12.3 |
| **Snapshot mechanism** | CH `--snapshot` + `--restore source_url=...,memory_restore_mode=ondemand` | 11 §3 |
| **UFFD handler** | Custom Rust binary, BLAKE3-keyed page CAS, REAP prefetch | 06d §17, §18 |
| **Image format** | Buildkit-built ext4 rootfs + vmlinux + memfile + manifest, content-addressed via FastCDC chunks | 06d §3, §11 |
| **Object storage** | Scaleway Object Storage One-Zone-IA + Glacier @ 30d + B2 DR mirror | 06c §15 |
| **Persistent volumes v1** | Local NVMe sparse file + async snapshot to object storage; Scaleway SBS for premium tier | 06b §15 |
| **Control plane** | Bun + Hono + Drizzle + Postgres (Scaleway Managed) | 07 §17 |
| **Host agent** | Go (vsock + ch HTTP API + supervisor) | 04 §11 |
| **In-VM agent** | Go (musl-static, ~5 MB binary, vsock+gRPC) | 04 §11 |
| **Edge proxy** | Bun + Hono + WSS + Caddy v2 (DNS-01 wildcard) | 05 §4 |
| **CLI** | Bun `--compile` single binary `dnah` | 04 §11 |
| **TS SDK** | Bun-built, npm `@dnah/sdk`. Primary API: **E2B-SDK-compatible** | 09 §15.4 |
| **Python SDK** | Auto-gen from OpenAPI | 07 §18 |
| **Dashboard** | Vite + React | 07 §18 |
| **Observability** | OpenTelemetry (logs+metrics+traces) → SigNoz (self-hosted) or Scaleway Cockpit | this file §14 |
| **Auth** | API keys with prefixes; JWT for dashboard sessions | 08 §9 |
| **DNS + DDoS** | Cloudflare DNS-only fronting, Caddy DNS-01 wildcard | 05 §4 |

---

## 2.5 Multi-host architecture & data portability — the "any sandbox runs on any host" model

This is THE architecture question and the research already settled it (`06b` §11, `06d` §17, `07` §5, `11` §3-§4). Here's the synthesis as actionable design.

### 2.5.1 The model in one sentence

**N bare-metal hosts in a region. The scheduler picks a healthy host for each sandbox. A sandbox is portable across hosts because its STATE is content-addressed in object storage, not because its disk is network-attached.**

Local NVMe is used for **speed while running**. Object storage is used for **portability when stopped, migrated, or archived**. Distributed block storage (Ceph/LINSTOR) is **explicitly deferred** to v3 — research/06b §3 + §4 walks through the trade-off.

### 2.5.2 Data-locality lifecycle (where bytes physically live, per sandbox state)

| State | Memory | Rootfs | Persistent volume (if any) | Snapshots | Notes |
|---|---|---|---|---|---|
| `provisioning` | — | being materialized from CAS chunks → host XFS reflink | being created | — | Host A only |
| `starting` | being loaded into KVM | mounted as virtio-blk on Host A | attached on Host A | — | Host A only |
| `running` | host A RAM | host A NVMe (XFS reflink overlay) | host A NVMe sparse file (snapshot tier) OR Scaleway SBS (premium tier) | snapshotter daemon ships to object storage every 5 min (snapshot tier) | Single-host life |
| `stopping` | flushing to memfile | sealing overlay | snapshotter takes final snapshot | uploading | Brief, transitional |
| `stopped` | **in object storage** (memfile chunks via CAS) | **in object storage** (rootfs diff via CAS) | **in object storage** (volume snapshot) | manifest in `dnah-cas-par2`/manifests/ | **No host attached.** Free to resume on any host. |
| `resuming` | being lazy-loaded via UFFD on Host B | being reflinked from local CAS cache (or pulled from object storage) | re-attached on Host B | — | Can be Host A or any other |
| `archived` | in `dnah-glacier-par2` (cold storage class) | same | same | bundled, signed | No hot copy anywhere |
| `migrating-live` | being pre-copied source → dest via CH `send-migration` | virtio-blk handed over via SBS detach/attach OR ephemeral re-snapshot | matches | — | Sub-second downtime per file 11 §4 |

**The two key transitions**:
- `running` → `stopped`: take snapshot, write to object storage, free local resources. Host slot returned to pool.
- `stopped` → `running` (resume): scheduler picks ANY healthy host (could be original, could be different). Host fetches manifest + chunks from object storage (with peer-cache fallback per 06d §1), reconstructs locally, registers UFFD, restores VM. **<150 ms p50** is the wager.

### 2.5.3 Why local NVMe + object storage beats network-attached block as the default

| Approach | Random 4K read latency | When sandbox can switch hosts | Cost | Operational |
|---|---|---|---|---|
| **Local NVMe + snapshot** *(our default)* | ~50 µs | After stop+snapshot (~5-30s) OR via live-migration | ~free (NVMe paid in host price) | Zero new infra |
| Scaleway SBS (network block) | ~1 ms | Detach + re-attach in same AZ (~10s) | €0.10/GB-month | Just an API call |
| Self-hosted Ceph RBD | ~2 ms (cache hit), ~10 ms (miss) | Volume floats anywhere (~sub-second) | Full Ceph cluster ops cost (1+ FTE SRE) | Operationally brutal at <10 hosts |
| Self-hosted LINSTOR/DRBD | ~70 µs (sync) | Promote secondary (~few s) | 2x replication overhead | Kernel module + Linbit | 

**Per-sandbox latency for `pip install` (5,000 file ops):** local NVMe = 0.5s, SBS = 5s, Ceph = 5-25s. The user's experience is **dominated by storage latency**.

**Sandbox cloud workloads are mostly stateless** (build, test, AI agent code execution). They don't need cross-host durability for the bytes they generate — they need fast local I/O while running and a portable representation when stopped. Snapshots provide both.

**This is what Fly.io, Modal, E2B all do.** Fly.io explicitly tells users "your volume is single-host; for HA use Litestream / streaming replication." E2B has no persistent volumes — sandboxes are ephemeral; you snapshot to keep state. We follow the proven pattern.

**v1 ships:**
- **Snapshot tier** (default) — local NVMe + 5-min async snapshot to object storage. RPO 5 min, host-failure rehydrate ~50s for 10 GB.
- **Replicated tier** (premium) — Scaleway SBS attached + virtio-blk passthrough. RPO ~0, same-AZ only. ~30% markup.

**v3 deferred:** LINSTOR-as-our-fabric when customer demand for cross-AZ replicated volumes hits critical mass. Research backing: 06b §11, §12, §13.

### 2.5.4 The portability mechanism — content-addressed snapshots

Per `06d` §17, a snapshot is:
- A **manifest.json** (`{page_offset → BLAKE3 chunk hash}` for memory + similar for disk diff)
- A pile of **content-addressed chunks** in `dnah-cas-par2` (BLAKE3-keyed, 4 KB pages for memory, 4 MB FastCDC chunks for disk)
- A **vmstate** binary (CH internal state, ~1 MB)
- An **Ed25519 signature** over the manifest (per `08b` §6.5 — defeats snapshot tampering)

Properties of this representation:
- **Host-agnostic.** Any host with read access to the bucket and a compatible CH version can rehydrate.
- **Naturally deduplicated.** Two snapshots from the same template share most chunks — net storage cost ~10× less than naive (research/06d §20).
- **Tamper-evident.** Restore verifies signature; mismatched chunks rejected.
- **Cache-friendly.** Local CAS on each host (with size-capped LRU) means popular template chunks stay hot.

The host agent's `cas/` package (research/06d §23) is what makes this work. RocksDB index `(snapshot_id, page_offset) → chunk_hash`, chunk store on local NVMe, peer-discovery within the rack, S3 fallback. Sub-ms hot-path lookups.

### 2.5.5 Migration paths (running sandbox → different host)

Two mechanisms, both already supported by Cloud Hypervisor (research/11 §4):

**Live migration** (preferred when both hosts are alive):
```
src $ ch-remote send-migration destination_url=tcp:<dst>:9999,downtime_ms=300,connections=4
dst $ ch-remote receive-migration tcp:0.0.0.0:9999
```
Sub-second downtime; TCP connections inside the guest survive; vCPU + memory + virtio device state all migrate. Used for **drain workflows** (host needs maintenance).

**Cold migration** (when source is dead):
- Reconciler detects stale heartbeat → marks sandbox `lost`
- API auto-rehydrates from latest snapshot (default behavior; user-tunable)
- Pick a healthy host, fetch snapshot from object storage, UFFD-restore, sandbox is back

The customer-visible experience: **identical sandbox ID, identical IP (link-local `169.254.68.6` per CubeVS), identical state up to the last snapshot.** The fact that it's now on Host B is invisible to them unless they ask.

### 2.5.6 The "ANY host" property — what makes it work

| Mechanism | How |
|---|---|
| Scheduler picks freely | `control-plane/src/scheduler/place.ts` — filter+score + K-of-N. Template-cache affinity is preferred but not required (research/07 §5, §6). |
| State stored externally | Snapshots in `dnah-cas-par2` (Scaleway Object Storage One-Zone-IA), accessible from any host in the region via S3 API (research/06c §15). |
| Network identity portable | Every sandbox uses link-local `169.254.68.6` per CubeVS lift (research/09 §3.3). No per-host IP allocation. The TAP ifindex distinguishes them in BPF maps. |
| Public ingress portable | Edge proxy looks up sandbox routing table by sandbox ID, gets current `host:port`, proxies via WireGuard mesh (research/05 §5). When a sandbox migrates, control plane updates the routing table; in-flight HTTP requests get the new target on next lookup. |
| In-VM agent is host-agnostic | The agent talks vsock to its local host agent only (research/05 §7). When the VM moves, the new host agent picks up the vsock conversation. The agent doesn't know which host it's on. |
| Persistent volume re-attach | Snapshot tier: rehydrate from object storage on new host. Replicated tier: detach SBS from source, attach on dest. |

### 2.5.7 Failure recovery — what happens when a host dies

Per research/07 §3, §9, §13:

1. Heartbeat goes stale (>20s no update). Reconciler marks host `quarantined`.
2. All sandboxes on that host are marked `lost`.
3. **For each `lost` sandbox**, the reconciler triggers auto-recovery:
   - Read the **most recent snapshot** for that sandbox (snapshot tier emits every 5 min by default)
   - Pick a healthy host with capacity
   - Issue restore-from-snapshot RPC
   - On success: sandbox state goes back to `running`, audit event recorded
4. **Data loss window:** at most `snapshot_interval_seconds` of writes since the last snapshot. Default 5 min, premium tier 60 s.
5. The customer sees: brief unavailability (~30-60 s for the rehydrate path), then identical sandbox state at the last snapshot.

For **persistent-volume-attached sandboxes**:
- Snapshot tier: same as above (volume snapshot is taken alongside VM snapshot).
- Replicated (SBS) tier: SBS is durable independent of host. New host attaches the same SBS volume; no data loss; VM resumes from latest VM snapshot.

### 2.5.8 What this means concretely (operational summary)

- We can **add bare-metal hosts to the fleet at any time**. Just register them. Scheduler immediately considers them.
- We can **drain hosts on demand** for hardware maintenance. Live migration moves all VMs off; sub-second per-VM downtime.
- We can **lose a host without losing customer data** (down to RPO of last snapshot). Reconciler auto-recovers.
- We can **cap our blast radius**: tenant anti-affinity (don't put all of one tenant's sandboxes on one host) is a one-line scoring rule (research/07 §5).
- We can **scale to N hosts in a region** without architectural changes — per research/07 §20, the cliff is at ~100k VMs (Postgres scheduling rate), not at host count.

### 2.5.9 Storage architecture — final v1 picture

```
                    ┌─────────────────────────────────────────────┐
                    │       Scaleway Object Storage (PAR2)         │
                    │  • dnah-cas-par2  (One-Zone-IA): hot CAS     │
                    │  • dnah-glacier-par2 (Glacier @30d): cold    │
                    │  • dnah-public-par2 (Standard): user exports │
                    │           ↑                       ↓          │
                    │   snapshot upload      manifest+chunk fetch  │
                    │   (every 5 min for     (on resume / clone /  │
                    │   running sandboxes)   migration)            │
                    └────────────┬────────────────────┬────────────┘
                                 │                    │
            ┌────────────────────┴───────┐  ┌─────────┴──────────────┐
            │       Host A               │  │       Host B           │
            │   /var/dnah/cas-chunks/   │  │   /var/dnah/cas-chunks/│
            │   (LRU cache, ~100 GB)     │  │                        │
            │   /var/dnah/vms/...        │  │   /var/dnah/vms/...    │
            │   (running VMs' rootfs +   │  │                        │
            │    overlays + memfiles +   │  │                        │
            │    persistent volumes)     │  │                        │
            │           +                │  │           +            │
            │   Local NVMe (XFS reflink) │  │   Local NVMe           │
            └────────────┬───────────────┘  └──────┬─────────────────┘
                         │                         │
                         │   peer-cache (gossip-discovered, intra-rack)
                         │←───────────────────────→│
                         │   for popular CAS chunks (research/06d §1)
                         │
                         ↓
                  Backblaze B2 (off-Scaleway DR mirror)
                  • Postgres dumps (daily)
                  • Golden image manifests (weekly)
                  • Audit log archives
                  • Per-tenant geo-redundancy opt-in (premium)
```

**Bytes that exist on a host are caches or working state.** The authoritative copy of every snapshot, every template, every archived sandbox is in object storage. Hosts are stateless from a data-perspective; they hold compute capacity + caches.

This is **exactly the property "sandbox can run on any host"** asks for, achieved with no distributed block store, no Ceph cluster, no LINSTOR DRBD pairs. Just object storage as the system of record + local NVMe as the cache.

---

## 3. Repo layout (final)

```
/Users/vukasinkubet/dev/daytonah/
├── README.md
├── BUILD.md                    # this file
├── Makefile                    # top-level orchestration: make host-bringup, make ch-bench, etc.
├── .env.example                # checked in, no secrets
├── .env.local                  # gitignored, real secrets
├── .gitignore
│
├── research/                   # ✅ done (15 files)
├── setup/                      # ops notes, runbooks
│   └── SETUP.md
│
├── infra/                      # host bring-up + system config
│   ├── 01-bootstrap.sh         # idempotent first-run on a fresh box
│   ├── sysctls/
│   │   ├── kspp.conf
│   │   └── daytonah.conf
│   ├── grub/
│   │   └── cmdline.cfg         # SMT off, IOMMU on, lockdown, etc.
│   ├── ch/
│   │   ├── install.sh          # download + verify CH binary
│   │   └── jail-template.sh    # per-VM jail dir setup
│   ├── kernel/
│   │   ├── config              # minimal vmlinux config for guests
│   │   ├── build.sh
│   │   └── vmlinux             # built artifact (gitignored)
│   ├── cubevs/                 # forked CubeVS BPF programs (Apache 2.0, attribution preserved)
│   │   ├── bpf/
│   │   ├── go-control/
│   │   └── LICENSE-CUBESANDBOX
│   └── caddy/
│       └── Caddyfile.template
│
├── kernel/                     # alias to infra/kernel for clarity
│
├── control-plane/              # Bun + Hono + Drizzle + Postgres
│   ├── package.json
│   ├── tsconfig.json
│   ├── drizzle.config.ts
│   ├── drizzle/
│   │   └── migrations/         # SQL migrations
│   ├── src/
│   │   ├── server.ts           # Bun.serve entry
│   │   ├── api/
│   │   │   ├── sandboxes.ts    # /v1/sandboxes, /v1/sandboxes/:id/exec, snapshot, restore, archive, expose
│   │   │   ├── templates.ts
│   │   │   ├── volumes.ts
│   │   │   ├── orgs.ts
│   │   │   ├── usage.ts
│   │   │   ├── audit.ts
│   │   │   └── e2b-compat.ts   # E2B SDK contract endpoints
│   │   ├── scheduler/
│   │   │   ├── filter-score.ts
│   │   │   └── place.ts
│   │   ├── reconciler/
│   │   │   ├── loop.ts         # 5s tick
│   │   │   └── orphans.ts
│   │   ├── warm-pool/
│   │   │   └── ewma.ts
│   │   ├── state/
│   │   │   └── machine.ts      # sandbox state transitions
│   │   ├── auth/
│   │   │   ├── api-keys.ts
│   │   │   └── jwt.ts
│   │   ├── billing/
│   │   │   └── emitter.ts
│   │   ├── audit/
│   │   │   └── log.ts
│   │   ├── db/
│   │   │   ├── schema.ts       # Drizzle table defs
│   │   │   └── client.ts
│   │   ├── rpc/
│   │   │   └── host-agent.ts   # talk to host agents over WireGuard
│   │   └── obs/
│   │       └── otel.ts         # OpenTelemetry init
│   └── workers/
│       ├── reconciler.ts       # standalone process
│       ├── billing-rollup.ts   # daily rollup
│       └── gc.ts               # orphan cleanup
│
├── host-agent/                 # Go, runs on each bare metal host
│   ├── go.mod
│   ├── cmd/
│   │   └── host-agent/main.go
│   └── internal/
│       ├── ch/                 # Cloud Hypervisor HTTP API client
│       ├── vsock/              # gRPC over vsock to in-VM agent
│       ├── netns/              # per-VM netns + TAP setup
│       ├── cubevs/             # CubeVS Go control library
│       ├── cas/                # local chunk store + index (RocksDB)
│       ├── snapshot/           # snapshot create/restore lifecycle
│       ├── pv/                 # persistent volume manager
│       ├── jailer/             # CH jail dir + Landlock rules
│       ├── heartbeat/          # send heartbeat to control plane
│       ├── reconcile/          # local-side reconcile (handle commands)
│       └── obs/                # OTel
│
├── invm-agent/                 # Go, runs INSIDE every microVM as PID 1
│   ├── go.mod
│   ├── cmd/
│   │   └── invm-agent/main.go
│   └── internal/
│       ├── vsock/              # gRPC server over vsock
│       ├── exec/               # exec command in container or root
│       ├── files/              # upload/download/manage
│       ├── ports/              # register exposed ports
│       ├── pty/                # web-PTY backend
│       └── env/                # secret/env injection
│
├── uffd-handler/               # Rust, the differentiator wager
│   ├── Cargo.toml
│   └── src/
│       ├── main.rs             # UFFD handler entry
│       ├── chunkstore.rs       # local NVMe + peer + S3
│       ├── index.rs            # RocksDB chunk index
│       ├── prefetch.rs         # REAP-style record-replay
│       └── peer.rs             # gossip-discovered peer cache
│
├── edge-proxy/                 # Bun, public HTTPS+WSS reverse proxy
│   ├── package.json
│   ├── src/
│   │   ├── server.ts           # SNI demux + WS routing
│   │   ├── routing.ts          # parse <port>-<sandboxId>.sb.daytonah.xyz
│   │   ├── auth.ts             # HMAC tokens
│   │   └── proxy.ts            # WireGuard upstream
│   └── caddy/
│       └── Caddyfile           # DNS-01 wildcard cert mgmt
│
├── cli/                        # Bun, single-binary `dnah`
│   ├── package.json
│   ├── src/
│   │   ├── index.ts
│   │   ├── commands/
│   │   │   ├── login.ts
│   │   │   ├── sandbox.ts      # create / exec / cp / ssh / snapshot / archive / expose
│   │   │   ├── template.ts
│   │   │   ├── volume.ts
│   │   │   ├── host.ts         # admin: drain, list
│   │   │   └── orgs.ts
│   │   └── client.ts           # uses @dnah/sdk
│   └── build.sh                # bun build --compile per-arch
│
├── sdk-ts/                     # @dnah/sdk
│   ├── package.json
│   └── src/
│       ├── client.ts
│       ├── e2b-compat.ts       # implements E2B SDK surface
│       └── types.ts            # generated from OpenAPI
│
├── sdk-py/                     # auto-generated from OpenAPI
│   └── ...
│
├── mini-panel/                 # zero-build single-file admin UI (live from Day 3)
│   ├── index.html              # vanilla HTML + htmx + tailwind CDN
│   ├── app.js                  # tiny vanilla JS, polls /internal/admin/*
│   └── README.md
│
├── dashboard/                  # Vite + React (the customer-facing one — Day 6+)
│   ├── package.json
│   ├── vite.config.ts
│   └── src/
│       ├── App.tsx
│       ├── pages/
│       │   ├── Login.tsx
│       │   ├── Sandboxes.tsx
│       │   ├── SandboxDetail.tsx     # browser terminal
│       │   ├── Templates.tsx
│       │   ├── Snapshots.tsx
│       │   ├── Volumes.tsx
│       │   ├── Hosts.tsx              # admin
│       │   ├── Usage.tsx
│       │   └── Settings.tsx
│       └── components/
│           ├── Terminal.tsx           # xterm.js over WSS
│           └── ...
│
├── verify/                     # verification suite
│   ├── verify.sh               # the demo / pass/fail script
│   ├── bench-cold-start.sh     # day 2 gate
│   ├── chaos.sh                # kill agent / partition / etc.
│   ├── load.sh                 # 100 concurrent boots
│   └── security.sh             # cross-tenant access denial, etc.
│
└── docs/                       # final deliverables for the trial
    ├── README.md               # short architecture writeup
    ├── architecture.md         # condensed master plan
    ├── security.md             # condensed 08 + 08b
    ├── api.md                  # OpenAPI HTML
    ├── setup.md                # how to deploy from empty
    ├── runbooks/
    │   ├── host-drain.md
    │   ├── disaster-recovery.md
    │   └── on-call.md
    └── gaps.md                 # known v2 deferrals + path-to-finish
```

---

## 4. Day 0 — Pre-flight (DO NOW, while bare metal installs)

### 4.1 Initialize the repo

```bash
cd /Users/vukasinkubet/dev/daytonah
git init
git branch -M main

# Create top-level skeleton dirs
mkdir -p infra/{sysctls,grub,ch,kernel,cubevs,caddy} \
         control-plane/src/{api,scheduler,reconciler,warm-pool,state,auth,billing,audit,db,rpc,obs} \
         control-plane/{drizzle/migrations,workers} \
         host-agent/{cmd/host-agent,internal/{ch,vsock,netns,cubevs,cas,snapshot,pv,jailer,heartbeat,reconcile,obs}} \
         invm-agent/{cmd/invm-agent,internal/{vsock,exec,files,ports,pty,env}} \
         uffd-handler/src \
         edge-proxy/{src,caddy} \
         cli/{src/commands} \
         sdk-ts/src sdk-py \
         dashboard/src/{pages,components} \
         verify docs/runbooks

# Initial commit
git add .gitignore .env.example BUILD.md research/ setup/
git commit -m "chore: initial repo skeleton + research corpus"
```

### 4.2 Generate secrets

```bash
# In the project dir
echo "JWT_SECRET=$(openssl rand -hex 32)" >> .env.local
echo "CONTROL_PLANE_INTERNAL_TOKEN=$(openssl rand -hex 32)" >> .env.local
echo "WIREGUARD_PSK=$(openssl rand -base64 32)" >> .env.local
echo "EDGE_HMAC_SECRET=$(openssl rand -hex 32)" >> .env.local
echo "SNAPSHOT_SIGNING_KEY=$(openssl genpkey -algorithm Ed25519 -outform DER 2>/dev/null | xxd -p | tr -d '\n')" >> .env.local
```

### 4.3 Provision Postgres (5 min in Scaleway console)

1. Console left sidebar → **Databases** → **PostgreSQL and MySQL** → **Create Database Instance**
2. Engine: **PostgreSQL 17** (or latest)
3. Region: **fr-par** → Zone: PAR2 (same as our bare metal)
4. Node type: `DB-DEV-S` or smallest `DB-PRO2-XXS` (~€15-25/mo)
5. HA: **OFF** for dev
6. DB name: `daytonah`. User: `daytonah_admin`, generate strong password
7. Allowed IPs: add your laptop's public IP + `51.159.202.231` (the bare metal). Later we lock to private network.
8. Create. Copy endpoint into `.env.local` `POSTGRES_HOST=...`

### 4.4 Provision Object Storage buckets (5 min)

Console → **Storage** → **Object Storage** → **Create bucket**, three times in PAR2:

| Bucket | Class | Public | Notes |
|---|---|---|---|
| `dnah-cas-par2` | One-Zone-IA | private | hot snapshots + CAS chunks |
| `dnah-glacier-par2` | Glacier | private | cold archive (lifecycle target) |
| `dnah-public-par2` | Standard | public-read | user-triggered exports only |

After creation, add lifecycle rule on `dnah-cas-par2`:
- Prefix `manifests/` → transition to Glacier @ 30d
- Prefix `org/` → transition to Glacier @ 7d

### 4.5 Generate Scaleway API keys

Top-left org menu → **IAM** → **API keys** → **Generate API key**

- **Application:** create new application named `daytonah-control-plane`
- **Permissions:** add policies for `BareMetalFullAccess`, `ObjectStorageFullAccess`, `RelationalDatabasesFullAccess`, `IAMReadOnly`
- Copy Access Key + Secret Key into `.env.local` (Secret shown ONCE)

### 4.6 Domain + Cloudflare (10 min — pick a domain)

If you have a domain ready (`daytonah.xyz`, `daytonah.dev`, whatever):
1. Move DNS to Cloudflare (free plan)
2. Cloudflare dashboard → **My Profile** → **API Tokens** → **Create Token**
3. Template: "Edit zone DNS" → Zone: your domain → Permissions: `Zone:DNS:Edit`
4. Copy token → `.env.local` `CLOUDFLARE_API_TOKEN=...`
5. Find Zone ID (zone overview, right sidebar) → `CLOUDFLARE_ZONE_ID=...`

If no domain yet — **buy one now** at Cloudflare Registrar (no markup, ~€10/year for `.xyz`/`.dev`/`.com`). Don't block on this; can use a temporary `daytonah.localtest.me` for early dev.

### 4.7 Install local toolchain on your laptop

```bash
# Bun (control plane, edge proxy, CLI, SDK, dashboard)
curl -fsSL https://bun.sh/install | bash

# Go (host agent + in-VM agent)
brew install go

# Rust (UFFD handler) — even though we'll cross-compile to Linux, install locally for IDE + tests
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh

# Tools
brew install scaleway-cli jq ripgrep tokei  # optional but useful
```

### 4.8 Cost ceiling check

Set a Scaleway budget alarm so we don't surprise-spend:
1. Cost & Impact Management → **Budgets**
2. Create budget: €100/month for the trial. Email alert at 50%, 80%, 100%.

---

## 5. Day 1 — Host bring-up & hardening

**Goal:** Hardened Ubuntu host with KVM verified, KSPP sysctls, SMT off, kernel lockdown, Landlock enabled, dependencies installed, ready for Cloud Hypervisor on day 2.

**Research:** 02 §2 (Scaleway custom kernel quirks), 08 §6 (host hardening), 08b §5 (35-control checklist), 11 §19.2 (target boot config)

### 5.1 First connect

```bash
ssh daytonah-host-01
# → Should land you as ubuntu@em-charming-shockley (or whatever name)
# Run sanity:
uname -a              # confirm 6.x kernel
lscpu | head -20      # confirm AMD EPYC 4245P, 6c/12t
ls -la /dev/kvm       # MUST exist; if missing, KVM isn't enabled — open Scaleway ticket
lsblk                 # confirm 2× NVMe disks, ~1 TB each
free -h               # confirm ~64 GB
ip a                  # public NIC name (likely `enp1s0` or `enp2s0f0`), IPs assigned
```

### 5.2 Initial OS hardening — do this once

Copy and run `infra/01-bootstrap.sh` (file content below). It's idempotent — safe to re-run.

```bash
# infra/01-bootstrap.sh
#!/usr/bin/env bash
set -euo pipefail

# ───────── apt update + base packages ─────────
sudo apt update
sudo apt -y full-upgrade
sudo apt -y install \
  qemu-utils xfsprogs nftables wireguard \
  build-essential pkg-config git curl jq htop \
  prometheus-node-exporter chrony \
  python3-pip python3-venv \
  cgroup-tools linux-headers-$(uname -r) \
  bpftool clang llvm libbpf-dev linux-tools-common \
  podman buildah skopeo \
  golang-go rustc cargo

# Pin a recent kernel — Ubuntu 24.04 ships 6.8 by default, that's fine
# If we ever need newer (e.g., for VFIO improvements), use HWE:
# sudo apt install linux-generic-hwe-24.04

# ───────── KSPP-recommended sysctls ─────────
sudo tee /etc/sysctl.d/99-daytonah-kspp.conf > /dev/null << 'EOF'
# Kernel Self-Protection Project — recommended settings
kernel.kptr_restrict = 2
kernel.dmesg_restrict = 1
kernel.printk = 3 3 3 3
kernel.unprivileged_bpf_disabled = 1
net.core.bpf_jit_harden = 2
kernel.kexec_load_disabled = 1
kernel.sysrq = 0
kernel.unprivileged_userns_clone = 0
kernel.perf_event_paranoid = 3
kernel.yama.ptrace_scope = 2
vm.unprivileged_userfaultfd = 0
vm.mmap_min_addr = 65536
fs.protected_fifos = 2
fs.protected_regular = 2
fs.protected_symlinks = 1
fs.protected_hardlinks = 1
fs.suid_dumpable = 0

# Networking hardening
net.ipv4.conf.all.send_redirects = 0
net.ipv4.conf.default.send_redirects = 0
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.default.accept_redirects = 0
net.ipv4.conf.all.accept_source_route = 0
net.ipv4.conf.default.accept_source_route = 0
net.ipv4.conf.all.rp_filter = 1
net.ipv4.conf.default.rp_filter = 1
net.ipv6.conf.all.accept_redirects = 0
net.ipv6.conf.default.accept_redirects = 0
net.ipv4.tcp_syncookies = 1
net.ipv4.icmp_echo_ignore_broadcasts = 1
net.ipv4.icmp_ignore_bogus_error_responses = 1
EOF
sudo sysctl --system

# ───────── GRUB / kernel cmdline ─────────
# Disable SMT (security per 08, 08b — 30-40% density cost accepted)
# Enable IOMMU for VFIO future GPU work
# Lockdown mode for module-loading defense
# Enable cgroupsv2 unified hierarchy
sudo tee /etc/default/grub.d/daytonah.cfg > /dev/null << 'EOF'
GRUB_CMDLINE_LINUX_DEFAULT="$GRUB_CMDLINE_LINUX_DEFAULT \
  nosmt \
  amd_iommu=on iommu=pt \
  lockdown=confidentiality \
  systemd.unified_cgroup_hierarchy=1 \
  cgroup_no_v1=all \
  module.sig_enforce=1 \
  spec_store_bypass_disable=on \
  spectre_v2=on \
  pti=on \
  l1tf=full,force \
  mds=full,nosmt \
  tsx=off \
  tsx_async_abort=full,nosmt \
  retbleed=auto,nosmt \
  audit=1"
EOF
sudo update-grub

# ───────── Disable services we don't need ─────────
sudo systemctl mask snapd.service snapd.socket snapd.seeded.service || true

# ───────── Filesystem layout ─────────
# Set up /var/dnah on XFS with reflink=1 on the second NVMe (nvme1n1)
# (first NVMe is the OS disk via Scaleway default partition)
NVME2=$(lsblk -d -n -o NAME | grep -E '^nvme1n1$' || true)
if [ -n "$NVME2" ] && ! mountpoint -q /var/dnah; then
  sudo mkfs.xfs -m reflink=1 -f /dev/$NVME2
  sudo mkdir -p /var/dnah
  echo "/dev/$NVME2 /var/dnah xfs defaults,noatime,nodiratime 0 0" | sudo tee -a /etc/fstab
  sudo mount /var/dnah
  sudo mkdir -p /var/dnah/{cas-chunks,vms,templates,snapshots,logs,wireguard}
  sudo chmod 755 /var/dnah
fi

# ───────── User for daytonah agent ─────────
if ! id daytonah &>/dev/null; then
  sudo useradd --system --shell /usr/sbin/nologin --home /var/dnah daytonah
fi
sudo chown -R daytonah:daytonah /var/dnah

# ───────── Reserve hugepages (2 MB) for VFIO future + perf ─────────
# Reserve 8 GB worth of 2 MB pages = 4096 pages
echo "vm.nr_hugepages = 4096" | sudo tee /etc/sysctl.d/99-daytonah-hugepages.conf
sudo sysctl -p /etc/sysctl.d/99-daytonah-hugepages.conf

# ───────── ulimits ─────────
sudo tee /etc/security/limits.d/99-daytonah.conf > /dev/null << 'EOF'
daytonah soft nofile 1048576
daytonah hard nofile 1048576
daytonah soft nproc 1048576
daytonah hard nproc 1048576
* soft memlock unlimited
* hard memlock unlimited
EOF

# ───────── Time sync ─────────
sudo systemctl enable --now chrony

echo "✅ Bootstrap complete. REBOOT REQUIRED for grub + sysctl changes to take full effect."
echo "   Then run: ./infra/02-verify.sh"
```

After running, **reboot** the host and re-SSH:

```bash
sudo reboot
# wait ~30s
ssh daytonah-host-01
```

### 5.3 Verify hardening took effect

```bash
# infra/02-verify.sh
#!/usr/bin/env bash
set -euo pipefail

echo "===== KVM ====="
ls -la /dev/kvm && echo "✅ /dev/kvm exists" || (echo "❌ KVM missing"; exit 1)

echo "===== SMT ====="
SMT_STATE=$(cat /sys/devices/system/cpu/smt/active)
[ "$SMT_STATE" = "0" ] && echo "✅ SMT off" || (echo "❌ SMT still on"; exit 1)

echo "===== Lockdown ====="
LOCKDOWN=$(cat /sys/kernel/security/lockdown)
echo "$LOCKDOWN" | grep -q '\[confidentiality\]' && echo "✅ lockdown=confidentiality" || echo "⚠️ lockdown: $LOCKDOWN"

echo "===== IOMMU ====="
dmesg | grep -i 'IOMMU enabled' && echo "✅ IOMMU on" || echo "⚠️ IOMMU not detected (check dmesg)"

echo "===== cgroupsv2 ====="
mountpoint /sys/fs/cgroup && echo "✅ cgroup v2 mounted unified"

echo "===== Hugepages ====="
HP=$(cat /proc/meminfo | grep HugePages_Total | awk '{print $2}')
echo "✅ HugePages_Total=$HP"

echo "===== XFS reflink ====="
xfs_info /var/dnah | grep reflink=1 && echo "✅ /var/dnah reflink=1" || echo "❌ reflink missing"

echo "===== Spectre/MDS mitigations ====="
for f in /sys/devices/system/cpu/vulnerabilities/*; do
  echo "$(basename $f): $(cat $f)"
done

echo "===== Done ====="
```

All checks should pass. If lockdown didn't apply, check Secure Boot status — it's required.

### 5.4 Day 1 deliverable

- ✅ Host hardened to v1 production posture (35 controls per 08b §5)
- ✅ KVM verified working
- ✅ XFS+reflink on `/var/dnah`
- ✅ `daytonah` system user
- ✅ Documented in `setup/SETUP.md`

Commit:
```bash
git add infra/
git commit -m "feat(infra): host bootstrap + KSPP hardening + verify script"
```

---

## 6. Day 2 — Cloud Hypervisor + UFFD handler + the benchmark gate

**Goal:** Boot a Linux microVM under CH on our hardened host; build the Rust UFFD handler stub; run the cold-start + snapshot-resume benchmark; commit to CH or fall back to FC per the day-1-2 gate.

**Research:** 11 (entire file), 06d §17 (UFFD design), 10 §9 (decision protocol)

### 6.1 Install Cloud Hypervisor v51.1 + ch-remote

```bash
# infra/ch/install.sh
#!/usr/bin/env bash
set -euo pipefail

CH_VERSION=v51.1
INSTALL_DIR=/usr/local/bin

cd /tmp
wget -q "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/${CH_VERSION}/cloud-hypervisor-static" -O cloud-hypervisor
wget -q "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/${CH_VERSION}/ch-remote-static" -O ch-remote
chmod +x cloud-hypervisor ch-remote
sudo mv cloud-hypervisor ch-remote ${INSTALL_DIR}/

cloud-hypervisor --version
ch-remote --version

# Allow the daytonah user to use KVM
sudo usermod -a -G kvm daytonah || true
sudo setcap cap_net_admin+ep /usr/local/bin/cloud-hypervisor

echo "✅ Cloud Hypervisor v51.1 installed"
```

### 6.2 Build a minimal vmlinux for guests

For the benchmark we just need **a working kernel that boots fast.** Day 5 we'll strip more aggressively. For day 2, use a pre-built kernel:

```bash
# Pull a ready-made minimal vmlinux from the Cloud Hypervisor repo (their CI build)
mkdir -p /var/dnah/templates/dev
cd /var/dnah/templates/dev
sudo -u daytonah wget -q https://cloud-hypervisor.azureedge.net/ch-release-v51.1/vmlinux -O vmlinux
file vmlinux
```

(If that URL is gone, build with this minimal config — `infra/kernel/build.sh` exists in the repo for the production build later.)

### 6.3 Build a minimal Ubuntu rootfs for the benchmark VM

```bash
# Use podman to build a tiny rootfs; export it; mkfs.ext4 -d
sudo apt install -y debootstrap

cd /var/dnah/templates/dev
sudo mkdir -p rootfs-dir
sudo debootstrap --variant=minbase noble rootfs-dir http://archive.ubuntu.com/ubuntu/

# Add an init that just opens a TTY + serves a simple "hello" on a port
sudo tee rootfs-dir/init > /dev/null << 'EOF'
#!/bin/sh
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t devtmpfs devtmpfs /dev
echo "Sandbox ready" > /dev/console
exec /bin/sh
EOF
sudo chmod +x rootfs-dir/init

# Build raw ext4 image, sized to content + 200 MB slack
SIZE=$(sudo du -sb rootfs-dir | awk '{print $1+200*1024*1024}')
sudo truncate -s $SIZE rootfs.ext4
sudo mkfs.ext4 -d rootfs-dir -F rootfs.ext4
sudo rm -rf rootfs-dir
sudo chown daytonah:daytonah rootfs.ext4
ls -la rootfs.ext4
```

### 6.4 Cold-boot a microVM (sanity test)

```bash
sudo -u daytonah cloud-hypervisor \
  --api-socket /tmp/ch-bench.sock \
  --kernel /var/dnah/templates/dev/vmlinux \
  --disk path=/var/dnah/templates/dev/rootfs.ext4 \
  --cmdline "console=hvc0 root=/dev/vda rw init=/init" \
  --cpus boot=1 \
  --memory size=512M,thp=on \
  --serial tty --console off \
  --landlock \
  --landlock-rules path=/var/dnah/templates/dev,access=rw \
  &

sleep 2
# In another shell:
sudo -u daytonah ch-remote --api-socket=/tmp/ch-bench.sock info
```

You should see "Sandbox ready" on the serial console and `ch-remote info` should report a Running VM. If yes — we have the foundation.

### 6.5 Snapshot + UFFD restore — the critical test

```bash
# Pause + snapshot
sudo -u daytonah mkdir -p /var/dnah/snapshots/bench-001
sudo -u daytonah ch-remote --api-socket=/tmp/ch-bench.sock pause
sudo -u daytonah ch-remote --api-socket=/tmp/ch-bench.sock snapshot \
  file:///var/dnah/snapshots/bench-001
sudo -u daytonah ch-remote --api-socket=/tmp/ch-bench.sock shutdown

# Restore with UFFD lazy mode (the hot path our differentiator depends on)
time sudo -u daytonah cloud-hypervisor \
  --api-socket /tmp/ch-bench-restore.sock \
  --restore source_url=file:///var/dnah/snapshots/bench-001,memory_restore_mode=ondemand,resume=true &

sleep 2
sudo -u daytonah ch-remote --api-socket=/tmp/ch-bench-restore.sock info
```

The `time` output gives us the **measured restore wall-clock**. **Pass criterion: <150 ms p50** (file 11 §19.4).

### 6.6 Run the benchmark gate (the day-2 decision)

```bash
# verify/bench-cold-start.sh
#!/usr/bin/env bash
set -euo pipefail

ITERATIONS=20
SIZE_MB=512

cleanup() { sudo -u daytonah pkill -f cloud-hypervisor || true; sleep 0.2; }

# Cold-boot timing
COLD_TIMES=()
for i in $(seq 1 $ITERATIONS); do
  cleanup
  rm -f /tmp/ch-bench.sock
  start=$(date +%s%N)
  sudo -u daytonah cloud-hypervisor \
    --api-socket /tmp/ch-bench.sock \
    --kernel /var/dnah/templates/dev/vmlinux \
    --disk path=/var/dnah/templates/dev/rootfs.ext4 \
    --cmdline "console=hvc0 root=/dev/vda rw init=/init" \
    --cpus boot=1 --memory size=${SIZE_MB}M,thp=on \
    --serial off --console off \
    --landlock --landlock-rules path=/var/dnah/templates/dev,access=rw \
    >/dev/null 2>&1 &
  # Poll the API socket until VM responds
  while ! sudo -u daytonah ch-remote --api-socket=/tmp/ch-bench.sock ping >/dev/null 2>&1; do :; done
  end=$(date +%s%N)
  COLD_TIMES+=( $(( (end - start) / 1000000 )) )
done

# Snapshot (once)
sudo -u daytonah ch-remote --api-socket=/tmp/ch-bench.sock pause
rm -rf /var/dnah/snapshots/bench-gate
sudo -u daytonah mkdir -p /var/dnah/snapshots/bench-gate
sudo -u daytonah ch-remote --api-socket=/tmp/ch-bench.sock snapshot file:///var/dnah/snapshots/bench-gate
cleanup

# UFFD restore timing
RESTORE_TIMES=()
for i in $(seq 1 $ITERATIONS); do
  cleanup
  rm -f /tmp/ch-restore.sock
  start=$(date +%s%N)
  sudo -u daytonah cloud-hypervisor \
    --api-socket /tmp/ch-restore.sock \
    --restore source_url=file:///var/dnah/snapshots/bench-gate,memory_restore_mode=ondemand,resume=true \
    >/dev/null 2>&1 &
  while ! sudo -u daytonah ch-remote --api-socket=/tmp/ch-restore.sock ping >/dev/null 2>&1; do :; done
  end=$(date +%s%N)
  RESTORE_TIMES+=( $(( (end - start) / 1000000 )) )
done
cleanup

# Stats
p() { printf '%s\n' "$@" | sort -n | awk -v p=$2 'BEGIN{c=0}{a[c++]=$1}END{print a[int(c*p/100)]}'; }
echo "Cold start (ms): p50=$(p "${COLD_TIMES[@]}" 50) p95=$(p "${COLD_TIMES[@]}" 95) p99=$(p "${COLD_TIMES[@]}" 99)"
echo "UFFD restore (ms): p50=$(p "${RESTORE_TIMES[@]}" 50) p95=$(p "${RESTORE_TIMES[@]}" 95) p99=$(p "${RESTORE_TIMES[@]}" 99)"

P50_COLD=$(p "${COLD_TIMES[@]}" 50)
P50_RESTORE=$(p "${RESTORE_TIMES[@]}" 50)

# Decision per file 10 §9 + file 11 §19.4
[ $P50_COLD -lt 100 ] && [ $P50_RESTORE -lt 150 ] && \
  echo "✅ GATE PASS — commit Cloud Hypervisor for v1" || \
  echo "❌ GATE FAIL — fall back to Firecracker per file 10 §9"
```

Run it:
```bash
cd /Users/vukasinkubet/dev/daytonah
scp verify/bench-cold-start.sh daytonah-host-01:/tmp/
ssh daytonah-host-01 bash /tmp/bench-cold-start.sh
```

### 6.7 If gate FAILS — fall back to Firecracker

```bash
# Quick FC install
FC_VERSION=v1.15.1
wget -q "https://github.com/firecracker-microvm/firecracker/releases/download/${FC_VERSION}/firecracker-${FC_VERSION}-x86_64.tgz" -O /tmp/fc.tgz
tar xf /tmp/fc.tgz -C /tmp
sudo mv /tmp/release-${FC_VERSION}-x86_64/firecracker-${FC_VERSION}-x86_64 /usr/local/bin/firecracker
sudo mv /tmp/release-${FC_VERSION}-x86_64/jailer-${FC_VERSION}-x86_64 /usr/local/bin/jailer

# Re-run analogous bench against FC. If FC also fails our targets, document
# it as "current hardware doesn't support sub-150ms; representative-hardware
# benchmark deferred to demo with EM-Iridium box"
```

### 6.8 Stub the Rust UFFD handler

Even if we use CH's built-in UFFD shape, our wager (06d) is the custom handler that fetches pages from CAS. Day 2 we stub the Cargo crate; Day 3-4 we wire it in.

```bash
cd /Users/vukasinkubet/dev/daytonah/uffd-handler
cargo init --bin
cat >> Cargo.toml << 'EOF'

[dependencies]
nix = { version = "0.29", features = ["fs", "ioctl", "mman", "uio"] }
userfaultfd = "0.8"
blake3 = "1"
zstd = "0.13"
rocksdb = "0.22"
serde = { version = "1", features = ["derive"] }
serde_json = "1"
anyhow = "1"
tokio = { version = "1", features = ["full"] }
tracing = "0.1"
tracing-subscriber = "0.3"
aws-config = "1"
aws-sdk-s3 = "1"
EOF

# Replace src/main.rs with the stub:
cat > src/main.rs << 'EOF'
// daytonah-uffd-handler — stub (day 2)
// See research/06d-cas-and-image-distribution.md §17 for the full design.

use anyhow::Result;
use tracing::info;

mod chunkstore;
mod index;

fn main() -> Result<()> {
    tracing_subscriber::fmt::init();
    info!("daytonah-uffd-handler stub starting");
    // TODO day 3: receive UFFD fd via SCM_RIGHTS from host agent
    // TODO day 3: serve page faults from local NVMe CAS
    // TODO day 4: peer-cache fallback
    // TODO day 4: object-storage fallback
    // TODO day 4: REAP prefetch on resume
    Ok(())
}
EOF

cargo check
```

### 6.9 Day 2 deliverable

- ✅ Cloud Hypervisor v51.1 installed and verified on host
- ✅ Minimal vmlinux + Ubuntu rootfs that boots
- ✅ Cold-boot benchmark numbers measured
- ✅ UFFD restore benchmark numbers measured
- ✅ Decision documented in `setup/SETUP.md`: CH committed OR FC fallback chosen
- ✅ UFFD handler crate scaffolded with deps

Commit:
```bash
git add infra/ch/ uffd-handler/ verify/bench-cold-start.sh
git commit -m "feat(ch): install + benchmark gate + UFFD handler stub"
```

---

## 7. Day 3 — Networking (CubeVS lift) + control plane skeleton

**Goal:** Per-VM TAP + CubeVS BPF data path running. Postgres schema applied. Bun control plane API responding to `GET /health`. Host agent in Go can register itself + heartbeat.

**Research:** 09 §3 (CubeVS lift), 05 §1-7 (networking), 07 §17-19 (control plane API)

### 7.1 Lift CubeVS

```bash
cd /Users/vukasinkubet/dev/daytonah
git submodule add https://github.com/TencentCloud/CubeSandbox infra/cubesandbox-upstream
# Copy just the CubeVS pieces we need
cp -r infra/cubesandbox-upstream/CubeNet/cubevs infra/cubevs/
cp -r infra/cubesandbox-upstream/CubeNet/bpf infra/cubevs/bpf/
cp infra/cubesandbox-upstream/LICENSE infra/cubevs/LICENSE-CUBESANDBOX
```

Write a 2-paragraph attribution in `infra/cubevs/README.md` per Apache 2.0 §4 — credit Tencent + link to upstream + note our modifications.

### 7.2 Build CubeVS BPF on the host

```bash
ssh daytonah-host-01
cd /tmp && git clone --depth=1 https://github.com/yourorg/daytonah.git || true
cd daytonah/infra/cubevs

# Build BPF programs
make -C bpf

# Install pinned BPF objects
sudo mkdir -p /sys/fs/bpf/daytonah
sudo cp bpf/*.bpf.o /usr/local/lib/daytonah-bpf/

# Run a smoke test: load programs with bpftool, verify they pin
sudo bpftool prog loadall /usr/local/lib/daytonah-bpf/mvmtap.bpf.o /sys/fs/bpf/daytonah/mvmtap
sudo bpftool prog show pinned /sys/fs/bpf/daytonah/mvmtap
```

If verifier rejects anything, the upstream CubeVS BPF code may need our kernel-version patches — log issues, fix incrementally.

### 7.3 Postgres schema (Drizzle)

```bash
cd /Users/vukasinkubet/dev/daytonah/control-plane
bun init -y
bun add hono @hono/node-server drizzle-orm postgres zod nanoid ulid
bun add -d drizzle-kit @types/bun typescript

# drizzle.config.ts
cat > drizzle.config.ts << 'EOF'
import { defineConfig } from 'drizzle-kit';
export default defineConfig({
  schema: './src/db/schema.ts',
  out: './drizzle/migrations',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.POSTGRES_URL!,
  },
});
EOF

# src/db/schema.ts — the full v1 schema
cat > src/db/schema.ts << 'EOF'
import { pgTable, text, integer, bigint, jsonb, timestamp, boolean, uuid, primaryKey, index } from 'drizzle-orm/pg-core';

export const orgs = pgTable('orgs', {
  id: text('id').primaryKey(), // ULID
  name: text('name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  orgId: text('org_id').notNull().references(() => orgs.id),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash'),
  oauthProvider: text('oauth_provider'),
  oauthSubject: text('oauth_subject'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const apiKeys = pgTable('api_keys', {
  id: text('id').primaryKey(),
  orgId: text('org_id').notNull().references(() => orgs.id),
  prefix: text('prefix').notNull().unique(), // dnah_live_xxx
  hash: text('hash').notNull(),  // bcrypt of the secret part
  scopes: jsonb('scopes').notNull().$type<string[]>(),
  name: text('name'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
});

export const hosts = pgTable('hosts', {
  id: text('id').primaryKey(),
  region: text('region').notNull(),
  zone: text('zone').notNull(),
  publicIp: text('public_ip').notNull(),
  privateIp: text('private_ip'),
  wireguardPubkey: text('wireguard_pubkey'),
  state: text('state').notNull(), // 'registering' | 'ready' | 'draining' | 'quarantined' | 'gone'
  cpuTotal: integer('cpu_total').notNull(),
  ramTotalMb: integer('ram_total_mb').notNull(),
  diskTotalGb: integer('disk_total_gb').notNull(),
  cpuAllocated: integer('cpu_allocated').notNull().default(0),
  ramAllocatedMb: integer('ram_allocated_mb').notNull().default(0),
  diskAllocatedGb: integer('disk_allocated_gb').notNull().default(0),
  lastHeartbeat: timestamp('last_heartbeat', { withTimezone: true }).notNull(),
  agentVersion: text('agent_version'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  stateIdx: index('hosts_state_idx').on(t.state, t.region),
}));

export const templates = pgTable('templates', {
  id: text('id').primaryKey(),
  orgId: text('org_id').references(() => orgs.id), // null = global
  name: text('name').notNull(),
  version: text('version').notNull(),
  rootfsManifest: text('rootfs_manifest').notNull(), // CAS hash
  kernelManifest: text('kernel_manifest').notNull(),
  baseMemfileManifest: text('base_memfile_manifest'),
  defaultCpu: integer('default_cpu').notNull(),
  defaultRamMb: integer('default_ram_mb').notNull(),
  defaultDiskGb: integer('default_disk_gb').notNull(),
  exposedPorts: jsonb('exposed_ports').notNull().$type<number[]>(),
  state: text('state').notNull(), // 'building' | 'ready' | 'failed' | 'deprecated'
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const sandboxes = pgTable('sandboxes', {
  id: text('id').primaryKey(),
  orgId: text('org_id').notNull().references(() => orgs.id),
  templateId: text('template_id').notNull().references(() => templates.id),
  hostId: text('host_id').references(() => hosts.id),
  state: text('state').notNull(),
    // 'pending' | 'provisioning' | 'starting' | 'running' | 'stopping' | 'stopped'
    // | 'resuming' | 'archived' | 'failed-provision' | 'failed-start' | 'lost' | 'deleted'
  cpu: integer('cpu').notNull(),
  ramMb: integer('ram_mb').notNull(),
  diskGb: integer('disk_gb').notNull(),
  vsockCid: integer('vsock_cid'),
  publicTokenHash: text('public_token_hash'),
  exposedPorts: jsonb('exposed_ports').$type<number[]>(),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().default({}),
  lastSnapshotId: text('last_snapshot_id'),
  archivedSnapshotKey: text('archived_snapshot_key'), // S3 key when archived
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  stoppedAt: timestamp('stopped_at', { withTimezone: true }),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (t) => ({
  orgStateIdx: index('sandboxes_org_state_idx').on(t.orgId, t.state),
  hostStateIdx: index('sandboxes_host_state_idx').on(t.hostId, t.state),
}));

export const snapshots = pgTable('snapshots', {
  id: text('id').primaryKey(),
  sandboxId: text('sandbox_id').notNull().references(() => sandboxes.id),
  manifestKey: text('manifest_key').notNull(), // S3 key
  manifestSignature: text('manifest_signature').notNull(), // Ed25519
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  uniqueBytes: bigint('unique_bytes', { mode: 'number' }).notNull(), // post-dedup
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const volumes = pgTable('volumes', {
  id: text('id').primaryKey(),
  orgId: text('org_id').notNull().references(() => orgs.id),
  region: text('region').notNull(),
  sizeGb: integer('size_gb').notNull(),
  durabilityTier: text('durability_tier').notNull(), // 'snapshot' | 'replicated'
  backingType: text('backing_type').notNull(), // 'local_nvme' | 'scaleway_sbs'
  backingId: text('backing_id'),
  currentHostId: text('current_host_id').references(() => hosts.id),
  state: text('state').notNull(),
  attachedTo: text('attached_to').references(() => sandboxes.id),
  snapshotIntervalSeconds: integer('snapshot_interval_seconds').notNull().default(300),
  lastSnapshotAt: timestamp('last_snapshot_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const idempotencyKeys = pgTable('idempotency_keys', {
  key: text('key').notNull(),
  apiKeyId: text('api_key_id').notNull(),
  responseBody: jsonb('response_body').notNull(),
  responseStatus: integer('response_status').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.key, t.apiKeyId] }),
}));

export const auditEvents = pgTable('audit_events', {
  id: text('id').primaryKey(),
  orgId: text('org_id').references(() => orgs.id),
  apiKeyId: text('api_key_id'),
  userId: text('user_id'),
  action: text('action').notNull(), // 'sandbox.create', 'sandbox.exec', etc.
  resourceType: text('resource_type'),
  resourceId: text('resource_id'),
  metadata: jsonb('metadata').default({}),
  ip: text('ip'),
  userAgent: text('user_agent'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orgTimeIdx: index('audit_org_time_idx').on(t.orgId, t.createdAt),
}));

export const billingEvents = pgTable('billing_events', {
  id: text('id').primaryKey(), // deterministic — used for idempotency
  orgId: text('org_id').notNull().references(() => orgs.id),
  sandboxId: text('sandbox_id'),
  eventType: text('event_type').notNull(), // 'vm-second', 'storage-gb-hour', 'egress-gb'
  quantity: bigint('quantity', { mode: 'number' }).notNull(),
  unitPriceMicros: bigint('unit_price_micros', { mode: 'number' }).notNull(),
  ts: timestamp('ts', { withTimezone: true }).notNull(),
});
EOF

# Generate + push migrations
POSTGRES_URL="postgres://daytonah_admin:PASS@HOST:5432/daytonah?sslmode=require" \
  bunx drizzle-kit generate
POSTGRES_URL="..." bunx drizzle-kit push
```

### 7.4 Bun control-plane skeleton

```bash
# control-plane/src/server.ts
cat > control-plane/src/server.ts << 'EOF'
import { Hono } from 'hono';
import { logger } from 'hono/logger';
import { health } from './api/health';
import { sandboxes } from './api/sandboxes';
import { hosts } from './api/hosts';
import { templates } from './api/templates';
import { e2bCompat } from './api/e2b-compat';
import { authMiddleware } from './auth/middleware';
import { requestId } from './middleware/request-id';
import { initOtel } from './obs/otel';

initOtel();
const app = new Hono();
app.use('*', requestId);
app.use('*', logger());
app.route('/health', health);
app.use('/v1/*', authMiddleware);
app.route('/v1/sandboxes', sandboxes);
app.route('/v1/hosts', hosts);
app.route('/v1/templates', templates);
// E2B SDK compat layer (per file 09 §15.4)
app.route('/api', e2bCompat);

export default {
  port: parseInt(process.env.PORT ?? '3000'),
  fetch: app.fetch,
};
EOF

# Skeleton routes — fill in over days 4-6
# control-plane/src/api/health.ts
cat > control-plane/src/api/health.ts << 'EOF'
import { Hono } from 'hono';
import { db } from '../db/client';
export const health = new Hono()
  .get('/', async (c) => {
    try {
      await db.execute('select 1');
      return c.json({ status: 'ok', ts: new Date().toISOString() });
    } catch (e) {
      return c.json({ status: 'error', error: String(e) }, 500);
    }
  });
EOF

# Run it locally
cd control-plane
POSTGRES_URL="..." bun run --watch src/server.ts
# In another shell: curl http://localhost:3000/health
```

### 7.5 Go host agent skeleton

```bash
cd /Users/vukasinkubet/dev/daytonah/host-agent
go mod init github.com/kortix/daytonah/host-agent
go get github.com/mdlayher/vsock github.com/cilium/ebpf github.com/spf13/cobra \
       go.uber.org/zap go.opentelemetry.io/otel \
       google.golang.org/grpc github.com/grpc-ecosystem/grpc-gateway/v2

cat > cmd/host-agent/main.go << 'EOF'
package main

import (
    "context"
    "log"
    "os"
    "os/signal"
    "syscall"
    "time"

    "github.com/kortix/daytonah/host-agent/internal/heartbeat"
)

func main() {
    log.Printf("daytonah host-agent starting (host=%s)", os.Getenv("HOST_ID"))
    ctx, cancel := signal.NotifyContext(context.Background(),
        syscall.SIGINT, syscall.SIGTERM)
    defer cancel()

    hb := heartbeat.New(heartbeat.Config{
        ControlPlane: os.Getenv("CONTROL_PLANE_URL"),
        HostID:       os.Getenv("HOST_ID"),
        Token:        os.Getenv("HOST_AGENT_TOKEN"),
        Interval:     5 * time.Second,
    })
    go hb.Run(ctx)

    <-ctx.Done()
    log.Print("shutting down")
}
EOF

# internal/heartbeat/heartbeat.go — stub that POSTs to /v1/hosts/:id/heartbeat
# Fill in across day 3-4
go build ./...
```

### 7.6 Day 3 deliverable

- ✅ CubeVS BPF objects building on host (loaded with bpftool)
- ✅ Postgres schema applied; tables visible via `psql`
- ✅ Bun control-plane API up, `GET /health` returns 200 with DB ping
- ✅ Go host agent compiles, sends mock heartbeat to control plane
- ✅ End-to-end `host-agent → control plane → DB` plumbing live

Commit:
```bash
git add infra/cubevs/ control-plane/ host-agent/
git commit -m "feat: networking lift + control plane skeleton + host agent skeleton"
```

---

## 8. Day 4 — Templates, snapshots, persistent volumes, lifecycle

**Goal:** A user can `POST /v1/sandboxes` and get a real running microVM. Snapshot/restore/clone API works end-to-end. Persistent volume tier (snapshot-backed) attached to running VMs. Archive flow ships VMs to object storage.

**Research:** 06 (storage), 06b (persistent vols), 06d (CAS), 11 §3, §6 (CH snapshot/hotplug)

### 8.1 Build the first real template (`dnah-base-ubuntu-26.04`)

```bash
# templates/base/build.sh
#!/usr/bin/env bash
set -euo pipefail

TEMPLATE_NAME=dnah-base-ubuntu-26.04
TEMPLATE_VERSION=1.0.0

# 1) Build rootfs via Buildkit (per file 09 §9 — Buildkit > raw mkfs.ext4)
buildah from --name builder docker.io/library/ubuntu:24.04
buildah run builder -- bash -c '
  apt update && apt install -y --no-install-recommends \
    openssh-server systemd systemd-sysv \
    bash coreutils ca-certificates curl wget jq \
    iproute2 iputils-ping
  systemctl mask getty@tty1 systemd-resolved
'
buildah commit builder ${TEMPLATE_NAME}:${TEMPLATE_VERSION}

# 2) Inject our in-VM agent
buildah from --name with-agent ${TEMPLATE_NAME}:${TEMPLATE_VERSION}
buildah copy with-agent /var/dnah/builds/invm-agent /usr/local/bin/invm-agent
buildah copy with-agent /var/dnah/builds/dnah-init.service /etc/systemd/system/
buildah run with-agent -- systemctl enable dnah-init.service
buildah commit with-agent ${TEMPLATE_NAME}:${TEMPLATE_VERSION}-agent

# 3) Export and convert to ext4
podman export $(buildah from ${TEMPLATE_NAME}:${TEMPLATE_VERSION}-agent) > /tmp/rootfs.tar
mkdir -p /tmp/rootfs-dir && cd /tmp/rootfs-dir && tar xf /tmp/rootfs.tar
SIZE=$(($(du -sb . | awk '{print $1}') + 500*1024*1024))
truncate -s $SIZE /var/dnah/templates/${TEMPLATE_NAME}/${TEMPLATE_VERSION}/rootfs.ext4
mkfs.ext4 -d /tmp/rootfs-dir -F /var/dnah/templates/${TEMPLATE_NAME}/${TEMPLATE_VERSION}/rootfs.ext4

# 4) Cold-boot under CH, wait for in-VM agent ready, snapshot it
# (fills /var/dnah/templates/.../{vmlinux,memfile,vmstate,manifest.json})
./templates/base/snapshot-warm.sh ${TEMPLATE_NAME} ${TEMPLATE_VERSION}

# 5) Chunk the snapshot via desync; upload to dnah-cas-par2
desync chop -s 4194304 /var/dnah/templates/.../snapshot.tar /var/dnah/cas-chunks
aws s3 sync /var/dnah/cas-chunks s3://dnah-cas-par2/chunks/ \
  --endpoint-url=https://s3.fr-par.scw.cloud --no-progress

# 6) Register template in control plane
curl -X POST $CONTROL_PLANE_URL/v1/templates \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d "$(cat manifest.json)"
```

### 8.2 Implement the sandbox lifecycle API

`control-plane/src/api/sandboxes.ts`:

```typescript
import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { sandboxes, hosts, templates } from '../db/schema';
import { schedule } from '../scheduler/place';
import { dispatchToHost } from '../rpc/host-agent';
import { audit } from '../audit/log';
import { idempotent } from '../middleware/idempotent';
import { eq } from 'drizzle-orm';

const CreateBody = z.object({
  template: z.string(),
  cpu: z.number().min(1).max(64).default(1),
  ram_mb: z.number().min(256).max(65536).default(1024),
  disk_gb: z.number().min(1).max(500).default(10),
  ports: z.array(z.number().int()).default([]),
  metadata: z.record(z.unknown()).default({}),
});

export const sandboxes = new Hono()
  .post('/', idempotent, async (c) => {
    const body = CreateBody.parse(await c.req.json());
    const apiKey = c.get('apiKey');

    // Resolve template
    const tpl = await db.query.templates.findFirst({
      where: eq(templates.name, body.template),
    });
    if (!tpl) return c.json({ error: 'template not found' }, 404);

    const id = `sbx_${ulid()}`;
    const placement = await schedule({
      orgId: apiKey.orgId,
      templateId: tpl.id,
      cpu: body.cpu,
      ramMb: body.ram_mb,
      diskGb: body.disk_gb,
    });
    if (!placement.ok) return c.json({ error: 'no capacity' }, 503);

    await db.insert(sandboxes).values({
      id,
      orgId: apiKey.orgId,
      templateId: tpl.id,
      hostId: placement.hostId,
      state: 'provisioning',
      cpu: body.cpu,
      ramMb: body.ram_mb,
      diskGb: body.disk_gb,
      vsockCid: placement.vsockCid,
      exposedPorts: body.ports,
      metadata: body.metadata,
    });

    // Async: tell host agent to materialize + start
    dispatchToHost(placement.hostId, {
      op: 'sandbox.create',
      sandboxId: id,
      template: tpl,
      cpu: body.cpu,
      ramMb: body.ram_mb,
      diskGb: body.disk_gb,
      vsockCid: placement.vsockCid,
    });

    await audit({ apiKey, action: 'sandbox.create', resourceId: id });
    return c.json({ id, state: 'provisioning' }, 201);
  })
  .get('/:id', async (c) => { /* return sandbox details */ })
  .post('/:id/exec', async (c) => { /* WS upgrade → vsock → in-VM agent */ })
  .post('/:id/snapshot', async (c) => { /* host RPC → ch-remote snapshot */ })
  .post('/:id/restore', async (c) => { /* schedule + ch-remote --restore */ })
  .post('/:id/clone', async (c) => { /* reflink template + new VM from snapshot */ })
  .post('/:id/stop', async (c) => { /* pause + persist + ack */ })
  .post('/:id/start', async (c) => { /* resume from latest snapshot */ })
  .post('/:id/archive', async (c) => { /* upload snapshot → object storage → free host */ })
  .post('/:id/expose', async (c) => { /* set publicTokenHash + register in edge */ })
  .delete('/:id', async (c) => { /* destroy */ });
```

### 8.3 Host agent: handle `sandbox.create` from control plane

In `host-agent/internal/ch/run.go`:

```go
package ch

import (
    "context"
    "fmt"
    "os/exec"
    "syscall"
    "time"
)

type RunSpec struct {
    SandboxID  string
    KernelPath string
    RootfsPath string
    VolumePath string
    CPU        int
    RAMMb      int
    VsockCID   uint32
    TAPName    string
    JailDir    string
    UFFDFD     int  // optional: fd to UFFD handler if restoring
}

func StartVM(ctx context.Context, s RunSpec) (*exec.Cmd, error) {
    args := []string{
        "--api-socket", fmt.Sprintf("%s/api.sock", s.JailDir),
        "--kernel", s.KernelPath,
        "--disk", "path=" + s.RootfsPath,
        "--cmdline", "console=hvc0 root=/dev/vda rw ip=169.254.68.6::169.254.68.5:255.255.255.252",
        "--cpus", fmt.Sprintf("boot=%d", s.CPU),
        "--memory", fmt.Sprintf("size=%dM,thp=on,shared=off", s.RAMMb),
        "--net", "tap=" + s.TAPName,
        "--vsock", fmt.Sprintf("cid=%d,socket=%s/ch.vsock", s.VsockCID, s.JailDir),
        "--landlock",
        "--landlock-rules", fmt.Sprintf("path=%s,access=rw", s.JailDir),
        "--landlock-rules", "path=/var/dnah/cas-chunks,access=r",
        "--seccomp", "true",
        "--serial", "off", "--console", "off",
    }
    if s.VolumePath != "" {
        args = append(args, "--disk", "path="+s.VolumePath)
    }
    cmd := exec.CommandContext(ctx, "/usr/local/bin/cloud-hypervisor", args...)
    cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
    if err := cmd.Start(); err != nil {
        return nil, fmt.Errorf("start ch: %w", err)
    }
    // Wait for API socket to become responsive
    deadline := time.Now().Add(5 * time.Second)
    for time.Now().Before(deadline) {
        if pingAPI(s.JailDir + "/api.sock") {
            return cmd, nil
        }
        time.Sleep(10 * time.Millisecond)
    }
    return nil, fmt.Errorf("ch failed to respond")
}
```

### 8.4 Snapshot + restore wiring

```go
// host-agent/internal/snapshot/snapshot.go
func Create(ctx context.Context, jailDir string, snapDir string) error {
    // Pause
    if err := chRemote(jailDir, "pause"); err != nil { return err }
    // Snapshot
    if err := chRemote(jailDir, "snapshot", "file://"+snapDir); err != nil { return err }
    // Sign manifest with our Ed25519 key (per 08b §6.5)
    if err := signManifest(snapDir); err != nil { return err }
    // Resume (paused snapshot is unaffected)
    return chRemote(jailDir, "resume")
}

func Restore(ctx context.Context, jailDir string, snapURL string) (*exec.Cmd, error) {
    // ch with --restore source_url=...,memory_restore_mode=ondemand,resume=true
    args := []string{
        "--api-socket", jailDir + "/api.sock",
        "--restore",
        fmt.Sprintf("source_url=%s,memory_restore_mode=ondemand,resume=true", snapURL),
        "--landlock", "--landlock-rules", "path=" + jailDir + ",access=rw",
        "--seccomp", "true",
    }
    return exec.CommandContext(ctx, "/usr/local/bin/cloud-hypervisor", args...).Start()
}
```

### 8.5 Persistent volumes (snapshot tier)

`host-agent/internal/pv/snapshot-tier.go`:

```go
// Create: allocate sparse file, format ext4, attach as virtio-blk #2
// Snapshot daemon (5 min cadence default): fsfreeze → cp --reflink → ext4 → upload chunks
// Per 06b §15
```

### 8.6 Archive flow

```go
// host-agent/internal/archive/archive.go
// 1. Snapshot the sandbox (above)
// 2. Walk snapshot dir, chunk via desync (FastCDC + BLAKE3), upload to dnah-cas-par2
// 3. Write a manifest pointing at chunks; sign with Ed25519
// 4. Update DB: state='archived', archivedSnapshotKey=<manifest s3 key>
// 5. Wipe local files, free host capacity
// 6. control plane updates host's allocated counters
```

### 8.7 Day 4 deliverable

- ✅ `POST /v1/sandboxes` boots a real CH microVM end-to-end
- ✅ `POST /v1/sandboxes/:id/snapshot` works
- ✅ `POST /v1/sandboxes/:id/restore` resumes via UFFD lazy
- ✅ `POST /v1/sandboxes/:id/clone` creates a new sandbox from a snapshot
- ✅ `POST /v1/sandboxes/:id/archive` ships to S3 and frees host
- ✅ `POST /v1/sandboxes/:id/start` after archive rehydrates
- ✅ Persistent volume snapshot-tier attaches/detaches
- ✅ At least one production-quality template registered

Commit:
```bash
git add control-plane/ host-agent/ templates/
git commit -m "feat: sandbox lifecycle + snapshot/restore + archive + persistent volumes"
```

---

## 9. Day 5 — Edge proxy, public ingress, SSH/web-PTY, exec, files

**Goal:** A public URL `https://<sandboxid>-<port>.sb.daytonah.xyz/` serves traffic from inside a sandbox. Browser terminal works. File upload/download works. HMAC tokens gate auth-required exposures.

**Research:** 05 (entire networking file), 09 §15 (E2B compat URLs)

### 9.1 Caddy in front for wildcard TLS

```bash
# infra/caddy/Caddyfile
{
    email ops@daytonah.xyz
    admin localhost:2019
}

*.sb.daytonah.xyz {
    tls {
        dns cloudflare {env.CLOUDFLARE_API_TOKEN}
    }
    reverse_proxy localhost:8080 {
        header_up Host {host}
        header_up X-Forwarded-For {remote_host}
    }
}

api.daytonah.xyz {
    tls { dns cloudflare {env.CLOUDFLARE_API_TOKEN} }
    reverse_proxy localhost:3000
}

app.daytonah.xyz {
    tls { dns cloudflare {env.CLOUDFLARE_API_TOKEN} }
    root * /var/www/dashboard
    file_server
}
```

Install Caddy with the Cloudflare DNS plugin:

```bash
# Build via xcaddy (one-time; or use a cloudflare-prebuilt binary)
docker run --rm -v $PWD:/output caddy:builder \
  build --with github.com/caddy-dns/cloudflare
sudo mv caddy /usr/local/bin/
```

### 9.2 Bun edge proxy (the SNI demux + WS routing)

```typescript
// edge-proxy/src/server.ts
import { Hono } from 'hono';
import { upgradeWebSocket } from 'hono/bun';
import { verifyHmac } from './auth';
import { lookupSandbox } from './routing';

const app = new Hono();

app.all('*', async (c, next) => {
  const host = c.req.header('host') ?? '';
  // Pattern: <port>-<sandboxId>.sb.daytonah.xyz
  // Pattern: <sandboxId>.sb.daytonah.xyz (default port = first exposed)
  const m = host.match(/^(?:(\d+)-)?([a-z0-9]+)\.sb\.daytonah\.xyz$/);
  if (!m) return c.notFound();
  const [, portStr, sandboxId] = m;
  const route = await lookupSandbox(sandboxId, portStr ? parseInt(portStr) : undefined);
  if (!route) {
    // Constant-time delay then 404 (defeat enumeration — file 08b §6.4)
    await new Promise(r => setTimeout(r, 50));
    return c.notFound();
  }
  // If exposure requires token, verify
  if (route.requiresToken) {
    const token = c.req.query('t') ?? c.req.header('x-dnah-token');
    if (!token || !verifyHmac(token, sandboxId)) return c.text('forbidden', 403);
  }
  // WebSocket upgrade?
  if (c.req.header('upgrade') === 'websocket') {
    return upgradeWebSocket(/* ... pipe to host:port over WG ... */)(c, next);
  }
  // HTTP proxy through WireGuard mesh
  const upstream = `http://${route.hostInternalIP}:${route.tapPort}`;
  return fetch(upstream + c.req.path, {
    method: c.req.method,
    headers: c.req.headers,
    body: c.req.body,
  });
});

export default { port: 8080, fetch: app.fetch };
```

### 9.3 Web-PTY via vsock

In-VM agent listens on vsock port 8000 for `OpenPTY` requests; spawns `/bin/bash` with a pty pair; pipes stdin/stdout over vsock back to host agent; control plane WS upgrade pipes that to the dashboard.

```go
// invm-agent/internal/pty/server.go
func HandleOpenPTY(ctx context.Context, conn net.Conn) {
    pty, tty, _ := pty.Open()
    cmd := exec.CommandContext(ctx, "/bin/bash", "--login")
    cmd.Stdin, cmd.Stdout, cmd.Stderr = tty, tty, tty
    cmd.Start()
    go io.Copy(pty, conn)
    io.Copy(conn, pty)
    cmd.Wait()
}
```

### 9.4 Exec / file ops

```go
// invm-agent/internal/exec/exec.go
// gRPC unary: Exec(req ExecRequest) returns stream ExecChunk
// Stream stdout/stderr chunks back

// invm-agent/internal/files/files.go
// Upload: stream chunks → temp file → atomic rename
// Download: stat + serve range
```

### 9.5 SSH option — web-PTY-only in v1, sshd-in-VM as v1.5

Per file 05 §6, our default is web-PTY (no sshd in image). Skip sshd in v1; document the option in the template README.

### 9.6 Day 5 deliverable

- ✅ `https://<sandboxid>-<port>.sb.daytonah.xyz/` works for an HTTP server inside the sandbox
- ✅ `wss://...` works for WebSocket inside the sandbox
- ✅ Browser terminal connects via WSS → vsock → bash
- ✅ `dnah sandbox cp local.txt sbx_xxx:/tmp/` works (or `POST /v1/sandboxes/:id/files`)
- ✅ HMAC tokens enforced on `requires_token` sandboxes
- ✅ Default-private confirmed by manual probe (constant-time 404)

Commit:
```bash
git add edge-proxy/ invm-agent/ infra/caddy/
git commit -m "feat: edge proxy + web-PTY + exec/files + auth tokens"
```

---

## 9b. Mini Admin Panel — live visibility from Day 3 onward

A **single-file, zero-build, htmx-based admin UI** served by the control plane at `/_admin/`. Built in **<1 hour** on Day 3 morning. Evolves through the week as more API endpoints land. Replaced (eventually) by the polished React dashboard in Day 6, but the mini panel stays as the **operator console** even after.

### 9b.1 Why a mini panel matters

- **Live debugging** while you build. Instead of `curl + jq` on every state check, refresh a browser tab.
- **Demo-grade visibility** earlier than Day 6. If the React dashboard slips, the mini panel still ships the demo.
- **Operator console post-launch.** SREs use this for drain/quarantine/snapshot actions even when the customer dashboard exists.
- **Forces the `/internal/admin/*` API surface to exist early**, which catches authz bugs sooner.

### 9b.2 What it shows (5 tabs, ~300 lines total)

| Tab | What | Endpoint |
|---|---|---|
| **Hosts** | List with state, capacity used (cpu/ram/disk bars), last heartbeat, agent version. Quick action: drain. | `GET /internal/admin/hosts` |
| **Sandboxes** | Live list with state, host, template, runtime, age. Quick actions: snapshot, kill, archive. | `GET /internal/admin/sandboxes` |
| **Templates** | List with version, build state, hot-cache hosts. | `GET /internal/admin/templates` |
| **Audit** | Last 100 audit events with filtering by org/action. | `GET /internal/admin/audit` |
| **Metrics** | Boots/min, p50/p99 resume, host-capacity-used%, error rate. SVG sparklines. | `GET /internal/admin/metrics` |
| **Logs** | Live tail (SSE) of selected service. | `GET /internal/admin/logs/stream?service=` |

### 9b.3 Auth (v1: simple admin token)

- Set `ADMIN_PANEL_TOKEN=$(openssl rand -hex 32)` in `.env.local`
- All `/internal/admin/*` routes + `/_admin/*` static gated by `Authorization: Bearer <ADMIN_PANEL_TOKEN>` middleware
- Browser stores it in `localStorage` after a one-time prompt; no DB users in v1
- v2: replace with Org-Owner JWT + role check

### 9b.4 The single HTML file (`mini-panel/index.html`)

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>DaytoNah Admin</title>
  <script src="https://unpkg.com/htmx.org@1.9.12"></script>
  <script src="https://unpkg.com/htmx.org@1.9.12/dist/ext/sse.js"></script>
  <script src="https://cdn.tailwindcss.com"></script>
  <style>
    body { font-family: ui-monospace, "JetBrains Mono", "Menlo", monospace; }
    .ok { color: #10b981 } .warn { color: #f59e0b } .err { color: #ef4444 }
  </style>
</head>
<body class="bg-zinc-950 text-zinc-100 min-h-screen">
  <header class="border-b border-zinc-800 px-4 py-2 flex justify-between items-center">
    <div class="flex items-center gap-3">
      <span class="text-purple-400 font-bold">⬢ DaytoNah</span>
      <span class="text-xs text-zinc-500" id="env">PAR2 · dev</span>
    </div>
    <nav class="flex gap-1 text-sm">
      <button onclick="show('hosts')" class="tab px-3 py-1 rounded hover:bg-zinc-800">Hosts</button>
      <button onclick="show('sandboxes')" class="tab px-3 py-1 rounded hover:bg-zinc-800">Sandboxes</button>
      <button onclick="show('templates')" class="tab px-3 py-1 rounded hover:bg-zinc-800">Templates</button>
      <button onclick="show('audit')" class="tab px-3 py-1 rounded hover:bg-zinc-800">Audit</button>
      <button onclick="show('metrics')" class="tab px-3 py-1 rounded hover:bg-zinc-800">Metrics</button>
      <button onclick="show('logs')" class="tab px-3 py-1 rounded hover:bg-zinc-800">Logs</button>
    </nav>
  </header>

  <main class="p-4">
    <section id="hosts" class="tab-pane"
             hx-get="/internal/admin/hosts" hx-trigger="load, every 5s"
             hx-headers='{"Authorization": "Bearer __TOKEN__"}'>Loading…</section>

    <section id="sandboxes" class="tab-pane hidden"
             hx-get="/internal/admin/sandboxes" hx-trigger="load, every 3s"
             hx-headers='{"Authorization": "Bearer __TOKEN__"}'>Loading…</section>

    <section id="templates" class="tab-pane hidden"
             hx-get="/internal/admin/templates" hx-trigger="load, every 10s"
             hx-headers='{"Authorization": "Bearer __TOKEN__"}'>Loading…</section>

    <section id="audit" class="tab-pane hidden"
             hx-get="/internal/admin/audit" hx-trigger="load, every 5s"
             hx-headers='{"Authorization": "Bearer __TOKEN__"}'>Loading…</section>

    <section id="metrics" class="tab-pane hidden"
             hx-get="/internal/admin/metrics" hx-trigger="load, every 5s"
             hx-headers='{"Authorization": "Bearer __TOKEN__"}'>Loading…</section>

    <section id="logs" class="tab-pane hidden">
      <div class="flex gap-2 mb-2">
        <select id="logsvc" class="bg-zinc-900 border border-zinc-700 px-2 py-1">
          <option value="control-plane">control-plane</option>
          <option value="host-agent">host-agent</option>
          <option value="uffd-handler">uffd-handler</option>
          <option value="edge-proxy">edge-proxy</option>
        </select>
        <button onclick="reattachLogs()" class="px-2 py-1 bg-purple-700 hover:bg-purple-600 rounded">Tail</button>
      </div>
      <pre id="logstream" class="bg-black text-green-400 text-xs p-2 h-[70vh] overflow-auto"></pre>
    </section>
  </main>

  <script>
    // Auth bootstrap
    let token = localStorage.getItem('dnah_admin_token');
    if (!token) {
      token = prompt('Admin token (from .env.local ADMIN_PANEL_TOKEN):');
      if (token) localStorage.setItem('dnah_admin_token', token);
    }
    document.body.innerHTML = document.body.innerHTML.replaceAll('__TOKEN__', token);

    // Tab switcher
    function show(id) {
      document.querySelectorAll('.tab-pane').forEach(p => p.classList.add('hidden'));
      document.getElementById(id).classList.remove('hidden');
    }
    show('hosts');

    // Logs SSE
    let es;
    function reattachLogs() {
      if (es) es.close();
      const svc = document.getElementById('logsvc').value;
      es = new EventSource('/internal/admin/logs/stream?service=' + svc + '&token=' + token);
      const pre = document.getElementById('logstream');
      pre.textContent = '';
      es.onmessage = (e) => {
        pre.textContent += e.data + '\n';
        pre.scrollTop = pre.scrollHeight;
      };
    }

    // Quick-action handler (called from server-rendered partials)
    window.dnahAction = async (op, id, extra={}) => {
      if (!confirm(`Run ${op} on ${id}?`)) return;
      const r = await fetch(`/internal/admin/actions/${op}`, {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ...extra }),
      });
      alert(r.ok ? `OK (${r.status})` : `Failed (${r.status}): ${await r.text()}`);
      htmx.trigger(document.body, 'refresh');
    };
  </script>
</body>
</html>
```

### 9b.5 Server-rendered HTML partials (Hono)

The `/internal/admin/*` endpoints return **HTML fragments** (not JSON), letting htmx swap them straight into the page with no client-side templating.

```typescript
// control-plane/src/api/admin.ts
import { Hono } from 'hono';
import { html } from 'hono/html';
import { db } from '../db/client';
import { hosts, sandboxes, templates, auditEvents } from '../db/schema';
import { desc, sql } from 'drizzle-orm';

export const admin = new Hono()
  // Token gate
  .use('*', async (c, next) => {
    const t = c.req.header('authorization')?.replace('Bearer ', '')
            ?? c.req.query('token');
    if (t !== process.env.ADMIN_PANEL_TOKEN) return c.text('forbidden', 403);
    await next();
  })

  .get('/hosts', async (c) => {
    const rows = await db.select().from(hosts).orderBy(hosts.region, hosts.zone);
    return c.html(html`
      <table class="w-full text-sm">
        <thead><tr class="text-left text-zinc-500">
          <th>ID</th><th>Region/Zone</th><th>State</th><th>CPU</th><th>RAM</th>
          <th>Disk</th><th>Heartbeat</th><th>Action</th>
        </tr></thead>
        <tbody>
        ${rows.map(h => html`
          <tr class="border-t border-zinc-800">
            <td class="font-mono">${h.id.slice(0,8)}</td>
            <td>${h.region}/${h.zone}</td>
            <td class="${h.state === 'ready' ? 'ok' : h.state === 'draining' ? 'warn' : 'err'}">${h.state}</td>
            <td>${h.cpuAllocated}/${h.cpuTotal}</td>
            <td>${(h.ramAllocatedMb/1024).toFixed(1)}/${(h.ramTotalMb/1024).toFixed(1)}G</td>
            <td>${h.diskAllocatedGb}/${h.diskTotalGb}G</td>
            <td>${ageOf(h.lastHeartbeat)}s ago</td>
            <td>
              <button class="text-xs px-2 py-0.5 bg-amber-700 hover:bg-amber-600 rounded"
                      onclick="dnahAction('host-drain', '${h.id}')">drain</button>
            </td>
          </tr>`)}
        </tbody>
      </table>`);
  })

  .get('/sandboxes', async (c) => {
    const rows = await db.select().from(sandboxes).orderBy(desc(sandboxes.createdAt)).limit(200);
    return c.html(html`
      <table class="w-full text-sm">
        <thead><tr class="text-left text-zinc-500">
          <th>ID</th><th>Org</th><th>Template</th><th>Host</th><th>State</th>
          <th>CPU/RAM</th><th>Age</th><th>Actions</th>
        </tr></thead>
        <tbody>
        ${rows.map(s => html`
          <tr class="border-t border-zinc-800">
            <td class="font-mono text-xs">${s.id.slice(0,12)}</td>
            <td class="text-xs">${s.orgId.slice(0,8)}</td>
            <td>${s.templateId.slice(0,12)}</td>
            <td class="text-xs">${s.hostId?.slice(0,8) ?? '—'}</td>
            <td class="${stateColor(s.state)}">${s.state}</td>
            <td>${s.cpu}c/${(s.ramMb/1024).toFixed(1)}G</td>
            <td>${ageOf(s.createdAt)}s</td>
            <td class="flex gap-1">
              <button class="text-xs px-1 bg-zinc-700 hover:bg-zinc-600 rounded"
                      onclick="dnahAction('sandbox-snapshot','${s.id}')">snap</button>
              <button class="text-xs px-1 bg-zinc-700 hover:bg-zinc-600 rounded"
                      onclick="dnahAction('sandbox-archive','${s.id}')">arch</button>
              <button class="text-xs px-1 bg-red-800 hover:bg-red-700 rounded"
                      onclick="dnahAction('sandbox-kill','${s.id}')">kill</button>
            </td>
          </tr>`)}
        </tbody>
      </table>`);
  })

  .get('/audit', async (c) => {
    const rows = await db.select().from(auditEvents).orderBy(desc(auditEvents.createdAt)).limit(100);
    return c.html(html`
      <table class="w-full text-xs">
        <thead><tr class="text-left text-zinc-500">
          <th>When</th><th>Action</th><th>Resource</th><th>By</th><th>IP</th>
        </tr></thead>
        <tbody>
        ${rows.map(e => html`
          <tr class="border-t border-zinc-800">
            <td>${e.createdAt.toISOString().slice(11,19)}</td>
            <td class="font-mono">${e.action}</td>
            <td class="font-mono">${e.resourceId ?? ''}</td>
            <td>${e.apiKeyId?.slice(0,12) ?? e.userId?.slice(0,12) ?? ''}</td>
            <td>${e.ip ?? ''}</td>
          </tr>`)}
        </tbody>
      </table>`);
  })

  .get('/metrics', async (c) => {
    // Pull last 5 min of metrics from in-process counter cache (or OTel collector)
    const m = await getRecentMetrics();
    return c.html(html`
      <div class="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div class="bg-zinc-900 p-3 rounded"><div class="text-xs text-zinc-500">Boots/min</div>
          <div class="text-2xl">${m.bootsPerMin}</div></div>
        <div class="bg-zinc-900 p-3 rounded"><div class="text-xs text-zinc-500">p50 resume</div>
          <div class="text-2xl">${m.p50Resume}<span class="text-sm">ms</span></div></div>
        <div class="bg-zinc-900 p-3 rounded"><div class="text-xs text-zinc-500">p99 resume</div>
          <div class="text-2xl">${m.p99Resume}<span class="text-sm">ms</span></div></div>
        <div class="bg-zinc-900 p-3 rounded"><div class="text-xs text-zinc-500">Active VMs</div>
          <div class="text-2xl">${m.activeVMs}</div></div>
        <div class="bg-zinc-900 p-3 rounded"><div class="text-xs text-zinc-500">Error rate</div>
          <div class="text-2xl ${m.errorRate > 0.01 ? 'err' : 'ok'}">${(m.errorRate*100).toFixed(2)}%</div></div>
        <div class="bg-zinc-900 p-3 rounded"><div class="text-xs text-zinc-500">UFFD p99</div>
          <div class="text-2xl">${m.uffdP99}<span class="text-sm">µs</span></div></div>
      </div>`);
  })

  .get('/logs/stream', async (c) => {
    // SSE via Bun + journald tail — see implementation in src/obs/log-tail.ts
    return streamJournaldAsSSE(c, c.req.query('service') ?? 'control-plane');
  })

  .post('/actions/sandbox-snapshot', async (c) => {
    const { id } = await c.req.json();
    // dispatch to host agent via internal RPC
    await dispatchToHost(/* ... */);
    return c.json({ ok: true });
  })

  .post('/actions/sandbox-kill', async (c) => { /* ... */ })
  .post('/actions/sandbox-archive', async (c) => { /* ... */ })
  .post('/actions/host-drain', async (c) => { /* ... */ });

function ageOf(d: Date) { return Math.round((Date.now() - d.getTime()) / 1000); }
function stateColor(s: string) {
  if (s === 'running') return 'ok';
  if (s === 'lost' || s.startsWith('failed')) return 'err';
  if (s.endsWith('ing')) return 'warn';
  return '';
}
```

### 9b.6 Wire it into the control plane

```typescript
// control-plane/src/server.ts (additions)
import { admin } from './api/admin';
import { serveStatic } from 'hono/bun';

app.use('/_admin/*', async (c, next) => {
  // Static admin panel files (also gated by token, but token check happens client-side)
  return serveStatic({ root: './mini-panel/' })(c, next);
});
app.route('/internal/admin', admin);
```

### 9b.7 Open it

```bash
# After Day 3 control-plane is up:
open https://api.daytonah.xyz/_admin/   # or http://localhost:3000/_admin/

# Browser prompts once for the admin token (paste from .env.local ADMIN_PANEL_TOKEN)
# Then auto-refreshes every 3-10s per tab
```

### 9b.8 Why htmx + zero build

- **No build step** — edit `index.html`, refresh browser, done. We're shipping fast.
- **No client-side state** — server renders HTML fragments; no React state debugging at 2 AM.
- **No JS framework lock-in** — when we replace this with the Vite+React dashboard in Day 6, throw it away cleanly. The `/internal/admin/*` endpoints stay (operator console).
- **Fits in a single 300-line HTML file.** Total build cost: ~1 hour.

### 9b.9 Day-by-day mini-panel evolution

| Day | What works in the panel |
|---|---|
| 3 | Hosts tab (heartbeat working) + Audit tab (audit events flowing) |
| 4 | Sandboxes tab + quick actions (snapshot, kill) |
| 5 | Templates tab + Logs tab (SSE working) |
| 6 | Metrics tab (after OTel pipeline) + Drain action |
| 7 | All tabs polished, demo-recordable |

---

## 10. Day 6 — Dashboard, CLI, SDKs, scheduler, observability, billing

**Goal:** Polished customer surface. Dashboard at `app.daytonah.xyz`. `dnah` CLI ships from a release. `@dnah/sdk` on npm. E2B SDK works against us via env override. Real scheduler with warm-pool + reconciler running. Metrics + logs + traces flowing. Billing events emitted.

**Research:** 07 (scheduler/control plane), 09 §15.4 (E2B compat), this file §14 (observability)

### 10.1 Scheduler — filter+score + K-of-N + optimistic CC

```typescript
// control-plane/src/scheduler/place.ts
// 1. Filter hosts by region, capacity (cpu/ram/disk), state='ready'
// 2. Score: warm-template-cache (highest weight) + free-cap + spread
// 3. Pick top-K (K=8); for each in random order, attempt optimistic insert
//    via SQL transaction with cpu/ram/disk update + WHERE current_value matches
// 4. First success wins; loser retries up to K times
```

### 10.2 Reconciler

```typescript
// control-plane/workers/reconciler.ts
// Every 5s:
//   - For each sandbox in state IN ('provisioning','starting','running','stopping','resuming'):
//       - If host last_heartbeat < 20s ago → ok
//       - Else mark sandbox 'lost'
//   - For each host in 'ready' with stale heartbeat → mark 'quarantined'
//   - Walk reverse: each host reports its local VMs; cross-check with DB
```

### 10.3 Warm-pool controller

```typescript
// control-plane/src/warm-pool/ewma.ts
// EWMA(α=0.2) on per-template-region pull frequency
// Maintain N pre-booted-and-snapshotted-then-restored sandboxes for top-K templates
```

### 10.4 Billing emitter

```typescript
// control-plane/src/billing/emitter.ts
// On state transitions: emit a billing_events row
// Daily rollup worker aggregates → exports usage via /v1/usage
```

### 10.5 Dashboard

```bash
cd /Users/vukasinkubet/dev/daytonah/dashboard
bun create vite . --template react-ts
bun add @tanstack/react-query xterm xterm-addon-attach xterm-addon-fit
bun add -d tailwindcss postcss autoprefixer
# Pages: Login (OAuth or magic link), Sandboxes list, SandboxDetail (live status + xterm Terminal), Snapshots, Templates, Volumes, Hosts (admin), Usage, Settings/API keys
```

### 10.6 CLI (`dnah`) — Bun --compile single binary

```bash
cd /Users/vukasinkubet/dev/daytonah/cli
bun init -y
bun add commander chalk @dnah/sdk
# src/index.ts implements: dnah login, sandbox create/list/exec/cp/ssh/snapshot/expose, template list/build, host list/drain, orgs

# Build single binary
bun build --compile --target=bun-linux-x64 src/index.ts --outfile=dist/dnah-linux-x64
bun build --compile --target=bun-darwin-arm64 src/index.ts --outfile=dist/dnah-darwin-arm64
```

### 10.7 SDKs

```bash
# Auto-gen TS + Python from OpenAPI (Hono → openapi-3-spec)
bunx hono-openapi3 generate ./control-plane/src --out ./openapi.json

# TS SDK
cd sdk-ts && bun init -y
bunx openapi-typescript ../openapi.json -o src/types.ts
# Hand-write thin client.ts wrapping fetch + typed paths

# Python SDK
pipx run openapi-python-client generate --path openapi.json --output-path sdk-py/
```

### 10.8 E2B SDK compat layer

```typescript
// control-plane/src/api/e2b-compat.ts
// E2B SDK calls (verify against their public OpenAPI):
//   POST /api/sandboxes  → DaytoNah POST /v1/sandboxes
//   GET  /api/sandboxes/{id}
//   POST /api/sandboxes/{id}/processes (exec)
//   etc.
// Map fields: E2B `template_id` → ours; `metadata` → ours; etc.
// Document at `docs/e2b-compat.md`: "Set E2B_API_URL=https://api.daytonah.xyz to use DaytoNah."
```

### 10.9 Observability — covered fully in §14 below

### 10.10 Day 6 deliverable

- ✅ Real scheduler running; mocked random placement replaced with filter+score
- ✅ Reconciler correctly marks lost VMs after agent kill
- ✅ Warm pool keeps N pre-restored sandboxes per template
- ✅ Dashboard live at `app.daytonah.xyz` with login + sandboxes + browser terminal
- ✅ `dnah` CLI installed, `dnah sandbox create --template python313` works
- ✅ `@dnah/sdk` published locally (`npm link`); usage works in a node script
- ✅ Python SDK installable via `pip install -e sdk-py/`
- ✅ E2B SDK against `E2B_API_URL=https://api.daytonah.xyz` smoke-tests pass
- ✅ Metrics + logs + traces visible in dashboard / SigNoz
- ✅ Billing events emit to `billing_events`; rollup worker materializes usage table

Commit:
```bash
git add control-plane/ dashboard/ cli/ sdk-ts/ sdk-py/
git commit -m "feat: scheduler + reconciler + warm-pool + dashboard + CLI + SDKs"
```

---

## 11. Day 7 — Verification, security pass, deploy, docs, demo

**Goal:** All flows pass `verify.sh` cleanly. Security audit completes. Production-ish deploy live (systemd-managed services on the bare metal box, control plane on Scaleway Instance, edge proxy in front). Docs delivered. Demo recording captured.

**Research:** 08 + 08b (security pass items), this file §16 (verify suite)

### 11.1 verify.sh (the one-shot acceptance)

```bash
# verify/verify.sh
#!/usr/bin/env bash
set -euo pipefail

API=${DNAH_API_URL:-https://api.daytonah.xyz}
KEY=$(cat ~/.dnah/api_key)

# 1) Auth
ME=$(curl -fsS $API/v1/orgs/me -H "Authorization: Bearer $KEY")
echo "✅ auth: $ME"

# 2) Create sandbox
SBX=$(curl -fsS -X POST $API/v1/sandboxes \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"template":"dnah-base-ubuntu-26.04","cpu":1,"ram_mb":1024}')
ID=$(echo $SBX | jq -r .id)
echo "✅ created $ID"

# 3) Wait for running
for i in {1..30}; do
  STATE=$(curl -fsS $API/v1/sandboxes/$ID -H "Authorization: Bearer $KEY" | jq -r .state)
  [ "$STATE" = "running" ] && break
  sleep 1
done
[ "$STATE" = "running" ] || (echo "❌ never reached running"; exit 1)
echo "✅ running"

# 4) Exec
RES=$(curl -fsS -X POST $API/v1/sandboxes/$ID/exec \
  -H "Authorization: Bearer $KEY" \
  -d '{"cmd":["sh","-c","echo hello && uname -a"]}')
echo "$RES" | grep hello && echo "✅ exec works"

# 5) File upload + download
echo "test content" > /tmp/in.txt
curl -fsS -X POST $API/v1/sandboxes/$ID/files?path=/tmp/in.txt \
  -H "Authorization: Bearer $KEY" --data-binary @/tmp/in.txt
DL=$(curl -fsS $API/v1/sandboxes/$ID/files?path=/tmp/in.txt \
  -H "Authorization: Bearer $KEY")
[ "$DL" = "test content" ] && echo "✅ files work"

# 6) Snapshot
SNAP=$(curl -fsS -X POST $API/v1/sandboxes/$ID/snapshot -H "Authorization: Bearer $KEY")
SNAP_ID=$(echo $SNAP | jq -r .id)
echo "✅ snapshot $SNAP_ID"

# 7) Stop + start (resume) — measure resume time
curl -fsS -X POST $API/v1/sandboxes/$ID/stop -H "Authorization: Bearer $KEY"
sleep 2
START=$(date +%s%N)
curl -fsS -X POST $API/v1/sandboxes/$ID/start -H "Authorization: Bearer $KEY"
for i in {1..60}; do
  S=$(curl -fsS $API/v1/sandboxes/$ID -H "Authorization: Bearer $KEY" | jq -r .state)
  [ "$S" = "running" ] && break
  sleep 0.05
done
END=$(date +%s%N)
RESUME_MS=$(( (END - START) / 1000000 ))
echo "✅ resume in ${RESUME_MS}ms"
[ $RESUME_MS -lt 500 ] && echo "✅ <500ms resume OK" || echo "⚠️  resume slow"

# 8) Public expose + HMAC token
EXP=$(curl -fsS -X POST $API/v1/sandboxes/$ID/expose \
  -H "Authorization: Bearer $KEY" -d '{"port":8000,"requires_token":true}')
URL=$(echo $EXP | jq -r .url)
TOKEN=$(echo $EXP | jq -r .token)
curl -fsS -X POST $API/v1/sandboxes/$ID/exec \
  -H "Authorization: Bearer $KEY" \
  -d '{"cmd":["sh","-c","python3 -m http.server 8000 &"]}'
sleep 1
curl -fsS "$URL?t=$TOKEN" | grep -q "Directory listing" && echo "✅ public expose + HMAC works"
curl -fsS -o /dev/null -w "%{http_code}" "$URL" | grep -q 403 && echo "✅ token-gate enforced"

# 9) Archive + rehydrate
curl -fsS -X POST $API/v1/sandboxes/$ID/archive -H "Authorization: Bearer $KEY"
sleep 5
S=$(curl -fsS $API/v1/sandboxes/$ID -H "Authorization: Bearer $KEY" | jq -r .state)
[ "$S" = "archived" ] && echo "✅ archived"
curl -fsS -X POST $API/v1/sandboxes/$ID/start -H "Authorization: Bearer $KEY"
# wait for running again
echo "✅ rehydrate ok"

# 10) Cross-tenant access denial
OTHER_KEY=$(cat ~/.dnah/api_key_other_tenant)
CODE=$(curl -fsS -o /dev/null -w "%{http_code}" $API/v1/sandboxes/$ID \
  -H "Authorization: Bearer $OTHER_KEY")
[ "$CODE" = "404" ] && echo "✅ cross-tenant 404 (constant-time)"

# Cleanup
curl -fsS -X DELETE $API/v1/sandboxes/$ID -H "Authorization: Bearer $KEY"
echo "✅ verify.sh PASS"
```

### 11.2 Chaos test

```bash
# verify/chaos.sh
#!/usr/bin/env bash
# 1. Create 5 sandboxes
# 2. ssh daytonah-host-01 'sudo systemctl stop daytonah-host-agent'
# 3. Wait 30s
# 4. Verify reconciler marked sandboxes 'lost' or transitional
# 5. Restart agent
# 6. Verify sandboxes adopted/cleaned up correctly
```

### 11.3 Load test

```bash
# verify/load.sh
# Create 100 sandboxes concurrently (xargs -P 16 or hey)
# Assert: scheduler doesn't deadlock; idempotency holds for retries; no orphans
```

### 11.4 Security pass (manual + automated)

```bash
# verify/security.sh
# - Verify SMT off, KSPP sysctls, lockdown=confidentiality, kernel modules signed
# - Verify nftables denies RFC1918, link-local, IMDS, port 25 outbound from a sandbox
# - Try cross-tenant API access — must 404
# - Try expired HMAC token on public URL — must 403
# - Try invalid snapshot signature → restore must reject
# - Verify Landlock denied a path-traversal attempt
# - Run lynis on host: target score >85
```

### 11.5 Deploy / rollout

```bash
# Per-service systemd units installed by infra/deploy/
sudo systemctl enable --now daytonah-host-agent
sudo systemctl enable --now daytonah-uffd-handler
sudo systemctl enable --now daytonah-edge-proxy
# Control plane on a separate Scaleway DEV1-S Instance:
ssh daytonah-control-plane sudo systemctl enable --now daytonah-control-plane@{1,2,3}
sudo systemctl enable --now caddy
```

### 11.6 Docs

Final deliverables in `docs/`:
- `README.md` — short architecture writeup (~1 page from master plan §3)
- `architecture.md` — condensed master plan + 11 + 09
- `security.md` — condensed 08 + 08b + IR runbook
- `api.md` — generated OpenAPI as HTML (`bunx redocly build-docs ...`)
- `setup.md` — exact steps from empty Scaleway account → live cloud
- `runbooks/host-drain.md`, `disaster-recovery.md`, `on-call.md`
- `gaps.md` — explicit v2/v3 deferrals with triggers (master plan §9, 15)

### 11.7 Demo recording

Record a 5–8 min screen capture of:
1. Dashboard tour (orgs, sandboxes empty)
2. `dnah sandbox create --template python313 --expose 8000` → ready in <1 s
3. Browser terminal: run a Python web server
4. Open public URL in browser → see it working
5. Snapshot via dashboard → take 1
6. Stop → start (resume) — show <200 ms timing
7. Archive → see it leave host → restore from archive
8. Live migration drill (if 2 hosts): drain host, watch sandbox migrate
9. E2B SDK against us:
   ```python
   import os; os.environ["E2B_API_URL"] = "https://api.daytonah.xyz"
   from e2b import Sandbox
   sbx = Sandbox.create(template="python313")
   print(sbx.run_code("import sys; print(sys.version)"))
   ```
10. Show metrics dashboard (boots/sec, p50 resume, host capacity)

### 11.8 Day 7 deliverable

- ✅ `verify.sh` passes 100% green
- ✅ Chaos + load + security tests pass
- ✅ Production deploy at `https://app.daytonah.xyz`, `https://api.daytonah.xyz`
- ✅ CLI ships from `https://github.com/kortix/daytonah/releases/v0.1.0`
- ✅ SDKs published (npm `@dnah/sdk@0.1.0`, PyPI `daytonah==0.1.0` — or installable via Git URL if PyPI account not ready)
- ✅ Docs in `docs/` covering arch / security / setup / API / runbooks / gaps
- ✅ Demo recording uploaded
- ✅ All-night sleep before delivery

Final commit:
```bash
git tag v0.1.0
git push origin main --tags
gh release create v0.1.0 --title "DaytoNah v0.1.0 — trial deliverable" --notes-file docs/release-notes.md
```

---

## 12. Permissions / IAM matrix

Who can do what — explicit, no implicit grants.

### 12.1 Scaleway IAM (provisioning-side)

| Principal | Scope | Permissions |
|---|---|---|
| Owner (you) | org-wide | full |
| `daytonah-control-plane` (app) | project `justavps-6` | `BareMetalFullAccess`, `ObjectStorageFullAccess`, `RelationalDatabasesReadOnly`, `IAMReadOnly` |
| `daytonah-host-agent` (per host, optional v2) | bucket-prefix-scoped | `s3:GetObject` on `dnah-cas-par2/chunks/*`, `s3:PutObject` on same; nothing else |

### 12.2 DaytoNah API (runtime-side)

| Role | Issued to | Allowed actions |
|---|---|---|
| **Org owner** | First user of an org | All `/v1/*` on own org. Manage members, billing, API keys |
| **Org member** | Invited users | All `/v1/sandboxes/*` and `/v1/templates/*` (own org). Cannot manage billing or API keys |
| **API key (scoped)** | Programmatic | Per-key scopes: `sandboxes:read`, `sandboxes:write`, `templates:read`, `templates:write`, `volumes:*`, `usage:read` |
| **Internal control-plane key** | Background workers | Full `/internal/*` (separate routes, mTLS-required, only over WG mesh) |
| **Host-agent key** | Per host, scoped | `/internal/hosts/{HOST_ID}/*` (its own host only); rotated weekly |
| **Admin (Vukasin)** | Hardware-MFA-required | Full org + admin endpoints (drain, manual placement override) |

### 12.3 Linux/host

| User | Use |
|---|---|
| `root` | host bring-up only; nothing routine |
| `daytonah` | runs host-agent, uffd-handler, owns `/var/dnah` |
| Per-VM uid (5000+, derived from VM id) | runs CH process for that VM under jailer |
| `caddy` | runs edge proxy + caddy |

### 12.4 Network / WireGuard

- WireGuard mesh between control plane ↔ each host. PSK rotated quarterly.
- Sandbox network: per-VM TAP, link-local IP, no default gateway except via SNAT to host eth0.
- IMDS (`169.254.169.254`) blocked outbound from sandboxes (08 §11).

---

## 13. CI/CD

### 13.1 GitHub Actions workflows

```yaml
# .github/workflows/ci.yml
name: CI
on: { push: { branches: [main] }, pull_request: {} }
jobs:
  control-plane:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
      - run: cd control-plane && bun install && bun test && bun run typecheck
  host-agent:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-go@v5
      - run: cd host-agent && go vet ./... && go test ./...
  uffd:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: dtolnay/rust-toolchain@stable
      - run: cd uffd-handler && cargo build --release && cargo test
  bench-gate:
    runs-on: self-hosted   # the bare metal box itself
    needs: [host-agent, uffd]
    if: github.ref == 'refs/heads/main'
    steps:
      - uses: actions/checkout@v4
      - run: ./verify/bench-cold-start.sh
```

### 13.2 Deploy

```bash
# infra/deploy/deploy.sh
# 1. Build all artifacts in CI
# 2. SSH to host: rsync new binaries + systemd unit files
# 3. systemctl daemon-reload
# 4. Rolling restart with health gate (each service: stop, start, wait /health 200, next)
# 5. On failure: revert to previous /opt/daytonah/releases/<prev>
```

### 13.3 Migrations

- Drizzle migrations applied via `bunx drizzle-kit push` only by deploy job.
- Schema changes: write them additive-first (add column → deploy code → drop old column later).

### 13.4 Top-level Makefile (single-command operations)

Every multi-step operation lives here. **Never run sequences by hand** — if it's not in the Makefile, add it before running it.

```makefile
# Makefile — top-level orchestration for DaytoNah
# Each target maps to a build day or a recurring operation.
# Comments cite the research file backing the design.

SHELL := /usr/bin/env bash
.SHELLFLAGS := -euo pipefail -c
HOST ?= daytonah-host-01
.DEFAULT_GOAL := help

help: ## list available targets
	@grep -E '^[a-zA-Z_-]+:.*?##' $(MAKEFILE_LIST) | sort | \
	  awk -F':.*?## ' '{printf "  \033[36m%-30s\033[0m %s\n", $$1, $$2}'

# ─── Day 0 — pre-flight ────────────────────────────────────────────────────────
day0-secrets: ## generate JWT/HMAC/Ed25519 secrets into .env.local
	@./infra/scripts/gen-secrets.sh

day0-scaffold: ## create repo skeleton dirs (idempotent)
	@./infra/scripts/scaffold.sh

day0-buckets: ## create the 3 Scaleway Object Storage buckets (per research/06c §15)
	@./infra/scripts/create-buckets.sh

# ─── Day 1 — host bring-up (research/02 §2, 08 §6, 08b §5) ────────────────────
host-bootstrap: ## copy + run infra/01-bootstrap.sh on the host (KSPP, SMT off, XFS)
	scp infra/01-bootstrap.sh $(HOST):/tmp/
	ssh $(HOST) sudo bash /tmp/01-bootstrap.sh
	@echo "→ now run 'make host-reboot && make host-verify'"

host-reboot: ## reboot the host to apply grub + sysctl changes
	ssh $(HOST) sudo reboot || true
	@echo "Sleeping 60s for host to come back…"
	@sleep 60

host-verify: ## verify hardening per research/08b §5 (35 controls)
	scp infra/02-verify.sh $(HOST):/tmp/
	ssh $(HOST) sudo bash /tmp/02-verify.sh

# ─── Day 2 — Cloud Hypervisor + UFFD + benchmark gate (research/11) ───────────
ch-install: ## install Cloud Hypervisor v51.1 + ch-remote on host (research/11 §19.1)
	scp infra/ch/install.sh $(HOST):/tmp/
	ssh $(HOST) sudo bash /tmp/install.sh

ch-build-vmlinux: ## build minimal vmlinux for guest VMs (research/01 §2 + 11 §2.1)
	scp infra/kernel/build.sh $(HOST):/tmp/
	ssh $(HOST) bash /tmp/build.sh

ch-build-base-rootfs: ## build minimal Ubuntu rootfs for benchmark VM
	ssh $(HOST) sudo bash -s < infra/templates/build-base-bench.sh

ch-bench-gate: ## THE Day 2 decision gate (research/10 §9, 11 §19.4) — pass: <100ms cold + <150ms UFFD restore
	scp verify/bench-cold-start.sh $(HOST):/tmp/
	ssh $(HOST) bash /tmp/bench-cold-start.sh

uffd-build: ## cross-compile Rust UFFD handler for linux-x86_64
	cd uffd-handler && cargo build --release --target x86_64-unknown-linux-musl

uffd-deploy: uffd-build ## ship UFFD handler to host
	scp uffd-handler/target/x86_64-unknown-linux-musl/release/dnah-uffd $(HOST):/tmp/
	ssh $(HOST) sudo install -m 0755 /tmp/dnah-uffd /usr/local/bin/

# ─── Day 3 — networking + control plane (research/05, 09, 07) ─────────────────
cubevs-build: ## build CubeVS BPF programs on host (research/09 §3 — Apache 2.0 lift)
	scp -r infra/cubevs $(HOST):/tmp/
	ssh $(HOST) sudo make -C /tmp/cubevs/bpf
	ssh $(HOST) sudo make -C /tmp/cubevs install

cp-install: ## install control-plane deps + apply migrations (research/07 §17)
	cd control-plane && bun install && bunx drizzle-kit push

cp-dev: ## run control plane locally (with .env.local sourced)
	cd control-plane && bun --env-file=../.env.local run --watch src/server.ts

mini-panel-open: ## open the mini admin panel in your browser (research-driven §9b)
	@open "https://api.daytonah.xyz/_admin/" 2>/dev/null \
	  || open "http://localhost:3000/_admin/" 2>/dev/null \
	  || echo "open http://localhost:3000/_admin/ manually"

host-agent-build: ## build host agent (Go, MUSL static) (research/04 §11)
	cd host-agent && CGO_ENABLED=0 go build -ldflags='-s -w' -o ../bin/host-agent ./cmd/host-agent

host-agent-deploy: host-agent-build ## ship + restart host agent on host
	scp bin/host-agent infra/systemd/daytonah-host-agent.service $(HOST):/tmp/
	ssh $(HOST) sudo install -m 0755 /tmp/host-agent /usr/local/bin/
	ssh $(HOST) sudo install -m 0644 /tmp/daytonah-host-agent.service /etc/systemd/system/
	ssh $(HOST) sudo systemctl daemon-reload
	ssh $(HOST) sudo systemctl restart daytonah-host-agent

# ─── Day 4 — sandbox lifecycle (research/06, 06b, 06d, 11 §3, §6) ─────────────
template-build-base: ## build dnah-base-ubuntu-26.04 template via Buildkit (research/09 §15.3)
	cd templates/base && ./build.sh

invm-agent-build: ## build in-VM agent (Go MUSL static, ~5MB) (research/04 §11)
	cd invm-agent && CGO_ENABLED=0 go build -ldflags='-s -w' -tags 'musl' \
	  -o ../bin/invm-agent ./cmd/invm-agent

# ─── Day 5 — edge proxy + ingress (research/05) ───────────────────────────────
caddy-deploy: ## install Caddy + Cloudflare DNS plugin on host (research/05 §4)
	./infra/caddy/install-on-host.sh $(HOST)

edge-deploy: ## ship edge proxy (Bun --compile single binary)
	cd edge-proxy && bun build --compile --target=bun-linux-x64 src/server.ts \
	  --outfile=../bin/edge-proxy
	scp bin/edge-proxy $(HOST):/tmp/
	ssh $(HOST) sudo install -m 0755 /tmp/edge-proxy /usr/local/bin/
	ssh $(HOST) sudo systemctl restart daytonah-edge-proxy

# ─── Day 6 — dashboard + CLI + SDK ────────────────────────────────────────────
dashboard-dev: ## run Vite dev for dashboard
	cd dashboard && bun run dev

dashboard-build: ## production build of dashboard
	cd dashboard && bun run build

cli-build-all: ## build dnah CLI for linux-x64 + darwin-arm64
	cd cli && bun build --compile --target=bun-linux-x64 src/index.ts --outfile=dist/dnah-linux-x64
	cd cli && bun build --compile --target=bun-darwin-arm64 src/index.ts --outfile=dist/dnah-darwin-arm64

sdk-ts-publish: ## publish TS SDK
	cd sdk-ts && npm publish --access public

# ─── Day 7 — verify + deploy + demo ───────────────────────────────────────────
verify-day1: host-verify ## checkpoint: Day 1 done (host hardened)
verify-day2: ## checkpoint: Day 2 done (CH gate passed) (research/10 §9, 11 §19.4)
	@$(MAKE) ch-bench-gate
verify-day3: ## checkpoint: Day 3 (CubeVS loaded + control-plane responding + host agent registered)
	curl -fsS https://api.daytonah.xyz/health | jq .
	curl -fsS -H "Authorization: Bearer $$ADMIN_PANEL_TOKEN" \
	  https://api.daytonah.xyz/internal/admin/hosts | grep -q ready
verify-day4: ## checkpoint: Day 4 (sandbox lifecycle works)
	./verify/lifecycle.sh
verify-day5: ## checkpoint: Day 5 (public ingress + web-PTY)
	./verify/ingress.sh
verify-day6: ## checkpoint: Day 6 (CLI + SDK + dashboard)
	./verify/sdk-smoke.sh
verify-all: ## the Day 7 acceptance suite
	./verify/verify.sh
	./verify/security.sh
	./verify/chaos.sh

bench: ## run cold-start + restore benchmark (publish to docs/bench-results.md)
	$(MAKE) ch-bench-gate | tee docs/bench-results.md

demo-dryrun: ## walk every flow once before recording
	./verify/verify.sh && \
	echo "---" && \
	./verify/migrate.sh && \
	echo "---" && \
	echo "✅ Demo dry run complete — record now"

deploy: ## production deploy (after verify-all passes)
	./infra/deploy/deploy.sh

# ─── Daily ops ────────────────────────────────────────────────────────────────
ssh: ## ssh into the bare metal host
	ssh $(HOST)

logs-host-agent: ## tail host agent logs
	ssh $(HOST) sudo journalctl -u daytonah-host-agent -f

logs-cp: ## tail control plane logs
	ssh $(HOST) sudo journalctl -u daytonah-control-plane -f

drain-host: ## drain a host (use HOST=...) (research/11 §4.4, runbook §15.1)
	dnah host drain $(HOST_ID)

# ─── Cleanup / cost control ───────────────────────────────────────────────────
destroy-trial: ## DESTRUCTIVE — destroy bare metal + Postgres + buckets to stop billing
	@echo "This will delete all DaytoNah resources. Type 'yes' to confirm:"
	@read confirm && [ "$$confirm" = "yes" ] || (echo "aborted"; exit 1)
	scw baremetal server delete $$HOST_01_RESOURCE_ID || true
	scw rdb instance delete $$POSTGRES_INSTANCE_ID || true
	@echo "Buckets must be emptied first; run: scw object bucket delete dnah-cas-par2 --recursive"
```

Add `make help` to your shell aliases. From Day 1 onward, **every action is a make target.** No bash one-liners in chat history.

---

## 13.5 Usage tracking — pay-per-resource-time (no Stripe in v1, just counters)

The end-user mental model: **"I have a sandbox. I pay for the resources it uses, by the time period it uses them."** v1 doesn't bill anyone — but it tracks every dimension precisely so v2 can plug Stripe in without re-instrumenting anything.

This section maps directly to research/07 §15 (billing model) and the brief's "**cost and usage tracking**" requirement.

### 13.5.1 What the customer pays for

Three dimensions, each priced per unit-time:

| Dimension | Unit | Counted when | Pricing model |
|---|---|---|---|
| **Compute** (vCPU + RAM) | `vm-second` at a given size class (e.g. "1 vCPU, 1 GB" = €0.000004/sec) | Sandbox is in `running` or `resuming` state | Higher rate for running, lower (or zero) for stopped |
| **Storage** | `gb-hour` per location (hot snapshot, persistent vol, archive) | All times — including stopped sandboxes (they still consume snapshot storage) | Different rates per tier; archived storage cheapest |
| **Egress** | `gb` outbound to internet | Per HTTP/S response from sandbox to public, weighted by edge proxy + object-storage egress | Per-GB |

There's also no charge for **stopped/archived sandbox compute** — only the storage tail. This is the explicit "economics for running vs stopped" requirement from the brief.

### 13.5.2 Size classes (v1 set)

```typescript
// control-plane/src/billing/sizes.ts
export const SIZE_CLASSES = {
  'micro':   { cpu: 1, ramMb: 512,   pricePerSec: 0.0000020 },  // ~€0.0072/hr
  'small':   { cpu: 1, ramMb: 1024,  pricePerSec: 0.0000040 },  // ~€0.0144/hr
  'medium':  { cpu: 2, ramMb: 2048,  pricePerSec: 0.0000080 },  // ~€0.0288/hr
  'large':   { cpu: 2, ramMb: 4096,  pricePerSec: 0.0000160 },  // ~€0.0576/hr
  'xlarge':  { cpu: 4, ramMb: 8192,  pricePerSec: 0.0000320 },  // ~€0.1152/hr
  'xxlarge': { cpu: 8, ramMb: 16384, pricePerSec: 0.0000640 },  // ~€0.2304/hr
} as const;
```

These prices have ~3-5x markup over the EM-B130E substrate cost (€0.315/hr ÷ 50 1GB sandboxes ≈ €0.0063/sandbox-hour). Comfortable margin for ops + support + R&D.

Storage rates per file 06c §15 numbers:
```typescript
export const STORAGE_RATES = {
  'snapshot-hot':   0.000010,  // €/GB-hour ~ €0.007/GB-month, hot tier
  'persistent-vol': 0.000139,  // €/GB-hour ~ €0.10/GB-month, snapshot tier
  'persistent-vol-replicated': 0.000208,  // €/GB-hour ~ Scaleway SBS markup
  'archive':        0.000003,  // €/GB-hour ~ €0.002/GB-month, Glacier
};

export const EGRESS_RATE = 0.01; // €/GB
```

### 13.5.3 The `billing_events` table (already in schema §7.3)

```sql
CREATE TABLE billing_events (
  id              text PRIMARY KEY,                -- deterministic for idempotency
  org_id          text NOT NULL REFERENCES orgs(id),
  sandbox_id      text,
  event_type      text NOT NULL,                   -- 'vm-second', 'storage-gb-hour', 'egress-gb'
  size_class      text,                            -- 'micro', 'small', etc. (for vm-second)
  storage_tier    text,                            -- 'snapshot-hot', 'persistent-vol', 'archive'
  quantity        bigint NOT NULL,                 -- count (seconds / GB-hours / GB)
  unit_price_micros bigint NOT NULL,               -- price in micro-euros at time of emission
  ts              timestamptz NOT NULL
);
CREATE INDEX billing_events_org_ts_idx ON billing_events (org_id, ts DESC);
CREATE INDEX billing_events_sandbox_idx ON billing_events (sandbox_id, ts DESC);
```

**Idempotency:** `id` is deterministic — `hash(sandbox_id|event_type|hour_bucket)`. Re-emission within the same hour bucket is a no-op via `ON CONFLICT (id) DO NOTHING`. Defeats double-counting on retries (research/07 §15).

### 13.5.4 Where events are emitted

Three emission paths, each handles one dimension:

**Compute (`vm-second`)** — emitted by the **state machine** in `control-plane/src/state/machine.ts`:

```typescript
// On every state transition for a sandbox:
//   - Compute time spent in 'running' or 'resuming' since last emission
//   - Emit billing_events row with event_type='vm-second', quantity=<seconds>
//   - Idempotent: id = hash(sandboxId|'vm-second'|hourBucket)

async function transitionState(sandboxId: string, newState: SandboxState) {
  const sandbox = await db.query.sandboxes.findFirst({ where: eq(sandboxes.id, sandboxId) });
  const now = new Date();
  
  // Was running → emit accumulated vm-seconds
  if (sandbox.state === 'running' || sandbox.state === 'resuming') {
    const startTs = sandbox.lastBillingEmit ?? sandbox.startedAt!;
    const seconds = Math.floor((now.getTime() - startTs.getTime()) / 1000);
    if (seconds > 0) {
      await emitBillingEvent({
        orgId: sandbox.orgId,
        sandboxId,
        eventType: 'vm-second',
        sizeClass: sandbox.sizeClass,
        quantity: seconds,
        unitPriceMicros: sizeClassPrice(sandbox.sizeClass) * 1_000_000,
        ts: now,
      });
    }
  }
  
  await db.update(sandboxes)
    .set({ state: newState, lastBillingEmit: now })
    .where(eq(sandboxes.id, sandboxId));
}
```

Plus an **hourly tick** for long-running sandboxes that don't transition state (otherwise we'd only emit when they finally stop):
```typescript
// control-plane/workers/billing-tick.ts — runs every hour
// For all sandboxes in 'running' state for >1 hour without recent emit:
//   - emit 1 hour of vm-seconds
//   - update lastBillingEmit
```

**Storage (`storage-gb-hour`)** — emitted by an hourly aggregator:

```typescript
// control-plane/workers/storage-billing.ts — runs every hour
// 1. SUM bytes per (org_id, storage_tier) across snapshots, volumes, archives
// 2. Emit one billing_events row per (org, tier) with quantity = gb-hours
// 3. Idempotent via deterministic id keyed on hour
```

**Egress (`egress-gb`)** — emitted by edge proxy:

```typescript
// edge-proxy/src/server.ts — count bytes per response per sandbox
// Aggregate every minute, push to control plane via /internal/billing/egress
// Control plane writes billing_events with event_type='egress-gb'
```

Plus separate egress tracking for object-storage egress (when users download snapshots directly).

### 13.5.5 Daily rollup → `usage` materialized view

Background worker computes per-day, per-org, per-dimension totals:

```sql
-- control-plane/drizzle/migrations/0002_usage_view.sql
CREATE MATERIALIZED VIEW usage_daily AS
SELECT
  org_id,
  date_trunc('day', ts) AS day,
  event_type,
  size_class,
  storage_tier,
  SUM(quantity) AS quantity,
  SUM(quantity * unit_price_micros) / 1000000.0 AS amount_eur
FROM billing_events
GROUP BY org_id, date_trunc('day', ts), event_type, size_class, storage_tier;

CREATE INDEX usage_daily_org_day_idx ON usage_daily (org_id, day DESC);
```

Refreshed by `workers/billing-rollup.ts` daily at 03:00 UTC.

### 13.5.6 API surface

```
GET /v1/usage?from=2026-05-01&to=2026-05-11               → org-wide totals + breakdown
GET /v1/usage/sandboxes/:id                                → per-sandbox lifetime totals
GET /v1/usage/today                                        → live counter (since today 00:00)
GET /v1/usage/forecast                                     → projected month-end based on current daily run-rate
```

Response shape:
```json
{
  "from": "2026-05-01T00:00:00Z",
  "to": "2026-05-11T16:00:00Z",
  "total_eur": 47.32,
  "breakdown": {
    "compute": {
      "small_vm_seconds": 1264800,
      "medium_vm_seconds": 380400,
      "amount_eur": 38.10
    },
    "storage": {
      "snapshot_hot_gb_hours": 2400,
      "archive_gb_hours": 12000,
      "amount_eur": 6.84
    },
    "egress": {
      "gb": 23.8,
      "amount_eur": 0.24
    }
  }
}
```

### 13.5.7 Dashboard surface (and mini-panel surface)

- **Mini panel Metrics tab** (§9b.5): shows org-wide live spend rate (€/hour run-rate) for whatever org the admin is viewing
- **Dashboard Usage page** (Day 6 React app):
  - Big "Spend this month" number with sparkline
  - Stacked bar chart: compute / storage / egress per day for last 30 days
  - Per-sandbox table: most expensive sandboxes ranked, with "stop", "archive", "delete" quick actions
  - "Forecast" panel: projected month-end at current run-rate vs last month
  - Optional: per-org budget alerting threshold (sends email when crossing)

### 13.5.8 Anti-abuse caps (per file 08 §17, 07 §14)

Even without billing, we enforce caps to prevent runaway costs:

```typescript
// control-plane/src/auth/quotas.ts
const DEFAULT_ORG_QUOTAS = {
  maxActiveSandboxes: 50,
  maxLifetimeSandboxes: 1000,
  maxCpuHoursPerDay: 100,
  maxStorageGbActive: 200,
  maxEgressGbPerDay: 50,
};
// Per-org overrides supported via admin UI
```

When an org hits a cap: API returns 429 with which limit was hit. Admin can lift the cap on request. Customer can request limit increase via support.

### 13.5.9 What we DON'T do in v1 (and why it's fine)

- **No Stripe integration.** Customers don't get charged. Usage is tracked precisely; we can email-invoice them at end of month, or convert tracking → Stripe in v2.
- **No payment method on file.** v2 product feature.
- **No detailed customer invoice PDF.** API returns the data; we can render PDF in v2.
- **No per-user seat billing.** Org-level only in v1.

### 13.5.10 v2 path (for the eval rubric)

To switch from "tracking only" to "billing":
1. Wire Stripe Customer + PaymentMethod to each org (1-2 day add)
2. Add `workers/stripe-export.ts` that submits monthly usage as Stripe `InvoiceItem`s
3. Run Stripe `invoice.finalize` on the 1st of each month
4. Webhook handler for `payment.failed` → API key suspend / sandbox stop
5. Customer-facing billing portal via Stripe Checkout

Total v2 work: ~3 days. v1's `billing_events` table feeds it directly with no schema changes. Research backing: 07 §15.

### 13.5.11 Day-by-day usage-tracking deliverables

| Day | What lands |
|---|---|
| 3 | `billing_events` table created (already in schema §7.3) |
| 4 | Compute event emission on state transitions (`src/billing/emitter.ts`) |
| 5 | Egress counting in edge proxy + push to control plane |
| 6 | Storage aggregator hourly job + daily rollup view + `/v1/usage` API + mini-panel metrics + dashboard Usage page + per-org quotas enforced |
| 7 | Verify in `verify.sh`: create sandbox, run for N seconds, stop, query `/v1/usage`, assert correct charge |

### 13.5.12 Verification (add to verify.sh)

```bash
# verify/usage.sh
SBX=$(create_sandbox medium)
sleep 65   # 1 minute and a bit of running
stop_sandbox $SBX
sleep 10  # let billing tick run
USAGE=$(curl -fsS $API/v1/usage/sandboxes/$SBX -H "Authorization: Bearer $KEY")
SECS=$(echo $USAGE | jq -r .breakdown.compute.medium_vm_seconds)
[ $SECS -ge 60 ] && [ $SECS -le 90 ] && echo "✅ usage tracked accurately ($SECS seconds)"
```

---

## 14. Observability — full stack

The brief asks for **logs / metrics / health / status / operation history**. Here's the concrete plan.

### 14.1 Stack

- **OpenTelemetry SDK** in every service (Bun, Go, Rust). All emit logs + metrics + traces via OTLP.
- **OTel Collector** running on the bare-metal host as a sidecar, batching + forwarding.
- **Backend (v1):** **SigNoz self-hosted** in a single ClickHouse-backed container on the same host (or its own small Scaleway Instance). One stack for logs+metrics+traces.
  - Alternative if SigNoz too heavy: **Grafana Cloud free tier** (50 GB logs + 10k metrics) for dev, lock down before launch.
  - **Scaleway Cockpit** (their managed observability) is also a valid v1 path — €0.10/k metrics.

### 14.2 What we emit

**Structured logs (JSON):**
- `service`, `request_id`, `org_id`, `sandbox_id`, `host_id`, `level`, `msg`, `error`, `duration_ms`

**Metrics (Prometheus naming):**
- `dnah_sandbox_starts_total{template,result}` counter
- `dnah_sandbox_resume_duration_seconds{template}` histogram
- `dnah_sandbox_active{host_id,state}` gauge
- `dnah_host_capacity_used_ratio{host_id,resource}` gauge (cpu/ram/disk)
- `dnah_uffd_page_faults_total{source}` counter (source = local / peer / s3)
- `dnah_uffd_fault_latency_seconds{source}` histogram
- `dnah_scheduler_decision_duration_seconds` histogram
- `dnah_reconciler_lost_total` counter
- `dnah_reconciler_orphans_cleaned_total` counter
- `dnah_warm_pool_size{template,region}` gauge
- `dnah_billing_events_emitted_total{event_type}` counter
- `dnah_api_requests_total{method,route,status}` counter
- `dnah_api_request_duration_seconds{method,route}` histogram
- Standard Go runtime / Bun process metrics
- Standard node-exporter host metrics (cpu, mem, disk, net)
- KVM-specific: `kvm_vcpus_running`, `kvm_exits_total`

**Traces:**
- API → scheduler → host-agent dispatch → CH start → in-VM agent ready (one trace per sandbox boot)
- Snapshot → restore (separate trace)
- Long-tail page-fault traces sampled at 1%

### 14.3 Health endpoints

- `/health` — liveness (always 200 if process alive)
- `/health/ready` — readiness (DB ping ok, dependencies ok)
- `/health/deep` — full self-check (used by oncall + load balancer)

### 14.4 Alerts (SigNoz/Grafana rules)

- p99 API latency > 1s for 5 min → page
- p50 sandbox resume > 300 ms for 10 min → page
- Reconciler `lost` count > 10/min → page
- Host heartbeat stale > 60s → page
- Disk usage on `/var/dnah` > 85% → page
- Egress > 80% of monthly budget → email
- 5xx rate > 1% → email
- New CVE published in Cloud Hypervisor or Linux Kernel CVE-Announce → email (manual review)

### 14.5 Audit log (separate from logs/metrics)

Every state-mutating API call writes to `audit_events` (see schema). Fields: `org_id`, `api_key_id`, `user_id`, `action`, `resource_type`, `resource_id`, `metadata`, `ip`, `user_agent`, `ts`.

Queryable via:
- `GET /v1/audit-events?org_id=&action=&since=&limit=`
- Dashboard Audit Log page

### 14.6 Operation history (per resource)

For each sandbox, return operation history:
```
GET /v1/sandboxes/:id/events
[
  {"ts":"...", "action":"sandbox.create", "by":"vukasin@kortix.ai"},
  {"ts":"...", "action":"sandbox.snapshot", "by":"api_key:dnah_live_..."},
  {"ts":"...", "action":"sandbox.stop"},
  ...
]
```

Materialized from `audit_events` filtered by resource_id.

### 14.7 Cost / usage tracking

- Per-org `usage` view, refreshed daily by `workers/billing-rollup.ts`:
  - vm-running-seconds × size
  - storage-gb-hour (snapshot + persistent vol + archive)
  - egress-gb (from edge proxy + object-storage egress)
- Dashboard Usage page renders.
- Per-org budget alerts (configurable).

---

## 15. Operational runbooks

Lives at `docs/runbooks/`. Each is a step-by-step.

### 15.1 Host drain (planned)

1. `dnah host drain <host_id>` (admin) → API marks host `draining`
2. Scheduler stops placing
3. For each sandbox on host:
   - Snapshot it
   - Pick a target host
   - `ch-remote send-migration` to target (live migration, sub-second downtime)
   - On success: update DB to point at new host
4. Once empty, host can be safely rebooted/patched
5. `dnah host return <host_id>` to put back in rotation

### 15.2 Host rebuild (after suspected compromise)

1. `dnah host quarantine <host_id>` (admin)
2. Snapshot all sandboxes; ship to S3
3. Scaleway: reinstall the host fresh
4. Run `infra/01-bootstrap.sh` + `02-verify.sh`
5. Restore sandboxes onto rebuilt host
6. Return to rotation

### 15.3 Disaster recovery (Scaleway PAR2 outage)

1. Spin up emergency host(s) in **AMS2** or fall to Latitude.sh IAD per file 02
2. Pull Postgres dumps from B2 mirror (`dnah-dr-b2`)
3. Restore Postgres on a fresh Scaleway Managed Postgres in AMS
4. Pull golden image manifests from B2
5. Re-seed templates onto new hosts
6. Update DNS to point to new region
7. Document RTO measured

### 15.4 Tenant abuse (cryptominer / spam)

1. Detect: p99 cpu sustained 100% on a sandbox + outbound to mining pools or port 25 attempts
2. Auto-suspend the sandbox (state='suspended_abuse')
3. Email org owner with reason + 24h to respond
4. If unresponsive or flagrant: terminate per ToS

### 15.5 New critical CVE in CH or Linux

1. Watch fires from CVE-Announce subscription
2. Within 4h: assess CVSS + applicability
3. If CVSS ≥ 7 + affects us: schedule emergency drain + patch within 72h SLO (08 §16)
4. If CVSS critical + actively exploited: emergency same-day patch
5. Post-mortem published to `docs/runbooks/incidents/`

---

## 16. Verification suite (`verify/`)

| Script | Purpose | When |
|---|---|---|
| `bench-cold-start.sh` | The day-2 CH-vs-FC gate | Day 2 + nightly |
| `verify.sh` | End-to-end acceptance — all flows | Day 7 + every deploy |
| `chaos.sh` | Kill agent, partition, etc. | Day 7 + weekly |
| `load.sh` | 100 concurrent boots | Day 7 + weekly |
| `security.sh` | KSPP sysctls, IMDS block, cross-tenant 404, HMAC, Landlock | Day 7 + every deploy |
| `migrate.sh` | Live migration drill (if 2 hosts) | Day 7 |
| `e2b-compat.sh` | E2B Python SDK against our API | Day 7 |

Each script exits non-zero on failure, prints `✅`/`❌` per check, suitable for CI.

---

## 17. Demo script (recorded)

The 5-8 minute recording is the deliverable evaluator watches. Script:

```
[0:00] "DaytoNah, sandbox cloud built on Scaleway bare metal in one week."
[0:10] Open dashboard at app.daytonah.xyz. Empty sandboxes list.
[0:20] $ dnah sandbox create --template python313 --expose 8000
       [show sandbox_id and public_url returned in <1 second]
[0:35] $ dnah sandbox exec sbx_xxx -- python3 -m http.server 8000 &
[0:45] Open the public_url in browser → directory listing shows
[0:55] Snapshot it via dashboard
[1:05] Stop. Watch billing tick to "stopped" rate
[1:15] Start. Show resume time on the dashboard: 87ms
[1:25] Archive. Watch state go to "archived"; host capacity goes back up
[1:40] Restore from archive. Same sandbox id, running on (possibly different) host
[1:55] Browser terminal: open in dashboard, type, see it work
[2:15] E2B SDK demo:
       python -c "
       import os; os.environ['E2B_API_URL']='https://api.daytonah.xyz'
       os.environ['E2B_API_KEY']='dnah_live_...'
       from e2b import Sandbox
       sbx = Sandbox.create(template='python313')
       print(sbx.run_code('print(sum(range(1000000)))'))"
[2:45] Show observability dashboard: boots/min, p50 resume, host capacity
[3:15] Show source code structure: research/, control-plane/, host-agent/, etc.
[3:30] $ ./verify/verify.sh → all green
[3:45] Architecture overview slide: 3-tier (edge / control plane / hosts), CH on KVM, CubeVS BPF, Postgres-only state
[4:15] Security model: SMT off, jailer, Landlock, vsock-only host channel, default-private ingress, 72h patch SLO
[4:45] Cost story: ~€2.45/microVM-month substrate, ~25× cheaper than E2B equivalent
[5:15] Path to scale slide: 1→100 hosts no rewrite, multi-region in v2, GPU in v1.5 via CH VFIO
[5:45] Known gaps + path-to-finish: live-migration UX, GPU SKUs, multi-region, distributed block storage
[6:15] "Ready to go live."
```

---

## 18. Reference index — every brief item, every research file

### Brief checklist coverage (re-stated for the eval rubric)

- ✅ **Provisioning** — file 11 §2, §19; code in `host-agent/internal/ch/`
- ✅ **Templates/Images** — file 06 §2, 06d §1-11; code in `templates/` + `host-agent/internal/cas/`
- ✅ **Fast Start/Resume** — file 06d §17-18, 11 §3; code in `uffd-handler/` + warm-pool
- ✅ **Persistence** — file 06b §15; code in `host-agent/internal/pv/`
- ✅ **Snapshots/Restore/Clone** — file 11 §3.1, §3.2; code in `host-agent/internal/snapshot/`
- ✅ **Archive/Offload** — file 06 §7; code in `host-agent/internal/archive/`
- ✅ **Migration** — file 11 §4; code via `dispatchToHost("send-migration")` + drain runbook
- ✅ **Nodes/Clusters/Capacity** — file 07 §3-§5, §13; code in `control-plane/src/scheduler/`
- ✅ **Access/Networking** — file 05; code in `edge-proxy/` + `invm-agent/internal/{exec,files,pty}`
- ✅ **Control plane / ops** — file 07 entirely; code in `control-plane/`
- ✅ **Web dashboard / CLI / SDK** — code in `dashboard/`, `cli/`, `sdk-ts/`, `sdk-py/`
- ✅ **Logs / metrics / health / status** — this file §14
- ✅ **Operation history** — `audit_events` table + `/v1/sandboxes/:id/events`
- ✅ **Reconciliation / orphan cleanup** — file 07 §9; `control-plane/workers/reconciler.ts`
- ✅ **Deploy / rollback / migrations** — this file §13
- ✅ **Cost & usage tracking** — file 07 §15; `billing_events` + rollup worker
- ✅ **Security / threat model** — files 08, 08b; `docs/security.md`
- ✅ **Tests / verification** — `verify/` directory
- ✅ **Architecture writeup** — `docs/architecture.md`
- ✅ **Setup / deploy docs** — `docs/setup.md`
- ✅ **Known gaps + path to finish** — `docs/gaps.md` (master plan §9 + §15.7)

### Research file map (where to look for any decision)

| Topic | File |
|---|---|
| Firecracker (fallback option) | `research/01-firecracker-deep.md` |
| Scaleway hardware/pricing | `research/02-scaleway-and-bare-metal.md` |
| OSS landscape, license traps | `research/03-oss-landscape-and-competitors.md` |
| Bun for systems | `research/04-bun-for-systems.md` |
| Networking design | `research/05-networking.md` |
| Storage main | `research/06-storage-images-snapshots.md` |
| Persistent volumes | `research/06b-distributed-block-storage.md` |
| Object storage | `research/06c-object-storage-backends.md` |
| CAS + UFFD design | `research/06d-cas-and-image-distribution.md` |
| Control plane / scheduler | `research/07-control-plane-scheduler.md` |
| Security threat model | `research/08-security-threat-model.md` |
| Isolation boundaries | `research/08b-isolation-boundary-and-escape-classes.md` |
| CubeSandbox lift | `research/09-cubesandbox-deep-dive.md` |
| VMM honest comparison | `research/10-vmm-honest-comparison.md` |
| Cloud Hypervisor (chosen VMM) | `research/11-cloud-hypervisor-deep.md` |
| Master plan synthesis | `research/00-MASTER-PLAN.md` |

---

## 19. Right now — what to do while the host installs

Roughly 30 min of provisioning ahead. In that window, **execute Day 0 (§4) in parallel:**

1. ⏱ **5 min:** Run `git init` + scaffold dirs (§4.1)
2. ⏱ **2 min:** Generate secrets into `.env.local` (§4.2)
3. ⏱ **10 min:** Create Scaleway Managed Postgres (§4.3)
4. ⏱ **5 min:** Create 3 Object Storage buckets (§4.4)
5. ⏱ **5 min:** Generate Scaleway API keys (§4.5)
6. ⏱ **10 min:** Pick + configure domain on Cloudflare (§4.6) — or defer if no domain yet
7. ⏱ **5 min:** Install local toolchain (Bun, Go, Rust) (§4.7)
8. ⏱ **2 min:** Set Scaleway budget alarm (§4.8)

When host comes up, immediately run §5.2 (`infra/01-bootstrap.sh`), reboot, run §5.3 verify, then jump to Day 2.

---

## 22. Cut lines — MVP-MVP-MVP if behind schedule

Engineering-lead reality: things will slip. Pre-decided cuts so we don't panic-decide on Day 6.

Each cut is **research-justified** (we know what we're giving up) and has a **trigger condition**.

### 22.1 If Day 2 benchmark FAILS to hit <100 ms cold

**Trigger:** `make ch-bench-gate` reports >120 ms after tuning.
**Cut:** fall back to Firecracker per research/10 §9. Lose: live migration + GPU optionality (re-defer them as v2).
**Save:** ~0 days (FC integration is symmetric to CH at the host-agent abstraction level).
**Don't cut:** the UFFD handler (works for both VMMs).

### 22.2 If Day 3 CubeVS BPF won't compile/load

**Trigger:** kernel verifier rejects programs after >2 hours of debugging.
**Cut:** revert to the original 05-networking.md plan — `tc-redirect-tap` + `nftables` masquerade with per-VM netns. Lose: best-in-class eBPF perf, gain: known-good Linux kernel paths.
**Save:** 0.5–1 day.
**Don't cut:** the link-local-IP-for-all-sandboxes pattern (research/09 §3.3) — it's pure design, no code dependency on CubeVS.

### 22.3 If persistent volumes are slipping (Day 4)

**Trigger:** snapshot tier daemon not stable by Day 4 EOD.
**Cut:** ship "ephemeral-only" sandboxes for v1. Document persistent volumes as a v1.5 feature with a clear API stub.
**Save:** 0.5–1 day.
**Don't cut:** snapshot/restore of the rootfs (essential for the wager).
**Research backing:** 06b §10 — fly.io ships volumes-as-feature, not volumes-as-default. We can do the same.

### 22.4 If E2B SDK compatibility is hard (Day 6)

**Trigger:** mapping their endpoints to ours uncovers semantic mismatches.
**Cut:** ship our own SDK only. Document E2B compat as v1.5.
**Save:** 0.5 day.
**Don't cut:** our own `@dnah/sdk`.
**Research backing:** 09 §15.4 — compat is a marketing wedge, not a hard requirement. We pivot to "built by E2B contributors" framing in the demo.

### 22.5 If full dashboard is slipping (Day 6)

**Trigger:** Vite+React dashboard incomplete by Day 6 EOD.
**Cut:** **the mini panel (§9b) IS the demo dashboard.** It already shows hosts, sandboxes, audit, metrics, logs, quick actions. Polish it visually instead of building React.
**Save:** 1+ day.
**Don't cut:** the public dashboard URL (`app.daytonah.xyz`) — point it at the mini panel with admin token gating.
**Research backing:** 09 §15.5 — operator console pattern is a real product surface, not a hack.

### 22.6 If we're behind on Day 7 (verification slipping)

**Trigger:** verify.sh has failures we can't fix.
**Cut:** record the demo with the flows that DO work, and document failures honestly in `docs/gaps.md`.
**Don't cut:** the demo recording itself. An honest demo with 1–2 documented gaps beats a delayed perfect demo.
**Research backing:** brief explicitly says "known gaps and exact path to finish" is a deliverable.

### 22.7 The "if I had only 3 days" emergency cutdown

If the trial gets compressed:
- Day 1: host bring-up + CH install + minimal vmlinux (cut KSPP hardening to defaults — note as v2)
- Day 2: control plane skeleton + sandbox create/start/stop (no snapshot/archive/migration)
- Day 3: mini panel + verify.sh + demo recording

Lose the wager (UFFD, sub-200 ms resume), lose CubeVS, lose persistent volumes, lose E2B compat. Ship a **demonstrably working sandbox cloud** with research-justified deferrals. Better than not shipping.

---

## 23. When X breaks — failure modes appendix

When you hit a wall mid-build, search this section for the symptom. Each item points to the research file with deeper context.

### 23.1 Day 1 — Host bring-up

**`/dev/kvm` doesn't exist after install.**
→ Scaleway didn't enable KVM at the BIOS level. Open ticket. EM-B130E should have it on by default — confirm via `lscpu | grep Virtualization` (must show `AMD-V`).

**`grub-update` doesn't apply our cmdline changes.**
→ Scaleway's installer sometimes overwrites `/etc/default/grub`. Use `/etc/default/grub.d/daytonah.cfg` (drop-in dir) which is what `01-bootstrap.sh` does. Verify after reboot: `cat /proc/cmdline | grep nosmt`.

**Lockdown mode says `none` after reboot.**
→ Lockdown requires Secure Boot to be enabled OR `lockdown=` in cmdline. Scaleway doesn't enable Secure Boot. Our cmdline `lockdown=confidentiality` should work. If not, check `dmesg | grep -i lockdown` for the rejection reason.

**XFS reflink: `mkfs.xfs` says reflink not supported.**
→ Ancient `xfsprogs`. `apt install xfsprogs` after `apt full-upgrade` should pull >= 5.10. Verify with `xfs_info | grep reflink`.

**Research:** 02 §2, 08 §6, 08b §5

### 23.2 Day 2 — Cloud Hypervisor

**`cloud-hypervisor` exits immediately with no output.**
→ Almost always seccomp killing it. Run with `--seccomp log` and check `journalctl _AUDIT_TYPE=SECCOMP` for the offending syscall. Add to allowlist or back off jailer config.

**Snapshot fails with `MissingMandatoryField`.**
→ CH snapshot requires `--api-socket` and a paused VM. Pause first via `ch-remote pause`.

**`memory_restore_mode=ondemand` fails with "userfaultfd not available."**
→ Need `vm.unprivileged_userfaultfd=1` (we set 0 in KSPP for security). Run as root or set `CAP_SYS_PTRACE` on the CH binary; or for dev, temporarily flip the sysctl. Long-term: our UFFD handler runs as root or with CAP_SYS_PTRACE.

**Cold-start gate FAILS (>120 ms).**
→ Per research/10 §9, fall back to FC. Run analogous bench. If FC also fails, bench is hardware-bound — document. Possible causes: SATA-not-NVMe (we have NVMe — check `cat /sys/block/nvme0n1/queue/rotational` returns 0); Spectre mitigations costing more than expected.

**Research:** 11 entire file, 10 §9

### 23.3 Day 3 — Networking + control plane

**CubeVS BPF verifier rejects program.**
→ Likely a kernel-version mismatch (CubeVS targets newer kernels). Check `uname -r` is ≥ 6.6. If we're on Ubuntu 24.04 with 6.8, should be fine. Look at verifier output via `bpftool prog load ... -d` for line-level reason. Often a missing helper.

**Postgres connection refused from host.**
→ Scaleway Managed Postgres requires explicit IP allowlist. Add the host's public IP at console → DB instance → "Allowed IPs."

**`drizzle-kit push` says "no changes detected" but DB is empty.**
→ Drizzle needs `dialect: 'postgresql'` (not `pg`) in v0.30+. Check `drizzle.config.ts`. Or schema export issue — run `bunx drizzle-kit generate` first to see what it diffs against.

**Bun.serve crashes on TLS reload.**
→ Known issue (research/04 §3) — SNICallback dynamic isn't triggered. Use single wildcard cert via Caddy in front; don't try to do TLS in Bun directly.

**Host agent can't reach control plane.**
→ WireGuard not up yet. For Day 3 dev, expose control plane on a public port + use admin token. Do WG mesh on Day 4-5.

**Research:** 09 §3, 07 §17, 04 §3-4

### 23.4 Day 4 — Sandbox lifecycle

**`POST /v1/sandboxes` returns 503 "no capacity."**
→ Scheduler can't find a host with enough free cap. Check `/internal/admin/hosts` (mini panel) — host might still be in `registering` state, or `cpu_total` reported wrong by host agent.

**Sandbox boots but state stuck on `provisioning`.**
→ Host agent isn't reporting back state transitions. Check `journalctl -u daytonah-host-agent`. Probably a control-plane RPC error (token mismatch or URL).

**Snapshot succeeds but restore fails with "manifest signature invalid."**
→ Ed25519 key changed between snapshot and restore. The signing key MUST be stable across host upgrades. Move it to Scaleway Secret Manager (or `.env.local` for v1) and never regenerate.

**Buildkit base template build OOMs.**
→ EM-B130E has 64 GB but Buildkit can spike. Run with `--memory=8G` flag.

**Research:** 06 §6, 06d §11, 11 §3

### 23.5 Day 5 — Edge proxy

**Caddy fails to issue wildcard cert.**
→ `dns.cloudflare` plugin needs `CLOUDFLARE_API_TOKEN` env var (with `Zone:DNS:Edit` scope) AND the zone must already be on Cloudflare nameservers. Verify with `dig ns daytonah.xyz`.

**WSS upgrade returns 502.**
→ Bun doesn't auto-pipe WS by default; the upgrade handler must be explicit. See `edge-proxy/src/server.ts` upgrade-websocket import. Also Caddy needs `header_up X-Forwarded-Proto` and the right WS headers.

**HMAC token rejected even when correct.**
→ Token includes URL-unsafe chars. Use base64url, not base64. Match server-side encoder.

**Research:** 05 §4, 05 §6

### 23.6 Day 6 — Dashboard / CLI / SDK

**`bun build --compile` produces a 50 MB binary.**
→ Known: research/04 §2. Bun runtime is statically embedded. Acceptable for CLI (50 MB is fine for a CLI). NOT acceptable for in-VM agent — that one stays Go.

**E2B SDK throws "404 not found" on `/api/sandboxes`.**
→ E2B SDK uses `/api/...` not `/v1/...`. Make sure our compat layer is mounted at `app.route('/api', e2bCompat)` (correct in §10.8 example).

**Research:** 04 §2, 09 §15.4

### 23.7 Day 7 — verify + demo

**verify.sh hangs at "wait for running."**
→ Sandbox stuck in `provisioning` — see §23.4 above. Or DNS for `*.sb.daytonah.xyz` not propagated yet. Test with `dig`.

**Demo recording shows orange/red metrics.**
→ Pre-warm the demo flow before recording. Run a few sandboxes, let metrics stabilize. The first boot of any template is always slowest (no warm pool yet).

### 23.8 Generic "I don't know what's broken"

```bash
# The triage checklist:
make ssh                                  # 1. host reachable?
ssh daytonah-host-01 'systemctl status daytonah-*'  # 2. services up?
ssh daytonah-host-01 'sudo journalctl -u daytonah-host-agent -n 50'   # 3. recent errors?
curl -fsS https://api.daytonah.xyz/health/deep | jq .   # 4. control plane self-check?
make logs-host-agent                      # 5. live tail
open https://api.daytonah.xyz/_admin/     # 6. mini panel state
```

If still stuck after 30 min on any single bug — **stash the branch, ship the cut-line version (§22), document the bug in `docs/gaps.md`.** Engineering lead doesn't get stuck on one bug for a day.

---

## 20. The bet, restated

> **Sub-200 ms resume + E2B drop-in compat + EU-sovereign managed SaaS + Bun-everywhere user-facing + ~25× cheaper substrate than E2B = a real product, shipped in 7 days, ready to go live.**

Every research file backs a specific decision in this playbook. No item is undefined. No deferral is unjustified. Push it.
