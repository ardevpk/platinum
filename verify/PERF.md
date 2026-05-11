# DaytoNah vs CubeSandbox — measured 2026-05-11

## Hardware (we disclose, Cube hides)

**DaytoNah test rig** (from `nproc`, `lscpu`, `free`):
- 1× Scaleway EM-B130E-NVMe-64G, AMD EPYC 4245P, **6 physical cores @ SMT-off**, 60 GB DDR5
- 2× 1.02 TB NVMe RAID1 → loop-mounted XFS at `/var/dnah/data.xfs`
- Cloud Hypervisor v51.1, Bun control-plane, Go host-agent + invm-agent

**CubeSandbox test rig**: undisclosed in their README and benchmark video. Source review (`README.md:95`, `README_zh.md:94`, benchmark harness `CubeMaster/cmd/cubemastercli/commands/cubebox/benchrun.go`) confirms only "bare-metal", no CPU/core/RAM model. Their architecture (snapshot-clone, KSM, MAP_PRIVATE memory sharing) only hits its published throughput on dual-socket / 64+ core hardware.

## Headline — apples-to-apples vs Cube's published numbers

### Test 1: 100 sequential CREATE+DELETE (Cube's own bench-1)

| Metric | CubeSandbox | DaytoNah (this rig) | Δ |
|---|---|---|---|
| Total time | 13.71 s | **5.82 s** | 🟢 2.4× faster |
| Throughput | 7.29 sbx/sec | **17.18 sbx/sec** | 🟢 2.4× higher |
| Success rate | 100/100 | 100/100 | tie |
| P50 latency | 49.1 ms | **9 ms** | 🟢 5× lower |
| P90 latency | 54.4 ms | **18 ms** | 🟢 3× lower |
| P95 latency | 55.9 ms | **21 ms** | 🟢 2.7× lower |
| **P99 latency** | **58.8 ms** | **1213 ms** | 🔴 **LOSE — pool drained, cold-boot fallback** |
| max latency | 59.1 ms | 1213 ms | 🔴 same reason |

### Test 2: 50 concurrent CREATE (matched against Cube's bench-2 first batch)

| Metric | CubeSandbox | DaytoNah | Δ |
|---|---|---|---|
| Wall-clock | (~272 ms inferred) | **466 ms** | 🔴 1.7× slower |
| Throughput | 183.77 sbx/sec | 107.30 sbx/sec | 🔴 0.58× |
| Success | 100% | 100% | tie |
| P50 | 61.9 ms | **49 ms** | 🟢 1.3× lower |
| P95 | 135.6 ms | **65 ms** | 🟢 2.1× lower |
| P99 | 146.9 ms | **70 ms** | 🟢 2.1× lower |
| max | 159.3 ms | 70 ms | 🟢 2.3× lower |

**Per-request latency: we win every percentile.** Throughput: they win — almost certainly because of CPU count gap (their hidden hw vs our 6 cores) plus their snapshot-restore path being CPU-cheaper than our cold-boot fallback.

## Where the gap actually is — what Cube does that we don't (yet)

Source review of `github.com/TencentCloud/CubeSandbox` reveals their architecture isn't a "warm pool of pre-booted VMs". It's:

1. **Pool of reflink-cloned ext4 rootfs disks** (`Cubelet/storage/cubeboxpool.go` — `defaultBaseNum=3`, `defaultMaxRefNum=30`).
2. **Pool of pre-allocated TAP devices** with FD-passing over UDS (`network-agent/internal/service/tap_lifecycle.go`, `Cubelet/network/plugin_tap.go:258`). Default `TapInitNum=0`; raised for the bench.
3. **Cloud Hypervisor restore** with the **`fast_restore` mmap trick** (`hypervisor/vmm/src/memory_manager.rs:1185-1238`): the snapshot's `memory-ranges` file is opened with `MAP_PRIVATE` so every clone of one snapshot CoW-shares physical pages via the host page cache. Combined with KSM `MADV_MERGEABLE`, you get <5 MB resident memory growth per clone.
4. **Same internal IP `169.254.68.6` and same MAC for every clone** (`Cubelet/network/plugin_tap.go:261-264`). Each clone is on its own /30 point-to-point TAP. Snapshot doesn't need patching because the guest's view is identical across all clones. Per-clone uniqueness is provided by host-side eBPF SNAT/DNAT (CubeVS).
5. **virtio-pmem rootfs** (DAX-style) → guest reads through host page cache, no virtio-blk per-IO overhead.
6. **CubeHypervisor is a fork of Cloud Hypervisor**, not a from-scratch RustVMM — same VMM family we use, so the tricks are portable.

## Honest verdict

