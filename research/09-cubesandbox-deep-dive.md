# 09 — CubeSandbox Deep Dive (Tencent Cloud, Apache-2.0)

*Synthesized May 2026 from direct repo inspection of `github.com/TencentCloud/CubeSandbox` (master branch, last push 2026-05-11). Goal: understand exactly what they shipped, what works, what we should lift, what we should write ourselves, and how this changes our v1 plan.*

---

## 0. TL;DR

CubeSandbox is the **most direct fit** to what DaytoNah is trying to build that exists in OSS today. **Apache-2.0** verified. Production-validated at Tencent Cloud scale. Hits **<60ms cold start, <5MB per-instance overhead, ~100 concurrent boots/host**. E2B SDK drop-in compatible.

**My recommendation: do NOT fork wholesale, but DO lift three pieces and adopt one strategic decision.**

**Lift directly (Apache 2.0, just take the code):**
1. **CubeVS** — their eBPF virtual switch (3 BPF programs + 9 BPF maps + Go control library). It is genuinely better than the tc-redirect-tap + nftables pattern we sketched in 05. Replaces our networking layer.
2. **The link-local-IP trick** — every sandbox uses the same internal IP `169.254.68.6`. No per-VM IP allocation, no IP exhaustion, no ARP problems. Distinguishes by TAP ifindex in eBPF maps. Brilliant. Just adopt the design pattern.
3. **E2B SDK compatibility as our default API surface** — `import { Sandbox } from '@e2b/code-interpreter'; sandbox = Sandbox.create(...)` should "just work" against DaytoNah by changing one env var. This is THE go-to-market wedge.

**Reconsider strategically:**
4. **Cloud Hypervisor as VMM choice** — CubeSandbox uses Cloud Hypervisor (not Firecracker) and still hits 60ms cold start. CH gives us live migration, GPU passthrough, and richer device support that Firecracker doesn't. We picked FC mostly for cold-start; if CH can match it, the case for CH grows.

**Track for v2/v3, don't build now:**
5. **PVM kernel** — Tencent's nested-virt-on-any-cloud-VM kernel. Could let DaytoNah deploy on any AWS/GCP/Azure VM without bare-metal contracts. Major product expansion path.
6. **CubeShim (containerd shim v2)** — gives "drop into existing Kubernetes" deployment story. Powerful for enterprise sales.

**Don't lift:**
- **CubeAPI / CubeMaster / Cubelet / CubeProxy** — these are Rust/Go components built with Tencent's specific stack choices (MySQL, OpenResty, k8s.io libs). We're going Bun + Postgres. Lift design lessons, not code.

---

## 1. What CubeSandbox actually is

**Repo:** `github.com/TencentCloud/CubeSandbox`. Created 2026-04-10. Last push 2026-05-11 (active). 5,305 stars in one month, 385 forks. Apache-2.0 verified in `LICENSE` (despite GitHub API showing "NOASSERTION" because of multiple license headers in the file).

**Languages by bytes:** Rust 6.7 MB, Go 3.4 MB, C 2.4 MB (BPF + KVM glue), Shell 343 KB, TypeScript 112 KB (web dashboard), Python 54 KB (examples).

**Built on top of (all Apache 2.0):**
- **Cloud Hypervisor** (rust-vmm based VMM) — they fork it as the `hypervisor/` directory.
- **Kata Containers** — they fork the agent (`agent/` directory uses `rustjail` + `cube/` + `vsock-exporter/`).
- **virtiofsd** — vendored.
- **containerd-shim-rs** — basis for CubeShim.
- **ttrpc-rust** — vsock RPC protocol.

**Production validation:** Tencent Cloud has deployed PVM-backed instances at scale; CubeSandbox is the productization of their internal Serverless Cloud Function (SCF) sandbox.

**Key claims (verified via README + benchmarks images in repo):**
- Cold start (single concurrency): ~60 ms
- Cold start (50 concurrency): avg 67 ms, P95 90 ms, P99 137 ms — consistently sub-150 ms
- Per-instance memory overhead: <5 MB (with sandbox specs ≤ 32 GB)
- Density: thousands of stopped, ~100 active per node

Compare to our DaytoNah targets (master plan §5 "differentiator wager"):
- Cold start <100 ms p50, <200 ms p99 → **CubeSandbox already exceeds this.**
- Memory overhead <5 MB → **CubeSandbox already meets this.**
- Density 448 active 1 GB sandboxes per host (master plan §6) → **CubeSandbox claims similar.**

**Conclusion: the differentiator wager (UFFD + memfile CAS) is no longer "build something nobody has" — it's now "build something CubeSandbox has, but with our own twist." That changes the wager calculus.**

---

## 2. CubeSandbox architecture (verified from repo inspection)

