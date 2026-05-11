# 06d — CAS, Image Distribution, Memory Snapshots

*Status: synthesized May 2026. Scope: how images get to hosts at scale, and how memfiles get small enough + fast enough to make sub-second resume real. **The differentiator wager** lives in this file.*

## 0. TL;DR

**v1 stack:**
- **Image / template chunks:** content-addressed via **FastCDC + BLAKE3**, target chunk 4 MB (min 1 MB, max 8 MB). Stored in Scaleway Object Storage. Lazy on-demand pull per host with **same-rack peer-cache fallback** before falling back to the bucket. No Dragonfly, no BitTorrent.
- **Memory snapshots:** **fixed 4 KB page CAS** (page size = host page size = OS dedup unit). Page chunks BLAKE3-hashed, zstd-3 compressed, stored on local NVMe with object-storage backing. Per-template **base memfile** shared across sandboxes; per-sandbox **diff memfile** holds only divergent pages.
- **Resume path:** **userfaultfd (UFFD) lazy resume**, served by a custom **Rust UFFD handler** that reads pages from local NVMe CAS first and falls back to object storage. Pre-paging of known-hot regions (kernel text, init data) via REAP-style record-and-replay.
- **Distribution at scale:** primary = object storage GET. Secondary (concurrent-pull dampener) = **gossip-discovered peer cache** within a rack. Multi-cast and Dragonfly explicitly deferred until host-count > 500.

**The wager:** the Rust UFFD handler + memfile page CAS is the single piece of engineering that decides whether DaytoNah's resume time is "competitive with E2B" or "differentiated against E2B." This is where week-1 engineering hours pay the highest return.

---

# Part 1 — Image / template distribution at scale

## 1. The problem

Concrete scenario: a popular template (`dnah-base-ubuntu-26.04-python3.13`, 2 GB rootfs after compression) gets deployed to 200 hosts in 60 seconds because we just shipped a feature that drives a flash demand spike.

Naive answer: each host pulls 2 GB from Scaleway Object Storage independently. Total traffic = 400 GB. At 25 Gbps per host (3 GB/s effective), per-host pull = ~700 ms — *if* the object store can serve 200 concurrent 2 GB streams without throttling.

Actual bottleneck is **object-store egress QPS, not per-host net.** Scaleway Object Storage allows ~3500 GET/s per prefix; 200 hosts pulling 4 MB chunks of a 2 GB image = 200 × 500 = 100,000 GET requests fired in seconds. We will hit per-prefix QPS ceilings and start getting 503s.

This is exactly the problem Dragonfly, Kraken, BitTorrent, and stargz-snapshotter exist to solve.

## 2. CAS fundamentals

Three primitives for our purposes:

- **Chunking:** split a file into deterministic chunks. Two strategies:
  - **Fixed-size:** trivial, but a single inserted byte shifts every following chunk → near-zero dedup.
  - **Content-defined chunking (CDC):** find chunk boundaries based on content (rolling hash). Inserted bytes affect only the local chunks. **Use this.** Modern choice: **FastCDC** (Wen Xia et al., 2016 — well-tuned, ~10× faster than Rabin-style CDC).
- **Hashing:** content-address each chunk by hash. SHA-256 is the safe default; **BLAKE3** is ~5× faster on modern CPUs and cryptographically equivalent in practice. Choose **BLAKE3** — content-addressing is throughput-bound during template builds.
- **Chunk index:** a manifest mapping `(filename, offset) → chunk_hash`. For a 2 GB rootfs at 4 MB target chunks, that's ~500 entries — trivial.

The killer property: **two templates that share a 1.7 GB Ubuntu base** only need to transfer the 300 MB of differences. And on a host, the same chunk store services both templates with no duplication.

## 3. Casync / desync

`casync` is Lennart Poettering's CAS tool, BSD-style license, low-fuss, used by Wireguard's Mullvad, Kinvolk Flatcar, some MicroVM projects. `desync` is the Rust port (zfs.io fork) — actively maintained, faster, drop-in compatible.