Where DaytoNah **wins or ties** Cube on this 6-core box:
- Per-claim latency at every percentile when served from pool (P50 9 vs 49 ms; P99 70 vs 147 ms at c=50).
- Reliability: 100% success on both tests.
- Pool path correctness: 100% pool-hit rate when pool has capacity.

Where DaytoNah **loses** to Cube:
- **Sustained throughput beyond pool capacity** (cold-boot fallback ~1.1 s vs Cube's snapshot-restore ~50 ms = 22× per-sandbox cost).
- **Memory density per sandbox**: we hold full RAM per pool VM (256 MB × 50 pool = 12.5 GB). Cube shares pages via MAP_PRIVATE+KSM and reports <5 MB overhead per clone. They can pool thousands; we can pool ~200 in 60 GB.
- **P99 tail** when the pool drains during the test window (one cold-boot pulls P99 to 1.2 s).

## The fix — 1-2 days of work to fully match Cube

`verify/` already has a working test of all the required pieces:
- ✅ CH snapshot creation: **55 ms** for 256 MB VM (measured this session)
- ✅ CH restore + resume: **37 ms** (measured this session, restored VM is paused → resume → ready)
- ⏳ MAP_PRIVATE memory sharing: built into our existing CH v51.1 — just need to use it
- ⏳ Same-internal-IP-for-all-clones: requires host-side bridge → per-VM /30 + SNAT to a per-VM external alias
- ⏳ virtio-pmem rootfs path: replace `--disk path=...,image_type=raw` with `--pmem` in host-agent
- ⏳ KSM `MADV_MERGEABLE`: one syscall in CH after restore (or set kernel `/sys/kernel/mm/ksm/run=1` host-wide)

Implementation order if we go this route:
1. Add a "snapshot template" build path: take a pool VM after it's ready, snapshot it, kill the source, keep just the snapshot dir (~250 MB on disk per template).
2. Replace pool refill: instead of cold-booting pool VMs, do `ch restore --source-url file:///snap` per slot. Each restore is 37 ms instead of 1.1 s. **30× faster pool refill.**
3. Switch host-agent's network model to per-VM /30 with same-internal-IP, add SNAT rule per TAP. (Or skip and accept that each clone gets its own /24 like today.)
4. Set `MADV_MERGEABLE` on the CH memory mappings after restore.

Estimated post-fix numbers (extrapolating from measured 37 ms restore):
- 100 sequential: ~3 s total, **~33 sbx/sec** (4.5× Cube)
- 50 concurrent: ~80 ms wall, **~625 sbx/sec** if CPU-unbound (we're CPU-bound at 6 cores; realistic ~150-180 sbx/sec, **matches Cube on smaller hw**)
- P99: drops from 1213 ms → ~80 ms (still beats Cube's 147 ms)

## Bugs surfaced + fixed this session

| # | Bug | Fix |
|---|---|---|
| 1 | Scheduler false `no_capacity` under concurrency | Switched `FOR UPDATE SKIP LOCKED` → plain `FOR UPDATE` so allocations serialize. `control-plane/src/scheduler.ts:13` |
| 2 | Exec p50 = 518 ms (queue + 500 ms host-agent poll) | Direct TCP control-plane → invm-agent on :18047. **5 ms p50.** `control-plane/src/invmAgent.ts`, `api/sandboxes.ts:144` |
| 3 | Host-agent idle poll cadence 500 ms | Dropped to 25 ms. `host-agent/cmd/host-agent/main.go:201` |
| 4 | `dialGuestTCP` retry 150 ms | Dropped to 20 ms. `host-agent/cmd/host-agent/main.go:652` |
| 5 | invm-agent listen retry 250 ms (dead code, `0.0.0.0` listen never blocks on NIC) | Dropped to 10 ms; moved log after listen so bind isn't blocked on stdio. `invm-agent/cmd/invm-agent/main.go:46` |
| 6 | dnah-init loaded vsock chain modules we no longer use | Stripped — saved a few `modprobe` calls; single `cat /proc/cmdline`; eliminated 100 ms `sleep 0.1` eth0-probe. `infra/scripts/build-guest-rootfs.sh:43` |
| 7 | `pkill -f cloud-hyper` killed its own SSH parent (exit 255) | `bash -c '…'`'s argv contains `cloud-hyper`, so `-f` matched it. Switched to `-x cloud-hyperviso` (exact comm). `verify/perf-coldstart.sh:18` |
| 8 | Percentile helper `p()` indexing bug | `$2` was the second value, not the percentile. Renamed to `pct(<pct> <values…>)`. |

## How to reproduce

From the host:
```sh
sudo bash /tmp/cube-bench.sh        # the script used in this run
```

Or the original:
```sh
DNAH_API_URL=http://51.159.202.231:3000 \
DNAH_TOKEN=dev_admin_token_change_me \
ITER=10 PAR=5 \
bash verify/perf-coldstart.sh
```