```
                              ┌──────────────────┐
                              │  E2B SDK Client  │  (Python, JS)
                              └────────┬─────────┘
                                       │ HTTPS
                                       ▼
                       ┌─────────────────────────────────┐
                       │   CubeAPI (Rust)                │   E2B-compatible REST gateway
                       │   - Hono-equivalent in Rust     │
                       │   - JWT/API-key auth            │
                       └────────┬────────────────────────┘
                                │
                                ▼
            ┌────────────────────────────────────────────────────┐
            │   CubeMaster (Go) — control plane                  │
            │   - Cluster orchestrator                            │
            │   - MySQL (gorm) + Redis state                      │
            │   - Lifts k8s.io/component-helpers scheduling lib   │
            │   - Listens on :8089, dispatches to Cubelets        │
            └────────────────────┬───────────────────────────────┘
                                 │
            ┌────────────────────┴───────────────────────────────┐
            │                                                     │
            ▼                                                     ▼
  ┌──────────────────┐                              ┌──────────────────┐
  │  Compute Node 1  │                              │  Compute Node N  │
  │                  │                              │                  │
  │ ┌──────────────┐ │                              │ ┌──────────────┐ │
  │ │ Cubelet (Go) │ │   per-node agent             │ │ Cubelet (Go) │ │
  │ │ - lifecycle  │ │   - registers to Master      │ │              │ │
  │ │ - bbolt KV   │ │   - drives CubeShim per VM   │ └──────────────┘ │
  │ └──────┬───────┘ │                              │                  │
  │        │         │                              │ ┌──────────────┐ │
  │ ┌──────▼───────┐ │                              │ │network-agent │ │
  │ │  CubeShim    │ │   containerd shim v2 (Rust)  │ │  + CubeVS    │ │
  │ │  (Rust)      │ │   - per-VM process            │ └──────────────┘ │
  │ └──────┬───────┘ │   - ttrpc client to in-VM     │                  │
  │        │         │                              └──────────────────┘
  │ ┌──────▼─────────┐
  │ │ CubeHypervisor │  Cloud Hypervisor fork (Rust)
  │ │  (KVM MicroVM) │  - per-VM process
  │ │                │  - virtio-net via TAP managed by network-agent
  │ │  ┌──────────┐  │
  │ │  │ MicroVM  │  │
  │ │  │          │  │
  │ │  │ cube-    │  │  Kata Containers agent fork (Rust, musl-static)
  │ │  │ agent    │  │  - PID 1 in guest
  │ │  │ /sbin/init│  │  - ttrpc over vsock back to CubeShim
  │ │  │          │  │  - rustjail (OCI runtime primitives)
  │ │  │ workload │  │  - container in guest
  │ │  └──────────┘  │
  │ └────────────────┘
  │                  │
  │ ┌──────────────┐ │
  │ │network-agent │ │   Go process driving CubeVS BPF programs
  │ │  + CubeVS    │ │   - eBPF data path: SNAT, policy, sessions
  │ └──────────────┘ │
  └──────────────────┘

   Inbound from external network:
       Client → CubeProxy (nginx + Lua/OpenResty)
              → parses Host header `<port>-<sandbox_id>.<domain>`
              → routes to cube-net-agent on the right node
              → eBPF DNATs to TAP → MicroVM listen port

   Inbound from external client to cube-api:
       Client → CubeAPI (Rust REST)
              → CubeMaster (Go scheduler)
              → Cubelet on chosen node (Go)
              → CubeShim → CubeHypervisor → boot or resume MicroVM
```

### 2.1 Components broken down (with my own assessment)

