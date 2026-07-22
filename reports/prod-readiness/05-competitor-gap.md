# 05 — Competitor Gap Analysis: Platinum vs E2B vs CubeSandbox

> Honest, code-grounded assessment of what Platinum must close to launch as a
> drop-in E2B replacement, plus what to steal from Tencent's CubeSandbox.
> Written 2026-07-22 by reading Platinum's source (`file:line` anchors) and
> researching both competitors' shipped docs/code. Verdicts are deliberately
> harsh where the code is thin — a launch review is worthless if it flatters.

## TL;DR

Platinum's **core engine is competitive and in places ahead** of both rivals:
warm-claim create (~14 ms), UFFD on-demand memory restore (~700–900 ms), CAS+S3
content-addressed snapshots, cross-host migration/failover, and **native GPU
(VFIO) passthrough — which E2B does not offer at any tier** and Cube does not
document. The **control/isolation plane is where it loses the comparison**: no
per-sandbox CPU/IO/network throttling, a single-process/single-Postgres control
plane with no HA, no per-org quotas, CIDR-only egress, and an E2B SDK compat
layer that is real but **partial in exactly the surfaces agent workloads hit
hardest** (streaming exec, PTY, memory-preserving pause). Cube's *architecture*
(stateless Redis-coordinated control plane, eBPF dataplane, L7 egress+credential
vault, containerd/Buildkit templating) is the blueprint to borrow.

---

## Sources

**E2B**
- github.com/e2b-dev/e2b — Firecracker microVMs, envd guest daemon, JS/Python SDKs, `@e2b/code-interpreter`.
- e2b.dev/docs/sandbox/persistence — pause/resume preserves **filesystem + memory** (processes, variables); ~4 s/GiB to pause, ~1 s to resume; paused sandboxes kept **indefinitely** (no TTL, must `kill()` manually); `keepMemory:false` = filesystem-only snapshot.
- Beam, "E2B Pricing Explained (2026)" (beam.cloud/blog/e2b-pricing-explained) — Hobby: 20 concurrent, 1 h max runtime, 10 GiB storage; Pro ($150/mo): 100 concurrent (→1,100 on request), 24 h max runtime, 20 GiB; CPU $0.0504/vCPU-hr, RAM $0.0162/GiB-hr; **no GPU at any tier**; default timeout 5 min.
- e2b-dev/infra (Apache-2.0) — self-host via **Terraform + Nomad + Consul** on GCP (AWS beta). Metrics API, LLM-framework integrations, egress allowlisting.

**CubeSandbox (Tencent)**
- github.com/TencentCloud/CubeSandbox + cubesandbox.com/architecture/overview.html — RustVMM+KVM microVMs, **sub-100 ms cold start**, <5 MB overhead, "thousands of agents per node".
- Components: **CubeAPI** (Rust/Axum, E2B-compatible REST), **CubeMaster** (Go scheduler), **CubeProxy** (OpenResty routing), **Cubelet** (Go node agent), **CubeShim** (Rust, containerd Shim v2), **CubeHypervisor** (RustVMM+KVM), **CubeVS** (eBPF dataplane, 3 TC programs, no iptables/bridge), **CubeEgress** (OpenResty+Lua L7 egress, domain/SNI filter, **credential injection**, JSONL audit), **CubeCoW** (Rust COW, XFS reflink, O(1) snapshot/clone, incremental dirty-page snapshots).
- **Control plane is stateless — Redis is the single source of truth** → trivial horizontal scale-out. Data plane is node-local. Templates via containerd + Buildkit. Auto-pause/resume via `cube-lifecycle-manager` watching Redis events. E2B SDK drop-in (URL swap). K8s CRD/operator = **roadmap/undocumented**; Terraform one-click referenced.

**Platinum** — `docs/FEATURES.md`, `docs/LIMITATIONS.md`, `apps/api/src/api/sandboxes.ts` (2975 lines), `apps/api/src/api/templates.ts` (1183 lines), `apps/api/src/compat/e2b/*`, `reports/*.md`.

---

## 1. Capability Matrix

Legend: ✅ have · 🟡 partial · ❌ missing · ⭐ ahead of the field

