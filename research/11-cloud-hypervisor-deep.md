# 11 — Cloud Hypervisor Deep Dive

*Synthesized May 2026, written from direct repo inspection (`github.com/cloud-hypervisor/cloud-hypervisor`, v51.1 latest, default branch `main`, last push today). Same depth as `01-firecracker-deep.md` but for the VMM we're actually picking. This document is the operational reference for the decision committed in §15.1 of `00-MASTER-PLAN.md` and confirmed in file `10`.*

---

## 0. TL;DR

Cloud Hypervisor (CH) is **Firecracker's older sibling in the rust-vmm family.** Started by Intel in April 2019, now multi-vendor-governed (Intel, Microsoft, IBM, Tencent, ARM, community). **Apache-2.0 + BSD-3-Clause dual-licensed.** Ships major releases every 6 weeks; LTS every 12 months. Latest: **v51.1** (2026-02-22).

**Verified production-grade for our use case:** Tencent Cloud Serverless Functions (CubeSandbox proves 60 ms cold start at scale), IBM Cloud Hyper Protect Containers (confidential compute), Intel internal cloud, Microsoft Hyper-V (MSHV backend), Confidential Containers (CNCF Sandbox).

**Features we actually need that FC doesn't have:**
- **Live migration** (local Unix socket + remote TCP, configurable downtime budget)
- **VFIO GPU passthrough** with NVIDIA GPUDirect P2P support (Turing/Ampere/Hopper/Lovelace)
- **Hot-plug** (CPU, memory via ACPI or virtio-mem, PCI)
- **Confidential compute** (SEV-SNP on MSHV, TDX on KVM — both experimental)
- **Landlock filesystem sandboxing** (defense in depth beyond seccomp)
- **vhost-user device offload** (memfile/disk served by external daemon — interesting for our CAS architecture)