| Component | Lang | Lines (estimated from size) | What it does | DaytoNah relevance |
|---|---|---|---|---|
| **CubeAPI** | Rust | ~5k | E2B-compatible REST gateway. Auth, request routing into CubeMaster. | **Don't lift code; copy the API surface.** We use Bun + Hono. |
| **CubeMaster** | Go | ~30k | Cluster orchestrator. MySQL + Redis state. Lifts `k8s.io/component-helpers` for scheduling primitives. Listens on :8089. | **Don't lift; design lessons valuable.** Note their use of K8s scheduling library. |
| **CubeProxy** | nginx + Lua (OpenResty) | ~6k Lua | Reverse proxy that parses Host header `<port>-<sandbox_id>.<domain>` and routes to the right sandbox. nginx for TLS + perf. | **Don't lift; Bun + Caddy serves us better.** OpenResty is industrial-grade though — keep as fallback. |
| **Cubelet** | Go | ~80k+ | Per-node agent. Manages full lifecycle of all sandbox instances on a single node. Big — contains storage, network, plugins, services dirs. Uses `cilium/ebpf`, `containerd/ttrpc`, `etcd bbolt`. | **Don't lift code; copy patterns.** We're writing our own host agent in Go. |
| **CubeShim** | Rust | ~10k | containerd shim v2 implementation. One process per sandbox VM. Speaks ttrpc to cube-agent over vsock. | **Don't lift v1; consider v2 for K8s integration.** |
| **CubeHypervisor** | Rust | massive (full CH fork) | Cloud Hypervisor fork — VMM in Rust. acpi_tables, vfio_user, virtio-devices, virtiofsd, vmm, vm-migration etc. | **Maybe LIFT.** See §5 below — strong reconsideration of FC vs CH. |
| **agent (cube-agent)** | Rust (musl static) | ~30k | In-VM PID 1 init. Kata fork. ttrpc over vsock. rustjail for OCI. Custom `cube/` extensions. vsock-exporter for metrics. | **Maybe LIFT for v2.** Mature, but bigger than what we'd write fresh. |
| **CubeNet (CubeVS)** | C (BPF) + Go | ~20k C, ~5k Go | The eBPF virtual switch. 3 BPF programs (`from_cube`, `from_world`, `from_envoy`) + 1 XDP filter (`filter_from_cube`) + 9 pinned BPF maps. Go library `cubevs/` for lifecycle. | **LIFT DIRECTLY.** This is the strongest single pickup. See §3. |
| **CubeAPI dashboard** | TypeScript (web/) | ~5k | Web UI for cluster management. | **Don't lift; build our own with our brand.** |

**Rough sense of scope:** CubeSandbox is ~150k lines of code across all components. They've shipped a complete production system in ~1 month of public commits (and presumably much longer internally at Tencent). Wholesale forking would mean inheriting that codebase, their architecture, their license headers, their language mix.

---

## 3. CubeVS — the eBPF networking layer (LIFT THIS)

This is the single most impressive piece of CubeSandbox. The `docs/architecture/network.md` is a 23 KB technical specification of how three small eBPF programs replace the traditional Linux Bridge + iptables stack. Read the original; this section summarizes the highlights and explains why it's better than what we sketched in 05-networking.md.

### 3.1 Their design

- **No Linux bridge.** Each sandbox has its own TAP. No software switch.
- **Three BPF programs:**
  - `from_cube` (mvmtap.bpf.c) attached to TC ingress on each sandbox's TAP. Handles outbound packets: ARP proxy, policy check, NAT session create, SNAT, redirect to host NIC.
  - `from_world` (nodenic.bpf.c) attached to TC ingress on host eth0. Handles inbound packets: session reverse-NAT or port-mapping DNAT.
  - `from_envoy` (localgw.bpf.c) attached to TC egress on `cube-dev` (the overlay interface). Handles overlay-to-sandbox DNAT.
  - Plus an XDP early-reject filter (`filter_from_cube`) on cube-dev to drop unsolicited inbound TCP/UDP at the earliest possible point.
- **9 pinned BPF maps** as shared state between programs and the Go control library.
- **Per-sandbox network policy** via LPM tries in BPF maps for CIDR allow/deny lists.
- **Stateful NAT session tracking** modeled after `nf_conntrack` — 11 TCP states, separate UDP/ICMP state machines, per-state timeouts, background reaper goroutine.
- **SNAT port allocation** with collision-resistant insertion (BPF_NOEXIST flag, retry up to 10 times, drop if all fail).
- **ARP proxy in BPF** so sandboxes have a "default gateway" without an actual host at that IP.
- **Always-denied CIDRs** baked in: 10.0.0.0/8, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16. Cannot be overridden.

### 3.2 Why this is better than what we sketched in 05

Our 05-networking.md proposed:
- tc-redirect-tap + nftables masquerade
- Routed /32 IPv4 + /128 IPv6 per VM
- Per-VM netns
- nftables egress rules
- Firecracker token bucket for rate limiting

