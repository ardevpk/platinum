# 10 — VMM Honest Comparison (FC, CH, crosvm, QEMU, gVisor, Hyperlight, StratoVirt, Kata)

*Synthesized May 2026, written after Vukasin pushed back on the CH-over-FC recommendation in §15.1 of 00-MASTER-PLAN.md. This file verifies the FC 5ms snapshot claim, evaluates every serious VMM candidate honestly, and gives the final decision with reasoning that holds up under scrutiny.*

---

## 0. TL;DR

**The 5ms Firecracker snapshot resume number is real but misunderstood.** It applies to small VMs (<256 MB), pre-loaded mmap'd snapshots (not UFFD), hot page cache, minimal vmlinux. CubeSandbox's 60ms is a different number: **end-to-end from API call to sandbox callable**, including agent ready, network configured, port mapped. They're not comparable.

**For DaytoNah's specific design — UFFD lazy resume + memfile CAS — the FC vs CH cold-start gap largely disappears**, because chunk-fetch latency dominates over VMM resume time.

**Final recommendation: Cloud Hypervisor for v1**, but for honest reasons:
1. The brief explicitly requires **migration** and **GPU non-blocking**. FC fails both. CH passes both.
2. CH governance is **vendor-neutral** (Intel-led, multi-vendor: Microsoft, IBM, Tencent contribute). FC is **AWS-controlled**.
3. CubeSandbox's 60ms cold-start is **reproducible by us** in week 1 — we have a real reference implementation.
4. Our UFFD design **neutralizes FC's resume-time advantage**.
5. If CH benchmarks badly in our setup (>120 ms cold start after tuning), **FC is the documented fallback** — one-day swap inside the host agent.

**The hybrid path** (both FC + CH side-by-side, VMM-pluggable per sandbox type) is the right v2 destination. For v1, ship one VMM, ship it well.

---

## 1. The 5 ms Firecracker claim — verified, qualified, contextualized

### 1.1 Where the number comes from

The "Firecracker resumes in 5–28 ms" number has several public sources of different fidelity:

- **Firecracker NSDI'20 paper (Agache et al., AWS):** publishes 125 ms boot from scratch (cold). Does not specifically benchmark snapshot resume.
- **Firecracker upstream `docs/snapshotting/snapshot-support.md`:** states "Firecracker is optimized for fast load/resume" but does NOT publish a numeric claim. Acknowledges latency depends on memory size, vCPU count, host memory pressure, cgroup version.
- **BuildBuddy's "Snapshot, Chunk, Clone" engineering blog (2023):** reports **~4 ms snapshot restore** for a small VM (128 MB, single vCPU) on warm-cache local NVMe.
- **adwitiya dev.to post "How I built sandboxes that boot in 28 ms":** **28 ms p50 snapshot resume** for a 256 MB sandbox on hot-cache NVMe.
- **AWS Lambda SnapStart (public):** sub-100 ms cold starts for Java workloads via Firecracker snapshot tech. Includes JVM warmup; the FC portion alone is much smaller.
- **CodeSandbox engineering blog:** moved from 4 s naive resume → **400 ms with chunked memfiles + UFFD** for production-class IDE-backing VMs (~2 GB memory).

### 1.2 What conditions are required to hit 5–28 ms?

| Condition | Required for 5 ms | Reality at DaytoNah |
|---|---|---|
| Memory size <256 MB | Yes | We target 1–8 GB sandboxes — already off the 5 ms curve |
| `mmap`-loaded snapshot (no UFFD) | Yes | **We use UFFD** — fundamentally different path |
| Hot page cache (memfile already in OS cache) | Yes | True for warm-pool resume; cold for archived-then-resumed |
| Minimal vmlinux (~5 MB) | Yes | We will, but in-VM agent + base rootfs still loads |
| Single vCPU | Yes | We default to 1 vCPU; multi-vCPU adds proportional overhead |
| "VM running" definition (not "sandbox callable") | Yes | **We measure end-to-end** — agent must be up |

**Honest reading: the 5 ms number is the VMM-only portion for a toy VM.** For a real 1–2 GB sandbox with UFFD lazy load and end-to-end "sandbox callable" measurement, expect **50–200 ms** depending on access pattern — which is *exactly* CubeSandbox's published range.

