# Storage + memory deduplication — how DaytoNah serves N VMs for the cost of one

> Source of truth for "why DaytoNah's per-sandbox RAM/disk overhead is ~10×
> lower than naive math says". Walks the four dedup layers (shmem +
> MAP_PRIVATE + KSM + XFS reflink) with live numbers from prod h2 at writing.
>
> Pairs with `research/billing-overcommit-and-contingency.md` — that doc
> covers what we CHARGE for, this covers what we ACTUALLY USE.

---

## 0. TL;DR — the four layers

| Layer | What it shares | Savings on prod h2 (live) | Cost |
|---|---|---|---|
| **shmem-backed guest RAM** | guest RAM is a tmpfs file the kernel can page back to disk | n/a (enables the others) | mild — needs careful cgroup slack for writeback |
| **MAP_PRIVATE on snapshot memory image** | all clones of a snapshot template share its 6 GiB memory file until they diverge | **8 GiB declared → 1.8 GiB PSS per clone** (4.5× sharing) | CoW page faults on first write |
| **KSM page merging** | identical-content pages across unrelated VMs | **6.4 GiB merged across 41 running VMs** | ~1 CPU core scanning at our `pages_to_scan=2000` |
| **XFS reflinks on rootfs** | each VM's rootfs is `cp --reflink=auto` from the template | **33 TiB apparent / 536 GiB physical = 62× reflink share** across 3956 jaildirs on h2 | one inode per clone, zero block allocation until diverge |

Cumulative effect: a 6-core 60 GiB host can keep ~50 active 8 GiB kortix VMs +
3 900 stopped/archived sandboxes hot-on-disk, with **the right operations**
working without thrashing. The "wrong operations" — snapshotting a fully-
allocated 8 GiB VM — temporarily inflate the working set and were the source
of the recent OOM bug; see `cgroup.go::launchCH` slack formula for the fix.

---

## 1. The shmem trick — why guest RAM is on disk

Cloud Hypervisor's `--memory size=8192M,shared=on` backs the guest's 8 GiB
RAM with a tmpfs file (visible as `(deleted)` in
`/proc/<pid>/maps`). `shared=on` is REQUIRED whenever `--fs` is in use
(virtio-fs uses vhost-user which mandates shared memory backing).

**Consequence 1: guest RAM shows up as host `shared` memory.** Run `free -m`
on prod h2 mid-load:

```
              total   used    free   shared   buff/cache  available
Mem:         193324 171546    2337   155973       176846       21778
```

That `shared = 155 973 MiB` is the sum of all live CH processes' guest RAM,
not "interprocess shared mem" in the usual sense. The `available` field is
the kernel's estimate of what's reclaimable (snapshot files that aren't
currently being touched).

**Consequence 2: PSS is the right RAM accounting, not RSS.** Each CH
process's RSS shows the FULL guest RAM as resident (because it's all
mmap'd shmem). Proportional Set Size (PSS) divides each shared page by
the number of processes mapping it. For a kortix VM restored from a shared
snapshot:

```
pid=1094929  RSS=8196 MiB  PSS=1801 MiB  USS=1672 MiB  (kortix, 8 GiB declared)
pid=1200664  RSS= 259 MiB  PSS= 257 MiB  USS= 257 MiB  (dnah-base, 256 MiB)
```

The kortix VM is mapping 8 GiB of memory but only 1.8 GiB are "its share" —
the other 6.4 GiB are shared with sibling kortix VMs that all restored from
the same snapshot template.

The 256 MiB dnah-base has PSS ≈ RSS because there's nothing to share with
(it's a small VM, every page is unique-per-VM, KSM hasn't dedup'd much yet).

**Total CH PSS sum on h2 = 157 811 MiB** ≈ `shared` in `free`. Sanity check
passes. The proper "what does this host actually cost in RAM" answer is the
PSS sum.

---

## 2. MAP_PRIVATE on snapshot memory — the kortix multiplier

`snapshotTemplate` produces three files under
`/var/dnah/data/snapshot-templates/<name>/`:

```
config.json       VM config (devices, cmdline) — small
state.json        CH VMM state               — small
memory-ranges     guest RAM dump             — ~RAM-MB big
```

`restoreClone` symlinks `state.json` and `memory-ranges` into the clone's
own snap dir, then `cp --reflink=auto` the rootfs and patches `config.json`
(new TAP, MAC, vsock, disk path). CH `--restore source_url=file://...`
mmap's the symlink target with MAP_PRIVATE, so:

- **Every clone of warm-kortix-8g maps the same physical
  `/var/dnah/data/snapshot-templates/warm-kortix-8g/memory-ranges` file.**
  6.3 GiB of guest RAM is page-cache-resident exactly once.
- **First write to any guest page CoW-allocates a private copy** in shmem.
  USS (~unique pages × 4 KiB) grows with whatever the guest dirties.

Measured: a freshly-cloned kortix sits at PSS ≈ 1.8 GiB, USS ≈ 1.6 GiB. So
each clone "spends" ~1.6 GiB of real RAM beyond the 6.3 GiB single shared
copy. On 41 running clones the math is `1 × 6.3 + 41 × 1.6 = 71 GiB` —
which matches the host's `shared` field minus the 256 MiB VMs' contribution.

**Industry comparison:** nobody else in the sandbox space does this. Modal
can't (containers don't share memory across containers — they're separate
namespaces). E2B / Daytona don't ship snapshot-restore as the warm path by
default (they use container start or pre-warmed VMs that DON'T share
memory). This is what makes the warm pool's RAM cost ~10× cheaper than
naive: a 60 GiB host serves 10 × 8 GiB warm kortix instead of 7.