**Recommendation: use `desync`.** It gives us:
- FastCDC chunking out of the box.
- BLAKE3 support.
- Pluggable storage backend (local FS, S3, HTTP).
- Manifest format (`.caibx`) is a stable open spec.
- No need to roll our own.

For DaytoNah we wrap `desync` in a Go library that the host agent calls, with our own peer-cache backend plugged in alongside the S3 backend.

## 4. OCI image format + ORAS + Stargz

We could pretend our rootfs is an OCI image and use existing OCI registries (Harbor, Distribution, etc.) as our chunk store via `oras`. Stargz / eStargz extends OCI to allow lazy layer pull, mounting the layer before all chunks have arrived.

**Argument for:** huge tooling ecosystem, registries everywhere, OCI is what containerd already speaks.

**Argument against:** OCI's layered model (tar-of-tars with whiteout files) is overkill for our "one rootfs ext4 + one optional memfile + one manifest" template. We're not composing layers at user request — we have prebuilt template artifacts. The OCI ergonomics tax (registry, manifests-of-manifests, push/pull semantics) doesn't pay off.

**Verdict: skip.** Use `desync` directly with our own bucket layout. We can add OCI compatibility later if a customer wants to push a Dockerfile-built rootfs (probable v2 feature).

## 5. Dragonfly (CNCF)

Dragonfly is the Alibaba P2P image distribution system, CNCF graduated, used at scale (claimed millions of nodes). Architecture: a `dragonfly` daemon on each host, a `scheduler` that decides which peer serves which chunk, a `seed peer` that holds the source of truth. Apache 2.0.

**What it gets us:**
- Eliminates the per-prefix QPS bottleneck on object storage by amortizing pulls across peers.
- Peer-to-peer transfer over the LAN avoids hitting our public/object-storage egress.
- Tunable parallelism, retry, congestion control.

**What it costs us:**
- 3 net-new components per region (scheduler, manager, seed) plus per-host daemon — every host now runs Dragonfly + our host agent + Firecracker + the UFFD handler.
- Tuning Dragonfly is a job (peer selection, piece size, seed promotion).
- Adds another runtime dependency that will fail in interesting ways at 3 AM.

**When it pays off:** ~500+ hosts, where the object-store QPS ceiling becomes a daily problem. Below that, plain object pulls + a peer-cache hack get us most of the benefit at 5% of the ops cost.

**Verdict: defer to v2/v3.** Pencil it in for the 500-host inflection point.

## 6. Kraken (Uber)

Kraken is Uber's BitTorrent-based image distribution system. Apache 2.0. Used at Uber for Docker image distribution. Project status: low recent commit activity (last meaningful release ~2023, sporadic fixes since).

**Verdict: skip.** Lower mindshare than Dragonfly, BitTorrent's NAT/peer-discovery dance is awkward inside a single-region private network where we already control routing. If we ever want P2P, Dragonfly is the better target.

## 7. Plain BitTorrent

Twitter's "Murder" rolled binaries via BitTorrent at scale; Facebook does similar. Could we just use libtorrent + a tracker?

**Argument for:** dead simple. One tracker + many leechers. Battle-tested at scale.

**Argument against:** BitTorrent's piece-selection algorithms optimize for swarm-of-strangers scenarios. We have a known-topology, trusted-peer LAN. We can do better with a much simpler protocol (gossip + HTTP range-GET from peers).

**Verdict: skip.** Build the simpler purpose-fit alternative (next section).

## 8. Pull-from-CDN alternative

Put chunks on Cloudflare R2 or Tigris global edge POPs. Each host's pull terminates at a nearby edge cache (10s of ms away). Skip P2P entirely.