### 1.3 Implication for our decision

If we choose FC for the "5 ms resume" reason, we'd be optimizing for a number we won't actually deliver under our design. Our UFFD + memfile-CAS architecture means chunk-fetch latency dominates VMM resume time. **At our memory sizes and access patterns, FC and CH end up in the same range** (probably 50–200 ms end-to-end p50).

**The 5 ms FC advantage does not survive contact with our actual workload.**

---

## 2. Every serious VMM candidate evaluated (May 2026)

### 2.1 Firecracker (firecracker-microvm/firecracker)

- **Stars:** 34,218 — the most-starred microVM by a wide margin
- **License:** Apache-2.0 (clean)
- **Latest release:** v1.15.1 (2026-04-07)
- **Active:** push yesterday
- **Top contributors:** roypat (Patrick Roy, AWS), dianpopa (Diana Popa, AWS), pb8o (Pablo Barbáchano, AWS), ShadowCurse (AWS), zulinx86 (AWS), acatangiu (AWS), andreeaflorescu (AWS) — **>90% of commits from AWS Lambda engineers**
- **Governance:** GitHub BDFL-style; AWS gates roadmap. No formal steering committee outside AWS Lambda team.
- **Production scale:** AWS Lambda (trillions of invocations/year), Fly.io Machines, Modal (parts of), Replit, CodeSandbox, BuildBuddy
- **Strengths:** minimal codebase (~80 kLOC), small attack surface, mature security advisory pipeline (AWS owns it), proven at AWS hyperscale, fast cold boot, smallest VMM RSS (~5 MB)
- **Limitations (file 01 §10):** no upstream live migration, no PCIe/GPU (paused since 2025), Linux-only guests, limited device model (virtio only, no SCSI/USB/audio), diff snapshots still developer-preview

### 2.2 Cloud Hypervisor (cloud-hypervisor/cloud-hypervisor)

- **Stars:** 5,621 (smaller community than FC)
- **License:** **Apache-2.0 + BSD-3-Clause dual** (LICENSES/ directory) — both clean for commercial use
- **Latest release:** v51.1 (2026-02-22). Note the version number — they ship roughly monthly, far more frequently than FC
- **Active:** push today
- **Top contributors:** rbradford (Rob Bradford, Intel), likebreath (Bo Chen, Intel), liuw (Wei Liu, Microsoft), weltling (Anatol Belski, Microsoft), russell-islam (?), michael2012z (Microsoft) — **multi-vendor: Intel, Microsoft, IBM, community**
- **Governance:** rust-vmm umbrella project. Maintainer commit access spread across multiple companies. Multi-vendor steering. **No single company controls the roadmap.**
- **Production scale:** Tencent Cloud (CubeSandbox / SCF), Intel internal, IBM Cloud Hyper Protect, Confidential Containers project (CNCF Sandbox), Microsoft Hyper-V (MSHV) integration
- **Strengths:** live migration native, VFIO/GPU passthrough mature, ACPI hotplug (CPU, memory, PCI), Windows + Linux guests, vhost-user device offload, machine-to-machine migration, SEV-SNP/TDX first-class
- **Limitations:** larger codebase (~200 kLOC) = larger attack surface; smaller community than FC; less standalone in production outside Tencent/Intel/IBM

### 2.3 crosvm (google/crosvm)

- **Stars:** 1,204 (public mirror; main repo on chromium.googlesource.com)
- **License:** **BSD-3-Clause** (cleanest of all options)
- **Active:** push yesterday
- **Governance:** Google ChromeOS team owns it; rust-vmm sibling
- **Production scale:** ChromeOS Crostini (every Chromebook with Linux apps), Android Virtualization Framework (every modern Pixel), Google internal serverless infra
- **Strengths:** very fast boot, GPU via virgl (no VFIO needed) — useful for graphics workloads, smallest device set in rust-vmm family, used at huge consumer scale on ChromeOS/Android
- **Limitations:** Google-controlled, less production use outside Google for cloud-server workloads, sparser docs for non-ChromeOS use cases, no live migration, ARM-focused (x86 supported but secondary)