### Core runtime & isolation
| Dimension | Platinum | E2B | Cube |
|---|---|---|---|
| Hardware isolation (KVM microVM/VM per sandbox) | ✅ Cloud Hypervisor | ✅ Firecracker | ✅ RustVMM |
| Per-VM memory limit (enforced) | ✅ `MemoryMax` cgroup + `--memory` | ✅ | ✅ |
| **Per-VM CPU hard limit** | ✅ `CPUQuota=cpu×100%` in `pt-vms.slice` (cgroup.go) | ✅ | ✅ |
| **Per-VM disk-I/O throttle (blkio/iotune)** | ❌ none — `dd` saturates host (LIMITATIONS.md:53) | ✅ | 🟡 (eBPF-adjacent, undocumented) |
| **Per-VM network throttle (`tc qdisc`)** | ❌ none — guest can saturate NIC (LIMITATIONS.md:54) | ✅ | ✅ (CubeVS) |
| Seccomp on VMM | ✅ `--seccomp true` | ✅ | ✅ |
| Guest kernel rotation on resume (CVE) | ❌ runs original kernel forever (LIMITATIONS.md:168) | 🟡 | 🟡 |

> **NOTE:** FEATURES.md:142 shows `CPUWeight`+`CPUQuota` cgroups are wired via
> `systemd-run --scope`, but LIMITATIONS.md:52-53 (older) says "No cgroup hard
> limit." The code is ahead of the limitations doc; **CPU is walled, disk-I/O
> and network are still not.** Reconcile the docs — but disk/net throttling is a
> real, launch-relevant gap either way.

### Lifecycle & persistence
| Dimension | Platinum | E2B | Cube |
|---|---|---|---|
| Warm/instant create | ⭐ warm-claim ~14 ms (sandboxes.ts:602) | 🟡 | ✅ sub-100 ms |
| Cold boot | ✅ ~98 ms P50 / 313 ms P99 | ~150 ms–1 s | ✅ sub-100 ms |
| **Memory-preserving pause/resume** | 🟡 **disk-first**; memory only on stop/start of cold-boot-origin VMs, degrades to disk-only when UFFD prefault unconfirmed (LIMITATIONS.md:150-165) | ✅ full memory+fs, ~4 s/GiB | ✅ CubeCoW memory snapshot |
| Fork / clone | ✅ but **disk-only** (LIMITATIONS.md:120) | ✅ (via pause+resume) | ✅ O(1) CubeCoW clone |
| Snapshot retention | ✅ S3/CAS, Ed25519-signed | ✅ indefinite | ✅ flat COW |
| Auto-stop / auto-archive / auto-delete | ✅ soft timers | ✅ (5 min default) | ✅ auto-pause |
| **Max continuous runtime enforcement** | 🟡 soft `auto_stop_minutes`, no hard kill | ✅ 1 h/24 h hard cap | 🟡 |
| Continuous backup to S3 | ⭐ ~4 ms pause window (wave7) | ❌ | ❌ |

### Filesystem / exec / connectivity
| Dimension | Platinum native | Platinum E2B-compat | E2B | Cube |
|---|---|---|---|---|
| Read/write/list/stat/mkdir/delete | ✅ | ✅ (envd.ts) | ✅ | ✅ |
| find / grep / replace (server-side) | ⭐ ✅ | ❌ not in compat | ❌ | ❌ |
| File watch (SSE / WatchDir) | ✅ `/files/watch` | ❌ not in compat | ✅ WatchDir | ✅ |
| **Streaming command output** | 🟡 (terminal WS) | ❌ **buffered only**, one shot at end (envd.ts:177) | ✅ live stream | ✅ |
| **Long-running / background process** | 🟡 | ❌ **capped at 300 s, no bg** (envd.ts:184) | ✅ Process.Start+Connect | ✅ |
| **PTY / interactive shell** | ✅ `/:id/terminal` WS | ❌ not in compat envd | ✅ envd PTY | ✅ |
| Process signals / kill / stdin | 🟡 | ❌ | ✅ SendSignal/StreamInput | ✅ |
| Port exposure + preview URL | ✅ HMAC signed, revocable | 🟡 service-host routed | ✅ getHost | ✅ CubeProxy |
| Huge file up/download | 🟡 buffered in RAM (arrayBuffer); read ≤256 MB | 🟡 buffered | ✅ streamed/signed URL | ✅ |

### Templates & build
| Dimension | Platinum | E2B | Cube |
|---|---|---|---|
| Template from Dockerfile/OCI image | ✅ `/from-image` | ✅ | ✅ Buildkit |
| Declarative/programmatic template | ⭐ `/from-spec`, `/from-git`, `/from-patch`, `/derive`, SDK `Template` builder | ✅ SDK builder | 🟡 |
| Template build via **E2B SDK compat** | ❌ 501 (controlPlane.ts:121) | ✅ | ✅ |
| CAS/location-independent distribution | ⭐ chunked CAS + S3 | 🟡 | ✅ CubeCoW reflink |
| Org template quotas | ✅ 8 GB / 10 templates | ✅ | 🟡 |