**Argument for:** fully managed, infinite scale, zero ops.
**Argument against:** for our scale (10s–1000s of hosts in 1–3 EU regions), the latency from Scaleway PAR2 metal to nearest CF edge (Paris, ~5 ms) is *not better* than from PAR2 metal to Scaleway PAR2 Object Storage (~1 ms). And R2 zero-egress only matters when our consumers are external; intra-region, the egress is already free on Scaleway.

**Verdict: skip for image distribution.** R2 / Tigris are interesting for serving sandbox-exposed content to *end users* (covered in 06c), not for intra-region image fan-out.

## 9. In-rack push from a seed host

For predictable-demand scenarios — e.g., warm-pool refill of a new template across 50 hosts — push from one seed host via TCP tree (each host that receives the chunk re-serves it to two more, log-base-2 fan-out).

This is the "tree push" pattern from Twitter Murder, simpler than BitTorrent.

**For DaytoNah v1**, fold this into the peer-cache mechanism (next section): when the warm-pool controller decides "spin up 50 instances of template X across 50 hosts," it sends an explicit `prepare_template(X)` RPC to each, with a hint pointing to a chosen seed host. Seed hosts serve via HTTP range-GET.

UDP multicast at the rack level is theoretically a fit for "push the same 2 GB to 40 hosts" but operationally a giant pain (configurable IGMP, rack switch quirks). **Skip until proven necessary.**

## 10. Pre-warming

EWMA on per-template pull frequency, per-region. Top-N templates get pre-materialized on a fraction of hosts during off-peak, even if they're not currently scheduled. The warm-pool controller (covered in 07) extends to "warm chunks" not just "warm VMs."

**Concrete v1 policy:**
- Track template pull events per region with timestamp.
- Compute EWMA(α=0.2) of pulls/hour per template.
- For each region, compute "active-host-coverage" target = max(3, ceil(EWMA × lead_time / per-host-active-capacity)).
- Background coverage controller pulls chunks to hosts that don't have them, throttled to 100 MB/s per host.

## 11. Image distribution v1 spec

```
[ template build ]
       |
       v
+--- desync chunker ---+
| FastCDC, BLAKE3      |
| 4 MB target chunks   |
+----------+-----------+
           |
           v
+ Scaleway Object Storage +
|  bucket: dnah-cas       |
|  /<bb>/<bb>/<rest>      |  (2-level prefix: first 2 bytes / next 2 bytes of hash)
|  GET, idempotent PUT    |
+-------------------------+

[ host requests template materialization ]
       |
       v
+--- host-agent template-materializer ---+
| 1. Read manifest from local cache OR Object Storage
| 2. For each missing chunk:
|    a. Ask gossip peer-discovery: "who has this chunk?"
|    b. If peer found in same rack: HTTP range-GET from peer
|    c. Else: GET from Object Storage (with retry + backoff)
|    d. Verify BLAKE3 hash; write to local CAS
| 3. Reflink (XFS) the rootfs file from chunks into VM workspace
+----------------------------------------+
```

**Concerns + named fixes:**

| Concern | Fix |
|---|---|
| Per-prefix QPS ceiling on object store | 2-level prefix sharding (hash[0:2]/hash[2:4]). Spreads 100k chunks across ~65k prefixes. Effectively kills the per-prefix ceiling. |
| Concurrent-pull thundering herd | Singleflight per chunk hash on the host (only one pull-in-flight per (host, chunk_hash)). Concurrent requests wait on the same fetch. |
| Peer cache poisoning | BLAKE3 hash check after every peer or object pull. Mismatch → discard, retry from Object Storage, log + alert. |
| Cache eviction blowing up the disk | LRU per-host CAS with size cap (e.g., 100 GB / host). Evict cold chunks; refetch on demand. Manifests pinned. |
| Slow first-pull for any new template | Pre-warm via the EWMA controller on top-N templates. |

---

# Part 2 — Memory snapshot dedup & UFFD lazy resume

## 12. The problem