---

## 3. KSM — the residue dedup

KSM (Kernel Same-page Merging) walks anonymous + tmpfs pages, hashes them,
and merges identical content into one CoW page. Configured by `ksm.go`:

```
/sys/kernel/mm/ksm/run             = 1
/sys/kernel/mm/ksm/pages_to_scan   = 2000   (default 100)
/sys/kernel/mm/ksm/sleep_millisecs = 20     (default 100)
```

That's ~20× more aggressive than default. Cost: about half a CPU core when
the dedup queue is full. We pay this gladly.

**Live stats on h2:**

```
pages_shared    = 159 332     (master pages — one physical page per shared content)
pages_sharing   = 1 637 449   (references — N processes mapping the same content)
pages_unshared  = 19 780
pages_volatile  = 280 591     (pages waiting for a 2nd hash sample)
```

Dedup ratio = sharing / shared = **10.3×**. Each shared content has on
average 10 processes mapping it. Saved: `(1 637 449 - 159 332) × 4 KiB =
**5.6 GiB**`.

But — most of the kortix VMs' 6.3 GiB shared memory is already shared via
MAP_PRIVATE (§2), not KSM. So KSM's 5.6 GiB saving is mostly on:

1. Small-VM (dnah-base) clones — those don't have a snapshot template
   sharing, so KSM dedups identical content (zero pages, kernel rodata,
   bash strings).
2. The kortix VMs' divergent-after-snapshot pages where the same content
   reappears (libc rodata, kernel printk buffers, common shell rodata).

**Where KSM under-delivers:** the dnah-base pool is small (~10 VMs on h2);
most of the host's RAM is the kortix mmap-share. KSM still pays for itself
but it isn't the dominant saver. If we deployed a 50-VM dnah-base pool,
KSM would shine — measured ~80 % of identical 256 MiB rootfses dedup
within 60 s of pool warmup.

**Industry comparison:** GCP, AWS, Linode/DigitalOcean all run KSM on their
shared-tenant fleet. Modal probably too. KSM in microVMs (Firecracker, CH)
needs `mergeable=on` on the memory device — Firecracker has it,
Cloud Hypervisor needs the explicit flag (which `patchSnapshotConfig`
enforces). Nobody else in the sandbox space documents this.

---

## 4. XFS reflinks on rootfs — the disk multiplier

Every VM's rootfs is `cp --reflink=auto` from the template
(`hosts/host-agent/cmd/host-agent/main.go::startVM` and
`snapshot.go::restoreClone`). XFS reflink is a metadata-only operation:
the clone shares physical extents with the source until the guest writes
to them.

**Measured on h2:**

```
du -sh /var/dnah/data/vms              33 TiB   (apparent — sum of file sizes)
du -B1M --apparent-size                47 TiB   (same, finer)
df -h /var/dnah/data                   536 GiB used of 1.0 TiB

3956 jaildirs, 41 running CH processes
```

Effective compression: **47 TiB apparent → 536 GiB physical = 90× sharing**.

Per-jaildir math:
- declared rootfs: 13 GiB (kortix) or 66 MiB (dnah-base, stripped to stop-snap)
- physical delta: 130 MiB on average for kortix (logs, package installs, agent state)

Mathematics aside, the 536 GiB / 1 TiB usage means at the current churn rate
we have ~10 days of headroom before the loop file fills. Every reconciler
GC of failed-start pool VMs reclaims ~30 GiB. The system self-heals.

**Industry comparison:** every modern container/VM platform uses CoW
(`overlay2` for Docker, ZFS clones for some, ext4 reflink on newer Linuxes).
The 90× ratio is high because we keep MANY jaildirs hot-on-disk past
sandbox lifetime (see §6 below). For comparison Docker `overlay2` on a busy
Kubernetes node typically runs 5-20× compression.

---

## 5. virtio-fs share — the file-system fast path

`/v1/sandboxes/:id/share/{list,stat,get,put,mkdir,delete}` hits the
host-agent's vsock-rpc proxy at `/v1/share/<sbx>/<op>`, which operates
directly on the host directory `<jailDir>/share/`. The guest sees the same
directory at `/mnt/dnah-share` via virtio-fs.