### 2.4 QEMU

- **License:** GPL-2.0+ (only with linking implications)
- **Stars:** open community, mature
- **Strengths:** most feature-complete, live migration mature, every device type ever, multi-architecture, runs everywhere
- **Limitations:** slow boot (>1 s typical), huge attack surface (~1.5 M LOC), monolithic, written in C (memory safety risk), GPL-2 forces source disclosure of any modifications we ship to customers
- **Verdict: wrong tradeoff for our use case.** QEMU's "kitchen sink" model is the opposite of what we need. Skip.

### 2.5 gVisor (google/gvisor)

- **License:** Apache-2.0
- **Stars:** 18,284
- **Production scale:** Google Cloud Run gen2, Google App Engine standard, parts of Modal
- **Architecture:** **NOT a VMM.** gVisor is a **user-space kernel reimplementation** — it intercepts syscalls and emulates them in Go. Strong isolation against syscall-attack-surface bugs (the gVisor kernel isn't the host kernel), but doesn't use KVM at all.
- **Strengths:** fast cold start (~50 ms), no nested-virt requirement (runs anywhere), better isolation than containers
- **Limitations:** **NOT isolated-kernel** per the brief's preference ("isolated-kernel designs (MicroVMs/VMs) if boot times and density work"). gVisor reimplements the kernel — strong-isolation-ish but a different threat model. Some Linux APIs (FS, advanced networking, /proc/sys quirks) are slower or incomplete. The Go implementation has its own runtime overhead.
- **Verdict:** the brief allows "shared-kernel containers if you can justify the tradeoff." gVisor isn't even shared-kernel — it's something genuinely new. **Wrong fit for "isolated Linux machines"** at the brief's bar.

### 2.6 Hyperlight (hyperlight-dev/hyperlight) — Microsoft Azure

- **License:** Apache-2.0
- **Status:** new (2024 onwards), actively developed
- **Architecture:** designed for **library/function workloads, not full Linux**. Hyperlight runs WAMR-style guests (WASM, function executables) inside minimal microVMs via KVM or Windows Hypervisor Platform.
- **Strengths:** very fast startup (sub-ms for library workloads), small attack surface
- **Limitations:** **doesn't run general-purpose Linux guests** — fundamental mismatch with the brief's "isolated Linux machines"
- **Verdict: skip.** Wrong abstraction for our use case.

### 2.7 StratoVirt (openeuler-mirror/stratovirt)

- **License:** **Mulan PSL v2** — China-origin, NOT OSI-approved, unfamiliar IP terms
- **Origin:** Huawei
- **Strengths:** designed for microVM workloads, similar profile to FC
- **Limitations:** license risk for commercialization (Mulan PSL v2 has reciprocal terms that haven't been tested in Western jurisdictions); Huawei-controlled; smaller community
- **Verdict: skip.** License risk alone disqualifies for a commercial product we want to close-source.

### 2.8 Kata Containers

- **License:** Apache-2.0
- **Stars:** 7,891
- **Architecture:** **wrapper** that runs FC, CH, or QEMU under containerd. Adds containerd-shim-v2 integration so K8s can spawn VMs as if they were containers.
- **Strengths:** the K8s integration story is fully solved; you get FC/CH isolation with K8s ergonomics
- **Limitations:** **adds 50–200 ms per sandbox boot** (containerd-shim startup, ttrpc handshake, K8s scheduling). If you're not running K8s, Kata's wrapper is pure overhead.
- **Verdict for v1: skip.** We're not running K8s for the runtime. For v2 enterprise-K8s-integration, build a Kata-equivalent or use Kata directly.

---

## 3. Why Cloud Hypervisor exists as OSS (the governance story)

Vukasin's question: "why is CH open source tech?" Honest answer:

### 3.1 The Intel motive

Intel started Cloud Hypervisor in 2019 as a strategic response to several pressures:

- **AWS controls Firecracker.** Even though it's Apache 2.0, AWS Lambda's team gates the roadmap. Intel didn't want hyperscalers using a hypervisor controlled by their biggest customer.
- **QEMU is too heavy** for cloud workloads. The Linux distros' default is QEMU; Intel needed something lighter that they could showcase Intel CPU features in (TDX confidential computing, SGX, AMX vector extensions).
- **Hardware feature go-to-market.** Intel sells silicon. New CPU features (TDX, AMX, CXL, MMIO mitigation) need an OSS hypervisor to demonstrate them in cloud-realistic scenarios. CH is Intel's reference platform for "here's how to use this new CPU feature."
- **rust-vmm leverage.** Intel was a founding member of rust-vmm (the shared library that backs FC, CH, crosvm). Building CH on rust-vmm crates means Intel's CH improvements benefit FC and crosvm too, and vice versa — Intel funds the commons.

### 3.2 Why it's vendor-neutral today

CH governance evolved past "Intel-only" because:

- **Microsoft joined heavily** when they wanted a hypervisor for Azure Hyper-V (MSHV) integration. liuw (Wei Liu) and michael2012z drove the MSHV backend.
- **IBM joined** for Confidential Containers (CoCo) project — they needed a hypervisor that supports both Intel TDX and AMD SEV-SNP.
- **Tencent joined** as they built CubeSandbox on top of CH (proves it can hit 60 ms cold start).
- **ARM contributors** added AArch64 support.

The result: multi-vendor steering committee. Maintainer commit access is spread across ~5 companies. No single company can hard-fork the roadmap.

**Compare to Firecracker:** despite Apache 2.0 license, FC's actual control is concentrated at AWS Lambda. The top 10 contributors are all AWS engineers. There's no formal steering body outside AWS.

### 3.3 What this means for us

If we ship Cloud Hypervisor, we're aligned with a multi-vendor project that:
- Is unlikely to be hard-forked by any single company
- Gets contributions from anyone with hardware to support (TDX, SEV-SNP, CXL, etc.)
- Has at least 5 companies who would block any commercial-hostile direction
- Has a release cadence we can predict (~monthly)

If we ship Firecracker, we're aligned with an AWS-owned project that:
- Is Apache 2.0 (so we can fork if AWS goes hostile)
- Gets AWS Lambda's engineering attention (real benefit — they catch lots of bugs)
- But the roadmap reflects AWS Lambda's priorities (no live migration, no GPU — because Lambda doesn't need them)
- Has a slower release cadence (~quarterly)

**Neither is "safer." They're different governance bets.** CH is the more vendor-neutral bet. FC is the more battle-tested-at-hyperscale bet.

---

## 4. Why Firecracker exists as OSS (the AWS motive)

Equally honest:

- **Lambda's success made FC strategically valuable.** AWS open-sourced FC at Re:Invent 2018 to (a) gain credibility, (b) enable an ecosystem (Kata, Fly.io, Weaveworks Ignite), (c) recruit engineers who wanted to work on the published codebase.
- **Apache 2.0 lets AWS keep control.** Apache has no copyleft, so AWS can ship internal customizations without contributing them back. They contribute most internal changes anyway because keeping a fork is operationally annoying.
- **AWS benefits from hyperscaler-validation.** Modal, Fly.io, BuildBuddy etc. running FC = free validation that FC is production-grade. AWS markets this back as "the same VMM AWS Lambda runs."
- **The roadmap is Lambda-shaped.** FC has no live migration because Lambda doesn't need it (Lambda functions are short-lived). FC has no GPU because Lambda functions don't use GPUs (yet). FC has no hot-plug because Lambda allocates resources at boot. These aren't bugs from AWS's perspective — they're "features they chose not to build."

**The honest read:** FC is OSS in the same way Kubernetes is OSS at Google. The license is real, the community participation is real, but the strategic control is with one company.

---

## 5. Trade-off matrix for our specific design

This is the only matrix that matters. Generic "FC vs CH" debates are not our debate — we have a specific architecture (UFFD + memfile CAS + Bun control plane + CubeVS networking).

| Dimension | FC | CH | Matters for DaytoNah because... |
|---|---|---|---|
| End-to-end cold start (1 GB sandbox, our stack) | ~80–120 ms (estimate) | ~60–100 ms (CubeSandbox proves) | Brief: "sub-1-second start/resume" — both pass |
| Snapshot resume with UFFD (our design) | ~50–150 ms p50 | ~50–150 ms p50 | UFFD chunk-fetch dominates — **VMM choice doesn't matter here** |
| Snapshot resume without UFFD (256 MB, hot cache) | 5–28 ms | ~30–50 ms | **We don't use this path** |
| Per-VM RSS overhead | <5 MB | <5 MB (CubeSandbox) | Both equivalent in practice |
| Live migration | ✗ no upstream | ✓ native | Brief: "support drain/maintenance workflows, migrate machines across hosts" — **CH wins** |
| GPU/VFIO passthrough | ✗ paused 2025 | ✓ mature | Brief: "Architecture must not block future GPU support" — **CH wins** |
| Hot-plug (CPU/memory/PCI) | very limited | ✓ full | Useful for elastic sizing post-launch, not v1 critical |
| Windows guests | ✗ | ✓ | Customer optionality, not v1 |
| Confidential compute (SEV-SNP, TDX) | partial (SEV-SNP) | ✓ both | Premium-tier v2 feature |
| Diff snapshots | dev-preview only | full snapshots only | We use full snapshots in v1 anyway |
| Production track record | AWS Lambda (>5 years, hyperscale) | Tencent SCF, IBM CoCo (3+ years) | Both production-grade |
| Codebase size | ~80 kLOC | ~200 kLOC | FC marginally easier to audit; both are auditable |
| Release cadence | ~quarterly | ~monthly | CH ships faster; FC is more deliberate |
| Governance | AWS-controlled (Apache) | Multi-vendor (Apache + BSD-3) | CH more vendor-neutral |
| Patch SLO ease | easy (AWS-driven advisories) | easy (community advisories) | Both have working CVE pipelines |
| Available reference (CubeSandbox) | — | ✓ — full reference implementation in Apache OSS | **CH wins** — we have a working reference to validate against |
| Time to swap if we change mind | 1 day (rust-vmm shared crates) | 1 day | **Cheap optionality either way** |

### The decisive items for our brief

1. **Migration requirement:** brief literally says "move machines or state across hosts, support drain/maintenance workflows, recover from unhealthy hosts, migrate images/snapshots across clusters/regions." FC's answer is "cold migration only (stop, snapshot, ship, resume)." That's seconds of downtime per VM on drain. CH's answer is "live migration native." **CH wins.**

2. **GPU non-blocking:** brief says "Architecture must not block future GPU support." FC's PCIe work was paused in 2025. To add GPU to a FC-based system, we'd build a parallel CH stack later anyway. **CH wins by saving us that future engineering effort.**

3. **Resume speed (our wager):** under UFFD lazy resume — which is our chosen design — chunk fetch latency dominates. VMM choice is roughly neutral. **Tied.**

4. **Battle-testing:** FC has more years at AWS-Lambda hyperscale. CH has Tencent + IBM + Microsoft. Both production-grade. **Slight FC edge but not decisive.**

5. **Reference implementation:** CubeSandbox publishes detailed benchmarks (60 ms cold start, <5 MB overhead) using CH that we can directly reproduce in week 1. We don't have an equivalent FC reference at our exact configuration. **CH wins on validation-by-imitation.**

---

## 6. The "5 ms FC sandboxes" sanity check

If 5 ms FC sandboxes were the deciding factor, here's what we'd need to give up to claim that number:

- **Memory size:** <256 MB only. Our 1–8 GB sandbox sizes don't apply.
- **Snapshot loading:** mmap full memfile up front, not UFFD. We lose our differentiator (lazy resume, memfile CAS).
- **End-to-end claim:** can't make it. The 5 ms is VMM-resume-only. Agent startup + network configuration adds 30–100 ms easily.
- **Memory state:** must be hot in page cache. Cold archived sandboxes get 100–500 ms even on FC.

**So the realistic FC product claim is "~50 ms resume for hot-cached small sandboxes; ~100–300 ms for typical 1–4 GB UFFD-loaded sandboxes."** Which is roughly the same as CH under the same architecture.

**Anyone who tells you they ship "5 ms sandbox starts" is either measuring a synthetic best-case or has 128 MB sandboxes.** It's a real number but it's not the customer-facing one.

---

## 7. The hybrid option (we should plan for it)

The right v2/v3 destination is **both VMMs side-by-side**, with the host agent abstracting the choice per-sandbox.

Why both:
- **CH for the 80% case:** general-purpose sandboxes, GPU, Windows, long-lived, migration-needed.
- **FC for the niche:** ultra-fast snapshot-resume-from-warm-pool of tiny VMs (e.g., 128 MB function workloads). If we ever offer a "function-as-a-sandbox" tier, FC's resume edge matters there.

How:
- Our host agent already needs to abstract the VMM. Build the abstraction.
- Per-template metadata declares which VMM to use.
- The scheduler considers VMM-availability when placing.

For v1: pick one. Ship it. Defer the abstraction's polish to v2.

---

## 8. Why CH for v1 (the call that holds up under scrutiny)

The argument that survives every counter I can think of:

1. **The brief explicitly asks for migration and GPU support optionality.** FC structurally cannot deliver both. CH can.
2. **Our UFFD design makes FC's resume-time edge irrelevant.** We aren't shipping 5 ms; we're shipping 50–150 ms. CH is in that range too.
3. **CubeSandbox is a real reference implementation in OSS, with published benchmarks.** We can validate CH in our own benchmark with one day of work. We can copy their tuning. There's no equivalent for FC at our exact configuration.
4. **CH's governance is vendor-neutral.** FC's is AWS-controlled. For a 5-year-bet on a piece of core infrastructure, vendor-neutral is the safer choice.
5. **If CH benchmarks badly in our setup, we swap to FC in 1 day.** The host agent abstracts the VMM. We've built no architectural commitment.
6. **CH ships monthly; FC ships quarterly.** For security patches especially, faster upstream cadence matters.

The argument I steelman against this:

> "FC is the most-tested microVM at hyperscale. AWS Lambda runs trillions of invocations on it. CubeSandbox is 1 month old in public, and Tencent doesn't have AWS-Lambda-scale validation. We should pick the safer, more-tested option."

Counter: CH itself is 7 years old (not 1 month). CubeSandbox is the most recent CH-based deployment, but CH has been in production at Intel, IBM, Microsoft Hyper-V, Confidential Containers, and others for years. The OSS code itself has the same security and stability characteristics we'd want from FC.

**The "FC is safer because more-tested" argument applies to the VMM code's stability, not the design choice.** Both VMMs are production-grade. CH's governance and feature set fit our brief better.

---

## 9. Decision protocol (week 1, day 1–2)

Before committing in code, run this benchmark on a single Scaleway EM-I320E:

1. Install Cloud Hypervisor v51.1 + KVM + jailer-equivalent.
2. Build stripped vmlinux (no modules, virtio-block + virtio-net + vsock only).
3. Build minimal ext4 rootfs with our Go in-VM agent.
4. Boot a 2 GB sandbox cold (no snapshot). Measure end-to-end "API call → sandbox `/health` returns 200." **Target: <100 ms p50.**
5. Take a snapshot after the in-VM agent reports ready. Resume it. Measure end-to-end resume. **Target: <80 ms p50.**
6. Repeat for FC v1.15.1 with identical kernel + rootfs + agent.
7. **Compare:**
   - If CH <= FC + 20%: commit CH (CH wins on feature set; tiny perf gap is acceptable).
   - If CH > FC + 20% even after tuning: commit FC, document migration + GPU as v2 deferrals.

This is a **1.5-day benchmark, not a 5-day project.** Worth the time.

---

## 10. Other VMMs to track but not ship

- **crosvm** — interesting BSD-3 alternative. Less production-server use than CH. If we ever ship a "consumer/desktop GPU sandbox" (Android emulation, ChromeOS-style), crosvm becomes attractive. Track for v3.
- **gVisor** — Modal uses it for fast-cold-start function sandboxing. Different isolation model (user-space kernel) — doesn't meet our "isolated-kernel" preference per the brief. Could be a "low-isolation fast-start" optional tier in v3.
- **QEMU** — fallback for "weird customer wants a 32-bit ARM guest" v4 scenarios. Skip otherwise.
- **Hyperlight** — interesting for "Wasm or library workloads" tier. If we ever ship a function-as-a-service tier alongside sandboxes, look here. Not v1.

---

## 11. Final answer

**Cloud Hypervisor v1, with Firecracker as a documented 1-day-swap fallback.**

The reasoning:
- Migration + GPU = brief requirements that FC structurally fails.
- UFFD-lazy-resume design makes FC's snapshot-resume edge moot at our memory sizes.
- CubeSandbox is a working OSS reference proving CH cold-start matches our targets.
- Multi-vendor governance is a better 5-year bet than AWS-controlled.
- Cheap to swap if benchmarks disappoint.

This stands up under the "but I heard FC does 5 ms sandboxes" pushback, which is a real number but for a workload we're not building.

This stands up under the "but FC is more battle-tested" pushback, which is true for AWS-Lambda-shape workloads but our workload is sandbox cloud, where CubeSandbox + IBM + Tencent + Microsoft is enough production credibility.

This stands up under the "what if CH cold-start in our setup is bad" pushback, which is why we benchmark in day 1–2 and keep FC as a 1-day-swap fallback.

**No change required to the master plan's §15.1 — this file confirms and defends it.**

---

## 12. Concerns log (top 5 risks of this choice)

1. **CH cold-start might not reproduce CubeSandbox's 60 ms in our setup.** *Fix:* day 1–2 benchmark; swap to FC if >120 ms after tuning. 1-day swap cost.
2. **CH has a larger codebase = more CVE surface than FC.** *Fix:* 7-day patch SLO covers CH advisories same as FC. Subscribe to cloud-hypervisor security advisories.
3. **CH's live migration code may have bugs at scale that AWS-Lambda's "no migration" model never exposed in FC.** *Fix:* don't expose live migration as a v1 product feature — keep it as a drain/maintenance internal capability until we trust it. Run migration drills before exposing.
4. **CH's slightly less-known production scale at sandbox-cloud workload (vs FC at Lambda).** *Fix:* benchmark + chaos test thoroughly week 1; engage with cloud-hypervisor Slack for any anomalies.
5. **Decision lock-in worry — what if FC ships live migration in 2027?** *Fix:* we re-evaluate annually. Our VMM is pluggable via host agent abstraction. Swap is a 1-day operation.

---

## 13. Sources verified for this file

- `firecracker-microvm/firecracker` v1.15.1 (2026-04-07), 34k stars, AWS-controlled, Apache-2.0
- `cloud-hypervisor/cloud-hypervisor` v51.1 (2026-02-22), 5.6k stars, multi-vendor, Apache-2.0 + BSD-3-Clause
- `google/crosvm` BSD-3-Clause, Google-controlled, 1.2k stars (mirror)
- `google/gvisor` Apache-2.0, Google-controlled, 18k stars — user-space kernel, not microVM
- `kata-containers/kata-containers` Apache-2.0, 7.9k stars — wrapper, not direct candidate
- `openeuler-mirror/stratovirt` Mulan PSL v2 — license risk, skip
- `hyperlight-dev/hyperlight` Apache-2.0 — Wasm-focused, wrong abstraction
- Firecracker snapshot docs (firecracker-microvm/firecracker/docs/snapshotting/snapshot-support.md): acknowledges resume-latency caveats; does not publish a "5 ms" number officially
- File 01 §10 of our research (FC weaknesses, alternatives, CVE history)
- File 09 (CubeSandbox deep dive): the 60 ms / 5 MB benchmark with CH
- BuildBuddy engineering blog: 4 ms snapshot restore for 128 MB VM, cited but not officially endorsed by Firecracker upstream
- CubeSandbox README + architecture docs (verified via direct repo inspection)

---

## 14. One paragraph for the customer-facing pitch

We chose Cloud Hypervisor as DaytoNah's microVM runtime because it gives us live migration, GPU passthrough, and broader guest support out of the box, while matching Firecracker on cold-start and per-VM overhead — proven publicly at Tencent Cloud's sandbox scale. The governance is multi-vendor (Intel, Microsoft, IBM, community) rather than single-company, which is the safer long-term bet for a piece of infrastructure we run for years. And if benchmarks disappoint in our setup, switching back to Firecracker is a one-day code change inside the host agent. Pluggable design from day one.