A 2 GB Firecracker memfile per stopped sandbox × 1000 sandboxes per host = 2 TB of memfile data per host, raw. Even with NVMe, that's a meaningful chunk of the 7.68 TB drive on the EM-I620E-NVME, and it only grows. We need:
- Compression to shrink the on-disk footprint.
- Dedup across sandboxes that booted from the same template (to nuke redundancy).
- Cheap shipping to object storage for archive without re-uploading every page.
- A resume path that does not load 2 GB into memory before running the first instruction.

## 13. Chunking the memfile

Two natural chunk sizes:
- **Fixed 4 KB pages** (matches host page size, matches OS-level dedup, matches UFFD's natural unit). Manifest is dense (~500k entries for 2 GB) but indexed in O(1) lookup.
- **Larger blocks** (64 KB – 4 MB): better compression ratio per chunk, but loses page-level dedup and forces UFFD to fetch and partially-discard.

**Pick: fixed 4 KB pages.** Page-level operations are the unit of UFFD. Larger blocks would force us to fetch 4 MB to serve a 4 KB page-fault, which is exactly the cliff we're trying to avoid.

For object-storage shipping (less latency-sensitive), we **batch contiguous page chunks into "page-groups"** of 256 pages (1 MB each) for fewer round trips. The page-group is content-addressed by BLAKE3 over its concatenated pages.

## 14. Cross-VM memfile dedup

Two sandboxes that booted from the same template have **most pages identical**: kernel text, kernel rodata, glibc text, base process memory of the in-VM agent, base shell, etc. BuildBuddy and E2B independently report **60–90% page dedup** rates across same-template sandboxes.

Implementation:
- Per-template **base memfile** = the memfile of a "freshly booted, template-default-config" sandbox. Page-content-addressed, written once when the template is built.
- Per-sandbox **diff memfile** = manifest of `{page_offset → chunk_hash}` containing only pages that differ from the base.
- On snapshot, walk the running memfile, hash each page, compare against the base manifest; if same hash, omit; if different, write the page to CAS and record the hash in the diff manifest.

**Math:**
- 1000 sandboxes × 5 base templates × 2 GB raw = 10 TB raw memfile.
- After page dedup (assume 80%): only ~20% of pages are unique per sandbox. So 1000 × 2 GB × 0.2 = 400 GB unique pages, plus 5 × 2 GB = 10 GB base memfiles. Total = 410 GB.
- After zstd-3 compression on unique pages (~50% on memfile content): ~205 GB unique + 10 GB base ≈ **215 GB on host NVMe** for 1000 stopped sandboxes.

Compare: 2 TB raw → 215 GB. **~10× reduction.** This is the difference between "we can hold 1000 stopped sandboxes per host" and "we can't."

## 15. Compression

zstd is the workhorse. Three operating points:
- **Hot (live snapshots about to be resumed):** zstd level 1–3. Decompress at ~1 GB/s per core. We're CPU-bound on resume — pick the lowest level that still gives meaningful compression. `zstd-3` is the sweet spot.
- **Warm (snapshots on host NVMe but not currently resuming):** zstd level 6–9. Compress once asynchronously after the snapshot is taken; resume cost = decompress.
- **Cold (snapshots in object storage for archive):** zstd level 19 or zstd-with-dictionary. Train a dictionary on the union of representative memfile pages — gets us another 10–20% on top of plain zstd-19.

**Don't use lz4** — its compression ratio on memfile pages is poor (~10% better than nothing). zstd-3 is faster *and* compresses better.

**Don't use xz** — too slow to decompress for our use case (~50 MB/s/core).

## 16. KSM rejected

Linux Kernel Same-page Merging dedupes pages across processes by walking memory, hashing pages, and merging identical pages with COW. In principle, we could enable KSM on the host and let it dedupe pages across Firecracker processes.

**Why we don't:**
- Firecracker's docs explicitly warn against KSM in multi-tenant scenarios. Documented covert channel between co-located VMs via timing of the COW fault on a contended page (publication: ~90 bps cross-VM info leak).
- We get the same dedup benefit with our own page CAS, which is in *our* control plane (we know which VMs share a base, we know who owns what). KSM operates blind across the host and trades isolation for ratio.

**Verdict: KSM off. CAS-on-pages is the safe alternative. Already a settled call across the security and storage research files.**

## 17. UFFD lazy resume — the killer feature

Firecracker supports a snapshot resume mode where the memfile is registered as a `userfaultfd` (UFFD) region rather than `mmap`'d directly. When the guest accesses an unmapped page, the kernel sends a fault notification to a userspace handler (which we own). The handler reads the page's bytes from somewhere and `UFFDIO_COPY`s them into the guest's address space.

The win: **most pages of a 2 GB memfile may NEVER be touched** during the lifetime of a short-lived sandbox. Loading only the touched pages cuts wall-clock resume time by 5–20× depending on access pattern.

Required latency budget per page-fault:
- Hot path (page in local NVMe CAS): need <1 ms p99 to feel "instant."
- Warm path (page in same-rack peer): <10 ms acceptable.
- Cold path (page in object storage): 50–200 ms — only acceptable for first-resume after long archival.

**The Rust UFFD handler design:**

```
+--- UFFD handler (Rust) ---+
| poll(uffd_fd) loop
|   on PAGEFAULT(addr):
|     page_offset = addr - region_base
|     hash = local_index.lookup(page_offset)  // RocksDB / sled
|     if hash == BASE_TEMPLATE_HASH:
|       // page lives in shared base memfile
|       page = base_memfile.read(offset)
|     else:
|       page = local_chunk_store.get(hash)
|       if page is None:
|         page = peer_cache.get(hash)
|       if page is None:
|         page = object_store.get(hash)  // slow path
|     UFFDIO_COPY(addr, page)
+---------------------------+
```

The local index is a **RocksDB or sled** instance per host, keyed by `(snapshot_id, page_offset)` → `chunk_hash`. RocksDB lookups are sub-millisecond; the page itself is a 4 KB read from NVMe (~50 µs).

**Rust because:**
- Need the page-fault loop to be tight; GC pauses or runtime overhead would show up in p99.
- Memory safety matters — we're operating directly on the guest's memory map.
- The Firecracker UFFD reference handler is in Rust; we extend that pattern.

**Concerns + named fixes:**

| Concern | Fix |
|---|---|
| First-fault stalls dominate user-perceived resume | Pre-page known-hot regions before letting the guest run. See §18 below. |
| Index lookup latency >1 ms tanks experience | RocksDB tuned with all-in-memory filter+index, large block cache; warm the index on snapshot load. |
| UFFD handler dies → guest hangs | Supervisor (host agent) monitors handler PID, kill VM + respawn handler on death. Document as a hard failure mode for SREs. |
| Peer-fetch slow path causes huge p99 | Bound any cross-host fetch with a 50 ms timeout, fall back to object storage. Track per-snapshot p99 fault latency. |

## 18. Pre-paging hot regions (REAP pattern)

The REAP paper (Ustiugov et al., 2021) showed that for serverless workloads, **recording the page-access trace on a previous resume and replaying it as a prefetch** on subsequent resumes eliminates >90% of first-fault stalls.

Implementation for DaytoNah:
- On resume, the UFFD handler records `(timestamp, page_offset)` for the first ~500 ms of execution into a per-template "access trace" file in CAS.
- On subsequent resumes from the same template, the handler **pre-paginates** the recorded pages into the guest before letting it run. Cost: a few ms; benefit: eliminates 95% of first-second page-faults.
- Trace file is updated periodically with EWMA-style aging (recent traces weighted more heavily).

This is the second half of the differentiator wager. UFFD lazy resume + REAP-style prefetch is what gets DaytoNah's resume time into the **<200 ms range** — the territory where the user perceives "instant."

## 19. On-disk layout

```
/var/lib/dnah/
├── chunks/                 # CAS chunk store, page-content-addressed
│   ├── ab/cd/abcd...4096   # 4 KB pages, BLAKE3-named
│   └── ...
├── base-memfiles/
│   └── tpl_xyz789.memfile  # immutable, mmap'd shared across sandboxes
├── snapshots/
│   └── snap_abc123/
│       ├── manifest.json   # {page_offset: chunk_hash} diff vs base
│       ├── vmstate         # Firecracker state file (small, ~1 MB)
│       └── disk-overlay    # Per-VM disk diff (raw)
├── access-traces/
│   └── tpl_xyz789.trace    # REAP-style access pattern for prefetch
└── index.rocksdb/          # snapshot_id + page_offset → chunk_hash
```

Snapshot upload to object storage = upload only `chunks/` entries that aren't already there (cheap — content-addressed, dedup'd at upload time) + `manifest.json` + `vmstate` + `disk-overlay`.