### Networking / egress / security
| Dimension | Platinum | E2B | Cube |
|---|---|---|---|
| **L7 / SNI / domain-allowlist egress** | ❌ CIDR+port only (networking.md:128) | ✅ | ⭐ CubeEgress L7 + audit |
| Egress anti-spoof | ❌ matches `ip saddr`, spoofable (FEATURES.md:224) | ✅ | ✅ eBPF |
| **Credential vault (secrets never enter sandbox)** | ❌ | 🟡 | ⭐ CubeEgress injection |
| Cross-sandbox L2 isolation | ✅ nft forward drop | ✅ | ✅ eBPF |
| Control-RPC off the guest bridge | ⭐ vsock-only :18047 | ✅ envd auth | ✅ |
| **mTLS control-plane ↔ host agent** | ❌ shared `ADMIN_TOKEN` (LIMITATIONS.md:110) | ✅ | ✅ |
| Per-org rate limits / quotas | ❌ one org drains warm pool (LIMITATIONS.md:108) | ✅ tier caps | 🟡 |
| Audit-log immutability | ❌ plain PG table, admin can DELETE | 🟡 | 🟡 |
| Snapshot signing | ⭐ Ed25519 | ❌ | ❌ |

### Platform / operations / SDK
| Dimension | Platinum | E2B | Cube |
|---|---|---|---|
| **HA control plane** | ❌ single Bun proc + single Postgres (LIMITATIONS.md:232) | ✅ | ⭐ **stateless, Redis-coordinated, horizontal** |
| **Region failover** | ❌ region fixed at create, no cross-region (regions.md) | ✅ multi-region | 🟡 |
| GPU passthrough | ⭐ VFIO all-or-nothing | ❌ **none** | 🟡 undocumented |
| Metrics/observability API | ✅ `/:id/metrics`, host events | ✅ | ✅ WebUI |
| Multi-cloud provisioning | ✅ aws/scaleway/hetzner scripts | ✅ (GCP/AWS) | ✅ Terraform |
| **IaC deploy (Terraform/Nomad/K8s operator)** | ❌ bare-metal bash `install.sh` | ✅ Terraform+Nomad+Consul | 🟡 Terraform, K8s roadmap |
| Native SDKs (TS/Py) + CLI + MCP | ⭐ all four | ✅ TS/Py | 🟡 relies on E2B SDK |
| **E2B SDK drop-in** | 🟡 partial (see §2) | — | ✅ URL swap |
| LLM-framework integrations | 🟡 MCP server | ✅ many | 🟡 |
| Webhooks | ✅ HMAC + retry/DLQ | 🟡 | 🟡 |
| Billing/metering | ✅ CPU-s + RAM-MB-s (storage stub) | ✅ | 🟡 |

---

## 2. E2B SDK Compat Conformance (they literally implement it)

Wiring is real: `server.ts:919` mounts `e2bControlPlane` at `/api/e2b`;
`server.ts:1393-1395` host-routes `api.<PT_E2B_DOMAIN>` → control plane and
`<envd_port>-<id>.<domain>` → `handleEnvdRequest`. `map.ts:74` now mints a real
`envdAccessToken`. An unmodified E2B SDK pointed at `E2B_DOMAIN=e2b.<host>` can
create, list, get, connect, kill, setTimeout, pause, resume, and do basic
filesystem ops. **That's a genuine achievement.** But the conformance is partial
in the surfaces agent frameworks lean on:

**Broken/absent contracts (each will surface as a real E2B-app bug):**
1. **`pause`/`resume` semantics diverge.** E2B guarantees memory+process state
   survives a pause (its headline persistence feature). Platinum's compat maps
   `pause` → `svc.pauseSandbox` (controlPlane.ts:109), which is **disk-first**;
   resume cold-boots. An E2B app that pauses mid-computation and resumes expecting
   its running process/loaded variables back gets a **silently reset process**.
   This is the single most dangerous compat gap — it *looks* supported but breaks
   the exact use case E2B markets.
2. **`Process.Start` is buffered, 300 s cap, no streaming, no background**
   (envd.ts:177-201). E2B streams stdout/stderr live and supports long-lived
   background processes via `Connect`. Any code doing `commands.run(background=True)`,
   live log tailing, or a >5 min job breaks.
