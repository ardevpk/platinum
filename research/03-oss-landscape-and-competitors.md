# 03 — OSS Landscape & Competitors for DaytoNah

_Author: research agent_
_Date: 2026-05-11_
_Purpose: Inform fork-vs-glue-vs-build decisions for DaytoNah, a production sandbox cloud serving AI agents._

---

## TL;DR (Executive)

The sandbox-cloud market exploded between mid-2025 and mid-2026. The OSS landscape is now dominated by **Firecracker microVMs** (E2B, Vercel Sandbox, Fly Machines, AWS Bedrock AgentCore, Matchlock, CubeSandbox) with **gVisor** (Modal) and **Kata** (Northflank) as serious alternatives. Two things changed the calculus this year:

1. **Tencent open-sourced CubeSandbox** in April 2026 under Apache-2.0 — a complete RustVMM/KVM stack with E2B-compatible API, claimed 60ms cold start, < 5MB per-instance overhead, and an entire control plane (CubeMaster/Cubelet/CubeProxy/CubeNet/CubeShim). This is the single biggest gift to anyone building a sandbox cloud right now. https://github.com/TencentCloud/CubeSandbox
2. **Daytona pivoted from "dev environments" to "AI sandbox infrastructure"** in early 2025 and is now AGPL-3.0. Their architecture (NestJS API, Go runner, snapshot-manager, ssh-gateway, proxy) is essentially a working blueprint of the system DaytoNah needs to build — but the AGPL license makes a fork a hard no for a SaaS that ships proprietary value-adds. https://github.com/daytonaio/daytona

**Recommendation up front (detailed at the bottom):**
- **Fork as base:** CubeSandbox (Apache-2.0) — closest production-ready match.
- **Lift architecture, not code, from:** Daytona, E2B/infra, Modal blogs.
- **Glue together for runtime:** Firecracker + Cloud Hypervisor + firecracker-containerd, Caddy (on-demand TLS) for the `*.sb.daytonah.com` ingress, Garage for S3, Pingora if we outgrow Caddy.
- **Write from scratch in Bun/TS:** the control plane API + scheduler. Reason: every existing scheduler is either AGPL (Coder, Daytona), BSL (Nomad), Go-only (E2B orchestrator), or Java/K8s-shaped (Kata-on-K8s).

---

## 1. Daytona — `daytonaio/daytona`

**Repo:** https://github.com/daytonaio/daytona — 72.3k stars, 5.5k forks, last push 2026-05-11. Latest release `v0.173.0` (2026-05-06). Very high velocity (release every 2-4 days).

**License:** **AGPL-3.0** — strong copyleft + network-use clause. https://github.com/daytonaio/daytona/blob/main/LICENSE
**Landmine: this kills any plan to fork the codebase for SaaS unless we also AGPL DaytoNah.**

**What it is:** Originally a "Coder/Gitpod"-style dev-environment manager (Go-heavy CLI for opening dev workspaces). In **early 2025 they pivoted to "Secure and Elastic Infrastructure for Running AI-Generated Code"** — basically the same product space we're entering. Tagline: sandboxes spin up in **< 90ms**, OCI/Docker compatible, snapshots, Python/TS/JS first-class.