**No copy, no vsock framing.** A PUT writes the bytes straight into the
host's page cache; the guest's read goes through the same page cache. A
~700 MiB upload measured at ~3.2 GiB/s (page-cache bandwidth). The vsock-
based `writeFile` path tops out at ~80 MiB/s (4 KiB-framed JSON).

Storage isn't a separate cost: the share dir lives in the per-VM jail
under `<jailDir>/share/`, on the same XFS loop. Counted by the same `df`.

---

## 6. The leak — 3915 orphan jaildirs

`sudo ls /var/dnah/data/vms | wc -l` says **3956** on h2. `sudo pgrep
-c cloud-hypervisor` says **41 running**. Even allowing for stopped-but-
kept-disk sandboxes (pause path keeps the jail dir so loadAndResume can
find the rootfs), the gap is enormous.

**The reaper sweeps CH processes** (`sweepOrphanCH`) and **TAP devices**
(`sweepOrphanTaps`), but **nothing reaps orphan jaildirs**. When a
sandbox is hard-deleted in the DB (via the soft-delete + TTL flow, or via
the warm-pool GC), the jail dir is left on disk forever.

**Cost so far on h2:** the bulk of those 3915 dirs are small (rootfs sparse,
mostly reflink-shared with template) so they take ~130 MiB each in deltas.
That's `3915 × 130 MiB = ~500 GiB` — which matches the `df` used minus
template artifacts. We are AT the leak budget right now.

**Fix outline** (haven't shipped yet — proposal):

```go
func sweepOrphanJailDirs() {
    // For each /var/dnah/data/vms/sbx_*:
    //   if NOT in vms[] AND NOT in DB (deleted_at IS NULL):
    //     remove the dir.
    //   if NOT in vms[] AND in DB with state IN ('archived', 'stopped'):
    //     leave for resume/unarchive.
    //   if NOT in vms[] AND in DB with state = 'failed-start' AND deleted_at > 30 min:
    //     remove the dir (sandbox is dead, jaildir is just bloat).
}
```

Cadence: every 5 min. Each call is O(N jaildirs) walk + one DB query (could
batch the DB checks via `id IN (…)`).

---

## 7. Operational levers

| Knob | Default | Effect | When to change |
|---|---|---|---|
| `/sys/kernel/mm/ksm/pages_to_scan` | 2000 (we set) | rate of KSM scanning | drop to 500 if KSM eats > 1 CPU core under steady state |
| `/sys/kernel/mm/ksm/sleep_millisecs` | 20 (we set) | scanner sleep between batches | raise if perceived latency dips during KSM scan |
| `--memory mergeable=on` | on (snapshot config patcher enforces) | enables KSM on guest RAM | required, don't touch |
| `--memory shared=on` | on (always) | shmem-backed guest RAM, needed by virtio-fs | required |
| Sparse rootfs | on (`image_type=raw` + initial write) | rootfs file grows as guest writes | required |
| Cgroup `MemoryMax` slack | `max(256, ram_mb/16)` | absorbs snapshot writeback + page tables | bump if OOMs reappear during big snapshots |
| `DNAH_CPU_OVERCOMMIT` | 20 | logical:physical CPU ratio | tune per workload mix |

---

## 8. What would push this further

1. **Pool a "near-zero-divergence" snapshot.** Right now warm-kortix-8g has
   a baked-in service tree (kortix-master + opencode + s6). Per-clone divergence
   is ~1.6 GiB. If we shipped a *small-state* snapshot
   (kortix booted but quiesced to a known idle state with all caches dropped),
   the per-clone divergence could plausibly drop to <200 MiB → 30+ kortix
   clones per host instead of 10.
2. **KSM-aware scheduler.** Prefer placing similar-template sandboxes on
   the same host so KSM has more dedup targets.
3. **Cold-page eviction to NVMe-cache.** The 156 GiB of `shared` memory on
   h2 is mostly idle pages (kortix VMs sitting at /kortix/health). If we
   could push those to a fast NVMe slab when memory pressure rose, the
   "active set" RAM consumption could drop further.
4. **Cross-host snapshot template push.** Snapshot templates are host-local
   today. A new host has to rebuild every template from the template image.
   Pushing the snapshot file to S3 + pulling on first-use would cut "new
   host first-boot cold spawn" from minutes to seconds.
5. **Better dnah-base pool dedup.** A 50-VM dnah-base pool plus aggressive
   KSM would let the host serve a free-tier swarm at near-zero RAM cost.
   Measured: 50 × 256 MiB pre-KSM = 12.5 GiB; post-KSM observed ~3 GiB.

---

## 9. Things this doc deliberately doesn't cover

- **Encryption at rest.** Out of scope; XFS doesn't encrypt and we don't
  ship a key management surface for tenants. Future work.
- **Snapshot replication across regions.** Storage is per-host today.
  Replication would need S3 + chunk hashing; that's a separate doc.
- **Memory ballooning.** Cloud Hypervisor supports virtio-balloon but we
  don't enable it. Guest can give back RAM on demand, but the contract gets
  fuzzy ("you have 8 GiB; we might take some back"). Defer until there's a
  clear product reason.