3. **No PTY over envd.** E2B's `sandbox.pty.*` (interactive shells, REPLs) →
   501. Platinum *has* a PTY (`/:id/terminal` WS) but it isn't wired into the
   compat envd surface.
4. **No `SendSignal`, `StreamInput`, `Process.List`, `Update`** — can't Ctrl-C,
   feed stdin, or enumerate processes through the E2B SDK.
5. **No `WatchDir`/filesystem watcher** in compat (native `/files/watch` exists,
   not exposed) → 501.
6. **No template build via SDK** — `Template.build()` → 501 (controlPlane.ts:121).
7. **`state` enum collapses** everything non-running to `paused` (map.ts:43).
   `provisioning`/`stopped`/`archived` all report `paused`, so SDK health checks
   that distinguish states will misread.
8. **`trafficAccessToken` empty** (map.ts:76) — fine until an SDK version enforces it.

**Verdict:** control-plane compat is ~80% there; **envd (data-plane) compat is
~35%** — enough for a "run a Python snippet, read a file" demo, not enough for a
real agent framework (interactive, streaming, long-running, pause-and-continue).

---

## 3. Edge Cases E2B/Cube Handle That Platinum Likely Doesn't

Concrete failure scenarios, each grounded in the code/docs:

1. **Concurrent-fork / boot storm.** Warm pool is 25 (`pt-base`), RAM-bound on a
   60 GB host. `verify/cube-bench.sh` shows throughput collapses ~26→1 sbx/s once
   the pool drains (LIMITATIONS.md:44). **No per-org quota** (LIMITATIONS.md:108),
   so one tenant's burst starves everyone. Cube claims thousands/node + stateless
   scale-out; E2B enforces 20/100 concurrent caps that both protect the pool and
   set expectations. **Platinum has neither the density nor the fairness gate.**
2. **Noisy-neighbor disk-I/O.** No blkio cgroup / CH iotune — a guest running
   `dd`/heavy compaction saturates host I/O for every co-tenant (LIMITATIONS.md:53).
3. **Noisy-neighbor network.** No `tc qdisc` per TAP — a guest saturates the host
   NIC (LIMITATIONS.md:54).
4. **Long/interactive sessions.** E2B: 24 h continuous + memory-preserving pause
   to park a session cheaply. Platinum: soft auto-stop, and a pause that loses
   process state → long agent runs that idle-park come back cold.
5. **Huge files.** envd upload buffers the whole body in RAM (`req.arrayBuffer()`,
   envd.ts:118/123); native read caps at 256 MB. A multi-GB dataset up/download
   OOMs or is refused. E2B/Cube stream via signed URLs.
6. **Network egress policy.** CIDR+port only and **IP-spoofable** (networking.md:130).
   Cannot express `allow *.cloudfront.net` / `*.openai.com`. Both rivals ship L7
   domain allowlists; Cube adds a credential vault so keys never enter the guest.
7. **Region failover.** Region is fixed at create; no cross-region move or
   failover (regions.md). A region outage strands its sandboxes.
8. **Control-plane outage.** Single Bun process + single Postgres. Postgres down =
   warm pool stops refilling, all creates fail (LIMITATIONS.md:228). No HA. Cube's
   stateless-Redis design tolerates any single CP/master instance dying.
9. **"Restoring forever."** A restore that fails host-side once has **no automatic
   remediation** — operator must intervene (FEATURES.md:223).
10. **Guest kernel CVE.** Paused/archived sandbox resumed a year later runs its
    original kernel; no auto-rotation (LIMITATIONS.md:168).
11. **Cold-start tail under template miss.** Cold boot is fast when the rootfs is
    materialized, but a first-touch of an un-warmed template pays materialize +
    CAS pull; no doc'd P99.9 under cache-miss + pool-empty simultaneously.
12. **GPU** is the *inverted* edge case — Platinum handles it, **E2B can't at all**;
    lead with this.

---

## 4. Architecture Worth Stealing From Cube (Platinum is bare-metal-bash today)

Cube's engine (RustVMM/KVM, COW, microVM) is roughly at parity with Platinum's
Cloud Hypervisor + CAS. The **operational architecture** is where Cube is a
better blueprint, precisely because Platinum's control plane is a single process
and its deploy is `install.sh`:

1. **Stateless control plane + shared state store.** Cube puts *all* coordination
   in Redis; CubeAPI/CubeMaster hold no local state, so you run N of each behind a
   LB. Platinum uses **Postgres as a work queue** (host_commands) which is a solid
   primitive — but the CP *process* is a singleton. **Steal the pattern, not the
   store:** make the Bun CP horizontally runnable (stateless request handlers;
   move the reconciler/warm-pool/billing loops to a leader-elected worker — you
   already have ECS-style lease election in the org's other repos). This is the
   fix for the #1 reliability gap (§3.8) and needs no rewrite of the queue.
2. **eBPF dataplane (CubeVS) instead of nftables + Linux bridge.** Three TC
   programs do SNAT/DNAT/policy in kernel space with per-sandbox stateful tracking
   — and it's **not IP-spoofable** the way `ip saddr` matching is (fixes §3.6/the
   egress spoof gap in FEATURES.md:224). Even if you don't adopt eBPF wholesale,
   move egress matching from source-IP to the **TAP interface** so a guest can't
   forge its way out.
3. **L7 egress proxy + credential vault (CubeEgress).** A per-host transparent
   TPROXY (OpenResty+Lua) giving domain/SNI allowlists, per-request credential
   injection (secrets never land in the guest), and JSONL audit. This is the
   single biggest security-story differentiator both rivals have and Platinum
   lacks — and it directly answers enterprise "how do you stop exfiltration."
4. **containerd Shim v2 (CubeShim).** Cube speaks containerd's runtime interface,
   so the whole containerd/Buildkit/OCI ecosystem (image pull, layer cache,
   registry auth) is free. Platinum's `/from-image` reimplements a slice of this.
   Not launch-blocking, but adopting a Shim-v2 boundary would let Platinum ride
   standard tooling instead of maintaining bespoke build paths.
5. **IaC/operator deploy.** Both rivals ship Terraform (E2B adds Nomad+Consul).
   Platinum's `install.sh` self-register is elegant for a demo but not how buyers
   provision fleets. A **Terraform module + a thin K8s operator** (CRD:
   `Sandbox`/`Host`, reconcile → the existing host_commands queue) would make
   Platinum deployable into a customer's cluster — the table-stakes for BYOC/
   on-prem, which is a chunk of E2B's enterprise revenue.
6. **Flat COW snapshot model.** Cube's "deleting one snapshot never touches
   another" is cleaner than chain-dependent snapshots. Platinum's CAS is already
   content-addressed (chunk-shared, not chain-dependent), so this is largely
   *already had* — worth verifying the delete path never orphans shared chunks.

---

## 5. Launch-Blocking Gaps (to credibly replace E2B)

Ranked. These are the ones that break a paying E2B customer's app or their trust
on day one — not roadmap nice-to-haves.

1. **E2B envd compat: streaming exec + long-running/background processes + PTY.**
   The buffered 300 s `Process.Start` (envd.ts) breaks live output, background
   jobs, and interactive REPLs — the core of every agent framework. (§2.2–2.4)
2. **E2B pause/resume must preserve memory** (or the compat must refuse, not
   silently degrade). Today `pause` maps to disk-first and resume cold-boots,
   contradicting E2B's headline persistence contract. (§2.1)
3. **Per-sandbox disk-I/O + network throttling** (blkio cgroup + `tc htb` per TAP).
   Without it, one tenant degrades the whole host — a non-starter for the
   multi-tenant, mixed-workload traffic E2B customers bring. (§3.2–3.3)
4. **Per-org rate limits / quotas.** One org can drain the warm pool and starve
   every other tenant; no concurrency caps exist. (§3.1)
5. **Control-plane HA + region failover.** Single Bun process + single Postgres,
   region fixed at create. A CP or region outage is a full outage. Make request
   handlers stateless + leader-elect the background loops. (§3.7)
6. **L7/SNI egress + anti-spoof.** CIDR-only, IP-spoofable egress can't express
   the domain allowlists (`*.openai.com`) enterprises require, and can be bypassed.
   This is also the clearest security-story gap vs both rivals. (§3.6)
7. **mTLS control-plane ↔ host agent.** Shared `ADMIN_TOKEN` is fine on one box,
   unacceptable for the multi-host fleet a real launch implies.
8. **IaC deploy path (Terraform module, at minimum).** `install.sh` bash doesn't
   satisfy buyers who provision fleets or want BYOC/on-prem — a real slice of
   E2B/Cube enterprise demand.

**Lead the pitch with the genuine wins:** native GPU (E2B has none), warm-claim
~14 ms creates, ~4 ms continuous-backup pause window, Ed25519-signed snapshots,
and a real four-surface SDK/CLI/MCP story. The engine is strong; the isolation,
fairness, HA, and compat-completeness are what stand between it and "drop-in
E2B replacement."