**Architecture (per [their docs](https://www.daytona.io/docs/architecture/) and the monorepo):**

| Component | Stack | Notes |
|---|---|---|
| `apps/api` | **NestJS** (TypeScript) — primary REST API, auth, lifecycle, snapshots, volumes, billing | Postgres-backed, ClickHouse for analytics, OpenAPI generated |
| `apps/runner` | **Go** — compute-plane node agent that runs sandboxes (Docker-shaped under the hood) | `internal/{api,cache,daemon,docker,netrules,runner,services,sshgateway,storage,telemetry}` |
| `apps/daemon` | Go agent **inside** each sandbox — handles exec, FS ops, LSP, PTY | This is what's exposed via the SDK's "process/code-run" calls |
| `apps/dashboard` | Web UI | |
| `apps/proxy` | Custom preview proxy (`*.sb.daytona`-style) | Equivalent of what we need to build for `*.sb.daytonah.com` |
| `apps/ssh-gateway` | Standalone SSH gateway accepting authenticated `ssh` connections | |
| `apps/snapshot-manager` | Orchestrates snapshot creation | |
| `apps/otel-collector` | Trace/metric collection | |
| SDKs | Python, TypeScript, Ruby, Go, Java | OpenAPI-generated clients + hand-written ergonomics layer |

**What's reusable (concept-only, not code):**
- **Their plane decomposition is dead-on:** Interface plane (CLI/SDK/dashboard) ↔ Control plane (API/scheduler) ↔ Compute plane (runner+daemon). Copy this mental model.
- **Daemon-inside-sandbox pattern.** Every sandbox runs a small Go agent that exposes a local API (file ops, exec, PTY, code-run, LSP). The control plane talks to the daemon over an authenticated channel. This is the right shape — we should do the same with a Bun-based daemon.
- **Snapshot manager as a separate service** (vs. baked into the runner). Snapshots are slow, IO-heavy, deserve their own scaling.
- **The OpenAPI-first approach.** Generating SDKs for 5 languages from a single OpenAPI spec is a real moat for adoption.

**What we'd throw away:**
- Everything Docker-shaped under the runner. They're not on Firecracker; they use full-OS containers with an "isolated kernel" framing that is mostly marketing for a hardened container. (Their "<90ms cold start" is a container start, not a microVM boot.)
- NestJS — heavy for our Bun-first goal. We can copy patterns (modules, decorators, OpenAPI generation) without inheriting the framework weight.

**Verdict on Daytona:** **Lift architecture and naming, do not fork.** The AGPL is a hard stop for our commercial play, and their compute substrate is not microVM-grade isolation anyway. Use their docs as a free design document.

---

## 2. E2B — `e2b-dev/infra` and `e2b-dev/E2B`

**Repos:**
- Infra: https://github.com/e2b-dev/infra — 1098 stars, 305 forks, last push 2026-05-11. **Apache-2.0**.
- SDK monorepo: https://github.com/e2b-dev/E2B — 12.1k stars, **Apache-2.0**.

**What it is:** The reference open-source Firecracker-based AI sandbox provider. They run a public SaaS at e2b.dev and OSS'd the underlying infra — including the Firecracker glue, the orchestrator, and the template builder.

**Repo layout (`packages/`):**

| Package | Purpose |
|---|---|
| `api` | Public REST API (Go). Internal modules: `analytics_collector, api, cache, cfg, clusters, db, handlers, metrics, middleware, oauth, orchestrator, pause, sandbox, team, template-manager, template, utils` |
| `orchestrator` | Go service driving Firecracker on each compute node. Uses **gRPC** (`orchestrator.proto`, `template-manager.proto`, `info.proto`, `volume.proto`, `chunks.proto`). This is the most reusable single chunk in the whole OSS landscape for our purposes. |
| `envd` | Go agent that runs **inside** the microVM — exposes filesystem/process/PTY APIs. Equivalent of Daytona's `daemon`. |
| `client-proxy` | Edge proxy that fans out client SDK requests to the right orchestrator. |
| `docker-reverse-proxy` | Pulls images for templates. |
| `nomad-nodepool-apm` | **Confirms E2B uses Nomad** as the underlying scheduler over a Firecracker fleet. |
| `clickhouse` | Telemetry/usage warehousing. |
| `auth`, `db`, `dashboard-api` | Standard control-plane plumbing (Postgres + Supabase auth in their hosted setup). |

**Self-host posture (`self-host.md`):** Terraform-managed, GCP-first (AWS in beta), assumes Cloudflare for DNS+CDN, Supabase for Postgres+Auth, Packer for image bakes. Significant operational footprint; this is not a "docker-compose up" project.

**What's reusable (this matters):**
- **The orchestrator gRPC contract (`orchestrator.proto`, `template-manager.proto`).** A clean, language-neutral interface to "create/start/pause/resume/snapshot/delete a sandbox." We can either:
  - Re-implement the .proto in Bun + `@grpc/grpc-js` (or use Connect-RPC) and **literally drop the E2B orchestrator binary onto compute nodes** while we own the API plane in Bun. License is Apache, this is allowed.
  - Or, fork the orchestrator Go binary, strip Nomad coupling, swap to our scheduler.
- **`envd` is a working in-VM agent.** Fork it directly (Apache) or rewrite in Rust if we want a smaller footprint. The protocol surface (proto files) is the value.
- **Their FS-snapshot/UFFD pause-resume code.** They use `userfaultfd` for fast resume from snapshots — non-trivial to write from scratch.
- **The template builder** (Packer + Docker-image → Firecracker rootfs/initramfs pipeline) is a solved problem here. Lifting this saves weeks.

**What we'd throw away:**
- Nomad coupling (BSL — see §9). E2B picked Nomad early; we shouldn't inherit the license headache.
- The Supabase + Cloudflare assumption baked into Terraform.
- The Go API plane — not because it's bad, but because we want Bun.

**Landmines:**
- **No CLA.** Apache-2.0, contribute back freely. This is the cleanest project on the list.
- The orchestrator depends on a **specific Firecracker version pinned in their code**; bumping is annoying.

**Verdict on E2B:** **Glue, don't fork.** Take the `.proto` contracts, the `envd` binary (or pattern), and the UFFD snapshot code. Drive it with our own Bun control plane. This is the highest-leverage Apache-2.0 codebase in the entire landscape.

---

## 3. CubeSandbox / Tencent Cloud Cube Sandbox

**Repo:** https://github.com/TencentCloud/CubeSandbox — 5.3k stars in 4 weeks (created 2026-04-10), last push 2026-05-11. **Apache-2.0** ("Other" in GitHub's metadata only because they bundle a few CLAs/contrib docs; LICENSE file is Apache-2.0).

**What it is:** A "drop-in E2B-compatible" sandbox stack open-sourced by Tencent Cloud on **April 21, 2026**, battle-tested in their internal SCF (Serverless Cloud Function) production environment. Written in **Rust** end-to-end. Built on **rust-vmm** + **KVM** rather than Firecracker (so they get more control over the VMM).

**Performance claims (from their README and benchmarks):**
- 60 ms median cold start at single-concurrency
- 50-concurrent creates: avg 67 ms / P95 90 ms / P99 137 ms
- < 5 MB memory overhead per instance
- **2,000+ sandboxes per single bare-metal node** via CoW memory sharing
- Strict eBPF inter-sandbox network isolation via a component called CubeVS

**Architecture (top-level dirs):**

| Dir | Role |
|---|---|
| `CubeAPI` | Public API gateway (E2B SDK compatible) |
| `CubeMaster` | Cluster orchestrator / scheduler |
| `Cubelet` | Per-node agent that owns local microVMs |
| `CubeShim` | OCI-shim layer (translates container intent → microVM) |
| `CubeNet` | eBPF-based virtual switch / network isolation |
| `CubeProxy` | Public ingress proxy |
| `hypervisor` | The custom rust-vmm VMM |
| `agent` | In-VM agent (their `envd` equivalent) |
| `network-agent` | Per-VM network setup |
| `cubelog` | Centralized log aggregator |
| `deploy` | One-click installer (curl-pipe-bash; works on bare metal, WSL2, or "PVM"-enabled cloud VMs to avoid bare-metal requirement) |

**What's reusable:** **Almost everything.** This is the only project in the landscape that gives us a complete, production-tested, Apache-licensed sandbox cloud out of the box, including:
- A working RustVMM-based hypervisor
- A multi-node cluster orchestrator with snapshot/CoW
- E2B-protocol compatibility (so we get clients for free)
- eBPF network isolation primitive
- One-click installer that works on plain cloud VMs (not just bare metal)

**What we'd throw away:**
- Their API gateway if we want our own auth/billing model
- Their log aggregator (we'll have our own observability)
- Probably their dashboard (Chinese-localized first)

**Landmines:**
- **Tencent CLA almost certainly required for upstream contributions** — confirm before sending PRs. README has a `CONTRIBUTING.md` link, worth reading carefully.
- **Geopolitical optics:** depending on customer base (US gov, EU enterprises), shipping a Tencent-derived stack may need a "we forked + audited" story. But the license is Apache-2.0; legally we are fine.
- **Project is 1 month old as of May 2026.** Production-tested at Tencent ≠ production-tested in your stack. Expect rough edges, especially outside x86_64 Linux.
- Currently x86_64-only. ARM/Graviton story is unclear.

**Verdict on CubeSandbox:** **Strong fork candidate as our compute substrate.** Take the entire compute plane (Cubelet + hypervisor + CubeNet) verbatim, replace CubeAPI with our Bun API, keep CubeMaster as the per-region scheduler initially.

---

## 4. Modal — closed-source, but their architecture is publicly described

**No source.** Modal is a paid PaaS, but they've blogged extensively. Worth-stealing ideas come from these primary sources:
- https://www.amplifypartners.com/blog-posts/behind-the-scenes-of-modal-sandboxes
- https://modal.com/blog/speeding-up-container-launches
- https://www.amplifypartners.com/blog-posts/how-modal-built-a-data-cloud-from-the-ground-up

**Stack (as publicly described):**
- **Isolation:** **gVisor** (not microVMs). Modal was a major upstream contributor for gVisor-on-GPUs. They chose gVisor specifically to avoid microVM overhead and to make GPU passthrough tractable.
- **Filesystem:** Two custom filesystems. The killer one is a **content-addressed FUSE FS** sitting in front of network-attached image storage. When gVisor opens a file, it's hashed → checked in local SSD cache (~100 µs) → fall back to network (~2 ms). This is what makes "no image pull" cold starts work.
- **Image preprocessing:** They strip unused files. They cite a Python startup that did 3,043 `stat`s and 1,073 `openat`s but only touched 1,000 unique files. They build images that contain only the files you'll actually `read()`.
- **Scheduler:** "In-memory view of cluster state, DB-backed for source-of-truth, partitioned across multiple schedulers as load grows." Currently provisions "hundreds of sandboxes per second."
- **Storage:** VolumeFS — cross-region persistent volumes with dynamic attach.
- **Snapshots:** filesystem snapshots, directory snapshots, **memory snapshots (alpha)**.

**Ideas to steal:**
1. **Content-addressed FUSE in front of remote object store.** This is the unlock for "1-second cold start" with arbitrary user images. We do not need to build a real container registry; we can lazily fetch chunks at first-touch. Think: object store → FUSE → guest sees a fully-populated rootfs immediately.
2. **Image diet pass.** Profile a typical user workload, build a minimal image, lazy-load the long tail.
3. **In-memory scheduler view + DB source-of-truth + partitioned schedulers.** Don't put hot scheduler state in Postgres. Stream changes to in-memory caches keyed by region/zone.
4. **Memory snapshot is the real moat for "fork from any saved state."** This is the same thing CubeSandbox lists as "coming soon."

**What's NOT worth copying:** Their gVisor bet. With Firecracker snapshot/restore at ~28 ms and CubeSandbox proving < 5 MB overhead, the security/perf calculus has shifted toward microVMs since Modal made their choice in 2021–22. gVisor has serious syscall-compatibility surprises (especially for newer kernels and ML libraries that use io_uring).

---

## 5. Firecracker ecosystem

### 5a. Firecracker itself
- **Repo:** https://github.com/firecracker-microvm/firecracker — 34.2k stars, **Apache-2.0**. Latest stable **v1.15.1** (2026-04-07). Active.
- The base layer for almost everyone in this report (E2B, Vercel, Fly, CubeSandbox-in-spirit, Cursor).
- Per the NSDI'20 paper, ~125 ms boot, < 5 MiB memory overhead per microVM, ~28 ms snapshot restore.

### 5b. firecracker-containerd
- **Repo:** https://github.com/firecracker-microvm/firecracker-containerd — 2.8k stars, **Apache-2.0**, last push 2026-04-24. Still maintained.
- Lets containerd treat Firecracker microVMs as first-class container runtimes. Useful if we want containerd for its image management and our own scheduler on top.
- **Reuse pattern:** drive containerd → firecracker-containerd from our Bun scheduler over the containerd gRPC API. Get image pull, snapshotters, log handling for free. This is a real shortcut to skip the lazy-image FS Modal-style work in v1.

### 5c. weaveworks/ignite — DEAD
- **Repo:** https://github.com/weaveworks/ignite — **archived 2023-12-07**. Confirmed dead. Apache-2.0.
- Was a "Docker-like CLI for microVMs." Spiritual ancestor of microsandbox. Don't use, don't port from.

### 5d. flintlock (Liquid Metal / Weaveworks → liquidmetal-dev)
- **Repo:** https://github.com/liquidmetal-dev/flintlock — 1.4k stars, **MPL-2.0**, last push 2026-02-07.
- Status: ticking but slow. Was the Weaveworks reincarnation of ignite for the K8s-Cluster-API world. Now community-maintained under `liquidmetal-dev` after Weaveworks went under in 2024.
- **MPL-2.0** is fine for us — file-level copyleft, weaker than AGPL. We can link to it from proprietary services.
- Useful as: a working containerd-shim → Firecracker bridge with Cluster-API integration. Probably **too K8s-shaped for our Bun scheduler**.

### 5e. faasm
- **Repo:** https://github.com/faasm/faasm — 923 stars, **Apache-2.0**, last push 2025-12-23.
- WebAssembly-based serverless runtime. Different category — solves a much narrower problem (WASM-only, not arbitrary code). Not a fit for "run any Linux binary the agent generates."

**Verdict on the FC ecosystem:** Firecracker itself is the baseline. firecracker-containerd is the easiest jumping-off point if we want to outsource image management. Skip ignite (dead), skip faasm (wrong shape), keep flintlock on the radar for the Cluster-API story if we ever go K8s-native.

---

## 6. Kata Containers

- **Repo:** https://github.com/kata-containers/kata-containers — 7.9k stars, **Apache-2.0**, primarily Rust. Latest **3.30.0** (2026-05-02). Very active (release every ~2 weeks).

**What it is:** OCI-compliant runtime that runs each "container" inside a microVM (Firecracker or Cloud Hypervisor or QEMU). Plugs into containerd or CRI-O, then under K8s.

**Pros vs running Firecracker directly:**
- Battle-tested (Red Hat, IBM, Azure Confidential Containers, Northflank — all production users).
- You get to use the entire K8s/containerd ecosystem (image pull, scheduling, networking via CNI, observability).
- VMM-agnostic — swap Firecracker ↔ Cloud Hypervisor ↔ QEMU per workload.

**Cons:**
- **K8s-shaped or bust.** You inherit the entire K8s operational tax. Worth it if you're already on K8s; suicidal if you're a small team trying to ship fast.
- Slower than raw Firecracker for cold starts (containerd overhead, CRI roundtrips).
- Designed for "container with VM isolation," not "fork-able sandbox" — snapshot/restore story is weaker than custom Firecracker drivers like E2B's or CubeSandbox's.

**Verdict on Kata:** **Skip for v1.** If we ever go K8s-native (e.g., to sell into customers' own K8s clusters), Kata becomes the obvious bring-your-own runtime. For now, we're better off driving Firecracker directly.

---

## 7. Cloud Hypervisor

- **Repo:** https://github.com/cloud-hypervisor/cloud-hypervisor — 5.6k stars, **Apache-2.0** + **BSD-3-Clause** dual (per `LICENSE-APACHE` / `LICENSE-BSD`). Latest **v51.1** (2026-02-22). Very active.

**What it is:** Sister VMM to Firecracker — both descend from rust-vmm. Cloud Hypervisor (CH) is "Firecracker if you wanted more devices."

**When CH > Firecracker:**
- Need **GPU passthrough** (vfio-pci) — required for any AI workload that needs the GPU inside the sandbox. Firecracker still doesn't support this in May 2026.
- Need **live migration** — useful for node draining without dropping sandboxes.
- Need **Windows guests** or **nested virt** (Docker-in-Docker, Android emulator, dev VMs).
- Need **virtio-fs** for high-perf shared FS between host and guest.
- Need **ACPI** / hot-plug devices.

**When Firecracker > CH:**
- Anything ephemeral and untrusted where < 200 ms boot and < 5 MiB overhead actually matters.
- Smaller attack surface (Firecracker deliberately omits a lot — that's a security feature).

**Realistic posture for DaytoNah:** Use **Firecracker for ephemeral code-exec sandboxes** (the 80% case) and **Cloud Hypervisor for "big sandboxes"** (long-lived, GPU-attached, dev-environment-shaped). Both are Apache, both are rust-vmm cousins, code paths can share a lot.

---

## 8. Incus / LXD

- **Incus:** https://github.com/lxc/incus — 5.3k stars, **Apache-2.0**, very active.
- **LXD (Canonical):** https://github.com/canonical/lxd — 4.7k stars, **AGPL-3.0** (Canonical relicensed in late 2024).

**What it is:** **System container** managers. Not microVMs. Each container looks like a full OS (init system, multiple users, syslog, etc.) but shares the host kernel. Roughly: "a really good `chroot` with namespacing, networks, storage pools, snapshots, live migration."

**The fork story:** Canonical took LXD in-house and pushed contributors to sign their CLA. Most of the community + the original maintainer (Stéphane Graber) walked, and **Incus** is the Linux Containers project's continuation under Apache-2.0. **For any new project, use Incus, not LXD.** Canonical's AGPL relicense of LXD is the textbook landmine pattern.

**Why we probably don't pick this for adversarial multi-tenant:**
- **Shared kernel.** A kernel CVE is a tenant escape. Recent history (Dirty COW, Dirty Pipe, io_uring CVEs) makes this an unacceptable blast radius for "run any code an LLM generates."
- gVisor at least intercepts syscalls; system containers don't.

**When it's useful:** Internal tooling, single-tenant on-prem, or "trusted user dev environments" where speed and density matter more than adversarial isolation. Possibly relevant for an "enterprise on-prem" SKU later.

**Verdict on Incus/LXD:** **Don't use for sandbox compute.** Note the LXD AGPL trap as part of our license red-flag list.

---

## 9. Nomad

- **Repo:** https://github.com/hashicorp/nomad — 16.5k stars, last push 2026-05-11.
- **License:** **BSL 1.1** (HashiCorp's Business Source License, applied Aug 2023 to all products including Nomad). Converts to MPL-2.0 four years after each release.
- Firecracker driver: https://github.com/cneira/firecracker-task-driver — 181 stars, Apache-2.0, **last push 2025-03-31** (over a year stale, despite repo metadata showing recent updated-at — the actual code is unmaintained).

**The BSL trap:** "End users may copy, modify, redistribute except where providing a competitive offering to HashiCorp." HashiCorp's "additional use grant" specifically excludes hosting Nomad as a service that competes with HashiCorp Cloud Platform. **DaytoNah is borderline competitive** with HashiCorp Cloud Nomad's "run my workloads" offering. This needs a real legal review before we depend on Nomad.

**Operational realities of Nomad as our scheduler:**
- E2B uses it (see `nomad-nodepool-apm`), which is a strong signal that it works.
- Lighter than K8s, multi-tenant friendly, has a clean job spec.
- Community Firecracker driver is unmaintained — we'd need to fork and maintain that ourselves.
- BSL means we can't even confidently say "we use Nomad" in our marketing without legal sign-off.

**Trade-offs vs. writing our own scheduler in Bun:**

| | Nomad | Bun-native scheduler |
|---|---|---|
| Time to first sandbox | days | weeks |
| License risk | HIGH (BSL competitive clause) | NONE (we own it) |
| Operational complexity | medium (3rd-party HA, bootstrap, ACLs) | low (one binary) |
| Community ecosystem | exists | none |
| Fits a "run a Firecracker microVM" task | partial (community driver dead) | exact |
| Scaling story to thousands of nodes | proven | unproven |

**Verdict on Nomad:** **Avoid. Build our own.** A sandbox scheduler is a much narrower problem than a general workload scheduler — we don't need bin-packing across heterogeneous workload types, just "place a microVM with X CPU/Y RAM on the warmest node in the right region." A few thousand lines of Bun + Postgres can do this. The BSL risk alone is enough reason not to bind our roadmap to Nomad.

---

## 10. Bunny / Coder / Gitpod / Codespaces architectures

These are the "dev environment" cohort that Daytona spun out of and that DaytoNah is one product-pivot away from competing with directly.

- **Coder:** https://github.com/coder/coder — 13.2k stars, **AGPL-3.0**. Terraform-driven, K8s-native, supports any backend you can write a Terraform provider for. Excellent VS Code Remote / SSH / web-terminal plumbing.
- **Gitpod:** https://github.com/gitpod-io/gitpod — 13.7k stars, **AGPL-3.0**. Heavy K8s footprint. They open-sourced "Gitpod Flex"-style architecture but the AGPL again kills reuse.
- **GitHub Codespaces:** Closed source. Built on Azure VMs + a custom dev-container spec. Public dev-container spec (`devcontainer.json`) is now an industry standard worth supporting.
- **"Bunny"** (per the prompt): I assume this refers to the various 2025-2026 startups in the dev-env space (e.g., Bunnyshell). Bunnyshell is closed-source IaC-driven environments. https://www.bunnyshell.com/

**Worth stealing:**
- **devcontainer.json compatibility** — VS Code, Cursor, JetBrains all speak this. Free user-acquisition surface if we accept it.
- **Gitpod's "prebuild" concept** — bake an image when the repo changes so cold start is just a snapshot resume.
- **Coder's workspace-template-as-Terraform** is an interesting bring-your-own-cloud pattern but introduces a Terraform dependency we don't want.

**Don't fork code from any of these — all AGPL.**

---

## 11. AI-agent-specific runtimes (2025–2026)

The category that didn't exist 18 months ago. Key entries:

- **Cursor Cloud / Background Agents** — closed source. Public statements: "isolated Ubuntu VMs with full development environments," "Rust service launches agents on EC2 + Firecracker." Self-hosted offering ships as a **Helm chart + K8s operator** with a `WorkerDeployment` CRD. https://cursor.com/blog/self-hosted-cloud-agents
- **Vercel Sandbox** — **Generally available January 2026.** Each sandbox = Firecracker microVM on the same fleet that runs Vercel's 2M+ daily builds. Boots Amazon Linux 2023 with Node.js or Python pre-installed, "starts in milliseconds." OSS thin client at https://github.com/vercel/sandbox (Apache-2.0, just an SDK — the infra is closed). https://vercel.com/changelog/vercel-sandboxes-ga
- **v0** (Vercel) — uses Vercel Sandbox under the hood for full-page Next.js apps. Same primitive.
- **Replit Agent 3** — closed source, but they've blogged about Nix + tvix-store as the FS layer (https://blog.replit.com/tvix-store), and they run repls in their own custom container/VM hybrid called Goval (https://blog.replit.com/regional-goval). Persistent Nix store mounted into each environment is a clever trick to skip per-sandbox dependency installs.
- **Bolt.new (StackBlitz)** — uses **WebContainers** (their proprietary in-browser Node.js + WASM runtime). Wholly different category — runs in the user's browser. Bolt Cloud (2025) added server-side env, presumably Firecracker-based.
- **AWS Bedrock AgentCore** — AWS's first-party "sandbox for agents" service. Firecracker-backed (per multiple secondary sources).
- **Docker Sandboxes** — launched Jan 2026 as an experimental product. Container-based, not microVM-based. Aimed at desktop dev experience.
- **Fly.io Machines / "Sprites"** — Firecracker microVMs, ~35 regions. Their Sprites product is the AI-sandbox flavored API.
- **Northflank Sandboxes** — uses **Kata Containers + gVisor** (microVM + user-space kernel, "defense in depth"). 2M+ isolated workloads/month. Most production-credible alternative to E2B/Modal.
- **Microsandbox** — https://github.com/microsandbox/microsandbox — 6.0k stars, **Apache-2.0**, Rust. Built on **libkrun** (not Firecracker). Self-hosted-only. Created Oct 2024, very active. Worth tracking as a Rust reference for "small, opinionated sandbox stack."
- **Alibaba OpenSandbox** — newer Apache-2.0 entry from Alibaba. Less public info than CubeSandbox.

**The pattern across all of them:** Firecracker (or libkrun, or rust-vmm) microVM + persistent FS layer + in-VM agent + control plane API. **CubeSandbox is the only OSS project that ships all four pieces production-ready.**

---

## 12. Edge / proxy projects for `*-<port>.sb.daytonah.com`

We need: take an HTTPS request to `<sandbox>-<port>.sb.daytonah.com`, terminate TLS (with auto-issued wildcard or per-host cert), look up sandbox host:port, proxy.

Candidates:

### 12a. Caddy
- **Repo:** https://github.com/caddyserver/caddy — 72.3k stars, **Apache-2.0**, very active.
- **Killer feature for us: On-Demand TLS** — issues a cert during the first TLS handshake for any hostname matching a policy. Built-in. https://caddyserver.com/docs/automatic-https#on-demand-tls
- Optionally: **wildcard cert via DNS-01 challenge** if we control the DNS for `*.sb.daytonah.com` (we will). That avoids per-subdomain ACME issuance (which Let's Encrypt rate-limits aggressively).
- Plugins exist for Cloudflare, Route53, GCP DNS, etc., but you must build a custom binary including the DNS plugin.
- Can be configured dynamically via its admin API, so the control plane can program routes as sandboxes spin up.

### 12b. Pingora
- **Repo:** https://github.com/cloudflare/pingora — 26.6k stars, **Apache-2.0**.
- Cloudflare's Rust HTTP proxy library (the one that powers their edge). Not a server, a **library** — you write your proxy in Rust against it.
- Right answer if/when we outgrow Caddy on a single machine. Order of magnitude lower CPU per request than Caddy/nginx.
- v1 is overkill for us. Park for v2.

### 12c. frp (fatedier/frp)
- **Repo:** https://github.com/fatedier/frp — 106.4k stars, **Apache-2.0**.
- Reverse-tunnel from sandbox → public proxy. The sandbox dials out, the proxy accepts the inbound request and tunnels it back. Useful if sandboxes are behind NAT.
- Not the right shape for our `<sandbox>-<port>.sb.daytonah.com` use case. Better fit when the sandbox host is on a customer network we don't control.

### 12d. sish
- **Repo:** https://github.com/antoniomika/sish — 4.6k stars, **MIT**.
- "ngrok over plain SSH." Sandbox runs `ssh -R port:localhost:port sish.daytonah.com` and we get a public URL. Brilliant for the "expose dev server" UX.
- Limited: SSH-only auth model, less flexible than a proper proxy.

### 12e. Cloudflare Tunnel
- Closed source (`cloudflared` is OSS, the edge isn't).
- Outbound-only from sandbox → Cloudflare edge. 1–10 Gbps per tunnel, free DDoS protection.
- The pricing scales with usage and Cloudflare can be a vendor-lock concern, but the operational story is unbeatable for "free wildcard cert + global edge + DDoS." If we're shipping an MVP **this is the lowest-risk choice**.

### 12f. Tailscale Funnel
- WireGuard-based, narrow public exposure. 100 Mbps – 1 Gbps. Better for "share with a coworker," **not for production public traffic**. Skip for our use case.

### 12g. Pomerium
- **Repo:** https://github.com/pomerium/pomerium — 4.8k stars, **Apache-2.0**.
- Identity-aware proxy. Useful when we want "only logged-in users on org X can hit `<sandbox>.sb.daytonah.com`." Add as an option behind Caddy, not as the primary edge.

**Recommendation for the proxy layer:**
- **v0/v1: Caddy** with on-demand TLS + Cloudflare DNS-01 wildcard for `*.sb.daytonah.com`. Drive route updates via Caddy's admin API from our Bun control plane. Hosted single-region, fronted by Cloudflare.
- **Optional adjacent:** sish for an `ssh -R` "share my port" UX.
- **v2: Pingora** if we hit CPU walls on Caddy at scale.
- **Alternative MVP shortcut:** Cloudflare Tunnel from each sandbox host → Cloudflare edge. Slower but zero cert/edge ops on our side. Vendor lock-in is real but recoverable.

---

## 13. Other useful infra OSS

### 13a. Object storage
- **Minio:** https://github.com/minio/minio — 60.9k stars, **AGPL-3.0**. **Minio entered "maintenance mode" in December 2025** — no new features, no PR reviews, maybe no security patches. The AGPL was already ugly; the maintenance mode makes it disqualifying. **Do not pick Minio in 2026.**
- **Garage:** https://github.com/deuxfleurs-org/garage (mirror; canonical at https://git.deuxfleurs.fr/Deuxfleurs/garage) — 3.7k stars, **AGPL-3.0**, Rust. Designed for **small, geo-distributed self-hosted clusters**. v2.0 (Jun 2025) added a proper admin API. Lower throughput than Minio in single-DC benchmarks but better at high latency and geographically distributed setups. **AGPL still applies** — same trap.
- **SeaweedFS:** https://github.com/seaweedfs/seaweedfs — 32.2k stars, **Apache-2.0**. Most permissive of the three. Distributed file/S3/Iceberg storage, billions-of-files scale. Less polished S3 surface than Minio but **the only license-clean option in this list**.

**Pragmatic take:** Use **Cloudflare R2 / AWS S3 / GCS** as the actual blob store for v1 (zero ops). Internal abstraction layer should let us swap to **SeaweedFS** if we later want to self-host. **Avoid Minio and Garage solely because of the AGPL** — same reason as Daytona.

### 13b. Access / identity
- **Hashicorp Boundary:** https://github.com/hashicorp/boundary — 4k stars, **BSL** (same as Nomad). Identity-based access to dynamic infra. Same competitive-clause concern. Skip for the same reason.
- **Teleport:** https://github.com/gravitational/teleport — 20.3k stars, **AGPL-3.0** (Gravitational relicensed). Excellent SSH/K8s/DB access proxy with audit. AGPL kills it for embedding.

### 13c. Tunneling / WS
- **wstunnel:** https://github.com/erebe/wstunnel — 6.7k stars, **BSD-3-Clause**. TCP/UDP over WebSocket. Useful when we need to bridge gRPC or arbitrary TCP through proxies that only allow HTTP. License is permissive — can vendor freely.
- **websocketd:** classic, MIT. Toy-grade for our needs.

**Verdict on infra OSS:** Most of the obvious "open source toolbox" projects in this category have been relicensed to copyleft (AGPL) or BSL between 2023–2025. The **Apache/MIT/BSD survivors that we'd actually depend on** are: Caddy, Pingora, SeaweedFS, wstunnel, and (managed services) Cloudflare R2 / S3 / GCS.

---

## Build vs. Fork vs. Glue — the call

### Fork as the base
- **CubeSandbox** (https://github.com/TencentCloud/CubeSandbox, Apache-2.0) — fork the entire compute plane: hypervisor (rust-vmm/KVM), Cubelet (per-node agent), CubeNet (eBPF networking), CubeShim (OCI translation). Replace CubeAPI with our own Bun API. Keep CubeMaster as the per-region scheduler initially, plan to swap with our Bun scheduler in v2.
- **`envd` from E2B** (https://github.com/e2b-dev/infra, Apache-2.0) — if CubeSandbox's in-VM `agent` doesn't fit, lift E2B's `envd` and its proto contracts directly. Both are Apache.

### Glue (use as-is via stable interfaces)
- **Firecracker + Cloud Hypervisor** (Apache-2.0) — both are libraries called via API by our scheduler. FC for ephemeral, CH for GPU/long-lived.
- **Caddy** (Apache-2.0) — front-door HTTPS proxy with on-demand TLS for `*.sb.daytonah.com`. Drive via its admin API from Bun.
- **firecracker-containerd** (Apache-2.0) — only if we want containerd's image/snapshotter ecosystem behind our scheduler (alternative to building lazy-FUSE Modal-style).
- **Postgres + ClickHouse** — boring, correct.
- **Cloudflare R2 (or AWS S3)** — blob store. SeaweedFS for self-hosted future.
- **wstunnel** (BSD) — if we need TCP-over-WS bridging.
- **sish** (MIT) — optional `ssh -R` UX layer.

### Write from scratch in Bun/TS (and why)
1. **Control plane API.** Every existing control plane is either AGPL (Daytona, Coder, Gitpod), BSL (Nomad, Boundary), or in a different language (E2B's Go). We want Bun for hot iteration and an idiomatic TS SDK story. The API surface (sandbox CRUD, exec, FS, snapshots, billing) is well understood — copy it from Daytona's OpenAPI spec.
2. **Scheduler / placement.** Sandbox placement is much simpler than a general workload scheduler. ~1-3k LoC of Bun + Postgres can do "find warmest node in region with X CPU/Y RAM free, place microVM, retry on failure." Avoid Nomad's BSL hazard.
3. **In-VM agent (if we don't lift `envd`).** Even if we lift `envd`, we'll want a thin Bun-side proxy/adapter so the rest of our codebase stays in one language.
4. **Billing/usage metering.** Always custom; never reuse.
5. **Auth & multi-tenancy boundary.** Custom. Could lean on Clerk/WorkOS as managed services for v1.
6. **Image build pipeline.** Could glue Packer/buildkit as v0; will likely want a custom CAS-based pipeline (Modal-style) for v2.

### License/CLA red-flag list (memorize this)

| Project | License | Risk |
|---|---|---|
| **Daytona** | AGPL-3.0 | **Disqualifying** for any code reuse in our SaaS. |
| **Coder** | AGPL-3.0 | Same. |
| **Gitpod** | AGPL-3.0 | Same. |
| **LXD (Canonical)** | AGPL-3.0 (relicensed late 2024) | Use **Incus** instead. |
| **Teleport** | AGPL-3.0 | Disqualifying for embedding. |
| **Minio** | AGPL-3.0 + maintenance mode | Avoid. |
| **Garage** | AGPL-3.0 | Avoid for embedded use. |
| **Nomad** | BSL 1.1 (competitive-use clause) | Avoid; potentially disqualifying for a sandbox-as-a-service. |
| **Boundary** | BSL 1.1 | Same. |
| **Terraform** ≥ v1.6 | BSL 1.1 | If we use Terraform in our infra, pin to **v1.5.7** (last MPL-2.0) or use **OpenTofu** (MPL-2.0 fork). |
| **Tencent CubeSandbox CLA** | Apache-2.0 + (likely) CLA for upstream | Read CLA before contributing back. License of the code itself is fine. |
| **E2B / Vercel Sandbox SDK** | Apache-2.0 | Clean. |
| **Caddy / Pingora / Firecracker / Cloud Hypervisor / Kata / Incus / SeaweedFS** | Apache-2.0 (or BSD) | All clean. Use freely. |
| **flintlock** | MPL-2.0 | File-level copyleft. Fine to link from proprietary code. |

### The two-paragraph summary you can give the CEO

The market is hot, the OSS substrate is unusually generous right now, and there is exactly one project we should consider forking: **Tencent's CubeSandbox**, open-sourced 4 weeks ago under Apache-2.0, providing a rust-vmm/KVM compute plane that already hits the performance numbers (60ms cold start, < 5MB overhead, 2000 sandboxes/node) we'd want for v1. Around it we glue **Firecracker** (and Cloud Hypervisor for GPU/long-lived sandboxes), **Caddy with on-demand TLS** for the `*.sb.daytonah.com` ingress, and either Cloudflare R2 or eventually SeaweedFS for blob storage. We lift architecture and proto contracts (not code) from **E2B's `infra` repo** — in particular their `envd` in-VM agent and orchestrator gRPC interfaces, all Apache-licensed. We treat **Daytona, Coder, Gitpod, Modal** as design references only — Daytona/Coder/Gitpod are AGPL, Modal is closed.

The control plane API (Bun/TypeScript), the placement scheduler, the billing surface, and the customer-facing SDKs are all written from scratch. Avoid Nomad and Boundary (BSL competitive clauses), avoid Minio/Garage/Teleport/LXD/Daytona/Coder/Gitpod for any code reuse (AGPL), and pin Terraform at v1.5.7 or switch to OpenTofu. The total time-to-MVP, with this plan, is dominated by control-plane work — the hard parts of the compute plane are gifts from CubeSandbox and E2B.

---

_End of report. Total est. words: ~3,800._