## 20. Dedup math worked out

For a host with 1000 stopped sandboxes across 5 templates, each sandbox 2 GB memory:

| Stage | Per sandbox | × 1000 | + base | Total |
|---|---|---|---|---|
| Raw memfile | 2 GB | 2 TB | (0) | 2 TB |
| After dedup (80% same as base) | 0.4 GB | 400 GB | 5 × 2 GB = 10 GB | 410 GB |
| After zstd-3 (50% on diff) | 0.2 GB | 200 GB | (base zstd-9) 5 × 1 GB = 5 GB | **205 GB** |

So **1000 stopped sandboxes per host fit in ~205 GB of NVMe**. On a 7.68 TB NVMe, that's <3% of disk usage. We have room for *many thousands* of stopped sandboxes per host before disk becomes the constraint. **Memory snapshot storage is no longer the bottleneck — Postgres metadata becomes the constraint first.**

## 21. Object storage layout

```
Bucket: dnah-cas-par2 (Scaleway Object Storage One-Zone-IA, region: PAR2)

Layout:
  /chunks/<hash[0:2]>/<hash[2:4]>/<hash>           # 4 KB page chunks (gzipped via Content-Encoding)
  /chunks-images/<hash[0:2]>/<hash[2:4]>/<hash>    # 4 MB FastCDC chunks for rootfs
  /manifests/<snapshot_id>.json
  /traces/<template_id>.trace
  /base-memfiles/<template_id>.memfile.zst

Lifecycle:
  - chunks/* and chunks-images/*: no TTL (content-addressed, reachability-tracked by GC)
  - manifests/*: TTL set per-snapshot (default 30 days from last access)
  - GC: weekly mark-and-sweep over chunks/* with manifests/* as the reachability root
```