CubeVS gives us:
- **Higher per-packet performance** (eBPF data path, no userspace hop, no namespace traversal cost).
- **Better policy semantics** (LPM CIDR matching in BPF, allow/deny tries per sandbox, runtime mutable without filter reload).
- **Proper stateful conntrack** (nftables conntrack works but is heavier; eBPF conntrack purpose-built for our scale).
- **Built-in collision-safe SNAT pool** (we'd have to design this ourselves with nftables).
- **Same conceptual model** (per-TAP isolation, no bridge) so it slots into our broader design without rearchitecting.

### 3.3 Their genius design call: shared link-local IP for all sandboxes

Every CubeSandbox sandbox uses **the same internal IP**: `169.254.68.6` (sandbox) talking to `169.254.68.5` (gateway). Distinguished only by TAP ifindex in BPF maps.

**Why this is brilliant:**
- **No IP allocation logic.** No "hand out 10.42.0.0/16 from a per-host pool" code to write/maintain.
- **No IP exhaustion ever.** Even at 1M sandboxes per host (impossible but illustrative), no IP space is consumed.
- **No ARP scaling problems.** Each TAP is a point-to-point link with synthetic ARP responses from the BPF program.
- **Predictable in-VM networking.** Every sandbox sees the exact same default gateway, the exact same DNS server location, the exact same metadata service location. Templates can be portable across hosts/regions trivially.
- **Smaller policy state.** The BPF maps key by ifindex, not by IP, which is much more compact.

We had planned a routed /32 per VM with embedded tenant bits. That was clever but more complex than it needs to be. **CubeSandbox's pattern is simpler and at least as scalable.**

### 3.4 What we lift, exactly

Three options, ranked by leverage:

**Option (a) — Direct fork of CubeNet/cubevs.** Take their `CubeNet/` directory and `Cubelet/network/` glue, plug it into our host agent (Go anyway, so the integration is clean). Minimal code changes; they probably want a few config knobs and a different control-plane glue. **Estimated work: 1–2 days to integrate, 2–3 days to fuzz/test.**

**Option (b) — Adopt the design, write our own implementation.** Same 3-BPF-program shape, our own code, our own control library. More work but no upstream dependency. **Estimated work: 5–7 days to write fresh.**

**Option (c) — Hybrid: lift the three BPF programs, write our own Go control.** Most pragmatic. The BPF code is the hard part and is essentially done. Wrapping it with our own lifecycle library is straightforward. **Estimated work: 2–3 days.**

**My pick: Option (c).** Lift the BPF programs (they're 100% the hard part), write a thin Go control library that fits our host agent's lifecycle. This gets us 90% of the value at 30% of the integration cost.

---

## 4. cube-agent — the in-VM agent (consider LIFTING)

The CubeSandbox in-VM agent is a fork of the Kata Containers agent. It runs as PID 1 in the guest, exposes a ttrpc API over vsock, and uses `rustjail` to run OCI containers inside the VM.

### 4.1 What it gives you

- Battle-tested OCI runtime (rustjail has been running prod Kata workloads for years).
- ttrpc protocol (efficient, vsock-friendly, well-supported in Rust + Go).
- Mount management, namespace setup, network configuration via netlink.
- Container lifecycle: CreateContainer, StartContainer, ExecProcess, SignalProcess, RemoveContainer.
- I/O forwarding (stdio over vsock).
- Prometheus metrics via vsock-exporter.

### 4.2 What it costs

- It's Rust + musl-static. Final binary is probably 15–25 MB (rustjail is sizeable; oci primitives + ttrpc protocol + slog logging).
- Our master plan §4 specifically picked Go for the in-VM agent because `bun build --compile` floors at 50 MB and we wanted a small binary. Go gives us ~5 MB.
- A 20 MB cube-agent vs a 5 MB Go agent — for boot, the difference is ~10 ms of disk read + 5 ms more init time. Not catastrophic.
- The agent is shipped INSIDE the rootfs, so it counts against rootfs size, not memfile size. Doesn't affect dedup.

### 4.3 Trade-off

| Path | Pros | Cons |
|---|---|---|
| Lift cube-agent | Mature OCI runtime; ttrpc protocol stable; matches industry pattern; less code to maintain | 20 MB binary; Rust toolchain dependency; Kata's API is broader than we need |
| Write our own Go agent | 5 MB binary; minimal API surface; fast to write; full ownership | Re-invent OCI runtime if we want full container semantics; less battle-tested |

**My v1 pick: write our own Go agent (matches master plan §4).** The cube-agent feature set is more than we need v1 — we don't actually need full OCI semantics inside our sandbox; we need exec, file ops, port management, web-PTY. Maybe 1k lines of Go.

**My v2/v3 pick: revisit cube-agent.** When we want to support "user-supplied OCI image as a sandbox" (a likely v2 product feature), the cube-agent path becomes attractive because it already runs OCI containers in the VM properly.

---

## 5. CubeHypervisor — the Cloud Hypervisor case grows

CubeSandbox uses **Cloud Hypervisor as its VMM, not Firecracker.** They achieve <60 ms cold starts with CH. This contradicts the conventional wisdom that "FC is the only VMM under 200 ms."

### 5.1 Why this matters

We picked Firecracker primarily because:
- Lowest published cold-start time (~125 ms baseline).
- Smallest VMM memory overhead.
- AWS-validated at scale.

CubeSandbox demonstrates Cloud Hypervisor:
- Hits 60 ms cold start (better than FC baseline).
- Maintains <5 MB memory overhead (matches FC).
- Production-validated at Tencent Cloud scale.
- **Plus:** supports live migration, GPU passthrough (VFIO), ACPI hot-plug, more virtio devices, Windows guests, machine-to-machine migration.

### 5.2 What this means for DaytoNah

Our master plan §9 marked GPU + live migration as v2/v3 deferrals because **Firecracker can't do them**. If we instead pick **Cloud Hypervisor as the v1 VMM**, those features become available without re-architecting:

| Feature | FC v1 | CH v1 |
|---|---|---|
| Cold start | ~125 ms baseline (28 ms with snapshot) | ~60 ms baseline (claimed by CubeSandbox) |
| Live migration | No (deferred to "switch to CH later") | Yes (built-in) |
| GPU passthrough | No (paused 2025) | Yes (VFIO mature) |
| Hot plug | No (very limited) | Yes (CPU, memory, PCI) |
| Windows guests | No | Yes |
| Memory footprint | <5 MB | <5 MB (per CubeSandbox) |
| OSS license | Apache 2.0 | Apache 2.0 |
| Production users | AWS Lambda, Fly.io, Modal-ish | Tencent Cloud (CubeSandbox), Intel, IBM |

### 5.3 Decision matrix

**Stick with Firecracker if:**
- We trust FC's longer production track record more than Tencent's claims.
- We want the simplest VMM possible (FC is more minimal than CH).
- We don't believe we need live migration / GPU / hot plug in v1.

**Switch to Cloud Hypervisor if:**
- We want optionality on GPU and live migration without a v2 rewrite.
- We trust the CubeSandbox cold-start numbers (production-validated, well-documented).
- We're willing to take a slightly larger VMM (~1 MB more code, more devices to audit).

**My pick: Cloud Hypervisor in v1, Firecracker as Plan B.** The optionality is worth the small added complexity. If we later prove CH cold-start in our own setup is bad (>200 ms), we swap to Firecracker. The control plane abstracts the VMM, so this swap is cheap.

This is the **biggest single change to the master plan** prompted by reading CubeSandbox.

---

## 6. PVM — Tencent's nested-virt-on-any-cloud-VM kernel

Hidden in the docs: **PVM (Pagetable-based Virtual Machine)** is a Tencent-developed kernel framework that lets you run KVM-class isolation on a cloud VM that doesn't expose hardware virtualization.

### 6.1 What it is

A modified Linux kernel (open-sourced in OpenCloudOS) that uses **shadow page tables** to implement guest-hypervisor virtualization without requiring nested VT-x/AMD-V from the underlying host. Origin paper: ["PVM: Efficient Shadow Paging for Deploying Secure Containers in Cloud-native Environment"](https://dl.acm.org/doi/10.1145/3600006.3613158).

### 6.2 Why this is potentially huge for DaytoNah

Our master plan assumes we run on **Scaleway bare metal** because we need bare-metal KVM. This locks us to:
- Bare-metal contracts (slower provisioning, harder to scale instantly).
- Specific providers (Scaleway, Hetzner, Latitude, Equinix).
- No deployment on AWS/GCP/Azure standard VM SKUs (their nested virt is unreliable or disabled).

With PVM, we could potentially run DaytoNah hosts on ANY cloud VM. Implications:
- **Instant geographic expansion.** Want to launch in Sao Paulo? Spin up an AWS EC2 there. Jakarta? GCP. No bare-metal contract.
- **Spot/preemptible pricing.** Cloud spot instances are 60-80% cheaper than on-demand.
- **Customer "deploy DaytoNah in your own AWS account" path.** Self-hosted enterprise tier.
- **Disaster recovery via cloud failover.** Scaleway down? Spin up emergency capacity on AWS in minutes.

### 6.3 The trade-offs

- **Performance overhead.** Shadow paging is slower than hardware-assisted virtualization. Numbers not published in the docs; need to benchmark. Tencent claims production-grade but the public numbers are not at the level of "5% overhead."
- **OpenCloudOS dependency.** Their PVM kernel is in OpenCloudOS. Other distros need a custom kernel build. Manageable but it's an ops surface.
- **Security model on a shared physical host.** When we're on a cloud VM, we share hardware with other tenants. Side-channel risk story changes — we no longer fully control the SMT-off decision (the cloud host owns it).
- **Compliance posture.** "Your data is on AWS" vs "Your data is on Scaleway-owned bare metal in Paris" — different sales pitches for different customers.

### 6.4 v2/v3 plan

**Don't use PVM in v1.** Stick with Scaleway bare metal as planned.

**Pencil in for v2:** "DaytoNah Anywhere" tier — deploy DaytoNah on any cloud VM via PVM kernel. Position as the "self-hosted in your VPC" enterprise SKU.

**Worth a focused research stream when we're ready** (1–2 weeks of focused work to evaluate PVM cold-start numbers, isolation guarantees, and operational complexity in our own benchmark).

---

## 7. CubeShim — the containerd integration

CubeShim implements the **containerd shim v2 protocol**, meaning sandboxes can be created/managed by any containerd-using system (most importantly, Kubernetes).

### 7.1 What this gives them

A user with an existing Kubernetes cluster can:
- Install CubeSandbox as a container runtime.
- Run a Pod that spec'es `runtimeClassName: cube-sandbox`.
- That Pod's containers each run inside a Cloud Hypervisor microVM instead of a regular Linux container.
- All existing K8s tooling (kubectl, deployments, services, ingress, monitoring) "just works."

### 7.2 The strategic value

**This is the enterprise sales play.** Enterprises with existing K8s infra resist adopting "yet another platform." If DaytoNah can drop into their existing K8s as a runtime class, the adoption friction drops massively.

### 7.3 v1 vs v2

**v1: don't bother.** Building a containerd shim is non-trivial work and our v1 customers are AI-agent builders who use the E2B SDK directly — not enterprise K8s shops.

**v2: build it.** Once we have product-market fit with the AI-agent SDK customer base, the K8s shim opens enterprise + self-hosted markets.

---

## 8. The E2B SDK compatibility decision

CubeSandbox's killer marketing line: **"Drop-in compatible with the E2B SDK. Migrate from expensive closed-source sandboxes to free Cube Sandbox by changing one URL."**

```python
# Before (E2B):
import os
from e2b_code_interpreter import Sandbox
sandbox = Sandbox.create(template="python-3.13")  # hits e2b.dev

# After (CubeSandbox):
import os
os.environ["E2B_API_URL"] = "http://your-cubesandbox-host:3000"
from e2b_code_interpreter import Sandbox  # SAME IMPORT
sandbox = Sandbox.create(template="python-3.13")  # hits CubeSandbox
```

### 8.1 Why we should do the same

Adopting E2B SDK compatibility:
- **Zero-friction migration.** Every E2B customer becomes a 1-line PR change to switch to DaytoNah.
- **Zero-marketing-spend distribution.** "Drop-in for E2B at 1/10th the cost" is a landing page that writes itself.
- **Pre-existing SDK ecosystem.** Python `e2b-code-interpreter`, JS `@e2b/code-interpreter`, every framework integration (LangChain, LlamaIndex, etc.) — all work for free.
- **No native SDK to write v1.** We can ship our own `@dnah/sdk` later as a "premium features" SDK for things E2B doesn't support.

### 8.2 What it costs

- We adopt E2B's REST API contract for the sandbox lifecycle endpoints. Their API design is fine — we don't need to reinvent it.
- Some loss of API design freedom (we have to match their request/response schemas).
- We can ADD endpoints (snapshot/restore, archive, custom features) as long as the E2B endpoints remain compatible.

### 8.3 v1 plan update

**Adopt E2B SDK as our default API surface.** Master plan §2 (the API surface) gets an update: rename our endpoints to match E2B's where possible, document E2B compatibility prominently, ensure our verify.sh tests E2B SDK against us.

**Keep our own SDK as the "premium" surface** for features E2B doesn't have (snapshot management, archive, custom templates, billing endpoints).

This is the **second-biggest change to the master plan** from reading CubeSandbox.

---

## 9. Template lifecycle — they basically agree with us

CubeSandbox templates follow the exact same lifecycle we planned in master plan day 5:

> 1. **Init (Initialization Build):** Based on a base image (like Ubuntu) and Dockerfile, use a build engine like Buildkit to package a rootfs filesystem.
> 2. **Boot & Snapshot:** Cold boot the initialized rootfs inside a MicroVM. Wait for the system and language environment (like Python, Node) to fully load, then take a snapshot of the memory and state.
> 3. **Deploy (Registration & Publishing):** Register the packaged Rootfs and Snapshot files into the system to become an available Template.

This is exactly our template build pipeline (06-storage-images-snapshots.md §2). **Validation, not change.**

One small detail to lift: their use of **Buildkit** as the rootfs builder. Our plan was `mkfs.ext4 -d` from `docker export`. Buildkit gives us:
- Layer caching (faster rebuilds).
- Concurrent layer execution.
- Frontend-pluggable (Dockerfile, Bake, custom).
- Better integration with existing OCI registries.

**Decision: use Buildkit for the template build pipeline.** Replaces "mkfs.ext4 -d from docker export" in our plan. Same end artifact (raw ext4 rootfs), better build ergonomics.

---

## 10. Multi-node deployment — they validated our control-plane shape

Their multi-node deployment is exactly what we planned:
- A "control node" runs the full stack (CubeMaster + CubeAPI + CubeProxy + MySQL + Redis) AND also acts as a compute node.
- N "compute nodes" run only Cubelet + network-agent + CubeShim, registering to CubeMaster.
- CubeMaster on port 8089 receives registration + scheduling.

This is exactly our master plan §11 path-to-scale 1→5→50 hosts. **Validation, not change.**

One detail: their compute nodes need physical-machine or bare-metal-server (no nested virt). With PVM, that constraint relaxes. Our plan already assumed bare-metal-only for v1.

---

## 11. State storage — they chose MySQL, we chose Postgres

CubeMaster uses MySQL via `gorm` + Redis for hot state. Our plan uses Postgres + Redis-or-just-LISTEN/NOTIFY.

**Both are fine.** MySQL vs Postgres at our scale is a religious choice. We're going Postgres because (a) `LISTEN/NOTIFY` simplifies our scheduler reactivity, (b) Postgres `jsonb` is friendlier than MySQL JSON for our audit log, (c) Scaleway Managed Postgres is a one-click product.

**No change to plan.**

---

## 12. What we should adopt right now (week 1)

Concrete additions to our 7-day build plan:

| Day | Task | Source | Effort delta |
|---|---|---|---|
| Day 4 (networking) | Replace tc-redirect-tap + nftables design with **CubeVS BPF programs** (lifted) + thin Go control library. | CubeNet/CubeVS | -1 day (their BPF code is done) |
| Day 4 (networking) | Adopt **link-local-IP-for-all-sandboxes** (`169.254.68.6` / `169.254.68.5`). Drop our routed /32 + /128 + embedded-tenant-bits design. | CubeVS network model | -0.5 days |
| Day 5 (templates) | Use **Buildkit** as the template rootfs builder, not raw `mkfs.ext4 -d`. | CubeSandbox templates doc | +0.5 day to integrate |
| Day 6 (control plane) | Make our public API **E2B-SDK-compatible**. Map our `POST /v1/sandboxes` to E2B's actual endpoints (verify with their OpenAPI spec). | E2B compatibility | +0.5 day |
| Day 1–7 (VMM choice) | **Re-evaluate Firecracker vs Cloud Hypervisor.** If CH cold-start in our own benchmark hits <80 ms, switch to CH for v1. Master plan §5 revisited. | CubeHypervisor | +1 day if we switch |

Net effect: our 7-day plan stays at 7 days, with a meaningfully better networking layer + E2B compatibility + likely VMM switch.

---

## 13. What we should track for v2/v3

| Item | Trigger | Effort |
|---|---|---|
| **PVM kernel evaluation** — deploy DaytoNah on any cloud VM, no bare-metal | Demand for "deploy in my AWS VPC" or geographic expansion outside Scaleway regions | 1–2 weeks focused research + 2 weeks integration |
| **CubeShim equivalent** — containerd shim for "DaytoNah on K8s" | First enterprise sales conversation that requires it | 1–2 weeks |
| **cube-agent integration** — replace our Go in-VM agent with Kata fork for full OCI runtime | Customer wants to run user-supplied OCI images as sandboxes | 1 week |

---

## 14. The CubeSandbox vs DaytoNah differentiation question

**If CubeSandbox already does this, why does DaytoNah exist?**

Honest answer: CubeSandbox is brand-new (1 month public), Tencent-backed, EU-data-sovereignty-questionable for EU customers (Tencent = Chinese company), production-grade-but-DIY (you have to deploy and operate it yourself), and pricing-unclear (it's free OSS but the Tencent Cloud SaaS isn't widely sold outside China yet).

DaytoNah's positioning advantages:
1. **EU-based (Scaleway), EU-data-sovereignty.** Important for regulated EU customers who can't put data on Tencent Cloud.
2. **Managed SaaS from day 1.** CubeSandbox is OSS-DIY; we're a managed product with billing, support, SLAs.
3. **E2B-compatible AND CubeSandbox-internals-compatible.** We can pull the best ideas from both.
4. **Deeper differentiation on resume time** — our UFFD + memfile-CAS bet (06d) targets <200 ms p99 resume, faster than what's published for CubeSandbox.
5. **Bun-stack frontend** — faster iteration for product features.
6. **Customer-friendly licensing for proprietary extensions.** Apache base + our proprietary control-plane and dashboard.

**Net positioning: "DaytoNah is the managed EU-sovereign sandbox cloud, built on the best ideas of Firecracker/Cloud Hypervisor/CubeSandbox, with a UFFD-based resume engine that's faster than anyone else's, and a Bun-everywhere stack that ships fast."**

---

## 15. Updated v1 plan summary (delta from 00-MASTER-PLAN.md)

The master plan stands. The deltas from this CubeSandbox deep-dive:

1. **VMM:** lean toward Cloud Hypervisor instead of Firecracker. Benchmark both day 1–2.
2. **Networking:** replace our designed networking with a fork of CubeVS BPF programs + our own Go control wrapper.
3. **Sandbox IP:** adopt the link-local-shared-IP pattern (`169.254.68.6`).
4. **Template builder:** use Buildkit, not raw mkfs.ext4.
5. **API surface:** primary is E2B-SDK-compatible; our own SDK is for premium features.
6. **In-VM agent:** stick with Go (master plan unchanged); revisit cube-agent for v2.
7. **Differentiator wager (UFFD + memfile CAS):** unchanged. Even more important now that CubeSandbox has matched the published 60ms target — we need our wager to land sub-50ms p50 to claim a real differentiation.
8. **PVM kernel:** v2/v3 product expansion path. Not v1.
9. **CubeShim (K8s integration):** v2 enterprise feature.
10. **License compliance:** every CubeSandbox component we lift requires Apache 2.0 attribution in our source. Non-trivial but not painful.

---

## 16. Concerns log

| # | Concern | Fix |
|---|---|---|
| 1 | Tencent's claims are unverified by us; 60 ms cold start might be best-case | Benchmark in our own setup before committing to CH; have FC fallback ready |
| 2 | CubeVS BPF code is C — extends our language footprint to Bun + Go + Rust + C | Treat CubeVS as a vendored kernel module, not active development; we maintain bug fixes only |
| 3 | Tencent + China sourcing might raise eyebrows for some EU customers | Document Apache 2.0 origins clearly; emphasize our independent operation in EU; offer "no Chinese-origin code" tier if needed (would require own networking) |
| 4 | E2B might change their API; we'd need to follow | Track their OpenAPI spec; abstract our API surface so we can support multiple SDK contracts |
| 5 | Cloud Hypervisor is a bigger codebase than Firecracker (more attack surface for VMM bugs) | 7-day patch SLO covers CH too; keep auditing focus on the specific virtio devices we use |
| 6 | If we lift CubeVS, we inherit a debugging story we don't fully own | Hire or contract someone with eBPF expertise; treat CubeVS as a critical path component in our SRE org |

---

## 17. Action items

- [ ] Benchmark Cloud Hypervisor cold start on Scaleway EM-I320E with our own kernel — target <80 ms (decide FC vs CH)
- [ ] Pull CubeNet/CubeVS code; vendor into our repo with attribution
- [ ] Read E2B's OpenAPI spec (e2b.dev/api) and map our endpoints
- [ ] Test the E2B Python SDK against a CubeSandbox install to confirm the contract
- [ ] Update master plan §3.1 architecture diagram to reflect link-local IP + CubeVS
- [ ] Update master plan §7 Day 4 to reflect CubeVS lift
- [ ] Update master plan §9 deferrals to remove "live migration" and "GPU" if we go CH (they become near-term roadmap items, not deferrals)
- [ ] Add "PVM kernel evaluation" as new v2/v3 backlog item

---

## 18. Repo references

- Repo: `https://github.com/TencentCloud/CubeSandbox`
- Architecture overview: `docs/architecture/overview.md`
- Network model (CubeVS): `docs/architecture/network.md` ← **the one piece worth reading in full**
- Quickstart: `docs/guide/quickstart.md`
- Multi-node: `docs/guide/multi-node-deploy.md`
- PVM: `docs/guide/pvm-deploy.md`
- Templates: `docs/guide/templates.md`
- License: `LICENSE` (Apache 2.0)
- OpenAPI: `openapi.yml` (CubeAPI dashboard surface, not the E2B-compat surface)

---

## 19. Bottom line in one paragraph

CubeSandbox is the most sophisticated open-source sandbox cloud we have access to today. **Apache 2.0**, production-validated, hits the 60 ms cold-start / 5 MB overhead bar. The right move is **not to fork wholesale** — that would reduce DaytoNah to "a CubeSandbox skin." The right move is to **lift the genuinely-better pieces** (CubeVS eBPF networking, link-local IP pattern, Buildkit template build), **adopt the strategic decisions they validated** (E2B SDK compatibility, Cloud Hypervisor as VMM choice), and **track the powerful longer-term ideas for our v2/v3 backlog** (PVM kernel for cloud-VM deployment, containerd shim for K8s integration). Net effect on our v1 plan: same 7 days, materially better networking layer, E2B compatibility, likely VMM switch to Cloud Hypervisor. Our differentiator wager (UFFD + memfile CAS) becomes more important, not less — we need to land below CubeSandbox's 60 ms to claim real differentiation.
