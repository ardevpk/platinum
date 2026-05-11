# 06 — Storage, Images and Snapshots for DaytoNah

*Research date: May 2026 — target deployment: Scaleway Elastic Metal (Iridium / Beryllium NVMe), Firecracker microVMs, Postgres control plane, Scaleway Object Storage for cold tier.*

> Scope: every byte that is "the sandbox". Filesystems on the host NVMe, the template format, snapshot artifacts (memfile + vmstate + disk overlay), the warm/cold tiering, persistent volumes, migration, archival to Object Storage, GC, control-plane DR, and a per-sandbox cost model. The report ends with a concrete v1 architecture recommendation and a v2 deferral list.

---

## 0. Mental model

A DaytoNah sandbox has **four distinct pieces of state** that need different storage strategies:

| Piece | Typical size | Mutability | Latency budget | Durability |
|---|---|---|---|---|
| Kernel / initrd | 8–30 MB | immutable | irrelevant (cached) | replicated |
| Rootfs (template + per-VM overlay) | base 1–4 GB + delta 50–500 MB | CoW | sub-second clone | per-tier |
| Memory snapshot (memfile) | 0.5–8 GB | CoW after restore | <1 s warm, <30 s cold | per-tier |
| VM state file (vmstate) | 50–500 KB | atomic | irrelevant | replicated |
| Persistent volume(s) | 1 GB – 100 GB | mutable | low-ms IOPS | must survive host loss |

Failure to separate these confuses every decision below. In particular, the *rootfs overlay* is per-VM and ephemeral, while the *persistent volume* is per-sandbox and durable; they live on different storage media in the recommended v1 design.

---

## 1. Per-host hot disk — filesystem choice on Scaleway Elastic Metal NVMe

Scaleway's Iridium `Ix20E-NVME` (AMD EPYC 8004P, up to 64c/128t, NVMe disks, 25 Gbps private NIC) is the canonical bare-metal target as of 2026. Beryllium adds an EPYC 4005 SKU early-2026. ([Scaleway Iridium](https://www.scaleway.com/en/elastic-metal/iridium/), [Beryllium](https://www.scaleway.com/en/elastic-metal/beryllium/))

We need three things from the local filesystem:

1. **Sub-second clone of a 2 GB rootfs** — for cold-start of a new sandbox from a template.
2. **Cheap snapshot** — for pause / hibernate of a running sandbox.
3. **Easy off-host shipment** — for migration and archival.

### 1.1 OverlayFS over an immutable ext4/squashfs base

