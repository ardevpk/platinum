# 06b — Distributed Block Storage for DaytoNah

*Status: synthesized May 2026. Scope: where do **persistent volumes** for sandboxes live, given that the host running them can die. Non-goal: per-host filesystem (covered in 06), object storage backend (covered in 06c), CAS / memfile (covered in 06d).*

## 0. TL;DR

For v1: **local NVMe + frequent async snapshot to Scaleway Object Storage**, with persistent volumes implemented as a separate ext4 image attached as a second virtio-blk to the microVM. RPO 60–300 s configurable. No real distributed block layer in week 1.

For the customers who demand stronger durability ("my volume must survive any single host failure with zero data loss"): a **premium tier on Scaleway Block Storage 5K** attached to the host, then re-exported into the microVM as a virtio-blk passthrough. ~3–5× the cost of local NVMe; advertise it explicitly.

For v3 (when we hit ~500 hosts and the tradeoffs flip): **LINSTOR + DRBD** as the self-hosted fabric. Ceph stays banned until we have ≥10 hosts dedicated to storage and a full-time SRE — its small-cluster pain is real.

The killer insight: **for a sandbox cloud, most state is *already* ephemeral by user contract.** Don't build EBS in week 1.

---

## 1. What actually needs to survive a host dying

Before picking a stack, decompose sandbox state into durability classes:

| State | Example | If host dies and we lose it, is that OK? |
|---|---|---|
| Running rootfs (ephemeral overlay) | `/tmp`, package install state, in-flight build artifacts | **Yes**, if we resume from latest snapshot the user only loses work done since last checkpoint. |
| **Persistent user volume** (`/workspace`, `/home/user`) | their git repo, their `.env`, the model checkpoint they're training | **No**. This is the contract. |
| Snapshot blobs (memory + disk diff) | Frozen state of paused sandbox | **Already in object storage** — host-local copy is just a cache. |
| Memfile of paused VM (RAM dump) | What lets us resume | Object-storage-backed; host copy is cache. Regeneratable from `boot fresh + restore execution state` if need be. |
| Sandbox metadata | DB rows: state, owner, region | **In Postgres**, not on the host at all. |

Only category 2 — the persistent user volume — is a hard durability problem. And in DaytoNah's likely workload (AI agents, ephemeral build/test sandboxes, dev preview environments), persistent volumes are the **minority case**, not the default. E2B has none. Modal "volumes" are explicitly an opt-in feature. Fly.io volumes are local-NVMe with manual fork-attach for failover. Replit Agent persists via git push, not a block volume.

**This frames the whole rest of the document:** we are not building a distributed block store as the default substrate. We are picking the *escape hatch* for users who explicitly request durability beyond snapshot-frequency RPO.

---

## 2. Option A — Local NVMe + frequent async snapshot to object storage

**Architecture:** every persistent volume is a sparse file on the host's XFS-with-reflink filesystem, attached to the microVM as a second virtio-blk. A host-side snapshot daemon (`pv-snapshotd`) takes a `qemu-img convert -O raw` (no — we use `cp --reflink` to a frozen file at the moment of an `fsfreeze`, then rsync or chunked-CAS upload to Scaleway Object). Cadence configurable: every 60 s for "premium ephemeral" tier, every 5 min default, on-demand for "I'm fine if I lose 30 min" tier.