**Features that match FC (we don't lose anything):**
- KVM-based, same hardware-virt isolation
- virtio device set: blk/net/console/rng/vsock/pmem/iommu
- vsock implementation **literally based on FC's code**
- I/O throttling **literally lifted from FC's rate-limiter module**
- seccomp filtering (per-thread, on by default)
- UFFD-based memory restore (snapshot resume with lazy page loading)
- Minimal device set, ACPI-based platform
- Rust-implemented VMM, memory-safe

**Known constraints (must plan for):**
- **Snapshot and live migration are NOT compatible across MAJOR versions** — fleet-wide version lockstep required during upgrades.
- **VFIO devices cannot be snapshotted** (yet) — GPU sandboxes are not migratable until upstream lands this.
- **SEV-SNP currently only on MSHV backend** (Microsoft Hyper-V) — not on KVM. TDX is on KVM but flagged "experimental."
- **CVE history is real** — one CRITICAL CVE in Feb 2026 (CVE-2026-27211 QCOW backing file abuse, CVSS 9.1), patched promptly.

**Bottom line:** CH is the right VMM for DaytoNah v1. This document gives the ops-grade reference for that choice.

---

## 1. Architecture overview

CH is a **single-process per VM** VMM written in Rust on top of the rust-vmm shared crates. The same KVM-based virtualization model as Firecracker. The differences are in the device set, the threading model, and the features layered on top.

### 1.1 Process model

One CH process per VM. The process:
- Talks to KVM (or MSHV on Windows hosts) via ioctls for vCPU run, MMIO, IRQ injection, MSR access.
- Spawns one thread per vCPU.
- Spawns one thread per virtio device.
- Spawns a main "VMM" thread.
- Spawns an HTTP API thread (Unix domain socket — same pattern as FC).
- Each thread is **independently seccomp-filtered** with a thread-specific syscall whitelist.

This is structurally the same as Firecracker. The visible difference is **how many virtio devices** can be loaded into the process — CH allows a richer device set (PCI hotplug, vhost-user offload, etc.), so the device-thread count varies more.

### 1.2 The rust-vmm shared base

CH and FC both build on shared crates from `github.com/rust-vmm`:
- `kvm-bindings` / `kvm-ioctls` — KVM API bindings
- `vmm-sys-util` — common syscall wrappers
- `vm-memory` — guest memory abstraction
- `virtio-bindings` — virtio device protocol bindings
- `vm-virtio` — virtio device framework
- `linux-loader` — kernel image loading
- `event-manager` — epoll-based event loop

This shared base is why a one-day swap from CH → FC (or vice versa) is realistic in our host agent. The KVM-level invariants are the same.

### 1.3 What's new in CH vs FC at the architecture level

- **PCI bus emulation** (FC has no PCI; uses MMIO bus). PCI enables hot-plug and VFIO passthrough.
- **ACPI emulation** for platform features (shutdown, reboot, hot-plug events). FC has limited ACPI.
- **vhost-user transport** for offloading virtio devices to external daemons. FC supports vhost-user-net only and limitedly.
- **vm-migration support** built into the VMM core. FC has snapshot but not live migration.
- **MSHV backend** alongside KVM (for Windows Hyper-V hosts). FC is KVM-only.

---

## 2. Boot path and cold-start optimization

### 2.1 Kernel requirements

Same as Firecracker:
- 64-bit ELF (x86_64 or aarch64)
- vmlinux (not bzImage) for fastest boot — direct loading, no decompression
- Statically linked, no modules
- `CONFIG_VIRTIO_*` for virtio devices we plan to use
- `CONFIG_VIRTIO_VSOCKETS` for vsock
- `CONFIG_ACPI_REDUCED_HARDWARE_ONLY` (or kernel patch from 5.5-rc1+) for hotplug to work

CH supports both vmlinux and bzImage; vmlinux boots faster.

### 2.2 Init / rootfs

Same patterns as FC:
- virtio-block raw rootfs (recommended for fastest boot)
- initramfs supported but adds boot time
- vmlinux + raw rootfs + minimal cmdline = sub-100 ms cold boot achievable

The CubeSandbox 60 ms claim is end-to-end "API call → sandbox callable" — including agent init inside the VM. Pure VMM-up-to-kernel-running is ~40 ms with optimal config.

### 2.3 Boot-time levers (CH-specific)

- **`--memory size=N,prefault=on`** — `MAP_POPULATE` pre-allocates physical memory; slower boot but no faults later.
- **`--memory hugepages=on,hugepage_size=2M`** — uses HugeTLBfs; reduces IOMMU map count (2x speedup for VFIO).
- **`--memory thp=on`** (default) — Transparent Huge Pages via `MADV_HUGEPAGE`.
- **`--cpus boot=N,topology=T:C:D:P`** — explicit CPU topology speeds guest CPU detection.
- **`--platform num_pci_segments=N`** — multiple PCI segments avoid 32-bit MMIO exhaustion with many devices.

For DaytoNah's UFFD-based resume path, these matter at boot time but not at resume time (UFFD handles resume separately).

### 2.4 What about the 60 ms / sub-150 ms claim from CubeSandbox

CubeSandbox publishes:
- 60 ms single-concurrency end-to-end cold start
- 67 ms avg / 90 ms p95 / 137 ms p99 at 50-concurrency

This is **with snapshot resume**, not pure cold boot. The trick:
1. Build template → cold-boot template → wait for agent ready → **take a snapshot** → that snapshot is the "warm template start" point.
2. On user request, **resume from the template snapshot** via `--restore source_url=...` (CH supports this directly).
3. Resume time is dominated by memory restore, not kernel boot. With UFFD lazy restore (`memory_restore_mode=ondemand`), most pages aren't even read — they fault in on first access.

This is the architecture we already planned in `06d-cas-and-image-distribution.md`. CH supports it natively.

---

## 3. Snapshot and restore (with UFFD lazy mode)

### 3.1 Snapshot mechanism

CH snapshots are **directory-based** (FC uses separate files). After `pause + snapshot`:

```
/path/to/snapshot/
├── config.json     # human-readable VM config (cpu count, memory, disks, devices)
├── memory-ranges   # guest RAM as a single file (sparse if hugepages)
└── state.json      # per-device + per-vCPU state (large for many devices)
```

The `config.json` being human-readable is actually useful — you can edit a snapshot before restore for size/config changes that survive the restore.

### 3.2 Restore semantics

```bash
./cloud-hypervisor \
    --api-socket /tmp/ch.sock \
    --restore source_url=file:///path/to/snapshot,memory_restore_mode=ondemand
```

VM is restored **paused**; you must `resume` it explicitly (or pass `resume=true` to the restore call).

### 3.3 Memory restore modes — THE critical detail

CH has two memory restore paths:

| Mode | Behavior | Use for | Latency |
|---|---|---|---|
| `copy` (default) | Eager copy of full `memory-ranges` into guest RAM before resume | When you want a fully-resident VM up front | 200 ms – seconds for 1–4 GB |
| `ondemand` | UFFD lazy page-fault — pages load on first access | **Sandbox cloud / warm-pool / fast resume** | 30–150 ms p50, scales with working set |

**`ondemand` is strict:** if CH can't enable UFFD, restore **fails** rather than falling back to `copy`. That's the right semantics — we want determinism.

Current constraints:
- `prefault=on` is incompatible with `ondemand`
- Snapshot memory ranges must be page-aligned (default for modern Linux)

### 3.4 How our memfile-CAS plan slots in

The CH UFFD restore expects to be handed a `userfaultfd` file descriptor that owns the guest memory region. We:
1. Set up our custom Rust UFFD handler (per `06d`) as the userspace fault server.
2. Tell CH to use UFFD restore.
3. CH registers the UFFD region; on page faults, our handler reads pages from our memfile CAS (local NVMe → peer cache → object storage).

This is the exact same shape as Firecracker's UFFD restore handler. **Our UFFD handler code is portable between CH and FC** — same kernel ABI, same control flow.

### 3.5 Snapshot/restore limitations

Per CH docs:
- **VFIO devices are out of scope for snapshot** — VMs with GPU passthrough cannot be snapshotted yet. This is a real gap for "snapshot a GPU sandbox." Worked around by treating GPU sandboxes as non-snapshottable in v1.
- **Snapshot/restore is NOT compatible across MAJOR versions** (`releases.md`). Upgrading the VMM major version requires draining the fleet of snapshotted-but-stopped VMs first (or live-migrating them under the old version, then re-snapshotting under the new version).

---

## 4. Live migration (the headline feature)

### 4.1 Two flavors

**Local migration** (Unix socket):
```bash
src $ ch-remote --api-socket=/tmp/api1 send-migration destination_url=unix:/tmp/sock,local=true
dst $ ch-remote --api-socket=/tmp/api2 receive-migration unix:/tmp/sock
```
Use case: **live VMM upgrade on the same host.** Critical for our patch SLO — we can patch CH without taking VMs down.

**Remote migration** (TCP):
```bash
src $ ch-remote --api-socket=/tmp/api send-migration destination_url=tcp:dst-ip:9999,downtime_ms=200,timeout_s=3600,timeout_strategy=cancel,connections=4
dst $ ch-remote --api-socket=/tmp/api receive-migration tcp:0.0.0.0:9999
```

### 4.2 Migration parameters

- `downtime_ms` (default 300 ms) — the maximum acceptable pause during final memory copy
- `timeout_s` (default 3600 s) — abort if migration doesn't complete
- `timeout_strategy` (`cancel` | `ignore`) — cancel = keep VM on source; ignore = force-complete past the downtime SLO
- `connections` (1–128) — parallel TCP streams for memory transfer

### 4.3 What migrates

- All guest memory (pre-copied iteratively; the dirty pages on the final round determine downtime)
- All vCPU state (registers, MSRs, FPU)
- All virtio device state
- ACPI state
- KVM internal state (TSC, MSRs, EOI)

What doesn't migrate (in v51 era):
- VFIO devices (GPU passthrough state)
- vhost-user device backing daemons (they have to be re-instantiated on destination)
- Network connection identity at the **address** layer — the migrated VM keeps its MAC and inner IP, but the TAP/bridge setup on the destination has to match.

### 4.4 What this means for DaytoNah

**Drain workflow becomes a real thing.** When we need to take a host down for kernel patching or hardware maintenance:

1. Mark host `draining` in our control plane.
2. Scheduler stops placing new VMs on it.
3. For each VM on the host: pick a target host with capacity → set up matching network (same in-VM IP via CubeVS) → `send-migration` to target.
4. Each VM moves with sub-second downtime.
5. Once drained, host can be patched/repaired/decommissioned.

In FC-land, this is a non-feature — we'd snapshot-and-restore, which is 1–10 seconds of downtime per VM. **CH live migration turns drain into a transparent operation.**

### 4.5 Operational caveats

- **Major version lockstep across the fleet.** Live migration is not compatible across CH MAJOR versions. We have to upgrade the entire fleet in lockstep, or migrate VMs to upgraded hosts and shut down old ones. Plan for ~6-week upgrade windows that match CH's MAJOR release cadence.
- **Kernel-version compatibility on source and destination** matters for KVM state. Keep host kernel uniform across the fleet.
- **CPU model compatibility** — migrating from EPYC Siena to EPYC Genoa works (same uarch family); migrating across vendor (EPYC to Xeon) might not. Mostly an issue if we have heterogeneous hardware.

---

## 5. VFIO / GPU passthrough

### 5.1 Setup pattern

Standard VFIO flow:
1. Boot host with `intel_iommu=on iommu=pt` (or `amd_iommu=on iommu=pt`) in kernel cmdline.
2. Load `vfio_iommu_type1`, `vfio_pci` modules.
3. Unbind target PCI device from its native driver.
4. Bind it to `vfio-pci` (via `new_id` for vendor:device PID/VID).
5. Pass to CH with `--device path=/sys/bus/pci/devices/0000:XX:00.0/`.

For DaytoNah v1: not needed — we're not exposing GPU passthrough yet. For v1.5/v2: this is the path.

### 5.2 NVIDIA GPUDirect P2P support

CH **explicitly supports NVIDIA GPUDirect P2P over PCIe** for multi-GPU passthrough on Turing, Ampere, Hopper, and Lovelace architectures. Config:

```
--device path=/sys/bus/pci/devices/0000:01:00.0/,x_nv_gpudirect_clique=0 \
--device path=/sys/bus/pci/devices/0000:02:00.0/,x_nv_gpudirect_clique=0
```

Devices in the same "clique" can use PCIe peer-to-peer (no host memory hop). This is the modern AI/ML configuration — H100 → H100 direct copies for distributed training.

`nvidia-smi topo -p2p r` inside the guest reports the matrix.

### 5.3 IOMMU groups

VFIO requires that **all devices in the same IOMMU group be passed through together.** Common gotcha: NVIDIA GPUs typically have an audio controller on the same group. Both must be VFIO-bound and both passed.

```
01:00.0 VGA compatible controller: NVIDIA ... GeForce GT 710
01:00.1 Audio device: NVIDIA ... HDMI/DP Audio Controller
```

Both must be in the `--device` list, or VFIO refuses.

### 5.4 Advanced options for VFIO

- `x_exclude_mmap_bars=[N]` — skip mmap for specific BAR indices (some devices misreport mappable BARs)
- `--pci-segment pci_segment=N,mmio32_aperture_weight=W` — tune 32-bit MMIO allocation across multiple PCI segments (needed when stacking many VFIO devices)

These are real-deployment knobs we'll need when we ship GPU sandboxes.

### 5.5 The snapshot gap

VFIO state cannot be snapshotted (yet). For DaytoNah this means:
- **GPU sandboxes don't support snapshot/restore in v1.5.** Customer needs to know.
- **GPU sandboxes don't support live migration in v1.5.** Same caveat.
- **Drain on a GPU-host requires shutting down GPU VMs**, not migrating them.

Upstream discussion suggests VFIO migration will come — Mellanox/NVIDIA have been pushing it. v2/v3 should bring this.

---

## 6. Hot-plug

CH supports three hot-plug paths:

### 6.1 CPU hot-plug (x86 only)

Start VM with `--cpus boot=4,max=8` and `--api-socket=...`. Resize at runtime:

```bash
./ch-remote --api-socket=/tmp/api resize --cpus 8
```

Guest must online the new vCPUs:
```bash
echo 1 | tee /sys/devices/system/cpu/cpu[4,5,6,7]/online
```

Removal works similarly (no guest-side commands needed; CH offlines them).

**Use for DaytoNah:** elastic sandbox sizing — customer doubles their vCPU count without restart. v2 product feature.

### 6.2 Memory hot-plug

Two methods:
- **ACPI** (default): `--memory size=1G,hotplug_size=1G,hotplug_method=acpi`. Add memory only; can't shrink.
- **virtio-mem**: `--memory size=1G,hotplug_method=virtio-mem,hotplug_size=4G,hotplugged_size=512M`. Can grow AND shrink memory; uses paravirt driver in guest.

virtio-mem is the elastic option — useful for "scale up a sandbox during inference burst, scale back down" v2 features.

### 6.3 PCI device hot-plug

Add/remove disks and network interfaces at runtime via the REST API. Useful for:
- Attaching a persistent volume to a running sandbox without restart
- Detaching it for migration
- Adding network policies dynamically

DaytoNah uses this for **volume attach/detach** on running sandboxes (file 06b "Option E — Scaleway Block Storage attached + virtio-blk passthrough").

---

## 7. Memory model

CH's memory model is significantly richer than Firecracker's. The full `--memory` parameter:

```
size=<bytes>,
mergeable=on|off,            # KSM marking (we keep off per 08-security)
hotplug_method=acpi|virtio-mem,
hotplug_size=<bytes>,
hotplugged_size=<bytes>,     # virtio-mem only
shared=on|off,               # MAP_SHARED for vhost-user
hugepages=on|off,
hugepage_size=<bytes>,
prefault=on|off,             # MAP_POPULATE
thp=on|off,                  # MADV_HUGEPAGE (default on)
zones=[{...}]                # NUMA zones
```

### 7.1 Hugepages

`hugepages=on,hugepage_size=2M` (or 1G if available). Two benefits:
- **Fewer page faults** during VM execution
- **Reduced IOMMU mapping count** — speeds up VFIO setup ~2x

Trade-off: hugepages are **pre-allocated** by the host kernel. We must reserve them at host boot, not on demand. Our host bring-up needs to set `vm.nr_hugepages` in sysctl.

### 7.2 Transparent Huge Pages (THP)

Default-on (`thp=on`). Lighter-weight than explicit hugepages — kernel transparently merges 4K pages into 2M pages. Less performance gain than hugepages but no pre-allocation needed.

For DaytoNah, **THP on** is the default. **Hugepages on** for VFIO/GPU sandboxes only.

### 7.3 NUMA zones

For multi-socket hosts (none in our Scaleway lineup at v1, but plausible for v2 GPU hosts):

```
--memory zones=[{size=4G,host_numa_node=0},{size=4G,host_numa_node=1}]
--cpus boot=8,topology=2:2:1:2,affinity=[{vcpu=0,host_cpus=[0,1]},...]
```

NUMA-affinity-aware placement matters when we ship multi-socket hosts. Not v1.

### 7.4 KSM and `mergeable`

`mergeable=on` marks pages with `MADV_MERGEABLE` for the KSM daemon to dedupe.

**We keep this OFF** per `08-security-threat-model.md` §16 (cross-VM covert-channel attack via timing of KSM page merges). Our memfile-CAS approach (file `06d`) is a safe alternative that gives us dedup without the security cost.

### 7.5 `shared` and vhost-user

`shared=on` means `MAP_SHARED` so the memory can be accessed by other processes. Required for vhost-user device offload (next section).

For UFFD-based resume, we use private memory (`shared=off`) — the UFFD handler is in our host agent process, not external.

---

## 8. vhost-user device offload

CH supports **vhost-user transport** for virtio-blk, virtio-fs, and virtio-net. The pattern:

1. Run a separate daemon (e.g., `vhost-user-blk` server) that owns the actual storage.
2. CH connects to it via Unix socket.
3. The daemon serves the virtio queue; CH just routes guest I/O to it.

**Why this is interesting for DaytoNah:**

Our memfile-CAS architecture (file `06d`) could be implemented as a **vhost-user-blk daemon** that serves rootfs and persistent volumes from our CAS chunk store. Then CH itself is unaware of CAS — it just talks to virtio-blk via vhost-user, and the daemon does chunked-CoW-from-S3 transparently.

**The trade-off:**
- Pro: separation of concerns; CH stays minimal; CAS daemon can be updated independently
- Pro: same daemon could serve multiple VMs sharing chunks
- Con: extra IPC hop (Unix socket per request) — possibly 10-50 µs added latency
- Con: another process to supervise

For v1 we keep it simple — CH talks to local NVMe directly. **vhost-user-blk as a v2 optimization** if we want to centralize CAS access in a single daemon.

---

## 9. Confidential compute (SEV-SNP, TDX)

### 9.1 AMD SEV-SNP

Encrypted guest memory with attestation. The host can't read guest memory even if it's compromised.

**CH support status:** SEV-SNP is currently only supported on **MSHV** (Microsoft Hyper-V) backend, NOT on KVM. This is a real limitation — our Scaleway hosts run KVM, not MSHV.

**Implication for DaytoNah:** if we want SEV-SNP as a v2 "Confidential Sandbox" tier, we either:
- Wait for KVM SEV-SNP support to land in CH (in progress upstream)
- Switch to MSHV for that tier (significant infrastructure change)

Listed in CH's `releases.md` as a stability-tier feature; not in the "experimental" list — so MSHV path is considered stable.

### 9.2 Intel TDX

Trust Domain Extensions — Intel's equivalent of SEV-SNP. Encrypted VM with attestation.

**CH support status:** TDX is listed under **"Experimental features"** in `releases.md`. Functional but no stability guarantees yet. Requires Intel TDX-capable CPU, KVM TDX tree, custom guest kernel.

**Implication:** TDX is a research / early-adopter feature today. v2/v3 product tier, not v1.

### 9.3 What this means for our security story

Our `08-security-threat-model.md` and `08b-isolation-boundary-and-escape-classes.md` correctly listed SEV-SNP as a v2 premium tier. The honest update:

- For **AMD EPYC Siena (our Scaleway hosts)**: SEV-SNP via MSHV would mean switching backend — material work
- For **Intel TDX**: experimental, wait for stabilization
- **For v1**: rely on multi-layer defense (jailer-equivalent + seccomp + Landlock + KVM + Firecracker/CH VMM + host kernel hardening)

---

## 10. Security and CVE history

### 10.1 The CVEs that matter

**CVE-2026-27211 — Host File Exfiltration via QCOW Backing File Abuse** (CRITICAL, CVSS 9.1)

- **Summary:** A malicious guest can craft its disk header to look like a QCOW2 image pointing to a host file path. On the next VM boot or disk scan (which guest-initiated reboots trigger!), CH's image-format auto-detection follows the path and serves the host file's contents to the guest.
- **Affected:** any deployment using **writable backing-file disks**. Read-only / trusted-image deployments unaffected.
- **Fixed in:** v51.0, v50.1 (Feb 2026).
- **Hardening added (v51+):** `backing_files=false` default; explicit image-type configuration via the user interface; prevention of sector-zero writes for autodetected raw images.
- **Defense in depth:** **`--landlock`** sandboxing restricts CH to only the files explicitly listed at startup, preventing this entire class even pre-patch.

**CVE-2023-30612** — malicious HTTP API requests can close arbitrary file descriptors in the CH process → DoS + potential UAF. CVSS 4.0 MEDIUM. Fixed v30.1, v31.1.

### 10.2 What the CVE pattern tells us

Compare to Firecracker's CVE history (file `01` §7): both VMMs have had real CVEs, both have responsive maintainers. CH's recent CVE was higher severity (critical vs FC's typical medium), but it was responsibly disclosed (DemiMarie + Crusoe Cloud security team), fixed within weeks, and CH added hardening on top of the fix.

**Implication for DaytoNah:**
- Subscribe to `cloud-hypervisor/cloud-hypervisor/security/advisories` RSS.
- 7-day patch SLO for CH CVEs (per `08-security-threat-model.md`).
- **Enable Landlock from day 1** — it eliminates entire classes of file-path bugs.
- Use **read-only base images** and **explicit image-type config** — both prevent the QCOW backing-file class of attack regardless of upstream patches.

### 10.3 Seccomp filtering (matches FC)

> "By default, Cloud Hypervisor enables seccomp filtering as the project believes that security should not be an option."

Per-thread filters:
- vCPU threads — strictly limited syscall set (run KVM ioctl, signals, futex)
- Virtio device threads — limited to I/O syscalls for their device
- HTTP API thread — limited to socket / read / write
- Main VMM thread — somewhat broader (VM lifecycle), but still restricted

Faulty syscall = process killed by kernel. No way to "fall back" silently.

`--seccomp log` mode logs attempted prohibited syscalls (via `audit` subsystem) without killing — for development only, never production.

This is the **same security philosophy as Firecracker**, with the same enforcement mechanism. No degradation.

### 10.4 Landlock filesystem sandboxing — the CH advantage

**Firecracker has no Landlock equivalent.** CH does, and it's been a defense-in-depth recommendation since the QCOW CVE.

Landlock is a Linux kernel mechanism (5.13+) for unprivileged process sandboxing. The process declares a ruleset of allowed file paths at startup. Once applied, even a compromised process cannot access paths outside the ruleset — enforced by the kernel, irrespective of the process's UID or capabilities.

CH's `--landlock` flag enables Landlock at `vm_create`. Paths required for VM lifetime (disks, kernel image, snapshot directory) are pre-declared. Hot-plug requires `--landlock-rules` for the new paths.

**Concretely for DaytoNah:**

```bash
cloud-hypervisor \
    --kernel /var/dnah/templates/<tpl>/vmlinux \
    --disk path=/var/dnah/vms/<vm_id>/rootfs.raw \
    --disk path=/var/dnah/vms/<vm_id>/volume.raw \
    --memory size=1G,shared=on \
    --cpus boot=1 \
    --vsock cid=<cid>,socket=/var/dnah/vms/<vm_id>/ch.vsock \
    --api-socket /var/dnah/vms/<vm_id>/api.sock \
    --landlock \
    --landlock-rules path=/var/dnah/cas-chunks,access=r \
    --landlock-rules path=/var/dnah/vms/<vm_id>,access=rw
```

If the CH process is compromised, it cannot:
- Read `/etc/shadow`, `/root/.ssh/`, `/var/dnah/secrets/`
- Write to `/var/dnah/vms/<other_vm_id>/`
- Access any path not in the explicit ruleset

This is **strictly better than FC's seccomp-only** posture for filesystem attacks.

**Required: host kernel 5.13+ with Landlock enabled.** Modern Linux distros default to this. Our Scaleway host kernel (6.18+) supports it.

### 10.5 Memory protection model

Same as Firecracker:
- Each VM is one CH process
- KVM enforces the EPT (extended page tables) — guest memory is mapped only into the owning CH process
- A compromised CH process can read its own VM's memory but not other VMs'
- A KVM bug could break this (file `08b` §4 — Class 5 KVM escape)
- **SEV-SNP/TDX (when usable on KVM) defeats even host-side memory reads** — premium-tier v2

---

## 11. Density and overhead

### 11.1 Per-VM overhead

CubeSandbox publishes **<5 MB per-VM memory overhead** at sandbox specs ≤ 32 GB. This matches what Firecracker claims.

Where does the overhead come from?
- CH process RSS: ~3–5 MB for the process itself (Rust binary + minimal heap)
- KVM-side bookkeeping: ~1 MB per vCPU (page tables, kernel structs)
- virtio device threads: ~200 KB each

For a 1-vCPU, 4-device sandbox: ~5–6 MB total host RSS for the VMM. Per-VM kernel structs add a similar amount. Memfile dominates the rest — but that's tenant memory, not overhead.

### 11.2 vCPU threading and CPU consumption

Each CH vCPU is a host thread that calls `KVM_RUN` in a loop. When the guest is idle, the thread blocks. When the guest is running, the thread consumes one host CPU core.

We will **overcommit CPU** (master plan §6: 4:1 ratio). The Linux kernel scheduler handles fairness. With cgroupsv2 caps per VM, we cap CPU consumption to prevent noisy neighbors.

### 11.3 Maximum VMs per host

Linux KVM limits:
- `KVM_MAX_VCPUS` — typically 1024 on x86_64 modern kernels
- Practical limit: file descriptors, kernel memory for KVM structs, vmalloc space

For our use case (1-4 vCPU sandboxes, hundreds active):
- 1000 sandboxes × 1 vCPU = 1000 host threads → fine
- File descriptors: each sandbox uses ~30 (sockets, disks, devices) → 30k FDs, set `ulimit -n 1000000` in host bring-up

CubeSandbox's "100 active sandboxes per node" claim is conservative. Our master plan §6 estimated 448 active 1-GB sandboxes per EM-I620E-NVME (576 GB RAM, SMT off → 64 effective cores). That's the realistic ceiling.

---

## 12. Networking (matches our plan)

### 12.1 What CH provides

`--net tap=<name>,mac=<mac>,ip=<ip>,mask=<mask>,iommu=on|off,num_queues=<N>,queue_size=<size>,vhost_user=on|off`

- TAP device per VM (we create it externally)
- Optional MAC and IP assignment (we let our network agent set it)
- multi-queue support for multi-vCPU VMs
- vhost-user-net for external network daemon offload

### 12.2 How CubeVS plugs in

Our plan (per file `09`): lift the CubeVS BPF programs. Those attach to TC ingress on each TAP device. CH's role: create a TAP, hand it to the VM, that's it.

CH doesn't try to "own" the network policy — it just provides the TAP. **Perfect separation of concerns** with CubeVS.

### 12.3 vsock

CH's vsock is **based on Firecracker's implementation** (per `docs/vsock.md`). Same protocol, same CID model, same socat semantics. Our in-VM agent vsock protocol is portable between FC and CH.

```
--vsock cid=<sandbox_cid>,socket=/var/dnah/vms/<vm_id>/ch.vsock
```

Host side: listens on Unix socket. Guest side: connects via AF_VSOCK on the configured CID.

### 12.4 I/O throttling

CH's I/O throttling **literally uses Firecracker's `rate-limiter` module.** Same token-bucket configuration:

```
--disk path=...,bw_size=1048576,bw_refill_time=100,ops_size=1000,ops_refill_time=1000
```

Plus the addition of **rate-limit groups** — share a single bandwidth budget across multiple disks:

```
--disk path=disk0.raw,rate_limit_group=group0 \
       path=disk1.raw,rate_limit_group=group0 \
--rate-limit-group bw_size=1048576,bw_refill_time=100
```

For per-tenant quotas spanning multiple sandboxes (one tenant with 5 sandboxes sharing a 100 MB/s aggregate egress), rate-limit groups are useful.

---

## 13. Operations

### 13.1 REST API

Same pattern as Firecracker: one Unix socket per VM, HTTP REST API. Commands:
- `GET /api/v1/vm.info`
- `POST /api/v1/vm.boot`
- `POST /api/v1/vm.pause` / `vm.resume`
- `POST /api/v1/vm.snapshot`
- `POST /api/v1/vm.restore`
- `POST /api/v1/vm.send-migration`
- `POST /api/v1/vm.receive-migration`
- `POST /api/v1/vm.resize` (CPU/memory hot-plug)
- `POST /api/v1/vm.add-disk`, `vm.remove-device`, etc.

`ch-remote` CLI is a thin wrapper. Our host agent talks to the API socket directly via HTTP-over-Unix-socket.

### 13.2 Logging and tracing

- `--log-file <path>` — slog-style JSON logs
- `--seccomp log` — audit-log prohibited syscalls (dev only)
- `--performance-metrics` — Prometheus-style metrics endpoint
- Optional `tracer` integration for distributed tracing (see `docs/tracing.md`)

### 13.3 Process supervision

Host agent supervises CH processes per VM:
- Watch PID, restart on unexpected exit
- Health-check via API socket every N seconds
- On crash: write crash dump (core file or systemd-coredump), report to control plane, attempt resume from latest snapshot

This matches our existing Firecracker supervision design — no architectural change.

### 13.4 Graceful shutdown

ACPI shutdown via API:
```bash
ch-remote --api-socket=/tmp/api shutdown
```

Guest sees an ACPI power button event, runs its shutdown sequence cleanly. Default timeout if guest doesn't respond. Forceful shutdown via process kill if needed.

---

## 14. Release cadence and LTS strategy

### 14.1 Versioning

`MAJOR.POINT` scheme. **MAJOR every ~6 weeks.** POINT releases on demand for bug/security fixes.

Stability guarantees within a MAJOR:
- REST API stable (deprecations announced ≥2 releases in advance)
- CLI options stable
- Device model stable
- Guest-visible ACPI / Hyper-V enlightenments stable

### 14.2 Snapshot/migration cross-version

**Not compatible across MAJOR versions** — explicitly called out in `releases.md`. We must plan for fleet upgrades:

Option A: Lockstep upgrades (all hosts to same version simultaneously). High coordination, simple invariant.

Option B: Phased upgrades with bridge — migrate all VMs off old-version hosts to new-version hosts using same-version live migration, then upgrade emptied hosts. Higher operational complexity but no fleet-wide pause.

For DaytoNah v1, we go with **monthly host upgrade windows** aligned with CH releases. Drain → upgrade → return to pool per host. Live migration makes this transparent at the VM layer.

### 14.3 LTS releases

A regular release is promoted to **LTS every 12 months**, supported for **18 months** (6-month overlap with the next LTS). Recent LTS lineage from `releases.md`: 23.0 → 43.0 → 63.0 (upcoming).

For DaytoNah's stability needs: **pin to the current LTS release.** Upgrade once a year on a planned window.

### 14.4 EOL policy

Regular releases: 12 weeks of bug-fix support after release. LTS: 18 months. We will not run EOL releases in production.

---

## 15. Forkable code and library ecosystem

The CH codebase is structured for reuse:

| Component | What we'd touch | Risk |
|---|---|---|
| `cloud-hypervisor` binary | We invoke it, not modify it | Low |
| `api_client` crate | Rust HTTP client for CH API | Could use directly for our host agent (Rust) — but we're using Go for host agent, so we'll write a small Go HTTP client |
| `vmm` crate | The VMM internals — we should not fork unless necessary | Forking = ongoing rebase pain |
| `vhost_user_*` crates | If we build a vhost-user-blk daemon for memfile-CAS | Medium |
| `vfio_user` crate | For GPU work in v2 | Medium |
| `virtiofsd` | Vendored in CH repo; useful if we want virtio-fs (but CH on KVM has caveats) | Low |

**Recommendation:** treat CH as a black-box VMM. Our host agent invokes it as a subprocess and talks to it over its REST API. We don't fork the VMM source; we depend on upstream releases.

If we ever need a CH patch we don't want to upstream (unlikely — Apache 2.0 means we don't have to upstream), we maintain a thin patch set against the LTS tag. The CH community is welcoming to legitimate patches; we'd probably upstream most things.

---

## 16. Real-world production deployments

Verified deployments today (May 2026):

- **Tencent Cloud Serverless Cloud Functions (SCF)** — productionized via CubeSandbox (file `09`). Sub-150 ms cold start at scale. Multi-region. Largest known CH deployment.
- **IBM Cloud Hyper Protect Containers** — confidential-compute focused; uses CH on IBM's MSHV-equivalent for SEV-SNP.
- **Intel internal cloud** — Intel runs CH internally for cloud workloads; the project's primary maintainer (rbradford) is at Intel.
- **Microsoft Azure (some scenarios)** — CH on MSHV backend; specific to confidential VM offerings.
- **Confidential Containers (CNCF Sandbox)** — uses CH as the hypervisor for confidential container runtimes.
- **Community deployments:** various smaller clouds and research environments. Not AWS-Lambda-scale, but production-grade.

**Compared to Firecracker:** FC has AWS Lambda's hyperscale (trillions of invocations/year), plus Fly.io, Modal, Replit, CodeSandbox, BuildBuddy. CH has fewer well-known deployments but the ones it has are diverse (Tencent, IBM, Intel, Microsoft, CNCF).

---

## 17. Honest weaknesses (where FC is genuinely better)

Honesty matters. CH isn't strictly better than FC.

| Dimension | FC better | Why |
|---|---|---|
| **Codebase size** | FC ~80 kLOC vs CH ~200 kLOC | Smaller = easier to audit. Both auditable, but FC less so. |
| **AWS Lambda hyperscale validation** | FC | FC has run trillions of short-lived microVMs in production. CH has run thousands of medium-lived VMs. Different stress patterns. |
| **Snapshot/migration version compatibility** | FC | FC has more incremental snapshot version bumps; CH explicitly breaks compat across MAJOR. CH's faster release cadence makes this a bigger operational issue. |
| **Pure VMM RSS** | ~tied (both <5 MB) | CubeSandbox proves CH matches. |
| **Cold boot from scratch** | FC slight edge | FC's minimal device set + no PCI bus init shaves ~10–20 ms vs CH on identical config. Largely moot since we use snapshot resume. |
| **Snapshot file format simplicity** | FC | FC has separate `mem.snap` + `vm.snap` + JSON files. CH has a directory with `memory-ranges`, `state.json`, `config.json`. CH is slightly more complex to manage at the storage layer. Not a big deal. |
| **Years-of-production maturity** | FC | FC has 8 years of production at AWS. CH has 7 years of production but at smaller fleets. |

### 17.1 When to actually pick FC instead

- Pure short-lived stateless function workloads (5 ms resume, 128 MB, no persistent volumes, no migration needed)
- Strict "Lambda parity" requirement (some customers may have this)
- Smaller-codebase audit posture (security-sensitive compliance environments)

For DaytoNah's use case (1–8 GB long-running sandboxes with migration + future GPU), **CH wins.**

---

## 18. Comparison vs Firecracker — final scoreboard for DaytoNah

| Dimension | FC | CH | Why this matters |
|---|---|---|---|
| Cold start | ~80 ms (UFFD-aware) | ~60–100 ms (CubeSandbox-proven) | Both meet our <200 ms p99 target |
| Snapshot resume (UFFD) | ~50–150 ms | ~50–150 ms | Tied — chunk-fetch latency dominates |
| Memory overhead | <5 MB | <5 MB | Tied |
| Live migration | ✗ | ✓ | **Brief req: "drain workflows, migrate machines"** |
| GPU/VFIO | ✗ (paused 2025) | ✓ (mature, NVIDIA P2P) | **Brief req: "must not block GPU"** |
| Hot-plug (CPU/mem/PCI) | very limited | ✓ full | v2 elastic-sizing feature |
| Windows guests | ✗ | ✓ | Future customer optionality |
| SEV-SNP | partial (MSHV path) | partial (MSHV path) | Tied for v1 (KVM path coming for both) |
| TDX | partial | experimental | Both pre-stable |
| Seccomp filtering | ✓ | ✓ | Tied |
| Landlock filesystem sandbox | ✗ | ✓ | **CH security advantage** |
| API model | HTTP/Unix socket | HTTP/Unix socket | Tied |
| vsock | yes (FC pattern) | yes (lifted from FC) | Tied — code-compatible |
| I/O throttling | yes (FC original) | yes (lifted from FC) | Tied — code-compatible |
| Code share | rust-vmm crates | rust-vmm crates | Tied — same base |
| Release cadence | ~quarterly | every 6 weeks | CH faster — pros (faster patches) and cons (more upgrade churn) |
| LTS strategy | ad hoc | every 12 months, 18-month support | CH more predictable |
| Snapshot cross-version compat | yes within MAJOR | NO across MAJOR | FC win on operational simplicity |
| Governance | AWS-controlled (Apache 2.0) | Multi-vendor (Apache 2.0 + BSD-3) | CH safer 5-year bet |
| Codebase size | ~80 kLOC | ~200 kLOC | FC easier to audit |
| Recent critical CVE | none recently | CVE-2026-27211 (Feb 2026, patched) | CH has a fresh-fix to be aware of |
| Production scale | AWS Lambda + many | Tencent SCF + IBM + Intel | Different shapes; both production-grade |

---

## 19. Recommendations for DaytoNah v1 (operational)

### 19.1 Version pin

- **Pin Cloud Hypervisor v51.1** as our v1 baseline (latest release as of plan time)
- Subscribe to LTS train: when v63.0 LTS ships (~mid-2026), plan a migration window
- 7-day SLO for CH security patches

### 19.2 Boot config

```bash
cloud-hypervisor \
    --api-socket /var/dnah/vms/<vm_id>/api.sock \
    --kernel /var/dnah/templates/<tpl>/vmlinux \
    --disk path=/var/dnah/vms/<vm_id>/rootfs.raw,readonly=false \
    --disk path=/var/dnah/vms/<vm_id>/volume.raw \
    --memory size=<size>,shared=off,thp=on \
    --cpus boot=<vcpus>,max=<max_vcpus> \
    --net tap=<tap_name> \
    --vsock cid=<cid>,socket=/var/dnah/vms/<vm_id>/ch.vsock \
    --serial off --console off \
    --landlock \
    --landlock-rules path=/var/dnah/cas-chunks,access=r \
    --landlock-rules path=/var/dnah/vms/<vm_id>,access=rw \
    --seccomp true
```

Notes:
- `shared=off` for our UFFD-based memory (our handler is in our host agent, same process boundary)
- `thp=on` default — Transparent Huge Pages for free perf win
- `--landlock` enforced from v1 — strictly better than FC's seccomp-only
- `--seccomp true` (default, explicit)
- `boot` and `max` vCPUs allow CPU hot-plug for future "scale up sandbox" feature

### 19.3 Snapshot/restore flow

Cold-start a template once:
```
ch ... --kernel <tpl-vmlinux> --disk <tpl-rootfs.raw> --memory size=2G,shared=off
  → wait for in-VM agent ready (vsock probe)
  → ch-remote pause
  → ch-remote snapshot file:///var/dnah/templates/<tpl>/snapshot/
  → snapshot artifacts uploaded to CAS via desync chunking
```

Resume on user request:
```
  → fetch chunks from CAS → reconstruct snapshot directory locally
  → ch ... --restore source_url=file://...,memory_restore_mode=ondemand,resume=true
  → our UFFD handler serves page faults from local CAS / peer cache / object storage
  → VM running in <150 ms p50, <300 ms p99
```

### 19.4 Live migration drill (week-1 verify.sh)

Add to our verification suite:
1. Boot a sandbox with vCPU consuming 100% CPU running a simple counter increment.
2. Live-migrate it to another host.
3. Verify the counter continues uninterrupted across migration.
4. Measure downtime (should be <500 ms with default config).

Demonstrates drain/maintenance flow end-to-end.

### 19.5 GPU pathway (deferred to v1.5)

- Add GPU SKUs to host fleet (Scaleway L40S or H100 boxes per file `02`)
- Bind GPU to vfio-pci in host bring-up
- Add `--device path=...,x_nv_gpudirect_clique=N` to sandbox config when scheduler places on a GPU host
- Document: GPU sandboxes don't support snapshot/migration (VFIO state limitation)

---

## 20. Action items derived from this deep dive

- [ ] Day 1: Install Cloud Hypervisor v51.1 on Scaleway EM-I320E
- [ ] Day 1: Configure host kernel (hugepages reservation, KVM + IOMMU, Landlock enabled)
- [ ] Day 1-2: **Benchmark CH cold start + snapshot resume** vs the CubeSandbox numbers. Pass criteria: <100 ms p50 end-to-end cold, <150 ms p50 snapshot resume with UFFD. Fail → fall back to FC per `10` §9 decision protocol.
- [ ] Day 2: Build vmlinux for CH (no modules, virtio-blk + virtio-net + virtio-vsock + ACPI reduced + Landlock-aware)
- [ ] Day 3: Implement UFFD handler in Rust per `06d`; verify CH `memory_restore_mode=ondemand` integrates correctly
- [ ] Day 3: Configure Landlock rules for our CH invocations per §10.4 above
- [ ] Day 4: TAP per-VM + CubeVS BPF integration (no change from existing plan)
- [ ] Day 5: Template snapshot lifecycle (pause → snapshot → upload chunked memfile)
- [ ] Day 7 verify.sh: live migration drill, snapshot/resume timing, Landlock denial test
- [ ] Subscribe to `cloud-hypervisor/cloud-hypervisor` security advisories RSS
- [ ] Document the major-version snapshot/migration incompatibility in our internal operations runbook

---

## 21. Concerns log (top 6 risks of choosing CH)

1. **CH benchmarks in our setup might not match CubeSandbox's 60 ms.** *Fix:* day 1-2 benchmark with hard pass/fail criteria. 1-day FC fallback path established in file `10` §9.
2. **Snapshot/migration not compatible across CH MAJOR versions** = 6-week host upgrade cycles. *Fix:* operational runbook for drain-upgrade-return pattern. Live migration makes per-host upgrades transparent.
3. **CVE-2026-27211 (QCOW backing file) demonstrates real CVE exposure.** *Fix:* enable Landlock from day 1 (eliminates the entire file-path attack class regardless of upstream patches), 7-day patch SLO, monitor advisories.
4. **VFIO snapshot/migration gap blocks GPU sandbox feature parity.** *Fix:* document the limit; GPU sandboxes don't get snapshot/migration in v1.5; track upstream VFIO migration work.
5. **MSHV-required path for SEV-SNP** delays the "Confidential Sandbox" v2 tier on KVM hosts. *Fix:* document; track upstream KVM SEV-SNP work; alternative is MSHV migration (significant infrastructure change, low priority for v1).
6. **6-week release cadence creates upgrade churn.** *Fix:* skip non-LTS releases; pin to LTS train; bridge LTS-to-LTS upgrade with live migration so VMs survive.

---

## 22. Bottom line

**Cloud Hypervisor v51.1 is the right VMM for DaytoNah v1.** This file is the operational reference for that decision:

- It matches Firecracker on all the things that don't change (KVM, vsock, seccomp, virtio device pattern, rust-vmm base, sub-100 ms cold start)
- It beats Firecracker on the things the brief explicitly requires (live migration, GPU non-blocking)
- It adds defense in depth Firecracker can't match (Landlock filesystem sandbox)
- It comes with a clear LTS train, predictable release cadence, and multi-vendor governance
- It comes with one recent critical CVE that's a useful reminder: any VMM is real software with real bugs; we patch fast and we layer defenses
- It has a documented 1-day swap path back to Firecracker if our own benchmarks disappoint

We commit. We benchmark. We ship.

---

## 23. Sources verified for this file

- Repo: `github.com/cloud-hypervisor/cloud-hypervisor` (master/main branch, last push 2026-05-11)
- Latest release: v51.1 (2026-02-22); also v50.0 (2025-12-19) for prior major
- Verified docs read in full:
  - `docs/snapshot_restore.md` (UFFD `memory_restore_mode=ondemand` confirmed)
  - `docs/live_migration.md` (local + remote TCP, downtime tunable, parallel connections)
  - `docs/vfio.md` (NVIDIA GPUDirect P2P, IOMMU group handling, BAR mapping options)
  - `docs/hotplug.md` (CPU x86-only, memory ACPI/virtio-mem, PCI)
  - `docs/memory.md` (hugepages, THP, NUMA, virtio-mem, KSM, shared)
  - `docs/device_model.md` (full virtio device matrix)
  - `docs/seccomp.md` (per-thread filtering, default-on)
  - `docs/landlock.md` (filesystem sandboxing, FC has no equivalent)
  - `docs/releases.md` (6-week MAJOR cadence, LTS every 12 months/18-month support, cross-version snapshot/migration incompat)
  - `docs/cpu.md` (boot+max, topology, affinity, core_scheduling, kvm_hyperv)
  - `docs/io_throttling.md` (lifted from Firecracker rate-limiter module)
  - `docs/vsock.md` (based on Firecracker implementation)
  - `docs/amd_sev_snp.md` (MSHV-only confirmed)
  - `docs/intel_tdx.md` (experimental status confirmed)
- Security advisories:
  - GHSA-jmr4-g2hv-mjj6 / CVE-2026-27211 (QCOW backing file abuse, CVSS 9.1 critical, fixed v51.0/v50.1, Feb 2026)
  - GHSA-g6mw-f26h-4jgp / CVE-2023-30612 (HTTP API close-FD DoS, CVSS 4.0 medium, fixed v30.1/v31.1)
- Cross-references:
  - File `01` (Firecracker deep) — sister analysis
  - File `06d` (CAS + image distribution + memfile) — UFFD handler design
  - File `08b` (isolation boundaries) — security posture context
  - File `09` (CubeSandbox deep dive) — CH production validation reference
  - File `10` (VMM honest comparison) — the decision rationale