Pattern: read-only base rootfs per template as `lowerdir`, per-VM `upperdir`. Mature, in-tree, clone is `mkdir + mount -t overlay`, OCI-compatible. Cons: ~15–17 % bandwidth overhead vs raw ext4 ([InfluentCoder](https://influentcoder.com/posts/overlayfs/)); "copy-up on first write" makes large-file mutation expensive ([Arch Wiki](https://wiki.archlinux.org/title/Overlay_filesystem)); not a clean fit for snapshotting a running VM's disk — we want one raw image, not an overlay tree.

### 1.2 ZFS-on-Linux

`zfs snapshot`/`zfs clone` are O(1); `zfs send -i` ships incrementals at 400–700 MiB/s full-stream, ~60 MB/s sustained for small incrementals due to receiver commit IOPS ([Klara](https://klarasystems.com/articles/introduction-to-zfs-replication/), [zfs-discuss](https://zfs-discuss.zfsonlinux.narkive.com/SpozlPKR/zfs-send-receive-performance)). Native checksums, compression, dedup. Cons: RAM hungry — a 16 TB pool with dedup wants ~98 GB RAM for ZFS alone ([commandlinux](https://commandlinux.com/statistics/file-system-performance-comparison-statistics-ext4-xfs-btrfs-zfs/)); out-of-tree on Linux; per-dataset overhead at thousands of VMs.

### 1.3 Btrfs subvolume snapshots

Same CoW primitives as ZFS, in-tree ([btrfs docs](https://btrfs.readthedocs.io/en/latest/Subvolumes.html)). But Btrfs ranks last in concurrent-write benchmarks, and CoW on random-write VM disks fragments badly — Red Hat bug 689127 ("abysmal performance using btrfs for VM storage") still bites ([bugzilla 689127](https://bugzilla.redhat.com/show_bug.cgi?id=689127)). Mitigation `chattr +C` removes CoW, defeating the point. Skip for v1.

### 1.4 LVM thin pool + ext4

Per-VM thin LV with block-level CoW snapshots, no preallocation ([lvmthin(7)](https://man7.org/linux/man-pages/man7/lvmthin.7.html)). Industrial and gives Firecracker a real block device. But LVM metadata ops degrade past thousands of LVs per pool, fragmentation accumulates, and "out of data space" freezes everything in the pool — brutal failure mode for multi-tenant.

### 1.5 Direct qcow2 with backing file

`qcow2` has native CoW + backing files but Firecracker explicitly only supports raw block devices ([Kparal](https://kparal.wordpress.com/2013/10/01/kvm-disk-performance-raw-vs-qcow2-format/)). Do not put qcow2 in the data path.

### 1.6 Recommendation

**XFS with `reflink=1` on each Elastic Metal node, holding raw rootfs files.** Sub-second clone of a 2 GB rootfs via `cp --reflink=always template.img sandbox.img`, cheap snapshot of a paused VM via reflink, in-kernel, no extra RAM, matches Firecracker's "raw block device" model. XFS lacks native send/receive, but our migration unit is the snapshot bundle (§8), not the filesystem.

---

## 2. Image / template format

A "template" in DaytoNah must contain enough to start an arbitrary sandbox in milliseconds. The artifact is a **bundle**, not a single file:

```
template/<id>/
  manifest.json         # versions, kernel cmdline, cpu/mem profile
  kernel.bin            # vmlinux (uncompressed) for Firecracker
  rootfs.ext4           # raw ext4 image, immutable, content-addressed
  memfile.zst           # optional pre-warmed memory snapshot
  vmstate.bin           # matching vmstate (only valid with memfile)
  config.json           # Firecracker boot config
```

The pre-warmed `memfile + vmstate` is what makes a "Python 3.12 ready in 28 ms" template — the VM is booted once, kernel is up, language runtime imports are hot, and we snapshot. Every clone of that template is a UFFD-restored microVM, not a cold boot. This is the technique that gets ForgeVM to 28 ms ([dev.to](https://dev.to/adwitiya/how-i-built-sandboxes-that-boot-in-28ms-using-firecracker-snapshots-i0k)) and underpins E2B's ~150 ms restore. ([E2B breakdown](https://memo.d.foundation/breakdown/e2b))

### 2.1 Building templates (packer-style)

`daytonah-imagebuilder` pipeline: (1) base rootfs from `docker export` into an `mkfs.ext4 -d` image; (2) boot Firecracker microVM with vsock; (3) run setup (apt/pip install, pre-import modules); (4) sentinel-drop, pause, snapshot; (5) optionally trim memory via virtio-balloon — CodeSandbox uses the guest's free-page report to omit those pages from the memfile, often shrinking 3 GB-reported to <1 GB on disk ([CodeSandbox](https://codesandbox.io/blog/how-we-scale-our-microvm-infrastructure-using-low-latency-memory-decompression)); (6) hash and push to CAS.

### 2.2 Layer model

| Layer | Source | Update cadence | Sharing |
|---|---|---|---|
| L0 — distro base | `ubuntu-24.04`, `debian-13` | weekly | global |
| L1 — language | `+python3.12`, `+node22` | weekly | per-image-family |
| L2 — workspace | `+pip install …`, `+npm install …` | per template | per tenant |
| L3 — pre-warm snapshot | live boot + warm-up | per template | per template |

The layer model maps very naturally onto OCI images for L0–L2 (so we can reuse Docker tooling for builds), then we *flatten* into a single `rootfs.ext4` raw image for the actual sandbox boot. The L3 snapshot bundle is a separate artifact keyed off the rootfs hash.

OCI → ext4 conversion options:
- `weaveworks/ignite` already does docker-image → Firecracker rootfs, but the project is in maintenance. ([ignite](https://github.com/weaveworks/ignite))
- `umoci` is the OCI reference unpacker; layer it with our own `mkfs.ext4 + mount + rsync` step. ([umoci](https://umo.ci/))
- `codecrafters-io/oci-image-executor` is a small example of "OCI image → Firecracker rootfs" conversion. ([oci-image-executor](https://github.com/codecrafters-io/oci-image-executor))

For DaytoNah v1 we should write a tiny in-house converter (≤300 LoC) that does `docker export | tar -x` into a sized ext4 file. It's mostly orchestration around `mkfs.ext4 -E root_owner -d <dir>`. We avoid the dead/maintenance-mode Ignite dependency.

### 2.3 Content-addressed storage (CAS)

Templates share enormous content (Ubuntu base, common pip caches). CAS chunks each artifact, stores by SHA-256, uploads only new chunks. Options: **casync/desync** (variable-size Buzhash chunks, zstd, FUSE-mountable, [casync](https://github.com/systemd/casync), [desync](https://github.com/folbricht/desync), [LWN](https://lwn.net/Articles/726005/)); **restic-style** Rabin-fingerprint CDC, 60–80 % dedup ratio, native S3 ([restic CDC](https://restic.net/blog/2015-09-12/restic-foundation1-cdc/)); academic [DupHunter](https://www.usenix.org/system/files/atc20-zhao.pdf) shows 6.9× space reduction on container layers.

For v1: use **desync chunk format** for `rootfs.ext4` and `memfile.zst`, chunks in Scaleway Object Storage. Go library is callable from our control plane.

### 2.4 Pulling / seeding

Object Storage + parallel multipart pulls is enough for a small fleet. P2P alternatives: **Dragonfly** (single-supernode, CNCF, [d7y.io](https://d7y.io/)) and **Uber Kraken** (tracker-only, peers negotiate directly; production stats: 1 M+ blobs/day, 20 K 100 MB–1 GB blobs in <30 s, [Kraken](https://github.com/uber/kraken)). Defer to v2 — Scaleway's intra-region traffic is free and the fleet is small.

---

## 3. Snapshot lifecycle and tiering

A Firecracker snapshot consists of three artifacts ([snapshot-support.md](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md), [DeepWiki snapshot system](https://deepwiki.com/firecracker-microvm/firecracker/5-snapshot-system)):

1. **`vmstate`** — vCPU registers, KVM device state, virtio-device state. Tiny (50–500 KB), serialized via `serde + bitcode`.
2. **`memfile`** — guest memory, full or differential. Same size as the configured guest RAM (2 GB for our default sandbox).
3. **disk file(s)** — user-managed; Firecracker does not include them in the snapshot, *we* must persist them and pair them up.

### 3.1 Three-tier policy

| Tier | Where | Restore latency | Cost driver | Trigger to demote |
|---|---|---|---|---|
| **Hot** | host NVMe, kept mmaped (page cache) | <100 ms with UFFD | NVMe GB-month | sandbox idle > 5 min |
| **Warm** | regional Block Storage (SBS 5K) attached to a "snapshot-cache" pool, or replicated across a small set of hosts | 1–5 s | block-storage GB-month + replication | idle > 1 h |
| **Cold** | Scaleway Object Storage Standard or Glacier, chunked + zstd | 10–60 s | object GB-month + GET ops | idle > 24 h |

Tiering policies are time-based with a tenant-tier override (a paid tier can "pin" to hot for instant resume).

### 3.2 Hot tier: NVMe with UFFD

Firecracker creates a `MAP_PRIVATE` mapping of the memfile at restore — first reads fault in lazily, writes go to anonymous CoW. With page cache warm, that's memory-speed.

Going further with **userfaultfd**, Firecracker ships the UFFD FD over a Unix socket to an external "page server" that can serve compressed pages, prefetch based on recorded access patterns (REAP gets 4–7 ms restore), and dedup across sandboxes ([handling-page-faults-on-snapshot-resume.md](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/handling-page-faults-on-snapshot-resume.md)). Cloud Hypervisor's UFFD restore took a 2 GB guest from ~7 s down to <100 ms; CodeSandbox got VM resume to ~495 ms with compressed memfile + UFFD lazy-decompress.

Firecracker's published baseline: **<8 ms restore on Intel (5 ms p90), <3 ms on ARM** for a 2 vCPU / 512 MB / 1 block / 1 net guest. With UFFD, latency scales with working set, not total RAM. `/dev/userfaultfd` is the default on Linux ≥ 6.1 — Iridium/Beryllium ship recent kernels.

### 3.3 Warm tier: regional pool

Scaleway Block Storage (SBS) 5K is €0.0993/GB/month, 15K is €0.1489, snapshots €0.000044/GB/hour (~€0.032/GB/month), Multi-AZ replicated 3× ([Scaleway pricing](https://www.scaleway.com/en/pricing/storage/)).

Two designs: (a) per-host SBS "snapshot cache" pulling-back same-host snapshots; (b) shared-nothing pool where hosts fetch each other's NVMe via NBD over 25 Gbps private NIC. Option (b) is simpler operationally and avoids paying SBS just for cache.

### 3.4 Cold tier: Scaleway Object Storage

May 2026 pricing: Standard Multi-AZ €0.013/GB/month, Standard One-Zone €0.01, Glacier €0.002 + €0.009/GB restore. Intra-region traffic free, egress billed ([Scaleway pricing](https://www.scaleway.com/en/pricing/storage/), [Glacier](https://www.scaleway.com/en/glacier-cold-storage/)). Glacier restore is minutes-to-hours — use Standard One-Zone for "cold-but-might-resume", reserve Glacier for >30-day archival.

### 3.5 Tiering policy (default)

```
running                          → hot (NVMe, mmaped)
paused < 5 min                   → hot
paused 5 min – 1 h               → warm (NVMe still, but candidate for eviction)
paused 1 h – 24 h                → warm (block-storage cache or peer NVMe)
paused 24 h – 30 d               → cold (Object Standard One-Zone, chunked, zstd)
paused > 30 d                    → archive (Glacier)
```

---

## 4. Memory snapshot at scale

This is the hardest section. A 2 GB sandbox = 2 GB memfile. 1 000 stopped sandboxes = **2 TB on a host**. An Ix20E-NVME ships with several TB of NVMe but we cannot use it all on memfiles.

### 4.1 Compression with zstd

Memory is highly compressible (lots of zero pages, kernel caches, repeated strings). Empirically zstd-3 on guest memory pulls a 2 GB memfile to roughly 400–700 MB; zstd-9 to ~300–500 MB. The cost is restore time — naive "decompress everything before resume" turns a 300 ms raw resume into ~4 s ([CodeSandbox](https://codesandbox.io/blog/how-we-scale-our-microvm-infrastructure-using-low-latency-memory-decompression)).

Their fix is the right pattern for us: **chunked compression + UFFD**. The memfile is split into N-page chunks (e.g. 512 KB), each independently zstd-compressed. The UFFD page server decompresses only the chunk containing the faulted page. CodeSandbox got this from 4 s back to 400 ms.

### 4.2 Sparse memfiles via ballooning

Firecracker exposes a virtio-balloon device. The guest tells the host "these pages are free now"; we can then either `madvise(MADV_DONTNEED)` to free host RAM, or — at snapshot time — **omit those pages from the memfile**. CodeSandbox does exactly this: most VMs end up with <1 GB on disk even though 3–4 GB is reported as used inside the VM. ([CodeSandbox memory decompression](https://codesandbox.io/blog/how-we-scale-our-microvm-infrastructure-using-low-latency-memory-decompression))

### 4.3 Diff snapshots

Firecracker supports incremental ("diff") snapshots that only contain pages dirtied since the previous snapshot, gated on `track_dirty_pages` (uses KVM dirty-page log) or, fallback, `mincore(2)`. ([snapshot-support.md](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md), [issue #2142](https://github.com/firecracker-microvm/firecracker/issues/2142)) The `snapshot-editor` tool can rebase a diff onto a base. Caveat: incremental snapshots remain in *developer preview*, and `mincore` does not see swap-out pages, so we must keep `vm.swappiness=0` on the host.

This is gold for hibernate / wake cycles where the same sandbox is paused and resumed many times — we ship a small diff (~tens of MB) instead of a full memfile.

### 4.4 Page-level dedup across VMs

Two paths: **KSM** (host-side `madvise(MADV_MERGEABLE)` scans + merges identical pages into CoW pages, [kernel docs](https://docs.kernel.org/admin-guide/mm/ksm.html)) and **CAS-on-pages** (memfile chunks keyed on 4 KB hashes, like Casync for RAM).

KSM is **dangerous** in a multi-tenant sandbox cloud — research shows reliable covert channels between co-located VMs, bit-rates up to 90 bps from write-time variations ([Wikipedia KSM](https://en.wikipedia.org/wiki/Kernel_same-page_merging)). For DaytoNah, whose value prop is "untrusted AI code with hardware isolation," **KSM across tenants is a no-go**. CAS-on-pages is the safe alternative — runs at snapshot/restore boundary, no live cross-VM memory sharing, ~30–60 % storage win on a fleet of similar Python sandboxes.

### 4.5 Resume strategy summary

| Technique | Restore time on 2 GB | On-disk size | Complexity |
|---|---|---|---|
| Eager load full memfile from NVMe | ~700 ms | 2.0 GB | trivial |
| `MAP_PRIVATE` lazy load (default) | ~100–300 ms (cold cache) | 2.0 GB | trivial |
| UFFD + chunked zstd | ~300–500 ms | 0.4–0.7 GB | medium |
| UFFD + sparse (balloon) + chunked zstd | ~200–400 ms | 0.2–0.5 GB | medium-high |
| Diff snapshots from a base | ~150 ms restore + diff apply | tens of MB per resume | high (preview feature) |

DaytoNah v1 = `MAP_PRIVATE` for hot, **UFFD + chunked zstd** for warm/cold. Defer ballooning to v1.5 and diff snapshots to v2.

---

## 5. Persistent volumes (per-sandbox durable disk)

The rootfs overlay is ephemeral — if the host dies, the user is OK starting from the template. The persistent volume (`/workspace`, the user's git repo, their pip cache, their database) is **not** ephemeral. It must survive host failure.

Options:

| Backing | Survives host loss? | Latency | Complexity | Cost (€/GB/month) |
|---|---|---|---|---|
| Local NVMe | no | ~50 µs | trivial | "free" (host disk) |
| Scaleway Block Storage 5K | yes (3 replicas) | ~ms | low | 0.099 |
| Scaleway Block Storage 15K | yes | sub-ms | low | 0.149 |
| Custom NBD over private 25 Gbps | yes (if we replicate) | ~100–300 µs | high | host storage + ops |
| Per-tenant ZFS dataset on a "storage host" (NBD) | yes | ~ms | very high | host storage + ops |

For v1: **Scaleway Block Storage 5K, attached intra-AZ**, detached/reattached on host failure. SBS replicates 3× ([Scaleway docs](https://www.scaleway.com/en/docs/block-storage/troubleshooting/)) and supports detach/reattach within the same AZ ([detach howto](https://www.scaleway.com/en/docs/block-storage/how-to/detach-a-volume/)). Cross-AZ requires a snapshot+restore (minutes). Per-sandbox volumes are cost-overkill for tiny `/workspace` (€0.10/month minimum); consolidate into **per-tenant SBS 5K with sandbox-id-prefixed paths**. v2 candidate: custom NBD/DRBD fabric over the 25 Gbps private NIC for cheaper/lower-latency durable storage.

---

## 6. Snapshot / restore / clone semantics

The user-facing API contract:

| Operation | Semantics | Pause budget |
|---|---|---|
| `snapshot(sandbox_id) → snapshot_id` | atomic point-in-time of memory + disk; sandbox keeps running | 100–500 ms |
| `restore(snapshot_id) → sandbox_id` | new sandbox restored from snapshot, independent state | restore latency per §3 |
| `fork(sandbox_id) → sandbox_id` | atomic: snapshot + restore, *original keeps running* | snapshot pause budget |
| `pause(sandbox_id)` | sandbox stopped, snapshot retained | 100–500 ms |
| `resume(sandbox_id)` | restore from latest snapshot | restore latency |
| `promote(snapshot_id) → template_id` | freeze a clone-source for many forks | seconds (chunking + upload) |

### 6.1 Snapshot atomicity

Firecracker requires `Paused` state. Sequence: `PATCH /vm Paused` (vCPUs stop, ~ms) → optional vsock-triggered guest `sync` (Firecracker does not flush guest FS for us) → `PUT /snapshot/create` writes vmstate + memfile → `PATCH /vm Resumed`. Visible pause for a 2 GB full snapshot: ~1 s/GB at NVMe speed (CodeSandbox quotes "1 s per GB"). Diff snapshots are <200 ms — KVM dirty-bitmap fetch + writing only dirty pages. Firecracker does not support async memory copy; the workaround for low-pause is to keep a base snapshot and ship diffs.

### 6.2 Clone — many VMs from one snapshot

A snapshot is immutable. Restoring it produces `MAP_PRIVATE` mappings — N independent VMs from one snapshot file, shared pages stay in page cache. The "Python 3.12 + numpy + pandas" warm snapshot can spawn arbitrary fresh sandboxes; each diverges only on pages actually written.

### 6.3 Snapshot-to-template promotion

User snapshots → `promote`: mark immutable in DB → chunk into CAS (dedup against existing templates) → replicate to warm pool → generate template manifest with stable name.

---

## 7. Archive / offload to cold storage

Inactivity-driven archival:

```
on idle_time > 24 h:
  pause sandbox
  serialize memfile + vmstate + rootfs delta
  zstd-compress, chunk, push to Object Standard One-Zone
  free host slot, keep DB row marked "archived"

on user_request_resume(archived):
  pull chunks from Object Storage
  reassemble on a host with capacity
  UFFD-restore
```

### 7.1 Realistic timing budgets

Assume Scaleway intra-region throughput around 10 Gbps achievable per stream from Object Storage (multipart, 8–16 concurrent chunks of 16 MB each).

| Sandbox size (rootfs+mem) | Compressed | Pull time @ 10 Gbps | Decompress + restore | Total resume |
|---|---|---|---|---|
| 1 GB | ~250 MB | ~0.2 s | ~0.5 s | ~1 s |
| 4 GB | ~1.0 GB | ~0.8 s | ~1.5 s | ~3 s |
| 10 GB | ~3.0 GB | ~2.5 s | ~3 s | ~6 s |
| 20 GB | ~6.0 GB | ~5 s | ~5 s | ~10 s |

These are best-case; realistic numbers add 1–3 s for control-plane scheduling and host warm-up. The user-visible API contract should be **<30 s wake from cold for a 4 GB sandbox**.

### 7.2 Multipart upload tuning

Push side: 16 MB part size is the sweet spot for Scaleway Object Storage; 8–16 concurrent parts saturate one host's egress without exhausting connection limits. Use checksum-on-part to detect corruption early.

---

## 8. Migration

### 8.1 Cold migration (the v1 mode)

1. `pause` source sandbox.
2. Take full snapshot on source NVMe.
3. Stream snapshot artifacts to target host over 25 Gbps private NIC (rsync over SSH, or HTTP PUT with chunk dedup).
4. `restore` on target.
5. Mark source sandbox as migrated in DB; GC source artifacts after a delay.

For a 2 GB sandbox on 25 Gbps private with realistic 10–15 Gbps single-flow throughput: **~1.5–2 s transfer**, plus snapshot (~1 s) and restore (~0.5 s). End-to-end pause ~3–4 s.

If we already have a template-shared base of identical pages, we can skip retransmitting those — a CAS-aware sync only ships chunks the target lacks. With high template-overlap this drops to <1 s.

### 8.2 Pre-copy live migration

Firecracker **does not support live migration** (no upstream roadmap entry as of 2026, [Northflank](https://northflank.com/blog/firecracker-vs-cloud-hypervisor)). Cloud Hypervisor *does* but its snapshot/restore + live-migration aren't guaranteed stable across versions ([Cloud Hypervisor 2026](https://northflank.com/blog/guide-to-cloud-hypervisor)); boot is ~200 ms vs Firecracker ~125 ms. **Stay on Firecracker** for security narrative and snapshot maturity; accept ~3 s pause for migrations; v3 problem.

### 8.3 Drain workflow

1. Mark host `cordoning` in scheduler (no new placements).
2. For each sandbox on the host, in priority order (paid > free, idle > active):
   - Snapshot.
   - Place restore on a host with capacity using bin-packing.
   - Stream snapshot directly host-to-host via NBD or HTTP.
   - Restore on target, switch DNS/routing.
   - Delete source artifacts.
3. When empty, host is `drained`; reboot or repurpose.

Throttle so we never do more than N concurrent migrations per host (network saturation) or per region (control-plane load).

---

## 9. Object storage backend choice

Two paths: managed (Scaleway Object Storage) or self-hosted.

### 9.1 Scaleway Object Storage (managed)

Pricing: Standard Multi-AZ €0.013/GB/month, One-Zone €0.01, Glacier €0.002 + €0.009/GB restore. Intra-region traffic free, egress billed. Pros: zero ops, S3-compatible, 99.99 % SLA, native lifecycle rules, multipart, object lock. Cons: per-request charges add up at chunk scale; slower than local SSD; we don't control failure domains.

### 9.2 Self-hosted alternatives (2026)

MinIO's OSS community edition was effectively discontinued in 2025; the GitHub repo was archived 2026-02-14, all dev moved to proprietary MinIO AIStor. **MinIO is no longer viable for OSS v1** ([Rilavek 2026](https://rilavek.com/resources/self-hosted-s3-compatible-object-storage-2026), [OSSAlt 2026](https://ossalt.com/guides/aws-s3-minio-garage-seaweedfs-2026)).

| Project | License | DaytoNah verdict |
|---|---|---|
| **SeaweedFS** | Apache 2.0 | strong v2 candidate (O(1) small-file lookups) |
| **Garage** | AGPLv3 | AGPL is a non-starter for our control plane |
| **RustFS** | alpha | not production yet |
| **Ceph RGW** | LGPL | overkill, ops-heavy |

For v1 use Scaleway Object Storage. Self-hosting gets interesting only when per-GB costs exceed ~€1 K/month or latency demands a local pool.

### 9.3 Lifecycle rules

Standard S3 lifecycle rules: snapshots in `daytonah-snapshots-warm/` → One-Zone at 7 d → Glacier at 30 d → expire/archive at 365 d. Multipart uploads abandoned > 24 h are cleaned up.

---

## 10. Garbage collection and orphan cleanup

The control plane's source of truth is Postgres. Storage tracks: snapshots, memfiles, rootfs blobs, CAS chunks, persistent volumes, host-local overlays. A reconciler must cover every divergence.

### 10.1 Reconciler responsibilities

Periodic job (5 m / 1 h / 24 h tiers):

1. **Snapshots-without-DB-record** — list-bucket vs DB; quarantine 7 days, then delete.
2. **DB-records-without-blob** — alert + mark `corrupt`.
3. **Half-built templates** — `state=building` > 1 h: kill builder VM, GC partials.
4. **Leaked overlays** — host-local upperdirs whose VM no longer exists; sweep `/var/lib/daytonah/overlays/*` against `daytonah-agent` running list.
5. **CAS chunks with refcount 0** — mark-and-sweep, see below.

### 10.2 CAS GC (mark-and-sweep)

Snapshot the set of "live" manifests (templates + snapshots referenced by live sandboxes). Expand chunk hashes into a Bloom filter. List chunks in the CAS bucket, drop any not in the filter and older than a grace period (24 h, protects in-flight uploads). Restic/casync/IPFS use variants of this.

### 10.3 Crash semantics

Firecracker dies mid-snapshot → partial memfile in upperdir → mark `failed`, GC partial. Failed restore → fail-fast, source snapshot is read-only by design, clean up the half-mapped target.

---

## 11. Backup / DR for the control plane

If Postgres dies, can we rebuild?

### 11.1 Postgres backups

pgBackRest or WAL-G shipping base + continuous WAL to Scaleway Object Storage, native S3, checksum, encryption ([pgBackRest](https://pgbackrest.org/), [PG continuous archiving](https://www.postgresql.org/docs/current/continuous-archiving.html)). Config: full nightly, diff/6 h, WAL/60 s. RPO ≈ 60 s, RTO ≈ minutes.

### 11.2 Snapshot manifests as authoritative metadata

Each snapshot manifest in Object Storage embeds `tenant_id`, `sandbox_id`, `template_id`, `parent_snapshot_id`, timestamp, size, chunk list, guest config. The Postgres schema becomes a *secondary index* over canonical S3-resident metadata — same approach S3 itself uses for its block service. "Rebuild Postgres from Object Storage" is a manifest-scan + insert.

### 11.3 World-rebuild drill

Quarterly: fresh Postgres, restore latest backup, manifest-scan the snapshot bucket, reconcile. The drill is the only proof DR works.

---

## 12. Per-sandbox storage cost model

Worked example for a typical sandbox: 2 GB memory, 4 GB rootfs (template-shared), 10 GB persistent volume, paused 80 % of the time, archived 50 % of paused time.

Assumptions (May 2026 Scaleway):
- NVMe on Iridium: amortized ~€0.005/GB/month at host level (host cost / total NVMe).
- SBS 5K: €0.099/GB/month.
- Object Standard One-Zone: €0.01/GB/month.
- Glacier: €0.002/GB/month.
- zstd-3 compression on memory: ~3× ratio.
- Rootfs delta after dedup: 200 MB unique per sandbox; rest shared with template.

| State | Footprint | Storage tier | €/sandbox/month |
|---|---|---|---|
| Running (rootfs delta + persistent vol on hot NVMe + memory in RAM) | 0.2 GB delta + 10 GB SBS | NVMe + SBS 5K | 0.001 + 0.99 = **€0.99** |
| Stopped warm (memfile compressed, rootfs delta, persistent vol still SBS) | 0.7 GB memfile + 0.2 GB delta + 10 GB SBS | NVMe + SBS 5K | ~0.005 + 0.99 = **€0.99** |
| Stopped cold (everything in Object Storage, persistent vol detached as snapshot) | 0.7 GB mem + 0.2 GB delta + 10 GB SBS snapshot | Object One-Zone + SBS snap | 0.009 + 0.32 = **€0.33** |
| Archived (Glacier) | 0.7 GB mem + 0.2 GB delta + 10 GB persistent vol snapshot | Glacier | 0.0018 + 0.02 = **€0.022** |

Volume-weighted monthly cost for the 80/50 example:
- 20 % running × €0.99 = €0.198
- 40 % stopped warm × €0.99 = €0.396
- 30 % stopped cold × €0.33 = €0.099
- 10 % archived × €0.022 = €0.0022
- **Total ≈ €0.70 / sandbox / month** in storage alone, dominated by the persistent volume.

If we shrink the persistent volume to 1 GB (or share it across many sandboxes per tenant), storage drops to under €0.10/month per sandbox.

The compute cost dominates this — each Iridium host runs ~50–200 sandboxes and costs ~€500–1500/month. Storage is in the noise unless we let persistent volumes sprawl.

---

## Storage architecture for DaytoNah v1

### Pick one of each

| Layer | v1 pick | Rationale |
|---|---|---|
| **Host filesystem** | XFS with `reflink=1` on each Iridium NVMe | in-tree, instant CoW clone of raw rootfs files, simple |
| **Image format** | Raw `ext4` rootfs + Firecracker kernel + warm `memfile` + `vmstate` bundle | matches Firecracker's "raw block device" expectation; no qcow2 in the data path |
| **Template build** | `mkfs.ext4 -d` from `docker export`, then live boot + warm-up + snapshot | reuses OCI tooling, gets us the 28 ms cold-start trick |
| **CAS** | `desync` chunk format (rolling hash, zstd, S3 backend) | cross-template dedup, restic-style chunking proven on production |
| **Hot tier** | NVMe + `MAP_PRIVATE` on memfile (default Firecracker path), page cache warm | lowest latency, simplest |
| **Warm tier** | NVMe (no eviction during 1 h grace) + per-host SBS snapshot cache | survives host eviction, ~ms attach |
| **Cold tier** | Scaleway Object Storage Standard One-Zone, chunked + zstd | €0.01/GB, free intra-region traffic, lifecycle rules |
| **Archive tier** | Scaleway Glacier, lifecycle-promoted at 30 days | €0.002/GB |
| **Memory restore** | UFFD page server with chunked zstd memfiles | 0.5–2 s warm/cold restore per CodeSandbox numbers |
| **Persistent volumes** | Per-tenant Scaleway SBS 5K with sandbox-id-prefixed paths | survives host loss, intra-AZ detach/reattach |
| **Snapshot path** | Pause → `track_dirty_pages` enabled diff snapshot when applicable, full snapshot otherwise → CAS upload | <300 ms pause budget for diff, ~1 s/GB for full |
| **Migration** | Cold (snapshot+ship+restore) over 25 Gbps private NIC | ~3 s pause for 2 GB, no Cloud Hypervisor pivot needed |
| **Object storage** | Scaleway Object Storage (managed) | zero ops, free intra-region, S3 lifecycle rules |
| **Control-plane DR** | pgBackRest WAL → Scaleway Object Storage, manifests in S3 are authoritative for DR rebuild | RPO 60 s, RTO minutes |
| **GC** | mark-and-sweep CAS GC + per-resource reconciler at 5 m / 1 h / 24 h cadences | handles every leak path |

### Key v1 numbers we should design for

- Cold start of a fresh sandbox from a warm template: **<300 ms** (host has template page-cache hot).
- Resume of a paused sandbox from hot tier: **<200 ms**.
- Resume from warm tier: **<2 s**.
- Resume from cold tier (4 GB sandbox): **<10 s**.
- Snapshot pause for a 2 GB sandbox: **<1 s** full, **<200 ms** diff.
- Cold migration pause for 2 GB sandbox: **~3 s**.
- Storage cost per typical sandbox-month: **~€0.10–0.70**, dominated by the persistent volume.

### v2 deferrals

Deliberately out of scope for v1, planned for revisit:

1. **Diff snapshot lifecycle** in production — the feature is in developer preview; we use full snapshots in v1 and graduate when upstream blesses it.
2. **Memory-balloon-driven sparse memfiles** — large win for memory size but adds an in-guest agent dependency; v1.5.
3. **Page-level CAS for memory** — cross-VM dedup at the storage layer (not KSM); useful at scale but premature now.
4. **Live migration on Cloud Hypervisor** — would require dual-VMM support; revisit when Cloud Hypervisor's live-migration story stabilizes upstream.
5. **P2P image distribution (Dragonfly / Kraken)** — only matters above ~50 hosts.
6. **Self-hosted object storage (SeaweedFS)** — only if Scaleway Object Storage becomes the cost bottleneck.
7. **Custom NBD/iSCSI fabric for persistent volumes** — significant build, only worth it if SBS pricing or latency becomes a problem.
8. **Cross-region snapshot replication** — once we have multi-region, snapshots need to replicate per Scaleway region pair (PAR/AMS/WAW), which costs egress.
9. **Encrypted-at-rest snapshots with per-tenant KMS** — Scaleway SSE-C for now; fancy KMS in v2.
10. **Differential rebase tooling** — `snapshot-editor` workflows, generation chains, etc., to keep diff snapshot chains short.

---

## Sources

All citations are inline above. Key references:

**Firecracker upstream** — [snapshot-support.md](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md), [handling-page-faults-on-snapshot-resume.md](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/handling-page-faults-on-snapshot-resume.md), [DeepWiki snapshot system](https://deepwiki.com/firecracker-microvm/firecracker/5-snapshot-system), [Issue #2142 (diff snapshots)](https://github.com/firecracker-microvm/firecracker/issues/2142).

**Production snapshot architectures** — [CodeSandbox memory decompression](https://codesandbox.io/blog/how-we-scale-our-microvm-infrastructure-using-low-latency-memory-decompression), [CodeSandbox 2 s clone](https://codesandbox.io/blog/how-we-clone-a-running-vm-in-2-seconds), [CodeSandbox UFFD cloning](https://codesandbox.io/blog/cloning-microvms-using-userfaultfd), [E2B breakdown](https://memo.d.foundation/breakdown/e2b), [ForgeVM 28 ms boot](https://dev.to/adwitiya/how-i-built-sandboxes-that-boot-in-28ms-using-firecracker-snapshots-i0k).

**Filesystems and CoW** — [InfluentCoder OverlayFS](https://influentcoder.com/posts/overlayfs/), [Arch OverlayFS](https://wiki.archlinux.org/title/Overlay_filesystem), [BTRFS subvolumes](https://btrfs.readthedocs.io/en/latest/Subvolumes.html), [Red Hat bug 689127](https://bugzilla.redhat.com/show_bug.cgi?id=689127), [lvmthin(7)](https://man7.org/linux/man-pages/man7/lvmthin.7.html), [Klara ZFS replication](https://klarasystems.com/articles/introduction-to-zfs-replication/), [filesystem perf 2026](https://commandlinux.com/statistics/file-system-performance-comparison-statistics-ext4-xfs-btrfs-zfs/), [Kparal raw vs qcow2](https://kparal.wordpress.com/2013/10/01/kvm-disk-performance-raw-vs-qcow2-format/).

**CAS / image distribution** — [systemd/casync](https://github.com/systemd/casync), [folbricht/desync](https://github.com/folbricht/desync), [LWN casync](https://lwn.net/Articles/726005/), [restic CDC](https://restic.net/blog/2015-09-12/restic-foundation1-cdc/), [DupHunter ATC '20](https://www.usenix.org/system/files/atc20-zhao.pdf), [Uber Kraken](https://github.com/uber/kraken), [Dragonfly](https://d7y.io/).

**Memory dedup / KSM** — [kernel KSM docs](https://docs.kernel.org/admin-guide/mm/ksm.html), [Wikipedia KSM](https://en.wikipedia.org/wiki/Kernel_same-page_merging), [LWN process-level KSM](https://lwn.net/Articles/928510/).

**Cloud Hypervisor / migration** — [Northflank Firecracker vs Cloud Hypervisor](https://northflank.com/blog/firecracker-vs-cloud-hypervisor), [Northflank Cloud Hypervisor 2026](https://northflank.com/blog/guide-to-cloud-hypervisor), [State of MicroVM Isolation 2026](https://emirb.github.io/blog/microvm-2026/).

**Scaleway and object storage** — [Scaleway storage pricing](https://www.scaleway.com/en/pricing/storage/), [Object Storage FAQ](https://www.scaleway.com/en/docs/object-storage/faq/), [Glacier Cold Storage](https://www.scaleway.com/en/glacier-cold-storage/), [Block Storage](https://www.scaleway.com/en/block-storage/), [Elastic Metal Iridium](https://www.scaleway.com/en/elastic-metal/iridium/), [Elastic Metal Beryllium](https://www.scaleway.com/en/elastic-metal/beryllium/), [Rilavek self-hosted S3 2026](https://rilavek.com/resources/self-hosted-s3-compatible-object-storage-2026), [OSSAlt 2026 alternatives](https://ossalt.com/guides/aws-s3-minio-garage-seaweedfs-2026).

**Postgres / DR** — [pgBackRest](https://pgbackrest.org/), [PG continuous archiving](https://www.postgresql.org/docs/current/continuous-archiving.html).

**OCI tooling** — [weaveworks/ignite](https://github.com/weaveworks/ignite), [umoci](https://umo.ci/), [codecrafters/oci-image-executor](https://github.com/codecrafters-io/oci-image-executor), [OCI image-spec conversion](https://github.com/opencontainers/image-spec/blob/main/conversion.md).