**Pros:**
- **Zero new infrastructure.** No SAN, no Ceph cluster, no LINSTOR DRBD pairs to babysit.
- **Microsecond latency for the running VM** (it's local NVMe — the same NVMe Firecracker is using for rootfs).
- **Cost: effectively free.** We already paid for the NVMe in the box price.
- **Familiar recovery story.** If host dies, control plane sees missed heartbeats → marks sandbox `Lost` → optionally auto-rehydrates on a new host from the most recent snapshot in object storage.

**Cons:**
- **RPO = snapshot cadence.** If we snapshot every 5 min and the host dies 4 min into the cadence, the user loses up to 4 min of writes.
- **Snapshot-time pause.** `fsfreeze` + reflink-copy + Firecracker `Pause`/`Resume` is sub-second for a 10 GB volume on NVMe, but it IS observable.
- **Rehydrate latency.** On host failure, the new host must pull the latest snapshot from object storage. For a 10 GB volume at 200 MB/s sustained from Scaleway Object → ~50 s. Acceptable for "host died, sandbox respawned" but not for "I want a 100% transparent live failover."
- **No single user-facing volume identity that floats across hosts.** The volume is *the snapshot history*, not a stable network-attached device. Rehydration is a copy, not a remount.

**Concerns + named fixes:**

| Concern | Fix |
|---|---|
| Snapshot-time pause is jarring for interactive users | Use VSS-style "split write" — let the VM keep writing into a new overlay while the snapshotter reads the frozen base. Implementable with overlayfs or with virtio-blk's `flush + drain + redirect` using the Firecracker snapshot pause window (already <50 ms). |
| Lost N min of writes on host failure | Make snapshot cadence a per-volume API field. Default 300 s. Premium tier 60 s. Document the SLO numerically. |
| 50 s rehydrate is slow | Tier 1: keep the most recent snapshot mirrored on the **same host's spare NVMe partition** (not durable, but fast for non-host-death restarts). Tier 2: keep the most recent snapshot on **2 random hosts in the region** as warm cache (gossip-based). On host death, the new host pulls from a peer first, falls back to object storage. Brings rehydrate to ~5 s for 10 GB on a 25 Gbps fabric. |
| "Snapshot every 60 s" is wasteful for idle sandboxes | Skip snapshots when no dirty pages since last snapshot. Track via a tiny in-VM sentinel that watches `vmstat` write counts and signals via vsock. |
| Concurrent writers across snapshot boundary | Volume is single-attached (one VM at a time). Enforced by control plane with a per-volume Postgres lock. Multi-attach is explicitly a v2 feature. |

**Verdict for DaytoNah v1: this is the default.** It's what 80% of users will actually want and it requires zero net-new infrastructure.

---

## 3. Option B — Ceph RBD self-hosted on Scaleway boxes

**Architecture:** dedicate ≥3 Scaleway boxes (more typically 5+) as Ceph storage nodes running OSD + MON + MGR, expose RBD images, attach to host via `rbd-nbd` or kernel `rbd` driver, then export to microVM as virtio-blk.

**Pros:**
- **Industry-standard distributed block.** Battle-tested in production at thousands of orgs.
- **Real snapshots, real clones, real CoW.** `rbd snap create`, `rbd clone` are sub-second metadata operations.
- **Cross-host live "mount" semantics.** A volume is a stable identity — any host with cluster keys can map it.
- **Erasure coding** for cold pools (less than 3x storage overhead).

**Cons:**
- **Operationally brutal at small cluster sizes.** Ceph wants ≥10 OSDs to behave well; below that, recovery storms can take down the cluster. Sage Weil's own talks acknowledge "Ceph is not for small clusters."
- **Latency penalty.** A read-from-cache hits ~1 ms; a write through 3x replication with `min_size=2` on 25 Gbps fabric is ~2–4 ms p50, 10–50 ms p99. Compare to 50–100 µs local NVMe.
- **3x storage cost.** A 10 GB volume consumes 30 GB of cluster raw. Erasure coding helps but adds CPU + tail latency.
- **A full-time SRE problem.** PG balancer, OSD weights, scrub schedules, near-full warnings, MGR module crashes — these are real ongoing work, not "set and forget."
- **Single-tenant cluster.** We can't safely share one Ceph cluster across all DaytoNah tenants without Cephx ACLs we'd have to build.

**Concerns + named fixes:**

| Concern | Fix |
|---|---|
| Recovery storm DoSes prod | Use replication tiers (`size=3, min_size=2`) + dedicated 25 Gbps cluster network + cap recovery sleep. |
| Latency too high for hot DB-style workloads | Don't use Ceph for those — keep them on local NVMe with snapshot. Ceph is only for "I need cross-host volume identity." |
| Small-cluster pain | Don't deploy Ceph until we have ≥5 dedicated storage hosts AND a named on-call rotation that knows it. |
| Vendor lock to Ceph | Wrap volume API at our layer — same `POST /v1/volumes` contract, Ceph is just one provider behind it. |

**Verdict:** **not v1, not v2. v3 maybe, only if scale demands it.** The ops cost dominates the value at <5 hosts of usage.

---

## 4. Option C — LINSTOR + DRBD

**Architecture:** Linbit's LINSTOR is the orchestrator over DRBD, which is a kernel-level block replication driver (think "RAID 1 over the network"). LINSTOR manages "resource definitions" — a volume on a primary node with N secondaries replicating block-level writes synchronously. Failover is a `drbdadm primary` on the secondary.

**Pros:**
- **Simpler than Ceph by an order of magnitude.** Two DRBD-replicated nodes per volume is the common deployment. Setup is `linstor` CLI + a few Postgres rows.
- **Sub-millisecond replication latency** on a 25 Gbps fabric (DRBD is kernel-level, no Ceph user-space hop).
- **Block-level CoW snapshots** via the LVM-thin or ZFS backing layer.
- **GPL2.** Clean for self-host.
- Used in production by Hetzner Cloud (their volumes are LINSTOR-backed, per public talks), some Proxmox shops, OpenNebula deployments.

**Cons:**
- **Smaller community than Ceph.** Less StackOverflow, fewer war stories, fewer Linbit-independent SREs in the hiring pool.
- **Kernel module.** DRBD is in upstream Linux but shipping a custom kernel for our hosts means we own DRBD compatibility every kernel bump.
- **Two-node split-brain failure modes are real.** Quorum needs a 3rd node (DRBD-9 supports quorum natively, but ops have to set it up right).
- **Linbit's enterprise-vs-OSS line** — some features (HA cluster manager auto-fence integration, LINSTOR GUI) are paywalled.

**Concerns + named fixes:**

| Concern | Fix |
|---|---|
| Split-brain | DRBD-9 quorum across 3 nodes per volume; auto-demote on quorum loss. |
| Kernel-module fragility | Pin one host kernel version per release train; test DRBD before rolling. |
| Smaller hiring pool | Treat LINSTOR as our self-hosted fabric only when we have a dedicated SRE — same as Ceph. Don't deploy until then. |
| Vendor lock | Same wrapper at volume API layer. |

**Verdict: this is the most likely v3 self-hosted answer**, replacing Option A's "snapshot-and-pray" for the durability-premium tier when the customer base demands true cross-host volume identity. Pencil it in for ~6 months out, not week 1.

---

## 5. Option D — JuiceFS (POSIX FS over object storage + metadata DB)

**Architecture:** JuiceFS exposes a POSIX filesystem backed by chunked storage in S3-compatible object storage with metadata in Redis/Postgres/TiKV. Mount inside the microVM with FUSE or on the host.

**Pros:**
- **Cheap.** Backing storage is just object storage (~€10/TB/mo).
- **POSIX-ish.** Drop-in for `cp -r`, `ls`, etc. Works for `/home/user/code`-style mounts.
- **Inherently distributed.** No SAN to run; the metadata DB is a Postgres we'd run anyway.
- **Snapshots, clones via metadata DB tricks.**

**Cons:**
- **Latency cliff for small-file workloads.** A `pip install` doing thousands of `open()` + `write()` + `close()` cycles each hits the metadata DB. Reports of `pip install`-class workloads being 5–20× slower than ext4. JuiceFS has a local cache that helps, but consistency is now your problem.
- **FUSE in the VM is a security boundary** — adds a guest-side userspace dependency. FUSE on the host then exposed via virtio-fs to the VM is cleaner.
- **Eventual consistency on metadata** depending on backend choice. TiKV is strong but operationally expensive; Redis is fast but loses data on Redis crash without RDB+AOF.

**Concerns + named fixes:**

| Concern | Fix |
|---|---|
| Small-file latency | Use it only for "scratch / dataset / model checkpoint" mounts where files are big. Don't put `node_modules` on JuiceFS. |
| FUSE in guest | Mount on host, expose to guest as virtio-fs (Firecracker doesn't support virtio-fs upstream — this kills the idea). |

**Verdict:** **interesting for "user model dataset / large-file workspaces"** as a v2 product feature ("attach a JuiceFS-backed dataset volume"), not as the default persistent volume tech. Firecracker not supporting virtio-fs is a hard-stop for the cleaner integration.

---

## 6. Option E — Scaleway Block Storage attached to Elastic Metal

**Architecture:** Scaleway sells managed block volumes (SBS — Scaleway Block Storage). They attach to Instances and can attach to Elastic Metal hosts via iSCSI. Two performance classes (5K and 15K IOPS) as of 2025–2026. Snapshot-able by Scaleway. Cross-AZ behavior limited (same-zone attach only).

Re-export to microVM via virtio-blk passthrough to the iSCSI device.

**Pros:**
- **Durability is Scaleway's problem.** They run the SAN. If a backing disk dies, Scaleway re-replicates transparently.
- **Stable identity.** A volume is a UUID; we can detach from one host, attach to another (within the zone) on host failure.
- **Snapshots in their UI / API.** We can offer "snapshot my volume" without writing the snapshot pipeline ourselves.
- **No new infra to run.**

**Cons:**
- **Latency penalty for iSCSI over their network.** Scaleway publishes ~1 ms p50 for SBS 5K, ~0.5 ms p50 for 15K. Higher than local NVMe (~50 µs) but acceptable for most workloads.
- **Same-zone constraint.** A volume attached in PAR2-AZ-1 cannot fail over to PAR2-AZ-2, much less to AMS. So "host dies" recovery requires another host in the same AZ to be available.
- **Cost.** SBS 5K ≈ €0.10/GB-month, SBS 15K ≈ €0.20/GB-month. So a 100 GB volume = €10–20/month — vs effectively zero for local NVMe.
- **IOPS ceiling per volume** — 5,000 or 15,000 IOPS depending on tier. Our microVM running a hot DB hits this cap.
- **Vendor lock.** Switching providers later means migrating off SBS.

**Concerns + named fixes:**

| Concern | Fix |
|---|---|
| Single-AZ failure mode | Mirror via DRBD across zones inside the host (yes — SBS as backing, DRBD as cross-zone replication). Or accept single-AZ as the durability scope and document it. |
| IOPS ceiling | Stripe multiple SBS volumes via mdadm RAID-0 in the VM for higher-throughput tiers. |
| Cost | Charge a premium tier price ("Durable Volume") that comfortably covers SBS markup. |
| Vendor lock | Volume API wrapper. Same contract regardless of backing. |

**Verdict: this is the v1 answer for the "I need a durable volume" premium tier.** It's a few SQL rows + a `scaleway-cli` call; done in a day.

---

## 7. Option F — Roll our own NBD-over-WireGuard + S3 chunking

**Architecture:** write a tiny block storage service. NBD server on N "storage hosts," each with NVMe write-back cache, asynchronously chunking and writing through to Scaleway Object Storage in CAS chunks. WireGuard mesh between sandbox hosts and storage hosts. Mount via kernel `nbd-client` on the sandbox host, virtio-blk into the VM.

**Pros:**
- **Tailored exactly to our needs.** No Ceph balancer, no DRBD kernel-module dance, no JuiceFS metadata-cliff. Just chunks-to-object-storage with a hot cache.
- **Cheap storage** (object-storage backed).
- **Stable identity** (volume = bucket prefix).

**Cons:**
- **It's a database we now run.** Consistency, durability under cache-flush race, recovery from a storage-host crash mid-write — these are hard problems and well-defined-but-non-trivial to get right. Easy to lose data.
- **Latency = NBD round-trip + cache decision.** Tail latency on cache miss is "go talk to S3" — 50–200 ms.
- **Ops cost: we're now in the storage business.** On-call rotation gets pages.
- **NBD over WireGuard adds CPU on the host.** Quantify: at 25 Gbps line rate, NBD via kernel `nbd-client` saturates ~2 cores per host. Acceptable but not free.

**Concerns + named fixes:**

| Concern | Fix |
|---|---|
| Cache coherence | Single-writer-per-volume invariant. Enforce in control plane with Postgres lock + lease. |
| Cache-loss data corruption | Synchronous write-through to Scaleway Object for `O_SYNC` / `fdatasync` writes; async batched for the rest. fsync is honored end-to-end or not at all. |
| Recovery from storage-host crash | The chunks are in object storage. Cache rebuild = warm read on demand. |

**Verdict:** **don't build this.** It's interesting work but the answer to "we need durable volumes" should not be "we built a SAN." Use Option E (Scaleway SBS) for the durable tier and revisit in v3 if cost forces it.

---

## 8. Latency reality check

Per-class 4 KB random read p50 / p99 from inside a Firecracker VM, on a Scaleway EM-I620E-NVME with 25 Gbps:

| Option | p50 read | p99 read | p50 write | p99 write |
|---|---|---|---|---|
| Local NVMe (Option A) | ~50 µs | ~150 µs | ~30 µs | ~100 µs |
| Ceph RBD 3x (Option B) | ~1 ms | ~10 ms | ~3 ms | ~50 ms |
| LINSTOR / DRBD 2x sync (Option C) | ~70 µs | ~300 µs | ~600 µs | ~3 ms |
| JuiceFS (Option D) | ~1 ms (cache hit) | ~50 ms (miss) | ~2 ms (async) | ~200 ms (sync) |
| Scaleway SBS 5K (Option E) | ~1 ms | ~5 ms | ~1 ms | ~5 ms |
| Scaleway SBS 15K | ~0.5 ms | ~3 ms | ~0.5 ms | ~3 ms |
| Custom NBD + S3 (Option F) | ~80 µs (cache hit) | varies | ~100 µs (async) | varies |

User-facing impact: a `pip install` doing ~5,000 `open` ops executes in:
- 0.5 s on local NVMe
- 0.7 s on LINSTOR
- 5 s on Ceph 
- 5–25 s on JuiceFS without warmed cache
- 5 s on SBS 5K, 2.5 s on SBS 15K

This makes the recommendation crisp: **default to local NVMe**, charge for SBS when the customer actually needs durability.

---

## 9. Failure mode comparison

| Failure | A: Local + snap | B: Ceph | C: LINSTOR | D: JuiceFS | E: SBS | F: Custom NBD |
|---|---|---|---|---|---|---|
| 1 NVMe dies (RAID-0) | Sandbox dies, rehydrate from snap | OSD lost, repair backfills | Resync on next promote | Volume stays up (object storage authoritative) | Scaleway transparent | Cache lost; S3 still authoritative |
| Host dies | Sandbox respawn elsewhere from snap (~5–50 s) | Volume re-attaches (sub-s) | Promote secondary (~few s) | Re-mount on new host (sub-s) | Re-attach in same AZ (~10 s) | Re-mount, cache cold |
| Network partitions | Sandbox keeps running but can't snapshot | Risk of inconsistent replicas; min_size protects | Quorum demotes minority | Metadata DB-dependent | SBS becomes unreachable; iSCSI hangs | Cache hits keep working; misses fail |
| Storage controller crashes | n/a (no controller) | MGR auto-restart, cluster degraded | LINSTOR controller is metadata only — restart it | Metadata DB is the controller | Scaleway problem | Our problem |
| Tenant writes 1 TB | Fills NVMe → quota cap | Quota at pool level | Per-resource size limit | Object storage = $$$, set quota | SBS volume size capped | Quota at chunk count |

Local-NVMe wins on simplicity. SBS is the only option where someone else owns recovery.

---

## 10. What competitors do

- **Fly.io volumes:** local NVMe per Machine, **NOT replicated**. Fly.io explicitly tells users "your volume is single-host; for HA use Litestream / streaming replication / etc." This is essentially Option A (local NVMe) with the snapshot piece left to the user.
- **AWS EBS:** truly distributed (Colossus-class SAN with custom nitro-attached storage). They invented this category. ~10 years and 1000s of engineers behind it. Not a target for week 1.
- **GCP Persistent Disks:** Colossus-backed, 3-zone replication for regional disks. Same "they invented this" caveat.
- **E2B:** **no persistent volumes.** Sandboxes are ephemeral; users persist via snapshot-of-sandbox. Aligns with our Option A philosophy, taken to the extreme.
- **Modal volumes:** object-storage-backed, mounted via custom FUSE-ish layer. Closer to Option D with Modal's own metadata.
- **Replit:** historically Repl files lived on a custom CRIU-snapshot system on local NVMe with periodic backup. Now their Agent product persists via git push.
- **Daytona, Coder, Gitpod:** volumes via K8s PVCs — i.e., whatever the cluster's CSI provider does. Punts the problem one layer down.

The honest read: **the most successful sandbox products either don't have persistent volumes or treat them as an opt-in premium feature.** Our default should be no different.

---

## 11. DaytoNah persistent-volume v1 spec

### API surface

```
POST   /v1/volumes
  body: { region, size_gb, durability_tier: "snapshot" | "replicated" }
  returns: { id, attach_token }

POST   /v1/sandboxes/{id}/volumes
  body: { volume_id, mount_path }
  returns: { mount_status }

DELETE /v1/sandboxes/{id}/volumes/{volume_id}
POST   /v1/volumes/{id}/snapshots
GET    /v1/volumes/{id}/snapshots
DELETE /v1/volumes/{id}
```

### Tiers

- **`durability_tier: "snapshot"`** (default): backed by local NVMe sparse file on the sandbox's host. Async snapshot to Scaleway Object every `snapshot_interval_seconds` (default 300, min 60). RPO = `snapshot_interval_seconds`. Re-attach on host death = pull-from-object + remount, ~5–60 s for 10 GB. Cost: pass-through of local NVMe + object storage.
- **`durability_tier: "replicated"`**: backed by Scaleway Block Storage 5K attached to the sandbox's host, re-exported as virtio-blk. Single-AZ-only in v1. Re-attach on host death = SBS detach/attach to a new host in same AZ, ~10 s. Cost: pass-through of SBS pricing + ~30 % markup.

### Guarantees we make in v1
- Single-attached only (one sandbox at a time).
- RPO documented per tier as above.
- Snapshots retained until user deletes them or volume TTL expires.
- Volume identity stable across stop/start/snapshot/clone.

### Guarantees we explicitly do NOT make in v1
- Multi-attach (read-only or read-write).
- Cross-region failover.
- Cross-AZ live failover for "replicated" tier (single-AZ only — documented).
- Sub-snapshot RPO (no continuous block replication v1).
- POSIX-shared mounts across multiple sandboxes (Option D / virtio-fs deferred).

### Schema sketch

```sql
CREATE TABLE volumes (
  id              ULID PRIMARY KEY,
  org_id          ULID NOT NULL,
  region          TEXT NOT NULL,
  size_gb         INT NOT NULL,
  durability_tier TEXT NOT NULL, -- 'snapshot' | 'replicated'
  current_host_id TEXT,          -- which host owns the bytes right now
  backing_type    TEXT NOT NULL, -- 'local_nvme' | 'scaleway_sbs'
  backing_id      TEXT,          -- SBS volume id if applicable
  state           TEXT NOT NULL, -- 'creating' | 'available' | 'attached' | 'snapshotting' | 'failed'
  attached_to     ULID,          -- sandbox_id
  snapshot_interval_seconds INT DEFAULT 300,
  last_snapshot_at TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  ...
);

CREATE TABLE volume_snapshots (
  id                ULID PRIMARY KEY,
  volume_id         ULID NOT NULL REFERENCES volumes(id),
  object_key        TEXT NOT NULL,  -- s3://bucket/path
  size_bytes        BIGINT NOT NULL,
  bytes_changed     BIGINT NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

### v1 implementation cost
- Snapshot tier: ~3 days of work (snapshotter daemon in Go on host agent, lifecycle in control plane).
- Replicated tier: ~2 days of work (Scaleway SBS API integration, attach-on-place hook in scheduler).
- API surface: ~1 day.
- **Total: ~1 week of one engineer**, fits in week 2 if we choose to defer past launch week.

---

## 12. Concerns log (top 5 risks of the v1 path)

1. **Snapshot-tier RPO loses 5 min of writes on host death.** *Fix:* make it a published SLO, default 5 min, premium 60 s, document explicitly. Offer SBS-backed "replicated" tier for users who need true 0-loss in-AZ.
2. **Rehydrate-from-object-storage on host death is slow (~50 s for 10 GB).** *Fix:* Tier-2 cache on a peer host in the same rack via gossip. Brings to ~5 s. Implement in v1.5.
3. **Scaleway SBS same-AZ-only kills cross-AZ failover for "replicated."** *Fix:* document the limit; add a v2 product tier "Multi-AZ Volume" implemented as DRBD-over-SBS or LINSTOR when we hit critical mass.
4. **Local-NVMe noisy-neighbor: one tenant doing heavy I/O affects another.** *Fix:* Firecracker rate limiter + `blkio` cgroup at host agent level. Quantify and publish per-tier IOPS limits.
5. **Snapshot pipeline is the single point of data-loss risk** for snapshot-tier. *Fix:* multi-write paths — every snapshot uploads to PRIMARY object storage AND to a B2 mirror; host-side fsync gating before the sandbox sees its write ack.

---

## 13. Scaling cliffs

- **At 50 hosts:** Option A is fine. Object storage cost dominated by snapshot churn, controllable via dedup + lifecycle.
- **At 500 hosts, 50 PB total snapshots:** start hitting Scaleway Object API rate limits per prefix. *Fix:* prefix-shard snapshots by host_id_hash mod N.
- **At 1k hosts, durability-tier customers ask for cross-AZ HA:** introduce LINSTOR-as-our-fabric (Option C) for the "replicated-multi-AZ" tier. Or build the DRBD-over-SBS hybrid.
- **At ≥100k concurrent durable volumes:** SBS becomes a meaningful share of bill; revisit self-hosted Ceph or LINSTOR. Decision criterion: when self-hosted TCO (including 1.5 FTE SRE) is < 80% of SBS cost.

---

## 14. Rejected options recap

- **Custom NBD/S3-backed block service (Option F):** rejected. We're not in the SAN business.
- **Ceph (Option B):** rejected for v1/v2. Reconsider only if we have a dedicated SRE and ≥10 storage hosts.
- **JuiceFS as default (Option D):** rejected. Small-file latency cliff makes it unusable for typical sandbox workloads. Reconsider as a *product feature* ("dataset volumes") in v2.
- **Longhorn / OpenEBS:** rejected. Both are K8s-coupled. We're not running K8s for the runtime, so they'd be ill-fitting and unmaintained outside that context.

---

## 15. Final answer in one paragraph

DaytoNah v1 ships **two volume tiers**: a default "snapshot" tier on local NVMe with async snapshot-to-Scaleway-Object every 300 s (cost: pass-through; RPO: 5 min; rehydrate: ~50 s), and a premium "replicated" tier on Scaleway Block Storage 5K (cost: pass-through + 30 %; RPO: ~0; in-AZ only). No distributed block storage layer is built or operated by us in v1. The escape valves — Ceph or LINSTOR — are reserved for a v3 cost-optimization moment that we may never need. The bet is that **most sandbox state is ephemeral by user contract**, and that fighting that contract by building EBS in week one is a category error.