Two-level prefix scheme **kills** per-prefix QPS limits. A 100 TB chunk store has chunks spread across 65,536 prefixes, each averaging ~1.5 GB.

## 22. Chunk-store rebuild story

If the local RocksDB index is corrupted or lost (host disk failure, FS corruption), the host agent must rebuild:

```
rebuild_index():
  for snapshot in postgres.list_snapshots(host_id=self):
    manifest = object_store.get(f"manifests/{snapshot.id}.json")
    for (offset, hash) in manifest.entries:
      index.put((snapshot.id, offset), hash)
```

Rebuild time = N snapshots × manifest size / fetch throughput. For 10k snapshots each with a 5 MB manifest, that's 50 GB to pull at ~1 GB/s = 50 seconds. Acceptable.

The chunks themselves are content-addressed in object storage and never need a re-walk — the rebuild only reconstructs the *index*, not the chunk data.

## 23. DaytoNah CAS + UFFD v1 spec (recap)

| Component | Tech | Notes |
|---|---|---|
| Image chunking | FastCDC, BLAKE3, 4 MB target | via `desync` library |
| Memory page chunking | Fixed 4 KB, BLAKE3 | matches OS page; matches UFFD |
| Hot compression | zstd-3 | live snapshots, fast decompress |
| Cold compression | zstd-19 + dictionary | object-storage archive |
| Local chunk store | XFS dir, content-addressed filename | reflink-friendly |
| Local index | RocksDB | sub-ms lookups, easy backup |
| Cross-VM dedup | Per-template base memfile + per-sandbox diff | 80%+ dedup |
| Resume mechanism | UFFD lazy paging + REAP prefetch | the differentiator |
| UFFD handler | Rust binary, supervised by host agent | tight latency budget |
| Image distribution | Object Storage primary, peer-cache fallback | gossip-discovered peers in same rack |
| Object storage | Scaleway Object One-Zone-IA + Glacier @ 30d | per 06c |

