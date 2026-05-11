# 00 — DaytoNah Master Plan

*Synthesis of research files 01–08 and 06b–d. Updated May 2026. This is the v1 architecture, the 1-week build plan, the unit economics, and the deferrals — in one document.*

---

## 0. Index

- [TL;DR](#1-tldr)
- [What we're shipping](#2-what-were-shipping-the-product-in-one-screen)
- [Architecture (data plane + control plane)](#3-architecture)
- [Stack picks by component](#4-stack-picks-by-component)
- [The differentiator wager](#5-the-differentiator-wager)
- [Unit economics](#6-unit-economics-honest-version)
- [1-week build plan](#7-1-week-build-plan-day-by-day)
- [Verification & demo plan](#8-verification--demo-plan)
- [Explicit deferrals (v2/v3)](#9-explicit-deferrals)
- [Risks & mitigations](#10-top-risks--mitigations)
- [Path to scale](#11-path-to-scale-1-host--millions-of-vms)
- [Open questions for Vukasin](#12-open-questions-for-vukasin)
- [Reference: file map](#13-reference-research-file-map)

---

## 1. TL;DR

**DaytoNah is a sandbox cloud. Firecracker microVMs on Scaleway Elastic Metal bare metal. Polyglot stack — Bun for control-plane and edge, Go for host/in-VM agents, Rust for the UFFD handler. The differentiator is sub-200 ms resume time via memfile content-addressed storage + lazy UFFD paging.**

In v1 we ship: provision, run, snapshot, resume, archive, expose, SSH, browser-terminal, exec, file ops, web dashboard, CLI, typed SDK, public HTTPS proxy, two volume tiers (snapshot-backed + Scaleway-SBS-backed), single-region (Scaleway PAR2), real deploy.

We do NOT ship in v1: live migration, multi-region, GPU sandboxes, custom user templates with full user control of the build, distributed block storage, multi-attach volumes. These are pencilled in for v2/v3 with explicit triggers.

Per-1 GB-microVM unit cost at 80% packing on `EM-I620E-NVME` with SMT off: **~€2.45/microVM-month**, vs E2B's listed equivalent ~€67/microVM-month → **~27× cheaper substrate cost**, before our markup.

---

## 2. What we're shipping (the product in one screen)

```
DaytoNah API:
  POST   /v1/sandboxes              -> create sandbox from template
  GET    /v1/sandboxes/:id          -> state, ports, ssh info
  POST   /v1/sandboxes/:id/exec     -> run command, stream output (WS)
  POST   /v1/sandboxes/:id/files    -> upload
  GET    /v1/sandboxes/:id/files/*  -> download
  POST   /v1/sandboxes/:id/snapshot -> snapshot
  POST   /v1/sandboxes/:id/restore  -> resume from snapshot
  POST   /v1/sandboxes/:id/clone    -> clone from snapshot
  POST   /v1/sandboxes/:id/stop     -> stop (paid less while stopped)
  POST   /v1/sandboxes/:id/archive  -> offload to cold storage
  POST   /v1/sandboxes/:id/expose   -> public HTTPS endpoint
  DELETE /v1/sandboxes/:id

  POST   /v1/templates              -> register a template
  POST   /v1/volumes                -> persistent volume

  GET    /v1/usage, /v1/billing, /v1/audit-log
  GET    /v1/sandboxes/:id/events   -> WS event stream

Dashboard (Next.js / Vite + React):
  - Org / API keys / billing / usage
  - Sandboxes list with live status
  - Browser terminal (web PTY over WSS)
  - Snapshot tree
  - Logs viewer
  - Public-link manager

CLI (`dnah`, Bun --compile, single binary):
  dnah sandbox create / exec / cp / ssh / snapshot / archive / expose
  dnah template list / build
  dnah login / orgs

SDK:
  TypeScript (npm: @dnah/sdk)
  Python (pypi: daytonah) — auto-gen from OpenAPI
```

**The user sees:** a Daytona/E2B-class API + dashboard, that boots sandboxes in <1 s and resumes paused sandboxes in <200 ms.

---

## 3. Architecture

### 3.1 Data plane (sandbox lifetime)

```
                        DaytoNah Data Plane
                        ===================

   user / agent
        |
        v
[ Cloudflare DNS (DNS-only) ] --- *.sb.daytonah.com ---> wildcard A/AAAA
        |
        v
+----------------------------+
|   Edge Proxy fleet         |    Bun + Bun.serve, single wildcard cert via DNS-01
|   (3+ Scaleway boxes,      |    SNI demux: <sandboxId>-<port>.sb.daytonah.com
|    Caddy v2 in front for   |    HMAC token validation (default-private)
|    on-demand TLS edge)     |    Routes to host:VM:port via WireGuard mesh
+-------------+--------------+
              |
              v   (WireGuard mesh, IPv6 ULA fd:da::/48)
+----------------------------+
|   Compute Host             |    Scaleway EM-I620E-NVME (or I320E)
|   - Linux 6.18+ (KSPP)     |    SMT off (security per 08)
|   - Firecracker v1.14.x    |    XFS reflink=1 on NVMe
|   - Host Agent (Go)        |    - manages local Firecracker pool
|   - UFFD Handler (Rust)    |    - lazy page-fault server, NVMe + obj-store backed
|   - WireGuard endpoint     |    - tc-redirect-tap netns per VM
|   - desync chunker         |    - peer-cache for image chunks
+-------------+--------------+
              |
              v   (vsock, CID = vm_short_id+100, port 8000, gRPC)
+----------------------------+
|   Microvm (Firecracker)    |    pre-warmed memfile + REAP prefetch
|   - vmlinux (stripped)     |    UFFD-restored memory
|   - rootfs (ext4 raw)      |    routed /32 IPv4 + /128 IPv6
|   - in-VM agent (Go)       |    handles exec / file / port-register / web-PTY
|   - tenant workload        |    no sshd by default (web-PTY via vsock)
+----------------------------+

Storage flows:
  - Image chunks:   desync → Scaleway Object (One-Zone-IA) → host CAS → reflink to VM rootfs
  - Snapshot blobs: VM pause → memfile delta + vmstate → CAS chunks → Object Storage
  - Resume:         Object → host NVMe → mmap base + UFFD diff + REAP prefetch → VM resumes
  - Persistent vol: local NVMe sparse file + async snapshot to Object (default tier)
                    OR Scaleway SBS attached + virtio-blk passthrough (premium tier)
```

### 3.2 Control plane

```
                     DaytoNah Control Plane
                     ======================

[ User / SDK / CLI / Dashboard ]
              |
              v   HTTPS, JWT (dashboard) or API key (programmatic)
+------------------------------+
| Public API (Bun + Hono)      |   3+ replicas behind Scaleway LB
| - /v1/sandboxes, /v1/...     |   OpenAPI spec authoritative
| - WS events                  |
| - Auth + rate limit + audit  |
+--------------+---------------+
               |
               v
+-------------------------------+         +----------------------------+
| Postgres (Scaleway Managed)   |<------->| Background workers (Bun)   |
| - sandboxes, hosts, snapshots |         | - Scheduler                |
| - audit_events (partitioned)  |         | - Reconciler (5s loop)     |
| - idempotency_keys            |         | - Warm-pool controller     |
| - billing_events              |         | - Snapshot-tier daemon     |
| - api_keys, orgs, users       |         | - GC / orphan cleanup      |
+-------------------------------+         | - Billing rollup           |
               |                           +----------------------------+
               |
               v   LISTEN/NOTIFY  +  HTTP control RPCs over WireGuard
+-------------------------------+
| Host Agent (Go) on every box  |   per-host registry, heartbeat 5s
| - Firecracker process supervisor      health = (last_hb < 20s) AND probe-OK
| - Local CAS + UFFD handler manager
| - TAP/netns/iptables manager
| - vsock relay to in-VM agent
+-------------------------------+
```

**Key control-plane invariants:**
- Postgres is the only durable state store. No etcd, no Corrosion in v1.
- Every state-mutating API call requires an idempotency key (Stripe-style).
- Reconciler is the safety net: every 5 s, walk DB and host state, reconcile differences.
- Heartbeat freshness is 20 s; missed heartbeats demote a host to `quarantined` and trigger sandbox `Lost` flagging.

---

## 4. Stack picks by component

| Component | Language | Why | Research |
|---|---|---|---|
| Edge proxy (HTTPS/WSS) | **Bun** + Hono | `Bun.serve` is genuinely good at 10k+ conns; wildcard cert sidesteps SNI-callback wart | 04, 05 |
| TLS automation in edge | Caddy v2 | `tls.dns.cloudflare` for DNS-01 wildcard; one cert covers `*.sb.daytonah.com` | 03, 05 |
| Control-plane API | **Bun** + Hono + Drizzle | TypeScript end-to-end; good Postgres clients; OpenAPI gen | 04, 07 |
| Background workers | **Bun** | Same codebase; Bun.serve fine for internal HTTP | 04, 07 |
| Host agent | **Go** | `mdlayher/vsock` native; `firecracker-go-sdk` (despite stale upstream); 5 MB binary; mature syscall ergonomics | 01, 04 |
| In-VM agent | **Go** | `bun build --compile` floors at 50 MB; we need 5 MB; vsock + small-binary requirements | 03 (envd reference), 04 |
| **UFFD handler** | **Rust** | Tight latency budget for page faults; Firecracker reference handler is Rust; memory-safe operation on guest mmap | 01, 06d |
| Image/CAS chunker | **Go** wrapping `desync` (Rust lib via FFI, or shell out) | `desync` is the standard | 06d |
| CLI | **Bun** + `bun build --compile` | Single binary distributed via `npm`/`brew` | 04 |
| TypeScript SDK | **Bun**-published, plain TS | Auto-generated from OpenAPI | 04 |
| Python SDK | Auto-generated | Auto-gen from OpenAPI | 07 |
| Dashboard | Vite + React (or Next.js for SSR) | Standard | — |
| State store | **Postgres** (Scaleway Managed) | LISTEN/NOTIFY, jsonb, transactions, mature ops | 07 |

**Net Bun footprint:** Edge proxy + Control-plane API + Background workers + CLI + SDKs. **Net Go footprint:** Host agent + In-VM agent + CAS chunker glue. **Net Rust footprint:** UFFD handler.

This is the honest answer. Bun-everywhere fails on physical constraints (binary size, vsock support, page-fault tail latency). Bun gets 5 of 8 components plus all the user-facing surface — roughly 70% of the codebase by volume.

---

## 5. The differentiator wager

**Most sandbox clouds resume in 200–400 ms (E2B, Modal). DaytoNah targets <100 ms p50 / <200 ms p99.**

The bet rests on four mechanisms (research file 06d):

1. **Per-template base memfile** — kernel + libc + base process pages shared across all sandboxes from the same template; never re-loaded per VM.
2. **Page-content-addressed diff memfile** — only the bytes that diverge from base; dedup yields ~10× shrinkage.
3. **UFFD lazy resume** — memory pages loaded on first access, not up front. Most pages of a 2 GB memfile are never touched in a short-lived sandbox.
4. **REAP-style prefetch** — record-replay of access traces from prior resumes; pre-page the known-hot 64 MB before letting the guest run.

This is **5 days of focused Rust work in week 1** for the UFFD handler and page-CAS engine. It is the single highest-leverage piece of week-1 engineering. If this lands, every product decision downstream feels different — agents spinning up 100 sandboxes per second is qualitatively different from 5 per second.

If this doesn't land, we ship at parity with E2B (~150 ms resumes). Still a real product, but the differentiation thins.

**Plan: build it. The cost of losing the wager is "we ship at parity"; the cost of not trying is "we never differentiate."**

---

## 6. Unit economics (honest version)

### Substrate cost per 1 GB-microVM-month

The high-density box: **`EM-I620E-NVME`** — 64c/128t EPYC 8534P Siena, 576 GB DDR5, 7.68 TB NVMe, 25 Gbps, **€599.99/month** list (Scaleway 2026).

After security-mandated SMT-off (08):
- Effective cores: **64** (was 128 with SMT).
- Effective RAM: 576 GB. Reserve 16 GB for host kernel + agents → **560 GB** available for VMs.

Memory-bound packing (most realistic for sandbox workloads):
- 1 GB microVMs: **560 / 1 = 560 max**, target 80% packing = **448 active 1-GB sandboxes per host**.
- 2 GB microVMs: 280 / 80% = **224 active**.
- 4 GB microVMs: 140 / 80% = **112 active**.

CPU-bound packing with 4:1 overcommit:
- 64 effective cores × 4 = **256 vCPUs schedulable**. Most workloads idle most of the time, so this is plenty for 448 1-vCPU 1-GB sandboxes.

### Cost per microVM-month (substrate only)

| Sandbox size | Per-host capacity (80%) | €/sandbox-month |
|---|---|---|
| 1 vCPU / 1 GB | 448 | **€1.34** |
| 1 vCPU / 2 GB | 224 | **€2.68** |
| 2 vCPU / 4 GB | 112 | **€5.36** |
| 4 vCPU / 8 GB | 56 | **€10.71** |

After SMT-off correction the smaller box (`EM-I320E-NVME`, 24c/48t EPYC 8224P, 192 GB DDR5, €299.99/mo) gives:
- 24 effective cores, 184 GB available RAM.
- 1 GB microVMs: 184 × 0.8 = **147 active**, **€2.04 each**.

Use the smaller box for early ramp (cheaper to fill); workhorse the larger box once we have ~50 sandboxes.

### Plus storage + egress + ops overhead

Rough monthly per-sandbox costs at modest customer pull patterns:

| Tier | Compute | Object storage | Egress | DB / control plane | Total |
|---|---|---|---|---|---|
| 1 GB stopped (in archive) | €0 | €0.01 | €0 | €0.001 | **~€0.01** |
| 1 GB running, low I/O | €1.34 | €0.02 | €0.01 | €0.005 | **~€1.37** |
| 1 GB running, heavy I/O | €1.34 | €0.05 | €0.50 | €0.005 | **~€1.90** |
| 4 GB running (typical AI agent) | €5.36 | €0.10 | €0.50 | €0.01 | **~€5.97** |

### Compared to competitors (publicly listed pricing)

- **E2B** lists their always-on 2 vCPU/4 GB sandbox at ~$73/month equivalent. Our substrate cost: **€5.36**. Headroom for ~13× markup before we match their price.
- **Modal** prices on second-of-compute, not month; rough equivalent ~$35/month for similar sustained workload.
- **Daytona** sells dev environments at ~$15–30/seat/month with their own backing infra.

**Conclusion:** even after a generous markup for ops, support, and margin, DaytoNah ships at ~3–10× lower price than the listed comparables. This is the financial differentiator alongside the technical one.

---

## 7. 1-week build plan (day-by-day)

This is calibrated for one engineering lead full-time with focused execution. It is aggressive but reachable if we don't sandbag the deferrals.

### Pre-flight (day 0, evening)

- Provision 2 × Scaleway `EM-I320E-NVME` in PAR2 (cheaper for early dev).
- Provision Scaleway Managed Postgres (small tier).
- Provision Scaleway Object Storage buckets (`dnah-cas-par2`, `dnah-glacier-par2`, `dnah-public-par2`).
- Provision Backblaze B2 bucket (`dnah-dr-b2`).
- Set up Cloudflare DNS for `daytonah.com`, `*.sb.daytonah.com`, `api.daytonah.com`, `app.daytonah.com`.
- Provision a small Scaleway Instance for the edge proxy (will scale later).
- Repo skeleton, CI on GitHub Actions, `.envrc`/secrets via Scaleway Secret Manager.

### Day 1 — runtime baseline

- Install Linux 6.18+ on both boxes via Scaleway cloud-init bootstrap (workaround per 02 — supplied OS image + post-install script that swaps in our kernel + agents).
- Apply KSPP + lockdown sysctls, disable SMT, configure cgroupsv2.
- Install Firecracker v1.14.4 and `jailer` from upstream binaries.
- Manually boot one Firecracker VM with a stock Ubuntu rootfs to validate KVM + virtio-net + virtio-block work.
- Hand-build a vmlinux: minimal config, no modules, no initrd, virtio-block + virtio-net + vsock built in.
- Manual snapshot + resume test to confirm the host can do it. Time it.
- **Deliverable:** "ssh into a Firecracker VM via host TAP" works end-to-end on both boxes.

### Day 2 — host agent + control plane skeleton

- Bootstrap Bun control-plane repo: Hono routes, Drizzle migrations for `sandboxes`, `hosts`, `templates`, `audit_events`, `idempotency_keys`, `api_keys`, `orgs`. Postgres migrations land.
- Bootstrap Go host-agent repo: Firecracker process supervision via `firecracker-go-sdk`, vsock listener, gRPC over WireGuard control plane.
- Wire WireGuard mesh between control plane (running on a Scaleway Instance) and the two hosts.
- Implement `POST /v1/sandboxes` end-to-end: pick a host (single-host scheduler stub), tell host agent to start, return a sandbox id.
- **Deliverable:** `curl POST /v1/sandboxes` boots a Firecracker VM on a host and returns its IP.

### Day 3 — UFFD handler + snapshot/resume (the wager)

- Bootstrap Rust UFFD handler crate. Use the Firecracker upstream `uffd_handler` example as the starting point.
- Implement chunk store: BLAKE3-named pages on local NVMe, RocksDB index `(snapshot_id, page_offset) → chunk_hash`.
- Implement `desync`-style FastCDC chunker for image distribution (Go side).
- Implement page-CAS for memfiles: take a snapshot, walk the memfile in 4 KB pages, dedupe, write chunks, write manifest.
- Implement resume: load manifest, build UFFD region, register handler.
- Add REAP prefetch: record access trace on resume, replay on next resume.
- Benchmark cold start, snapshot, and resume times for 1 GB and 2 GB sandboxes. **Target: resume p50 <100 ms.**
- **Deliverable:** snapshot + resume API works end-to-end with sub-200 ms resume.

### Day 4 — networking + edge proxy

- Implement per-VM netns + tc-redirect-tap on the host agent. Allocate IPv4 from `100.64.0.0/16` per host, IPv6 ULA `fd:da::/48` with embedded tenant/host/vm bits.
- nftables egress rules: deny RFC1918, link-local, port 25; per-tenant token bucket via Firecracker rate limiter + tc HTB.
- Edge proxy: Bun service that takes wildcard `*.sb.daytonah.com`, reverse-proxies to host:VM:port via WireGuard. Caddy v2 fronts for TLS via DNS-01 wildcard.
- HMAC shareable-link tokens, default-private public ingress.
- Web-PTY over WSS via vsock-to-in-VM-agent (no sshd in image).
- File upload/download endpoints using vsock-tunneled HTTP.
- **Deliverable:** `https://<sandboxId>-3000.sb.daytonah.com/` loads from a sandbox web server. Browser terminal works in dashboard.

### Day 5 — templates, persistent volumes, archive

- Template build pipeline: a base `dnah-base-ubuntu-26.04` template, OCI → ext4 via `mkfs.ext4 -d` from `docker export`, kernel + rootfs + memfile bundled, content-addressed in CAS, registered in DB.
- Add 2–3 popular templates: `dnah-python3.13`, `dnah-node24`, `dnah-dev-tools` (with build essentials, git, curl, etc.).
- Persistent volume API (snapshot tier only — Scaleway SBS tier left for later): per-VM second virtio-blk backed by sparse file on host XFS, snapshotter daemon copies via reflink + uploads chunks to object storage.
- Archive flow: stop sandbox, persist memfile + diff disk to object storage, free host slot, mark `Archived` in DB; rehydrate API restores it.
- **Deliverable:** create-from-template, persistent volume attach, archive, rehydrate all work.

### Day 6 — control-plane completion, dashboard, CLI, SDK

- Scheduler: filter+score + K-of-N (K=8 for early scale) + optimistic-CC commit. Template affinity in scoring.
- Reconciler loop (5 s cadence) — verify all known sandboxes are alive; mark `Lost`/`Orphaned` as needed.
- Warm pool controller with EWMA forecast for 2–3 popular templates.
- Billing event emission (vm-running-seconds × size).
- Dashboard (Vite + React, single-page): orgs, sandboxes list with live status, browser terminal, snapshot tree, public-link manager.
- CLI (`dnah`, `bun build --compile` to single binary): create/exec/cp/ssh/snapshot/expose, login, orgs.
- TypeScript SDK published to npm scoped under `@dnah/sdk`. Python SDK auto-generated from OpenAPI.
- **Deliverable:** dashboard live at `app.daytonah.com`, CLI works, SDKs installable.

### Day 7 — verification, hardening, deploy, docs

- Verification suite: spin up 50 sandboxes in a script, exercise create/exec/snapshot/resume/archive/expose, measure p50/p99 timings, assert no leaks (orphan VMs, orphan TAPs, orphan chunks).
- Chaos test: kill a host agent — sandboxes survive (transient unmanaged), reconciler reports correctly when agent restarts.
- Load test: 100 concurrent `POST /v1/sandboxes` — verify scheduler doesn't deadlock, idempotency holds.
- Security pass: verify nftables egress denies, IMDS blocked, SMT off, kernel lockdown active. Run `lynis` on a host.
- Deploy: lock CD on `main` branch with tagged release; control plane on a 3-replica Scaleway Instance group behind LB; edge proxy on 3 boxes.
- Docs: `setup.md` (run-from-empty), `architecture.md` (this file abridged), `security.md` (08 abridged), `api-reference.md` (OpenAPI), `gaps.md` (the v2 deferrals + path-to-finish).
- **Deliverable:** the system works at `https://app.daytonah.com`, CLI ships from `https://github.com/kortix/daytonah/releases`, the demo flows pass.

### Slack budget
Day 7 is intentionally hardening + deploy. If something slips earlier, day 7 absorbs. If everything tracks, day 7 also reads as "buffer" for the post-week fixes.

---

## 8. Verification & demo plan

A reviewer should be able to:

1. **Sign up + provision an API key** via the dashboard.
2. **Create a sandbox from CLI** in under 1 second, with a public HTTPS endpoint:
   ```
   $ dnah sandbox create --template dnah-python3.13 --expose 8000
   sandbox_id: sbx_01J... 
   public_url: https://sbx-01j...-8000.sb.daytonah.com
   ssh_url: web-pty in dashboard or `dnah sandbox ssh sbx_01J...`
   ```
3. **Run code in it** via `dnah sandbox exec sbx_01J... -- python -m http.server 8000` and watch the public URL serve.
4. **Snapshot it** via `dnah sandbox snapshot sbx_01J...` (sub-second).
5. **Stop it**, watch billing tick down to "stopped" rate.
6. **Resume it** via `dnah sandbox start sbx_01J...` — measure resume time, confirm <200 ms.
7. **Archive it** — see it leave host, see the cold-storage event in the audit log.
8. **Restore it from archive** — see it land on a (possibly different) host within seconds.
9. **Browser terminal** in dashboard works for a live sandbox.
10. **Script: create 100 sandboxes, exec, snapshot, archive, restore, delete** — should pass clean with no orphans (verified by reconciler reports).

Plus repo includes a `verify.sh` that runs the above headlessly against a deployed environment and reports timings.

---

## 9. Explicit deferrals

These are the things we explicitly DO NOT ship in v1. Each has a trigger and a documented v2/v3 plan.

| Deferral | Why deferred | Trigger | v2/v3 plan |
|---|---|---|---|
| Live VM migration | Firecracker doesn't support upstream | First multi-host migration UX request | Switch to Cloud Hypervisor for that workload class |
| GPU sandboxes | Firecracker GPU/PCIe paused 2025 | First paying GPU customer | Parallel Cloud Hypervisor stack with VFIO passthrough |
| Multi-region | Single PAR2 sufficient v1 | Latency complaints from non-EU users | Open AMS or Latitude.sh IAD; per-region control plane + thin global plane |
| Custom user templates | Build pipeline requires user trust | Real customer ask | Build sandboxed template-builder, signed images via cosign |
| Distributed block storage (Ceph, LINSTOR) | Local NVMe + snapshot covers 95% | When SBS premium tier hits cost ceiling | LINSTOR over DRBD with 3-node quorum |
| Multi-attach volumes | Single-attached invariant simplifies design | Real customer ask | Switch to LINSTOR or RBD with watcher locks |
| Diff snapshots in Firecracker | Still developer-preview upstream | Upstream stabilization | Adopt when v1.16+ blesses it |
| Cross-AZ failover for premium volume tier | Scaleway SBS is single-AZ | Real customer ask | DRBD-over-SBS or LINSTOR |
| OCI image compatibility (push-Dockerfile) | Out of scope week-1 | First "I have a Dockerfile" request | Wrapper that converts OCI → ext4 on our build host |
| Anycast / BGP for DDoS resilience | Single-region in v1 | First serious DDoS event | Cloudflare Spectrum or own ASN + anycast |
| LUKS per-tenant rootfs | Firecracker boundary IS the trust boundary | Compliance customer (HIPAA, SOC2 with strict at-rest) | Per-tenant key envelope via Scaleway KMS |
| CSAM hash matching | Legal review needed (NCMEC) | First abuse report | Implement Microsoft PhotoDNA at storage write path |
| Dragonfly P2P image distribution | Object storage + peer-cache enough for 100s of hosts | Host count >500 | Stand up Dragonfly scheduler + per-host daemons |

This list is the v2/v3 backlog. Every entry has a trigger so we don't pre-build for hypotheticals.

---

## 10. Top risks & mitigations

| # | Risk | Probability | Mitigation |
|---|---|---|---|
| 1 | UFFD handler bug causes guest hang | Medium | Hard watchdog in host agent (kill+respawn within 2s). Extensive fault-injection in verify.sh. |
| 2 | Scaleway PAR2 outage takes us offline | Medium | Documented in SLA. v2 multi-region. B2 mirror for irreplaceable artifacts. |
| 3 | Resume time misses <200 ms target | Medium | If we land at parity with E2B (~200ms) we're still competitive. Worst case: ship that, harden UFFD post-launch. |
| 4 | Bun memory leak in long-running daemon | Low-Medium | Daily systemd restart of control-plane workers; metrics on RSS; switch to Node if it bites. |
| 5 | Scaleway capacity stockout on EM-I620E | Medium | Pre-reserve hosts; multi-zone fallback; Hetzner AX162 as Plan B with one-week port-over plan. |
| 6 | Tenant cryptominer evades CPU caps | High | cgroup hard caps + anomaly detection; auto-suspend on sustained 100% CPU + outbound to mining pools (block list); ToS allows account termination. |
| 7 | Public ingress DDoS | Medium | Cloudflare Spectrum DNS-only fronting; per-token rate limit at edge; default-private. |
| 8 | Postgres becomes scheduler bottleneck | Low (at v1 scale) | Documented in 07. Cliff at ~100k VMs; mitigation = per-region Postgres shard. |
| 9 | KVM/Firecracker zero-day | Low (2024–2026 history is clean) | 72h patch SLO. Subscribe to firecracker-microvm/firecracker security advisories. |
| 10 | Scaleway custom-OS-image limitation breaks our bring-up flow | Medium | Documented workaround (cloud-init Ubuntu + post-install custom kernel install). Tested in pre-flight. |

---

## 11. Path to scale (1 host → millions of VMs)

| Milestone | What changes |
|---|---|
| **1 host** | Single host, single control plane on the same box. Works for dev / pre-customer. |
| **5 hosts** | Control plane moves to Scaleway managed Postgres + 1 control-plane Instance. WireGuard mesh. Full edge proxy fleet. |
| **50 hosts** | All v1 design pieces in steady state. Single PAR2 region. Postgres at < 5% utilization. |
| **500 hosts** | Postgres logical replicas for read-heavy paths (audit log queries, list APIs). Dragonfly P2P stood up. Scheduler latency monitored. |
| **5,000 hosts** | Per-region control plane shards (PAR2, AMS, WAW each its own DB + scheduler). Global plane handles cross-region ops + billing. Edge proxy auto-scales. |
| **50,000 hosts** | Multi-region active-active. Anycast for `*.sb.daytonah.com`. Per-region scheduler shards within each region. Object storage at PB scale → consider self-hosted SeaweedFS. |
| **500,000+ hosts** | Per-region per-cell architecture (a la AWS cells). Postgres sharded by org_id. Control-plane code path-by-path tuned. We are now at "Fly.io scale." |

The architecture **does not require fundamental rewrite** to cross any of these cliffs — only configuration changes and additional sharding. The core invariants (Postgres-as-state, per-host agent, Firecracker as runtime, UFFD handler) hold throughout.

---

## 12. Open questions for Vukasin

These are decisions we should make explicitly before week 1 kicks off:

1. **Brand domain:** confirm `daytonah.com` is the live domain or pick the actual production one. Sandbox subdomain pattern: `*.sb.daytonah.com` OK?
2. **Pricing model:** per-second compute (Modal-style) vs per-hour (E2B-style) vs per-minute hybrid? This decides the billing rollup cadence.
3. **Default sandbox tier sizing:** `1 vCPU / 1 GB / 10 GB ephemeral` as the free / cheapest tier?
4. **First customer profile:** AI agents (most of them are short-lived high-burst), dev environments (long-lived idle), CI runners (medium-lived high-burst)? This biases warm-pool sizing and pricing.
5. **Geo posture:** EU-only at launch (Scaleway PAR2 only) and US later, OR US-from-day-one via Latitude.sh in parallel? US adds ~3 days of work.
6. **Login auth:** GitHub OAuth, Google OAuth, both, magic link?
7. **Billing integration:** Stripe at launch or invoiced manually for early customers?
8. **Trial credits:** how generous? Affects abuse risk.
9. **Acceptable downtime in launch week:** if we ship Friday and discover a UFFD bug Saturday, do we hot-patch or roll back to non-UFFD resume?
10. **Open-source posture:** any pieces OSS'd at launch (CLI, SDKs, in-VM agent reference)? Or all-closed v1 and decide later?

---

## 13. Reference: research file map

| File | What it covers |
|---|---|
| [01-firecracker-deep.md](01-firecracker-deep.md) | Firecracker internals, snapshot/UFFD, boot opt, density, CVEs, forkable code, weaknesses + alternatives |
| [02-scaleway-and-bare-metal.md](02-scaleway-and-bare-metal.md) | Scaleway Elastic Metal SKUs, KVM, networking, GPU path, alt providers (Hetzner / Latitude / OVH), unit economics |
| [03-oss-landscape-and-competitors.md](03-oss-landscape-and-competitors.md) | Daytona / E2B / CubeSandbox / Modal / Kata / Cloud Hypervisor / Nomad — fork vs glue vs build, license traps |
| [04-bun-for-systems.md](04-bun-for-systems.md) | Bun maturity, --compile, vsock/FFI, perf, comparison vs Go/Rust per component |
| [05-networking.md](05-networking.md) | Per-VM netns, IPv6 plan, abuse controls, edge proxy + TLS, SSH, vsock, multi-tenant isolation |
| [06-storage-images-snapshots.md](06-storage-images-snapshots.md) | XFS+reflink, template format, snapshot tiering hot→cold, persistent vols, GC, cost model |
| [06b-distributed-block-storage.md](06b-distributed-block-storage.md) | Ceph / LINSTOR / Longhorn / JuiceFS / SBS / NBD — persistent volume durability options |
| [06c-object-storage-backends.md](06c-object-storage-backends.md) | Scaleway / R2 / B2 / Garage / SeaweedFS / Tigris — egress cost models, lifecycle, latency |
| [06d-cas-and-image-distribution.md](06d-cas-and-image-distribution.md) | FastCDC + BLAKE3 + Casync + Dragonfly + memfile dedup + UFFD handler architecture |
| [07-control-plane-scheduler.md](07-control-plane-scheduler.md) | Topology, Postgres-as-state, scheduler algo, warm pools, reconciler, scaling cliffs |
| [08-security-threat-model.md](08-security-threat-model.md) | Jailer + KVM hardening + SMT off + SSRF + abuse + IR runbooks + patch SLOs |
| [08b-isolation-boundary-and-escape-classes.md](08b-isolation-boundary-and-escape-classes.md) | Realistic escape-class taxonomy with blast radius; KVM/Firecracker CVE history (incl. Project Zero); 7-layer defense-in-depth picture; snapshot-restore-specific threats; the honest customer-facing isolation message; 35-control production checklist |
| [09-cubesandbox-deep-dive.md](09-cubesandbox-deep-dive.md) | TencentCloud/CubeSandbox (Apache-2.0) repo deep-dive — what to lift (CubeVS eBPF networking, link-local IP, Buildkit, E2B SDK compat), reconsider (Cloud Hypervisor as VMM), defer (PVM kernel, containerd shim) |
| [10-vmm-honest-comparison.md](10-vmm-honest-comparison.md) | Honest VMM comparison (FC vs CH vs crosvm vs gVisor vs Hyperlight vs QEMU vs Kata): verifies the "5 ms FC" claim (real but for 128 MB VMs without UFFD), decodes why CH exists OSS (Intel-led multi-vendor), confirms CH for v1 with FC as 1-day-swap fallback |
| [11-cloud-hypervisor-deep.md](11-cloud-hypervisor-deep.md) | Operational reference for the chosen v1 VMM: CH architecture, UFFD restore (`memory_restore_mode=ondemand`), live migration mechanics, VFIO+NVIDIA GPUDirect, hot-plug, Landlock sandbox (FC doesn't have), CVE-2026-27211 lessons, version-compat constraints, day-1 boot config |

Total research corpus: ~100,000+ words across 15 files.

---

## 14. The bet, in one paragraph

DaytoNah is a Daytona/E2B/Modal-class sandbox cloud built on Scaleway bare metal with Firecracker microVMs, with a polyglot stack (Bun for the user-facing surface, Go for hosts and in-VM, Rust for the page-fault hot path) chosen by physical constraints rather than language preference. The architecture is conservative on every axis except one: we put real engineering hours in week 1 into a custom UFFD handler with content-addressed memfile dedup and REAP prefetch, so resume time lands sub-200 ms. Every other decision is the boring-correct one. We deploy single-region, ship a real product, and scale by configuration changes from there. The substrate is ~10× cheaper per microVM-month than the listed comparables, leaving room for a healthy markup and a healthy margin. In one week we ship the system the trial brief asks for, plus the differentiator the brief implies the bar wants.

---

## 15. v1.1 — plan deltas after the CubeSandbox deep-dive (file 09)

After reading the TencentCloud/CubeSandbox repo (Apache-2.0, production-validated, hits 60 ms cold start / 5 MB overhead), the following targeted changes apply. **None of these change the 7-day shape; they substitute better choices into specific days.** Full reasoning in `09-cubesandbox-deep-dive.md`.

### 15.1 VMM choice: Firecracker → Cloud Hypervisor (committed, see file 11)

**Old plan:** Firecracker v1.14.4+ as the VMM.
**New plan:** **Cloud Hypervisor v51.1** as the v1 VMM, Firecracker as Plan B.
**Why (full operational reference in `11-cloud-hypervisor-deep.md`):** CubeSandbox proves CH can hit 60 ms cold start with <5 MB overhead — same as FC. CH gives us **live migration** (brief req), **GPU/VFIO passthrough with NVIDIA GPUDirect P2P** (brief req), ACPI hot-plug, Windows guests, **Landlock filesystem sandbox** (FC has no equivalent), and **multi-vendor governance** (Intel/Microsoft/IBM/Tencent vs AWS-controlled FC). UFFD restore (`memory_restore_mode=ondemand`) is supported natively. vsock + I/O throttling are literally lifted from FC code (porting our work either way is trivial).
**Decision protocol:** Day 1–2 of week 1, benchmark CH cold start in our actual setup. Pass: <100 ms p50 cold + <150 ms p50 snapshot resume with UFFD. Fail → swap to FC and re-defer migration + GPU.
**Migration cost if we pick CH:** 0 days net — CH and FC share rust-vmm crates and our host agent abstracts the VMM. 1-day swap path documented.
**Known operational constraints (from file 11):** snapshot/migration NOT compatible across CH MAJOR versions → 6-week host-upgrade windows with drain via live migration. VFIO devices not snapshottable (yet) → GPU sandboxes don't support snapshot/migration in v1.5. SEV-SNP currently MSHV-only on CH (KVM path coming) — Confidential Sandbox tier deferred until KVM SEV-SNP lands.

### 15.2 Networking: replace homebrew design with CubeVS lift

**Old plan (file 05):** tc-redirect-tap + nftables, routed /32 IPv4 + /128 IPv6 per VM, embedded tenant bits.
**New plan:** **fork the three CubeVS BPF programs** (`from_cube`, `from_world`, `from_envoy`) + the XDP filter, write our own thin Go control library that fits our host agent. **Adopt the link-local-IP-for-all-sandboxes pattern** (`169.254.68.6` sandbox / `169.254.68.5` gateway, distinguished by TAP ifindex in BPF maps).
**Why:** CubeVS is genuinely better — kernel-space data path, stateful conntrack with proper TCP state machine, LPM-trie CIDR policy per sandbox in BPF, collision-safe SNAT pool. The link-local-IP trick eliminates IP allocation, ARP scaling, and IP exhaustion entirely.
**License:** Apache 2.0, attribution required, contagion-free.
**Effort delta:** **−1 day** on Day 4 (their BPF code is the hard part, already done) + 0.5 day to write the Go control wrapper.

### 15.3 Template builder: mkfs.ext4 → Buildkit

**Old plan:** OCI → ext4 via `mkfs.ext4 -d` from `docker export`.
**New plan:** **Buildkit** as the template rootfs builder. Layer caching, concurrent execution, Dockerfile / Bake / custom frontend support, OCI-registry-native.
**Why:** CubeSandbox uses Buildkit and the ergonomics are markedly better for the rebuild-on-template-change loop.
**Effort delta:** **+0.5 day** on Day 5 to integrate Buildkit; recovers value within the first week of template iteration.

### 15.4 Public API surface: E2B-SDK-compatible primary

**Old plan:** our own `/v1/sandboxes/...` REST API + custom `@dnah/sdk`.
**New plan:** **E2B SDK compatibility as the primary user-facing API.** Our own `@dnah/sdk` ships as the "premium features" SDK (snapshot management, archive, custom templates, billing endpoints) layered on top.
**Why:** Every existing E2B customer becomes a 1-line PR change to switch to DaytoNah. Pre-existing SDK ecosystem (Python `e2b-code-interpreter`, JS `@e2b/code-interpreter`, LangChain integration, LlamaIndex integration) all work for free. Zero-marketing-spend distribution: "Drop-in for E2B at 1/10th the cost" sells itself.
**Effort delta:** **+0.5 day** on Day 6 to map endpoints to E2B's contract and validate with their Python SDK.
**Caveat:** we still publish our own SDK for premium features; we just don't make customers switch SDKs to start.

### 15.5 Differentiator wager: stronger requirement

**Old plan target:** <100 ms p50 / <200 ms p99 resume.
**New plan target:** **<50 ms p50 / <150 ms p99 resume.**
**Why:** CubeSandbox publishes 67 ms avg / 90 ms p95 at 50 concurrency. To claim real differentiation, our UFFD + memfile-CAS bet (06d) needs to land below their numbers. If we tie or lose, we lose the wager — and we need to re-frame around other axes (EU sovereignty, managed SaaS, faster product iteration via Bun stack).
**Effort delta:** **0 days** — this is a bar move, not extra work.

### 15.6 Master plan §9 deferrals updated

If we adopt Cloud Hypervisor (15.1), the following deferrals become **near-term roadmap items**, not v1 deferrals:
- ~~Live VM migration~~ → CH supports it natively; v1.5 product feature (extra UX work to expose it).
- ~~GPU sandboxes~~ → CH has VFIO passthrough; v1.5 product feature once we have GPU bare-metal SKUs.

Net: master plan §9 shrinks by 2 deferrals.

### 15.7 New v2/v3 backlog items from CubeSandbox

| Item | What | Trigger |
|---|---|---|
| **PVM kernel evaluation** | Tencent's nested-virt-on-any-cloud-VM kernel — would let DaytoNah deploy on AWS/GCP/Azure VMs without bare-metal contracts | First "deploy in my AWS VPC" enterprise ask, OR geographic expansion outside Scaleway |
| **CubeShim equivalent** | containerd shim v2 for "DaytoNah on existing K8s" deployment story | First enterprise sales conversation that requires K8s integration |
| **cube-agent integration** | Replace our Go in-VM agent with the Kata-fork Rust agent for full OCI runtime | Customer wants user-supplied OCI images as sandboxes |

### 15.8 Stack pick table updated (delta from §4)

| Component | Old pick | New pick | Reason |
|---|---|---|---|
| VMM | Firecracker | **Cloud Hypervisor** (FC fallback) | 15.1 |
| Networking BPF | tc-redirect-tap + nftables | **Forked CubeVS BPF programs** | 15.2 |
| Sandbox internal IP | Routed /32 IPv4 per VM | **Shared link-local `169.254.68.6`** | 15.2 |
| Template builder | mkfs.ext4 -d | **Buildkit** | 15.3 |
| Public API | DaytoNah-native REST | **E2B-SDK-compatible primary, DaytoNah-native premium** | 15.4 |

All other picks (Bun edge, Bun control plane, Postgres state, Go host agent, Go in-VM agent, Rust UFFD handler, Caddy + DNS-01 wildcard, XFS+reflink, Scaleway One-Zone-IA + Glacier, B2 mirror) **unchanged**.

### 15.9 Net effect

- **Same 7-day shape.**
- **Better networking layer** (production-grade eBPF data path).
- **More VMM optionality** (live migration + GPU on the table for v1.5).
- **E2B distribution lever** unlocked from day 1.
- **Higher resume-time bar** — the wager is now sharper and harder.
- **Cleaner v2/v3 backlog** — PVM and containerd shim added with explicit triggers.

---

## 16. v1.2 — security-isolation deltas after file 08b

The isolation-boundary deep dive (08b) added five concrete additions to the build plan, all small. They're already in §13 of 08b but mirrored here for the master plan reader:

- **Day 4 (networking):** explicit nftables denial of `169.254.169.254` (cloud IMDS address) — defense in depth even though we don't run an IMDS. Now extends to "deny the always-blocked CIDR list from CubeVS too" (10/8, 127/8, 169.254/16, 172.16/12, 192.168/16) since we're lifting that pattern.
- **Day 5 (snapshots):** Ed25519-sign every snapshot manifest; restore verifies signature before mounting. Defeats snapshot-tampering at rest.
- **Day 6 (control plane):** `dnah snapshot create --scrub-secrets` runs gitleaks-style regex over disk before storing.
- **Day 7 (verify.sh):** add cross-tenant API access attempts (must 404), invalid manifest (must reject), expired HMAC token (must 403), constant-time-404 timing test on edge proxy.
- **Pre-launch:** bug bounty open from day 1, pen-test engagement, security page at `daytonah.com/security`.
- **Month 1 post-launch:** subscribe + tune Linux kernel CVE-Announce, Firecracker / Cloud Hypervisor advisories, AMD security advisories; first patch-SLO drill.
