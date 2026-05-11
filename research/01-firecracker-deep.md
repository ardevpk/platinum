# Firecracker Deep Dive — DaytoNah Planning Document

> Research date: 2026-05-11. Author: research agent. Scope: building a production sandbox cloud (Daytona/E2B/Modal-class) on bare-metal Scaleway servers using Firecracker microVMs. Latest reviewed Firecracker release: **v1.15.1 (April 7, 2025)**, with a `v1.16` cycle in flight (unreleased CHANGELOG entries dated late 2025/early 2026).

This document is opinionated. It exists to make decisions, not to balance views. Where the upstream documentation hedges, I take a position and explain it.

---

## 1. Firecracker Architecture — what it is, what it isn't

### 1.1 The thirty-second model

Firecracker is a Rust VMM (virtual machine monitor) built on top of KVM. It is *not* a container runtime, *not* a full hypervisor in the QEMU sense, and *not* a general-purpose virtualization platform. It was built by AWS to underpin Lambda and Fargate, and every architectural decision in it is in service of "boot a VM in <125ms, keep memory overhead <5MiB, deny everything else."

Codebase size as of March 2026: ~83,000 lines of Rust (Cloud Hypervisor is ~106,000 by comparison). Source: [Northflank — Firecracker vs Cloud Hypervisor](https://northflank.com/blog/firecracker-vs-cloud-hypervisor).

### 1.2 Threading model

There are exactly three thread types ([design.md](https://github.com/firecracker-microvm/firecracker/blob/main/docs/design.md)):

1. **API thread** — runs an HTTP server bound to a Unix domain socket (the control plane). Deliberately off the data path.
2. **VMM thread** — owns the machine model, emulates legacy devices (PIC/IOAPIC/PIT, the i8042 stub for the reset button, the serial console), runs the virtio device IO loop, and applies token-bucket rate limits.
3. **vCPU threads** — one per guest CPU. Each runs `KVM_RUN` in a tight loop; a `VMEXIT` returns control to the thread which dispatches the exit reason (MMIO read/write, IO port, hypercall, etc.).

There is no per-device IO thread. All virtio backends share the VMM thread. This is the single biggest contributor to Firecracker's "trades runtime IO for boot time and density" character — you will see contention if you push >1 device hard.

### 1.3 Devices supported (and the *closed door* policy)

Five-and-a-half emulated devices, that is the entire set:

| Device | Transport | Notes |
|---|---|---|
| `virtio-net` | MMIO | TAP-backed, no multi-queue support |
| `virtio-block` | MMIO | File-backed, optional `io_uring` engine for the host |
| `virtio-vsock` | MMIO | Mediated through host-side AF_UNIX, see §1.5 |
| `virtio-balloon` | MMIO | Inflate/deflate, `track_dirty_pages`, free-page reporting (v1.14) |
| Serial console (16550A) | Legacy IO port | `console=ttyS0` |
| `i8042` keyboard controller stub | Legacy IO port | The guest can press "Ctrl-Alt-Del" to trigger a clean shutdown — that's all |

In v1.14.0 (Dec 2024) Firecracker added experimental **virtio-pmem**, **virtio-mem** for memory hotplug, and an *opt-in PCI transport*. The PCI transport then immediately produced **CVE-2026-5747** (out-of-bounds write in virtio-pci device-status writes), fixed in v1.15.1 / v1.14.4 (April 2025) — see [GHSA-776c-mpj7-jm3r](https://github.com/firecracker-microvm/firecracker/security/advisories/GHSA-776c-mpj7-jm3r). The PCI transport remains *off by default* and the project's stance per [emirb 2026 microVM survey](https://emirb.github.io/blog/microvm-2026/) is that PCIe expansion was effectively paused in 2025 — do not plan around it.

### 1.4 What Firecracker explicitly does NOT support

- **PCI device discovery** by default — devices are MMIO and the guest learns about them via the kernel command line (`virtio_mmio.device=...` style entries), not via PCI enumeration.
- **Hotplug for block/net** — you specify devices at boot. virtio-mem/virtio-pmem (v1.14+) is the only way to add memory at runtime.
- **GPU passthrough** — VFIO is not implemented. Work paused 2025. If you want GPU sandboxes, use Cloud Hypervisor or QEMU.
- **Live migration** — never supported, not on the roadmap. Snapshots are the closest thing, and you do them paused-then-restored on another host (cold migration, with a portability ceiling — see §3).
- **Windows guests** — no ACPI, no UEFI, no PCI by default → Windows will not boot.
- **USB / sound / display** — none of it.
- **Multi-queue virtio-net** — single rx/tx queue per device. This will cap your per-VM network throughput.
- **virtio-fs** — Firecracker does not implement filesystem passthrough. You move data via virtio-block files or vsock.

### 1.5 Vsock — guest/host control plane

`virtio-vsock` ([docs/vsock.md](https://github.com/firecracker-microvm/firecracker/blob/main/docs/vsock.md)) is the canonical way to talk to a guest agent. Firecracker maps **AF_VSOCK ports** in the guest 1:1 to **AF_UNIX sockets on the host**, so the host process speaks Unix sockets and the guest speaks vsock. Reported throughput on the guest→host path: ~10 Gbps. Crucially this works *independently of guest IP networking*, which is what you want for an out-of-band agent (e.g., E2B's `envd`, or AWS Lambda's runtime API). Vsock is the right place for your control channel; never ride the data network for it.

### 1.6 MMIO bus — why it matters

Without PCI, devices are described to the guest via kernel command-line entries the bootloader doesn't need to discover. Example a Firecracker-booted kernel sees:

```
virtio_mmio.device=4K@0xd0000000:5 virtio_mmio.device=4K@0xd0001000:6 ...
```

Pros: no PCI bus walk, no MSI-X tables, no hotplug machinery → boot is fast and code is small. Cons: every MMIO read/write is a `VMEXIT`, which is more expensive per-op than a virtio-PCI MSI-X. For high-IOPS storage or 10Gbps+ network, this *is* a measurable runtime cost. See [Tal Hoffman's deep dive](https://www.talhoffman.com/2021/07/18/firecracker-internals/) for the tradeoff.

### 1.7 Jailer

The `jailer` binary is the privileged setup process. It:

1. Creates a chroot at `/srv/jailer/firecracker/<vm-id>/root/`.
2. Creates and joins cgroups (cpuset pinning, cpu quota, memory limit, pids).
3. Creates and enters a network namespace, mount namespace, PID namespace.
4. Sets uid/gid (drops root), applies resource rlimits.
5. `execve`'s into the unprivileged Firecracker binary, which then loads its seccomp filter as the very first action and *only then* opens the API socket.

CVE-2026-1386 (Jan 2026, fixed in v1.14.1 and v1.13.2) was a symlink/hardlink TOCTOU in jailer letting a user overwrite host files; treat the jailer as a security-critical surface and pin to current patches. Source: [AWS bulletin 2026-003](https://aws.amazon.com/security/security-bulletins/rss/2026-003-aws/).

### 1.8 Latest version & changelog highlights (2024-2026)

Drawn from [the releases page](https://github.com/firecracker-microvm/firecracker/releases) and the [CHANGELOG](https://github.com/firecracker-microvm/firecracker/blob/main/CHANGELOG.md):

- **v1.15.1 (Apr 7 2025)** — fixes CVE-2026-5747 in the experimental PCI transport (validates virtio device-status writes; rejects `DRIVER_OK` re-init); caps virtio-rng requests at 64 KiB (DoS); fixes virtio-mem plug/unplug with non-slot-aligned blocks; fixes a kvm-clock jump on snapshot restore.
- **v1.15.0 (Mar 9 2025)** — VMClock device (snapshot-safe wall clock), Intel Granite Rapids supported on host kernel 6.1, reduced max device count due to GSI accounting (92 on aarch64, 17 on x86).
- **v1.14.4 (Apr 7 2025)** — backport of CVE-2026-5747 + virtio-rng cap.
- **v1.14.3 (Mar 13 2025)** — TCP SYN options validation in MMDS.
- **v1.14.2 (Feb 27 2025)** — diff-snapshot corruption fix on multi-memory-slot VMs.
- **v1.14.1 (Jan 20 2025)** — CVE-2026-1386 jailer symlink fix.
- **v1.14.0 (Dec 17 2024)** — `/serial` endpoint for redirecting serial output, **virtio-pmem**, **virtio-mem hotplug**, virtio-balloon free-page reporting.

Pin to **v1.14.4** if you want maximum stability today (no PCI surface, all relevant security backports). Move to v1.15.x once you actually need VMClock or Granite Rapids — both are nice-to-have rather than load-bearing.

---

## 2. Boot path & cold-start optimization

### 2.1 Kernel requirements

Firecracker loads a **vmlinux** (uncompressed ELF) directly. It does *not* run a bootloader, does *not* invoke BIOS/UEFI, does *not* unpack a bzImage. That alone shaves 100–200ms off a typical Linux boot. The kernel must be:

- **Statically linked** — no module loader is invoked, so any driver you need must be `=y` not `=m`.
- **No `initrd`/`initramfs`** if your rootfs is a virtio-block — and you should make it virtio-block (see §2.3). If `initrd` is unset, Firecracker quietly injects a 134-byte empty initramfs to satisfy the kernel.
- **Compiled for x86_64 (or aarch64)** with `CONFIG_KVM_GUEST=y`, `CONFIG_PARAVIRT=y`, `CONFIG_VIRTIO=y`, `CONFIG_VIRTIO_MMIO=y`, `CONFIG_VIRTIO_BLK=y`, `CONFIG_VIRTIO_NET=y`, `CONFIG_VIRTIO_VSOCKETS=y`, `CONFIG_VIRTIO_BALLOON=y` (only if you intend to use balloon; otherwise drop it), `CONFIG_VIRTIO_PMEM=y` (v1.14+ if you want pmem), `CONFIG_SERIAL_8250=y`, `CONFIG_SERIAL_8250_CONSOLE=y`.

Reference configs ship in [`resources/guest_configs/`](https://github.com/firecracker-microvm/firecracker/tree/main/resources/guest_configs) of the upstream repo. Start from `microvm-kernel-ci-x86_64-6.1.config` and prune anything you don't need. Common drops to cut size and boot time: `CONFIG_PCI`, `CONFIG_HW_RANDOM`, `CONFIG_USB`, `CONFIG_SOUND`, `CONFIG_DRM`, `CONFIG_MODULES`, `CONFIG_INPUT_*` (keep only the i8042 stub), all wireless / Bluetooth / non-virtio storage. Aim for a ~5–7MB vmlinux.

### 2.2 Kernel command line — the boot-time-critical knobs

```
console=ttyS0 reboot=k panic=1 pci=off nomodule i8042.noaux i8042.nomux \
i8042.nopnp i8042.dumbkbd random.trust_cpu=on \
ro root=/dev/vda noapic acpi=off rd.systemd.show_status=false rd.udev.log_priority=3 \
init=/sbin/init
```

Key points: `pci=off` skips PCI bus enumeration entirely (you have no PCI devices); `random.trust_cpu=on` allows the kernel to seed RNG from RDRAND immediately rather than waiting on entropy gathering (the latter has been known to add 100s of ms); `acpi=off` avoids ACPI table parsing; the i8042 flags shut down PS/2 probing. See [developnsolve's command-line guide](https://www.developnsolve.com/post/firecracker-microvm-kernel-command-line-options).

### 2.3 Rootfs: virtio-block vs initramfs

Two practical options:

- **virtio-block ext4 image** — what AWS Lambda does, what E2B does, what you should do. Boots from `/dev/vda`. Lets you use a real filesystem and snapshot the disk separately from memory.
- **CPIO initramfs** — viable only for sub-MiB rootfs (think single-binary like a Go static binary running tests). Lower latency for very tiny payloads but you lose persistence and snapshot economics.

For a sandbox cloud you want virtio-block. Use `e2fsprogs` to build a sparse ext4 image, run setup inside it via chroot, then ship it.

### 2.4 What knobs influence boot time?

From the upstream [SPECIFICATION.md](https://github.com/firecracker-microvm/firecracker/blob/main/SPECIFICATION.md) and [boot-time gist](https://gist.github.com/sameo/0647d6aaa36e73e6b536b51c29db1ead):

- **vCPU count** — boot time grows roughly linearly with vCPUs because of CPU bring-up. 1 vCPU is fastest.
- **Memory size** — minor effect. Allocating page tables for 128 MiB vs 8 GiB is sub-millisecond using `MAP_NORESERVE`.
- **Number of devices** — each MMIO device has a small fixed cost.
- **Serial console enabled** — adds ~5–15ms at boot for kernel printk; *disable in production* by either removing `console=ttyS0` or pointing it at `/dev/null`. Firecracker v1.14 added the `/serial` endpoint to redirect this cleanly.
- **Hugepages backing** — *halves* boot time in the upstream benchmark by reducing TLB misses and KVM_EXITs (see §2.6).

### 2.5 Cold-boot times achievable today

Numbers from public sources, all measured for "VMM start → guest /sbin/init":

| Source | Config | Cold boot |
|---|---|---|
| Firecracker upstream SPECIFICATION | 1 vCPU, 128 MiB, minimal kernel, serial off | **≤125 ms** |
| Madhur Jain study (arXiv 2005.12821) | sequential | ~800 ms (kernel boot only, default config — much fatter) |
| Madhur Jain | concurrent (10× parallel) | ~1000 ms |
| Unikraft on Firecracker | unikernel | <1 ms guest kernel time, <12 ms VMM startup |
| Adwitiya (DEV.to) | snapshot resume, not cold boot | 28 ms |

For Daytonah, **cold boot is not the operating mode you should optimize**. You should cold-boot once per template-build, snapshot, and resume forever. With that mindset, the baseline cold-boot of 125ms is "fine" and snapshot resume of <30ms is the actual production hot path.

### 2.6 Hugepages [docs/hugepages.md](https://github.com/firecracker-microvm/firecracker/blob/main/docs/hugepages.md)

Set `huge_pages: "2M"` in `/machine-config`. The upstream benchmark claims **up to 50% faster boot times** when guest memory is backed by 2 MiB hugetlbfs pages because of vastly reduced TLB pressure post-resume. **Required** caveats:

- Snapshots of huge-page-backed VMs *must* be restored via UFFD (not the file backend).
- `track_dirty_pages` defeats the speedup (KVM will down-grade to 4K granularity).
- Balloon device cannot reclaim hugepages → set up host hugetlb pool sized to your actual concurrent VM memory.

E2B pre-allocates 80% of node RAM as hugepages on client nodes and 60% on build nodes per their [Nomad config](https://deepwiki.com/e2b-dev/infra/5.4-nomad-cluster-configuration). Copy that policy.

---

## 3. Snapshots & resume

### 3.1 Anatomy of a Firecracker snapshot

A "snapshot" is **three+ artifacts**:

1. **State file** (`vmstate`) — bincode-serialized device + KVM state, includes vCPU registers, virtio queue indices, IRQ state, kvm-clock value. ~tens of KB. CRC64-protected.
2. **Memory file** (`memfile`) — flat copy of guest RAM, page-aligned. Same size as the configured guest memory (so 2 GiB VM → 2 GiB file). Sparse on creation if `track_dirty_pages` was on.
3. **Disk files** — *user-managed*. Firecracker does NOT flush `virtio-block` backings; you do that yourself by `fsync`-ing the disk file before calling `snapshot/create`. (Source: [snapshot-support.md](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md))

### 3.2 Creating snapshots — exact API

The microVM must be **Paused** first:

```bash
# Pause
curl --unix-socket /tmp/fc.sock -X PATCH 'http://localhost/vm' \
  -H 'Content-Type: application/json' \
  -d '{"state": "Paused"}'

# Take a Full snapshot
curl --unix-socket /tmp/fc.sock -X PUT 'http://localhost/snapshot/create' \
  -H 'Content-Type: application/json' \
  -d '{
        "snapshot_type": "Full",
        "snapshot_path": "/tmp/snap/state",
        "mem_file_path": "/tmp/snap/mem"
      }'
```

`snapshot_type` is `"Full"` or `"Diff"`. `Diff` requires either `track_dirty_pages: true` set at boot (uses KVM dirty-bitmap) **or** swap disabled + `mincore()` fallback.

### 3.3 Diff snapshots & layering

A diff snapshot writes only the dirty pages since the last snapshot, into a sparse file. This is documented as **developer preview** and the team is exploring how to combine it with the new `guest_memfd` KVM facility. Caveats from the docs:

- Order matters when merging: base + diff1 + diff2 must be applied in creation order.
- v1.14.2 fixed a corruption bug in diff snapshots when the VM had multiple memory slots — *do not run diff snapshots on a Firecracker older than 1.14.2 in production*.
- Cgroups v1 hosts have catastrophic restore latency; **use cgroups v2**. (Upstream documented warning.)

### 3.4 Loading snapshots

```bash
curl --unix-socket /tmp/fc.sock -X PUT 'http://localhost/snapshot/load' \
  -H 'Content-Type: application/json' \
  -d '{
        "snapshot_path": "/tmp/snap/state",
        "mem_backend": {
          "backend_path": "/tmp/snap/mem",
          "backend_type": "File"
        },
        "track_dirty_pages": true,
        "resume_vm": false
      }'

# Then resume when ready:
curl --unix-socket /tmp/fc.sock -X PATCH 'http://localhost/vm' \
  -H 'Content-Type: application/json' \
  -d '{"state": "Resumed"}'
```

`backend_type` is `"File"` (kernel page-fault handles missing pages) or `"Uffd"` (your userspace process handles them — see §4).

### 3.5 How fast is restore?

For a small (e.g., 256 MiB) snapshot with cold disk caches:

| Phase | Time |
|---|---|
| Spawn `firecracker` process | ~5 ms |
| `mmap` the memfile (MAP_PRIVATE) | ~8 ms |
| Deserialize vmstate, restore vCPU + device state | ~10 ms |
| Vsock reconnect + readiness | ~5 ms |
| **Total** | **~28 ms** |

(Source: [adwitiya DEV.to](https://dev.to/adwitiya/how-i-built-sandboxes-that-boot-in-28ms-using-firecracker-snapshots-i0k); E2B reports ~150ms for larger configurations including their own setup overhead.)

AWS Lambda SnapStart, which is the most-published production datapoint, reports **p50 ~3.2ms and p99 ~8.7ms** restore time as of 2026 (figures relayed by [techbytes.app micro-VM-vs-V8 deep dive](https://techbytes.app/posts/micro-vm-snapshots-vs-v8-isolates-serverless-2026/)) — but these are dominated by hot caches and small snapshots.

### 3.6 Snapshot portability across hosts

This is where it gets tricky. You cannot, in general, take a snapshot from host A and restore on host B unless:

1. **Same host kernel major.minor**, ideally identical. Cross-kernel matrix is sparse. The published table only confirms `m5n/m6i/m6a` going from 5.10 to 6.1.
2. **Same KVM version** (host kernel implies this).
3. **Compatible CPU** — same vendor (Intel↔Intel), same family, same uarch *or* a CPU template applied at boot.
4. **Identical Firecracker version** — vmstate is bincode and the schema versioning is per-binary. Don't restore a v1.14 snapshot on v1.15.

For genuine cross-host portability inside one fleet you must use **CPU templates** ([cpu-templates.md](https://github.com/firecracker-microvm/firecracker/blob/main/docs/cpu_templates/cpu-templates.md)). The two stock templates are:

- **`T2`** — Intel Skylake-baseline feature set.
- **`T2S`** — same, but additionally restricts MSRs to ones safe to migrate from Skylake to Cascade Lake.

Apply at boot via `/cpu-config` or in the JSON config. The cost is ~5–15% performance loss on workloads that benefit from newer CPU features (e.g., AVX-512 on Granite Rapids → masked away). For Daytonah on Scaleway: pick one Intel SKU per pool, pick a corresponding template, lock it in.

### 3.7 The resume "secret sauce" people miss

Restore time is **not** dominated by reading the memfile. It's dominated by `mmap` of the memfile (constant time) plus the *first* set of page faults the guest triggers. With File backend, every faulted-in page costs a `read()` syscall + disk IO + page-table install. With UFFD + clever prefetch, you can largely hide this. See §4.

---

## 4. UFFD — lazy memory loading and remote page sources (the most important section)

### 4.1 What `userfaultfd` actually is

`userfaultfd(2)` is a Linux kernel facility (since 4.3, much improved through 5.x and 6.x) that lets a user-space process register a memory range and receive an fd-based event stream when a page in that range faults. The handler can then resolve the fault by issuing `UFFDIO_COPY` (write data into the page) or `UFFDIO_ZEROPAGE` or `UFFDIO_CONTINUE`. The faulting thread is parked until you resolve. Reference: [Shayon Mukherjee's deep dive on page faults and userfaultfd](https://www.shayon.dev/post/2026/65/linux-page-faults-mmap-and-userfaultfd/).

On host kernel ≥ 6.1, Firecracker prefers `/dev/userfaultfd` (which avoids the unprivileged `userfaultfd()` syscall restrictions); on 5.10 it falls back to the `userfaultfd(2)` syscall. Source: [handling-page-faults-on-snapshot-resume.md](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/handling-page-faults-on-snapshot-resume.md).

### 4.2 The protocol between Firecracker and your handler

Sequence is:

1. Your handler creates a Unix-domain-socket listener at `/path/to/uffd.sock`.
2. You PUT `/snapshot/load` with `backend_type: "Uffd"` and `backend_path: "/path/to/uffd.sock"`.
3. Firecracker:
   a. Calls `userfaultfd(2)` (or opens `/dev/userfaultfd`).
   b. `mmap`s anonymous regions matching the guest memory layout in the vmstate.
   c. Calls `UFFDIO_REGISTER` for each region.
   d. Connects to your socket.
   e. Sends one message containing the **UFFD fd** (via SCM_RIGHTS) and a JSON body describing the guest memory layout (region base addr in the FC process, size, page size in KiB).
4. Your handler `poll()`s the UFFD fd; on each `uffd_msg` of type `UFFD_EVENT_PAGEFAULT`, you read the fault address, look up the chunk that contains it in your backing store, and call `UFFDIO_COPY` to populate it.
5. On `UFFD_EVENT_REMOVE` (balloon deflation) you should *zero* the page on subsequent fault, **not** re-read the memfile (the guest told us this page is dead).

The exact wire format of step (3e) is documented in upstream's [`src/firecracker/examples/uffd/on_demand_handler.rs`](https://github.com/firecracker-microvm/firecracker/blob/main/src/firecracker/examples/uffd/on_demand_handler.rs). Build to that example.

Operational hazards from the docs:

- **If your handler crashes, Firecracker hangs**. Page faults block forever. Supervise the handler with the same care as Firecracker itself.
- Use `getsockopt(SO_PEERCRED)` to verify the peer is the expected Firecracker pid before honouring messages.
- Keep handler + memfile + chroot all inside the jailer's bind-mount tree.
- Cgroups via jailer should bound the handler's RSS; a malicious in-guest balloon driver can spam removal events.

### 4.3 Why UFFD matters for sub-second resume

With the default File backend, the first time the guest touches memory page X, the kernel reads it from the memfile on disk. For a 2 GiB VM with hot working set of ~50 MiB, this means tens of thousands of random IOs spread across the first second of execution → "snapshot restore" is fast but "guest is responsive again" is *not*.

With UFFD + chunked storage you can:

- Pre-fetch the working-set chunks before flipping the guest to Resumed.
- Serve uncovered pages from a **local NVMe cache** or a **remote object store** transparently.
- Share read-only "clean" pages across N concurrent VMs of the same template (the kernel handles the copy-on-write because of `MAP_PRIVATE`; you just provide identical bytes once).

### 4.4 BuildBuddy's pattern (the canonical reference)

From [Snapshot, Chunk, Clone — Fast Runners at Scale](https://www.buildbuddy.io/blog/fast-runners-at-scale/):

- Snapshots up to **20 GB memory + 80 GB disk = 100 GB** per template.
- Chunked into smaller blobs, each addressed by content hash, **compressed**, and stored in their remote cache (CAS).
- Memory chunks tracked as `addr_range → blob_hash`. Disk chunks similar.
- Custom UFFD handler + custom **FUSE** disk: on `read`, decompress chunk, return bytes. On `write`, materialize a `.dirty` chunk locally; never mutate the base.
- Cross-machine warm restore: when the original host is busy, another host pulls the chunks lazily from the cache and resumes from "warm" state.
- Each cloned VM gets its own Linux netns, NAT-masqueraded out the host's address.

Their median CI run dropped from 3.5 minutes to 30 seconds, with small repos at 6 seconds.

### 4.5 E2B's pattern

From their [DeepWiki](https://deepwiki.com/e2b-dev/infra) and [PR #148](https://github.com/e2b-dev/infra/pull/148):

- Uses UFFD with their own handler in Go.
- Templates pre-built and stored as `(rootfs, kernel, vmstate, memfile)` tuples in object storage.
- "Diff-based template storage" indicates they layer on top of base templates rather than full-snapshot per template.
- 80% of node RAM pre-allocated as hugepages (so memfiles are huge-page-aligned and restore can use `UFFDIO_COPY` at 2 MiB granularity).
- Sandboxes report ~150ms restore wall-time end-to-end (their public claim).

### 4.6 REAP — record-and-prefetch (academic but worth knowing)

REAP ([Ustiugov et al., ASPLOS '21, paper here](https://wangziqi2013.github.io/paper/2021/10/10/reap.html)) profiles the first cold boot of a "function" and records the working set of pages touched in the first N ms. On subsequent restores, it artificially triggers a fault on page 0 and uses the profile to *bulk-load* the working set before the guest gets far. Reported **3.7× speedup vs vanilla snapshot restore**. The catch: the working set must be stable across runs; on workloads with variable working sets (anything LLM-ish, anything driven by user input) the prefetch hits/misses unpredictably and you fall back to per-fault loading.

Snapipeline (ACM 2024) and FaaSnap (ATC '22) extend the idea with overlapped IO and tiered prefetch.

### 4.7 What's upstream vs custom

Upstream Firecracker provides:

- The UFFD plumbing (the syscall, the SCM_RIGHTS, the layout JSON).
- An **example** handler in `examples/uffd/`.
- Documentation of the protocol.

Upstream does **not** provide:

- A production handler.
- Chunking / compression.
- Remote backends.
- Working-set profiling.
- Cross-host resume infrastructure.

Everyone — E2B, BuildBuddy, AWS Lambda SnapStart internals — has written their own handler. There is no shared open-source library that gives you "production UFFD handler with remote cache + prefetch." This is the **single largest piece of code you will write** to build Daytonah, and it is the differentiator.

---

## 5. Density & overhead

### 5.1 Per-VM overhead

- **Firecracker VMM process RSS overhead**: ≤ 5 MiB for a 1 vCPU / 128 MiB guest with minimal kernel (upstream SPECIFICATION). Real-world VMM overhead grows ~1 MiB per additional vCPU and a few hundred KiB per device.
- **Jailer process**: ephemeral, ~1 MiB. Stays around for cleanup.
- **Guest kernel**: 5–7 MiB depending on config.
- **Per-vCPU thread stack**: 8 MiB virtual, ~tens of KiB resident.

So a "fully provisioned but idle" microVM with 2 vCPUs and a 256 MiB guest costs you about 256 + 7 (kernel) + 7 (VMM+jailer) ≈ **270 MiB resident on the host**. The guest memory dominates. Density = host RAM / per-VM RAM, basically.

### 5.2 Density numbers people have published

- AWS: "trillions of Lambda invocations per month" across Firecracker.
- Northflank summary: a 256 GB host could in theory hold **>50,000** microVMs at the 5 MiB overhead bound; in practice you're bounded by guest RAM, not VMM overhead.
- Upstream: **150 microVMs/sec creation rate per host**. This is the boot-create throughput, not the steady-state count.
- E2B has not published per-host density numbers but their cluster is documented as multi-thousand sandboxes per region.

For Daytonah on Scaleway EM-A415X-SSD class hardware (e.g., Ryzen 9 7950X with 128 GiB RAM, 16C/32T): if your sandbox baseline is 1 vCPU / 1 GiB, you can host ~120 active sandboxes per box, or ~500–1000 *resumable-but-idle* sandboxes if their memfiles live on NVMe and you pull pages on demand via UFFD with a small RAM cache. Pick a memory ratio of **3:1 idle:active** as a starting point; tune from telemetry.

### 5.3 KVM / vCPU limits

The practical recommended ceiling per Firecracker VM is **32 vCPUs**, but performance does not scale linearly past ~8 because of contention on the single VMM thread that services all virtio devices ([Discussion #3092](https://github.com/firecracker-microvm/firecracker/discussions/3092)). For sandbox workloads (1–4 vCPU), you will never hit this. Host KVM caps (`KVM_CAP_NR_VCPUS`, `KVM_CAP_MAX_VCPUS`) are typically 256 / 512 on modern kernels — irrelevant at sandbox scale.

### 5.4 CPU overhead

Single-digit-percent overhead vs bare metal for compute-bound workloads (Oracle's number: ~3% CPU). MMIO + virtio-net adds noticeable overhead on syscall-heavy network IO; if you push >5 Gbps per VM you will feel it. For sandboxes that's not the regime.

---

## 6. Networking

### 6.1 The recipe

Firecracker speaks **TAP only** (no multi-queue). For each microVM:

```bash
# Per-VM TAP
sudo ip tuntap add tap-vm$ID mode tap user firecracker
sudo ip addr add 169.254.$N.1/30 dev tap-vm$ID
sudo ip link set tap-vm$ID up
```

Configure in Firecracker:

```bash
curl --unix-socket /tmp/fc.sock -X PUT 'http://localhost/network-interfaces/eth0' \
  -H 'Content-Type: application/json' \
  -d '{
        "iface_id": "eth0",
        "guest_mac": "06:00:AC:10:00:02",
        "host_dev_name": "tap-vm123",
        "rx_rate_limiter": {"bandwidth": {"size": 12500000, "refill_time": 1000}},
        "tx_rate_limiter": {"bandwidth": {"size": 12500000, "refill_time": 1000}}
      }'
```

Inside the guest, configure via kernel cmdline (skip iproute2 entirely):

```
ip=172.16.0.2::172.16.0.1:255.255.255.252::eth0:off
```

### 6.2 Production patterns

The recommended pattern from [docs/network-setup.md](https://github.com/firecracker-microvm/firecracker/blob/main/docs/network-setup.md) and from BuildBuddy's writeup:

1. **One netns per VM** — gives you an isolated routing table and conntrack space, lets you reuse the same internal IP (172.16.0.2) for every guest.
2. **NAT to host's external IP via nftables** — easier than per-VM public IPs.
3. **Bridge only when you need LAN exposure** — for a sandbox cloud you don't.
4. **MAC = 06:00:<encoded-IP>** — link-local OUI 06:00 plus the four-byte IP makes ARP debugging trivial.
5. **iptables-nft is deprecated; use nft natively.**

### 6.3 Rate limiting

Firecracker's token-bucket limiter ([docs](https://github.com/firecracker-microvm/firecracker/blob/main/docs/design.md)) supports two buckets per device — bandwidth (bytes/s) and ops (operations/s). Configurable per virtio-net interface and per virtio-block. Fields in the API:

```json
"rx_rate_limiter": {
  "bandwidth": {"size": 1048576, "refill_time": 1000, "one_time_burst": 524288},
  "ops":       {"size": 1000, "refill_time": 1000}
}
```

`size` = bucket capacity, `refill_time` = ms to fully refill, `one_time_burst` = initial extra credit. This is *not* fair-queueing; it's purely a hard rate ceiling. For multi-tenant fairness across VMs you still need cgroup IO controls and host-side `tc` qdisc on the TAP.

### 6.4 IP allocation at scale (E2B style)

E2B and BuildBuddy both use private RFC1918 inside each VM (172.16.0.2/30) and rely on per-VM netns + NAT for outbound. For *inbound* (your client wants to talk to the sandbox), they front the cluster with a proxy (`client-proxy` in E2B) that holds the public TLS termination and forwards via vsock or netns-aware routing into the right sandbox. **Do this**. Per-sandbox public IPs do not scale.

---

## 7. Security & threat model

### 7.1 The boundary

The Firecracker boundary is **KVM hardware virtualization** (Intel VT-x / AMD-V) plus **process-level Linux primitives**. Threat model assumes:

- The guest is hostile (untrusted code execution).
- A guest escape requires a KVM CVE *and* a Firecracker virtio CVE — both rare, both bountied at ~$250–500K (per [emirb microVM 2026 survey](https://emirb.github.io/blog/microvm-2026/)).
- The VMM process is hostile-on-compromise: it must be jailered.

### 7.2 Recent CVEs

| CVE | Year | Where | Severity | Fix |
|---|---|---|---|---|
| **CVE-2026-5747** | 2026 | virtio-pci transport: out-of-bounds write on device-status writes | High | v1.15.1, v1.14.4 |
| **CVE-2026-1386** | 2026 | jailer: symlink/hardlink TOCTOU lets user overwrite host files | High | v1.14.1, v1.13.2 |
| CVE-2025-22226 | 2025 | (general) | n/a | tracked |
| CVE-2025-55182 | 2025 | (general) | n/a | tracked |
| Earlier | <2025 | virtio-net DoS, vsock buffer overflow, serial console memleak | Medium | long since fixed |

Net assessment: Firecracker has had **two serious CVEs in 16 months**, both fixed promptly, and both in *new optional* surfaces (PCI transport, jailer symlinks). The core virtio-MMIO + KVM path remains clean. Pin to the latest patch release and disable opt-in features you don't need.

### 7.3 Recommended seccomp / cgroups / namespaces

The jailer applies seccomp by default; the filter whitelist is in `src/seccompiler/` and is per-thread. Don't disable it. On top of that, layer:

- **cgroupv2** with `cpu.max`, `memory.max`, `memory.swap.max=0`, `io.max`, `pids.max`.
- **CPU pinning** via `cpuset.cpus` to one or two specific physical cores; this controls noisy-neighbour and side-channel exposure.
- **Network namespace** per VM (already done by jailer).
- **Mount namespace** with chroot to `/srv/jailer/.../root/`.
- **PID namespace** so the VMM can't see other host processes.
- **No user namespace**: KVM doesn't need it and it complicates `/dev/kvm` access.

### 7.4 Vs alternatives — picking your isolation tier

| Tier | Tech | Boot | Memory overhead | Escape difficulty | Compatibility |
|---|---|---|---|---|---|
| 0 | Process / cgroup (Docker) | <50 ms | <5 MiB | Low (shared kernel, 450+ syscalls exposed) | Full Linux |
| 1 | gVisor | ~50 ms | 15 MiB | Medium (53–68 syscalls reach host) | Partial |
| 2 | **Firecracker** | **~125 ms cold / ~30 ms resume** | **<5 MiB VMM** | **High (KVM + virtio CVE chain)** | **Linux only, no GPU** |
| 2 | Cloud Hypervisor | ~200 ms | ~10 MiB | High | Linux + Windows + GPU |
| 3 | QEMU + Kata | ~300+ ms | 50+ MiB | High | Everything |

Firecracker is the right tier for code-execution sandboxes. For Daytonah, this is the call.

---

## 8. Operations

### 8.1 The control socket

Each VM has its own Unix socket, by convention `/srv/jailer/firecracker/<id>/root/run/firecracker.socket`. The API is HTTP/1.1 over that socket, with an [OpenAPI spec in the repo](https://github.com/firecracker-microvm/firecracker/blob/main/src/firecracker/swagger/firecracker.yaml). Endpoints you'll actually use:

- `PUT /boot-source` — kernel image + cmdline.
- `PUT /drives/{id}` — virtio-block.
- `PUT /network-interfaces/{id}` — virtio-net + rate limiter.
- `PUT /vsock` — vsock device.
- `PUT /machine-config` — vCPU, memory, hugepages, smt.
- `PUT /actions` body `{"action_type": "InstanceStart"}` — go.
- `PATCH /vm` body `{"state": "Paused"|"Resumed"}` — pause/resume.
- `PUT /snapshot/create`, `PUT /snapshot/load` — snapshots.
- `PATCH /balloon` — inflate/deflate.
- `GET /` — instance info.

You can avoid most of this by passing a complete JSON config file via `--config-file` at process startup; Firecracker boots a microVM straight from disk without API calls. Useful for snapshot-resume workers where you just want "respawn this VM exactly."

### 8.2 Process supervision

- One **supervisor** per host (your orchestrator agent) that owns the inventory of jails and Firecracker pids.
- Use `prctl(PR_SET_PDEATHSIG, SIGKILL)` in the parent process so a crashed orchestrator collects its Firecrackers.
- Watch the `/firecracker.socket` for liveness. If `connect()` fails, the VM is gone.
- Also watch the **UFFD handler** if you're using UFFD; it must outlive Firecracker. If it dies, Firecracker hangs *but does not exit*. Handle this explicitly: heartbeat the handler, and if it's gone, SIGTERM Firecracker.

### 8.3 Crash modes

- **Firecracker SIGSEGV** → all guest memory lost, jail leaks unless you clean up. You need a per-VM `cleanup` hook that on Firecracker exit removes the jail directory, deletes the TAP, removes nft rules, returns IPs to the pool.
- **Host kernel panic** → everything dies. Plan for it: snapshots on a different node + load balancer drain.
- **Host OOM-kill of the VMM** → guest gone. Set `OOMScoreAdj` for Firecracker to `-1000` (do not kill) only if you truly trust your memory accounting; otherwise let it die and rely on snapshot fallback.
- **vsock disconnect** → the guest agent can lose its control channel if the host-side AF_UNIX socket goes away. Reconnect logic on both sides is non-negotiable.
- **`UFFDIO_COPY` errors** (e.g., `EAGAIN`, `ENOSPC`) → must be handled in the UFFD handler; on hard failure, kill the VM rather than letting it deadlock.

### 8.4 Graceful shutdown

The proper sequence:

1. Send `SendCtrlAltDel` action via the API. The guest i8042 stub sees it and `init` triggers an orderly shutdown.
2. Wait for the VMM to exit on its own (typically <2s for a clean guest).
3. If timeout, SIGTERM the VMM. Then SIGKILL.
4. Clean up TAP, nft rules, jail dir, IP allocation.

aarch64 has no i8042; use vsock-based shutdown signaling to your in-guest agent there.

### 8.5 Telemetry

Firecracker emits structured log events to a configurable file/FIFO and metrics via a separate FIFO (counters for vmexits, MMIO ops, virtio queue depths, etc.). Plumb both into your observability stack from day one. The format is documented in [logger.md](https://github.com/firecracker-microvm/firecracker/blob/main/docs/logger.md) and [metrics.md](https://github.com/firecracker-microvm/firecracker/blob/main/docs/metrics.md).

---

## 9. Forkable code & libraries

| Repo | Lang | License | Last meaningful activity (May 2026) | Worth using? |
|---|---|---|---|---|
| [firecracker-microvm/firecracker](https://github.com/firecracker-microvm/firecracker) | Rust | Apache 2.0 | Active, weekly commits | **The binary itself — required.** |
| [firecracker-microvm/firecracker-go-sdk](https://github.com/firecracker-microvm/firecracker-go-sdk) | Go | Apache 2.0 | Last release v1.0.0 in **Sep 2022**; main has commits but feels dormant | Useful as reference for the API surface; OpenAPI client is auto-generated. **Don't depend if you're TS.** |
| [rust-firecracker / firecracker-rs-sdk](https://crates.io/crates/firecracker-rs-sdk) | Rust | Apache 2.0 | Active community fork | OK if you write the agent in Rust. |
| [weaveworks/ignite](https://github.com/weaveworks/ignite) | Go | Apache 2.0 | **Effectively abandoned** — Weaveworks dissolved 2023; last meaningful commit early 2024 | Read it for ideas (especially containerd integration). Don't depend. |
| [firecracker-microvm/firecracker-containerd](https://github.com/firecracker-microvm/firecracker-containerd) | Go | Apache 2.0 | Slow, but maintained | Useful if you want OCI image → microVM. Not relevant if you build images yourself. |
| [kata-containers/kata-containers](https://github.com/kata-containers/kata-containers) | Go + Rust | Apache 2.0 | Active | Heavy. Useful as reference for guest-agent architecture, virtio-fs use, snapshotter integrations. |
| [e2b-dev/infra](https://github.com/e2b-dev/infra) | Go | (check repo) | Active | **Highest-signal reference implementation.** Read `packages/orchestrator` and `packages/envd`. Their UFFD handler design will save you weeks. |
| [e2b-dev/firecracker-task-driver](https://github.com/e2b-dev/firecracker-task-driver) | Go | Apache 2.0 | Lightly maintained — tied to their Nomad integration | Read it if you're using Nomad. Otherwise skip. |
| [buildbuddy-io/buildbuddy](https://github.com/buildbuddy-io/buildbuddy) | Go | MIT/Apache | Very active | Their `enterprise/server/remote_execution/firecracker/` is the gold standard for chunked-snapshot UFFD. |
| [zerobootdev/zeroboot](https://github.com/zerobootdev/zeroboot) | (check) | (check) | New 2025 — "sub-ms VM sandboxes via CoW forking" | Worth reading; tiny project but interesting CoW fork ideas. |
| [firecracker-microvm/firectl](https://github.com/firecracker-microvm/firectl) | Go | Apache 2.0 | Maintenance mode | A simple CLI on top of the Go SDK. Reference only. |

### 9.1 What to write fresh in TypeScript/Bun for Daytonah

Practically nothing in TypeScript should touch Firecracker directly. The orchestrator agent on each host should be Rust or Go. **Reasons:**

- UFFD handler is performance-critical and must use `ioctl` and SCM_RIGHTS — Bun can do this via `bun:ffi` but it's painful and slow.
- The Firecracker control socket is fine from any language (it's HTTP), so the *control plane* can be TS/Bun.
- Snapshot chunk decompression / cache management benefits from native concurrency.

Suggested split:

- **Control plane (TS/Bun)**: API gateway, scheduler, billing, user-facing dashboards, template build pipeline.
- **Per-host agent (Rust)**: jailer wrapper, Firecracker lifecycle, UFFD handler, network setup, snapshot fetch, telemetry.
- **In-guest agent (Go or Rust)**: vsock listener, exec, file IO, log shipping. Modeled on E2B's `envd`.

---

## 10. Honest weaknesses & alternatives

### 10.1 Where Firecracker is the wrong call

- **Large memory VMs (>32 GiB)**: works, but VMM thread becomes a bottleneck on multi-device IO. Cloud Hypervisor handles this better.
- **Idle long-running services**: Firecracker can't reclaim memory in any practical way (balloon is theoretical; see [Hocus's writeup on replacing Firecracker with QEMU](https://hocus.dev/blog/qemu-vs-firecracker/)). For Daytonah this is fine because sandboxes are bounded-lifetime; for "always-on app hosting" it's a bad fit.
- **GPU workloads**: no VFIO. Hard stop. Use Cloud Hypervisor or QEMU.
- **Windows guests**: no.
- **High-IOPS storage (>50K IOPS per device)**: virtio-MMIO single VMM thread is a bottleneck. PCI transport exists but is opt-in and has had a CVE; trust it cautiously.
- **Heterogeneous CPU fleet without templates**: snapshot portability is fragile; either pick one SKU per pool or apply CPU templates and pay the perf tax.
- **Live migration**: doesn't exist. If you need it, Cloud Hypervisor.

### 10.2 Trade-off table

| Need | Firecracker | Cloud Hypervisor | QEMU+Kata | gVisor |
|---|---|---|---|---|
| Sub-second cold boot | Yes (~125ms) | Yes (~200ms) | Slower (~300ms+) | Yes (~50ms) |
| <5 MiB VMM overhead | Yes | ~10 MiB | ~50 MiB | ~15 MiB |
| Snapshot/resume | Yes (mature) | Yes (less stable across versions) | Yes (CRIU) | No |
| UFFD lazy memory | Yes | Yes | Yes | n/a |
| Live migration | **No** | **Yes** | Yes | n/a |
| GPU passthrough | **No** | Yes (VFIO, less mature than QEMU) | Yes (best) | Limited (nvproxy) |
| Memory hotplug | virtio-mem (preview, v1.14+) | Yes | Yes | n/a |
| Windows | **No** | Yes | Yes | n/a |
| Lines of Rust to audit | 83K | 106K | n/a | n/a (Go) |
| Production scale evidence | AWS Lambda, Fly.io, E2B | Koyeb, Ubicloud | IBM Cloud, OpenShift Sandboxed | Google Cloud Run, Modal |

### 10.3 The Cloud Hypervisor escape hatch

Build your orchestrator with a **VMM abstraction** so you can swap Cloud Hypervisor in for GPU sandboxes later without rewriting the world. Both speak roughly the same model: KVM, virtio-MMIO (CH also does virtio-PCI), HTTP-over-Unix-socket API. The state files differ; snapshot-portability across VMMs does not exist.

---

## 11. Recommendations for DaytoNah

### 11.1 Kernel strategy

- **One minimal vmlinux per architecture**, owned by Daytonah. Start from upstream `microvm-kernel-ci-x86_64-6.1.config`, prune mercilessly to ~6 MiB.
- Strip: PCI, all module support (`CONFIG_MODULES=n`), USB, sound, DRM, wireless, all non-virtio storage, IPv6 multicast, netfilter you don't need.
- Keep: virtio-mmio + virtio-blk + virtio-net + virtio-vsock + serial console + KVM-guest + the minimum set of filesystems you'll mount (ext4, tmpfs, proc, sysfs, devtmpfs).
- Cmdline: `console=ttyS0 reboot=k panic=1 pci=off acpi=off nomodule random.trust_cpu=on i8042.noaux i8042.nomux i8042.nopnp i8042.dumbkbd ro root=/dev/vda init=/sbin/init`.
- Re-roll quarterly to pick up KVM-guest improvements; never auto-upgrade in place — snapshots are tied to a vmlinux.

### 11.2 Snapshot strategy

- **Every template gets a "warm snapshot"**: cold boot once, run init scripts, wait for guest agent ready, pause, snapshot. Store as `(vmstate, memfile, rootfs)` in object storage, content-addressed.
- **Memfile is hugepage-backed** (2 MiB pages) → require UFFD restore.
- **Diff snapshots only after v1.14.2 (we use v1.14.4 or v1.15.1)**, layered for "template+user-customization" use cases.
- **No cross-host portability initially**: pin a snapshot to a host via the scheduler. Later, add CPU templates (pick `T2S` if heterogeneous Intel) and a portability tier.
- **Cgroups v2 mandatory** on all hosts (snapshot restore latency on cgroupsv1 is documented as catastrophic).

### 11.3 UFFD handler — write your own, in Rust

This is non-negotiable. The handler is your competitive advantage and the upstream example is intentionally minimal. Targets:

- Local NVMe chunk cache (LRU, ~10–50 GiB per host).
- Remote backend = S3-compatible object store (Scaleway Object Storage works) with chunked, zstd-compressed memory blobs.
- Working-set prefetch on resume: pre-touch the first 32–128 MiB asynchronously after the user calls "resume" but before notifying success.
- Crash supervision tied to Firecracker pid: handler death → kill VMM.
- Metrics: faults/s, bytes pulled remote, cache hit rate, p99 fault resolution time.

### 11.4 Density target

Starting target on Scaleway EM-A415X (Ryzen 9 7950X, 128 GiB RAM, 1.92 TiB NVMe):

- **Active sandboxes** (running): 100–150 per host at 1 vCPU / 1 GiB / 500 MB rootfs working set.
- **Resumable-but-cold** (memfile on disk, not memory): 1000+ per host.
- **Cold boot rate**: target 50/s sustained, 100/s burst (well under upstream's 150/s ceiling).
- **Snapshot restore p50**: <100ms end-to-end including agent readiness.
- **Snapshot restore p99**: <500ms (allows for occasional remote chunk fetch).

### 11.5 Networking

- One netns per VM. Per-VM TAP. NAT via nft to host's external IP. No bridges, no per-VM public IPs.
- IP allocation: 172.16.0.0/16 carved into /30s, allocator on the host agent, returned on VM destroy.
- MAC: `06:00:` + encoded /30 guest IP.
- Inbound: front the cluster with an envoy/HAProxy that demuxes by sandbox ID (subdomain or path) and forwards over vsock or netns-routed TCP into the right VM.
- Per-VM rate limit on virtio-net: start at 100 Mbps each direction; bump per plan.

### 11.6 Security baseline

- Run **v1.14.4 or v1.15.1** of Firecracker. Never disable jailer. Never enable PCI transport.
- Cgroupsv2 + cpuset pinning + memory.max + pids.max on every VM.
- Seccomp filter at upstream defaults; do not customize unless you have a very specific reason.
- Sub-CPU pinning: each VM's vCPUs pinned to a small set of host cores; host kernel boots with `mitigations=auto,nosmt` so HT is off on cores that run guest code (or alternately, schedule vCPUs from the same VM onto a sibling pair).
- Snapshot artifacts are *secrets-bearing* — they contain guest RAM. Encrypt at rest in the object store and treat their access logs as a security-relevant signal.

### 11.7 Fallbacks

- **GPU sandboxes**: separate pool, Cloud Hypervisor + VFIO. Same control plane, different host agent. Plan it from the start; bolt it on later.
- **Long-running stateful services** (Daytona's "workspace" persistent dev envs that sit for hours): if you ever do this, plan to use Cloud Hypervisor *or* commit to ballooning + acceptance of memory waste.
- **Live migration**: not in the cards. Sell durability as "snapshot + cold restart elsewhere," not migration.
- **If Firecracker proves a bad fit in 18 months**: the same UFFD handler, snapshot pipeline, scheduler, IP allocator, network plumbing, and in-guest agent all work for Cloud Hypervisor. Build the abstraction.

---

## Sources

- [firecracker-microvm/firecracker GitHub](https://github.com/firecracker-microvm/firecracker)
- [Firecracker design docs](https://github.com/firecracker-microvm/firecracker/blob/main/docs/design.md)
- [Snapshot support docs](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md)
- [UFFD handling docs](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/handling-page-faults-on-snapshot-resume.md)
- [Hugepages docs](https://github.com/firecracker-microvm/firecracker/blob/main/docs/hugepages.md)
- [Network setup docs](https://github.com/firecracker-microvm/firecracker/blob/main/docs/network-setup.md)
- [Vsock docs](https://github.com/firecracker-microvm/firecracker/blob/main/docs/vsock.md)
- [Firecracker SPECIFICATION](https://github.com/firecracker-microvm/firecracker/blob/main/SPECIFICATION.md)
- [CHANGELOG](https://github.com/firecracker-microvm/firecracker/blob/main/CHANGELOG.md)
- [Releases page](https://github.com/firecracker-microvm/firecracker/releases)
- [GHSA-776c-mpj7-jm3r — CVE-2026-5747](https://github.com/firecracker-microvm/firecracker/security/advisories/GHSA-776c-mpj7-jm3r)
- [AWS Security Bulletin 2026-003 — CVE-2026-1386 jailer](https://aws.amazon.com/security/security-bulletins/rss/2026-003-aws/)
- [Northflank — Firecracker vs Cloud Hypervisor](https://northflank.com/blog/firecracker-vs-cloud-hypervisor)
- [Northflank — What is AWS Firecracker](https://northflank.com/blog/what-is-aws-firecracker)
- [Northflank — Cloud Hypervisor 2026 guide](https://northflank.com/blog/guide-to-cloud-hypervisor)
- [emirb — Your Container Is Not a Sandbox: State of MicroVM Isolation 2026](https://emirb.github.io/blog/microvm-2026/)
- [BuildBuddy — Snapshot, Chunk, Clone: Fast Runners at Scale](https://www.buildbuddy.io/blog/fast-runners-at-scale/)
- [Tal Hoffman — Firecracker internals](https://www.talhoffman.com/2021/07/18/firecracker-internals/)
- [Hocus — Why we replaced Firecracker with QEMU](https://hocus.dev/blog/qemu-vs-firecracker/)
- [Koyeb — Scale-to-Zero with Cloud Hypervisor & eBPF](https://www.koyeb.com/blog/scale-to-zero-wake-vms-in-200-ms-with-light-sleep-ebpf-and-snapshots)
- [Koyeb — 10 Reasons Why We Love Firecracker](https://www.koyeb.com/blog/10-reasons-why-we-love-firecracker-microvms)
- [E2B infra DeepWiki](https://deepwiki.com/e2b-dev/infra)
- [E2B PR #148 UFFD fixes](https://github.com/e2b-dev/infra/pull/148)
- [adwitiya — 28ms Firecracker snapshot resume](https://dev.to/adwitiya/how-i-built-sandboxes-that-boot-in-28ms-using-firecracker-snapshots-i0k)
- [REAP / Ustiugov et al. — Benchmarking Serverless Snapshots](https://wangziqi2013.github.io/paper/2021/10/10/reap.html)
- [FaaSnap (USENIX ATC '22)](http://faculty.washington.edu/wlloyd/courses/tcss591/papers/FaaSnap-FaaSMadeFastUsingSnapshot-basedVMs.pdf)
- [Snapipeline (ACM 2024)](https://dl.acm.org/doi/pdf/10.1145/3698038.3698513)
- [Madhur Jain — Study of Firecracker MicroVM (arXiv 2005.12821)](https://arxiv.org/pdf/2005.12821)
- [Firecracker design — Adam Belay 6.5810 lecture](https://abelay.github.io/6828seminar/notes/65810_lec_firecracker.pdf)
- [Shayon Mukherjee — Linux page faults, mmap, userfaultfd](https://www.shayon.dev/post/2026/65/linux-page-faults-mmap-and-userfaultfd/)
- [Sameo — firecracker-boot-time gist](https://gist.github.com/sameo/0647d6aaa36e73e6b536b51c29db1ead)
- [developnsolve — Firecracker kernel command line guide](https://www.developnsolve.com/post/firecracker-microvm-kernel-command-line-options)
- [techbytes.app — Micro-VM snapshots vs V8 isolates 2026](https://techbytes.app/posts/micro-vm-snapshots-vs-v8-isolates-serverless-2026/)
- [firecracker-microvm/firecracker-go-sdk](https://github.com/firecracker-microvm/firecracker-go-sdk)
- [weaveworks/ignite](https://github.com/weaveworks/ignite)
- [Discussion #3092 — Max Size of a Firecracker VM](https://github.com/firecracker-microvm/firecracker/discussions/3092)