## 24. The differentiator wager

Most sandbox cloud builders treat resume as "the user paused; we restore the snapshot; restoration takes some seconds." E2B has put real engineering into this and lands ~150 ms cold restores. CodeSandbox publicly benchmarked moving from 4 s to 400 ms via UFFD. BuildBuddy reports similar.

**DaytoNah's wager is that we can land in the <100 ms band consistently** by combining:
- Per-template base memfile (kills the bulk of pages we'd otherwise have to load)
- Page-content-addressed diff (every snapshot ships only its delta)
- UFFD lazy resume (don't load anything we won't touch)
- REAP-style prefetch (eliminate first-fault stalls for known-hot regions)
- Local NVMe CAS (sub-ms for most fault paths)

If we win the resume-speed battle, every other product decision is downstream. AI agents that can spin up 100 sandboxes in a second feel different than ones that take 2 seconds each. This is the bet.

**Engineering investment:** ~5 days of focused Rust work in week 1 for the UFFD handler + page CAS. This is the single highest-leverage chunk of week-1 effort.

## 25. Concerns log (top 5 risks for v1)

1. **The Rust UFFD handler is a single point of guest hang.** *Fix:* host agent supervises with HARD watchdog (kill + respawn handler within 2 s of unresponsive UFFD; mark VM as `Lost` if recovery fails). Test fault-injection extensively in the verification suite.
2. **REAP trace replay overshoots and pre-pages cold.** *Fix:* cap prefetch budget (e.g., max 64 MB / max 200 ms); always fall through to fault-driven loading.
3. **Object-store cold-fetch on UFFD path stalls guest for hundreds of ms.** *Fix:* aggressive local-NVMe LRU with size cap; pre-warm on snapshot load (if the snapshot is being resumed soon, warm the index + hot pages from object storage *before* `UFFDIO_REGISTER`).
4. **Per-prefix object-storage QPS still dies under flash demand.** *Fix:* 2-level prefix sharding (BLAKE3 first 4 hex chars). Adds capacity by 65,536× over a single prefix.
5. **Compression CPU eats into host capacity.** *Fix:* zstd-3 on the hot path (cheap), dedicated compression-worker pool that processes warm/cold compression with `nice` + `ionice` so it never preempts a running sandbox.

---

## 26. v2 deferrals (with rationale)

- **Dragonfly:** wait until host count exceeds 500. Current scheme handles 100s of hosts.
- **OCI compatibility for user-supplied images:** v2 product feature. v1 only supports our pre-built templates.
- **Multicast / tree-push for warm-pool refill:** wait until we have a documented case where peer-cache + parallel pull is too slow.
- **Cross-region CAS replication:** when we open a second region, copy popular templates lazily; don't replicate the long tail.
- **Sigstore / cosign signing of templates:** v2 security uplift, not week-1 critical (templates only built by our pipeline today).

---

## 27. What this gives us in one sentence

**A sandbox cloud where memory snapshots dedupe by 10×, image distribution doesn't crater under flash demand, and resume time consistently lands under 200 ms — built from `desync`, RocksDB, BLAKE3, zstd, Rust UFFD, and ~5 days of week-1 engineering.**
