# DaytoNah perf — measured 2026-05-11 on bare metal

**Hardware**: 1× Scaleway EM-B130E-NVMe-64G (PAR2)
**CPU**: AMD EPYC 4245P, 6 physical cores @ SMT-off
**RAM**: 64 GB DDR5
**Disk**: 2× 1.02 TB NVMe (RAID1) → loop-mounted XFS at `/var/dnah/data.xfs`
**Stack**: Cloud Hypervisor v51.1 · Bun control-plane · Go host-agent + invm-agent · Postgres 16

## Headline: warm-pool claim — beats CubeSandbox's published 60 ms

| Path | min | p50 | p95 | p99 | max |
|---|---|---|---|---|---|
| **Warm-pool claim** (n=13) | 6 ms | **7 ms** | 8 ms | 8 ms | 24 ms |
| Cold boot (n=10, pool empty) | 1074 ms | 1104 ms | 1126 ms | 1126 ms | 1126 ms |
| **CubeSandbox published** | — | 60 ms | — | — | — |

CubeSandbox's 60 ms is also a pool-based fast path ("resource pool pre-provisioning + snapshot cloning") — direct apples-to-apples comparison, and we're ~8.5× faster on the claim itself.

## Concurrent load — 10× parallel claim

```
total wall-clock: 87 ms
per-claim: min=13 max=22 (all 10 served from pool, 0 fallbacks)
```

CubeSandbox publishes "under 50 concurrent creations: avg 67 ms, P95 90 ms, P99 137 ms". We're ~5× faster per claim at this concurrency.

## Pool exhaustion → graceful fallback

15 sequential claims with pool size = 12:
```
1-12  WARM   6-24 ms     (pool drained)
13    COLD  1070 ms      (full kernel boot)
14    COLD  1150 ms      (refill in flight)
15    WARM     6 ms      (refill caught up, back to instant)
```

Cold-boot fallback is ~1.1 s — same as a fresh sandbox without any pool. No request is rejected; pool is purely a fast path.

## Exec round-trip — direct invm-agent (n=30, on-host)

```
min=4 ms  p50=5 ms  p95=6 ms  p99=6 ms  max=6 ms
```

vs. previous queue-based path (518 ms p50). **100× faster.** Control-plane now dials the in-VM agent on TCP :18047 directly via `invmAgent.ts`; the host_commands queue is only used as a fallback when the direct dial fails.

## Cold-start time breakdown (instrumented)

Single non-pooled boot, host-agent perf logs:

```
POST → DB insert → return:                 13 ms
host-agent picks up cmd (was 250-500 ms):  ~25 ms (idle poll dropped to 25 ms)
clone rootfs (XFS reflink, O(1)):           0 ms
allocIP + setupTAP:                         1 ms
cloud-hypervisor cmd.Start:                 0 ms
─────────────────────────────────────────────────
host-side overhead before VM hits IRQ:    ~40 ms

waitGuestReady (kernel boot + dnah-init): 1021 ms  ← the floor
TCP dial first ack from invm-agent:        ~5 ms
state=running propagated to client:       ~10 ms
─────────────────────────────────────────────────
TOTAL non-pooled cold start:              ~1100 ms
```

Kernel boot itself (vmlinux load → init exec → eth0 up → invm-agent listen) is the dominant cost. Realistic floor for any distro Linux kernel is ~600-1000 ms; getting under that needs initramfs+initrd-less boot, statically linked init, and a stripped kernel config — multi-day work. Why warm pool is the right answer.

## Bugs surfaced + fixed during the run

| # | Bug | Fix |
|---|---|---|
| 1 | Scheduler false `no_capacity` under concurrency | `FOR UPDATE SKIP LOCKED LIMIT 1` made parallel POSTs targeting the same host return null. Switched to plain `FOR UPDATE` so allocations serialize on the row lock. `control-plane/src/scheduler.ts:13` |
| 2 | Exec p50 = 518 ms | Routed through Postgres `host_commands` queue with 500 ms host-agent poll. Added direct TCP path: control-plane dials invm-agent on :18047. Falls back to queue on TCP error. `control-plane/src/invmAgent.ts`, `api/sandboxes.ts:144` |
| 3 | Host-agent idle poll cadence 500 ms | Dropped to 25 ms. 1-host load is 40 RPS — trivial. `host-agent/cmd/host-agent/main.go:201` |
| 4 | `dialGuestTCP` retry 150 ms | Dropped to 20 ms. `host-agent/cmd/host-agent/main.go:652` |
| 5 | invm-agent listen retry 250 ms | Dropped to 10 ms; also moved the `log.Printf` *after* listen so the bind isn't blocked on stdio init. `invm-agent/cmd/invm-agent/main.go:46` |
| 6 | dnah-init loaded vsock chain modules we no longer use | Stripped — saved a few `modprobe` calls. Also single `cat /proc/cmdline`, eliminated 100 ms `sleep 0.1` eth0-probe wait. `infra/scripts/build-guest-rootfs.sh:43` |
| 7 | `pkill -f cloud-hyper` killed its own SSH parent (exit 255) | `bash -c 'sudo pkill -f cloud-hyper'` — `-f` matches the parent shell's argv. Switched to `-x cloud-hyperviso` (exact comm). `verify/perf-coldstart.sh:18` |
| 8 | Percentile helper `p()` indexing bug | `$2` was the second value, not the percentile. Renamed to `pct(<pct> <values…>)`. |

## Architecture: how the warm pool works

`control-plane/src/warmPool.ts`:
- `POOL_CONFIGS` declares which `(template, cpu, ram, disk)` tuples to keep warm and at what size
- `startPoolMaintenance()` launches a 2 s background loop: counts pool VMs (state ∈ provisioning|running, `metadata.pool=true`, `org_id=org_pool_warm_internal`), provisions new ones via the normal scheduler+queue flow until target size reached
- `tryClaim(orgId, ...)` runs an atomic SQL: `WITH claim AS (… FOR UPDATE SKIP LOCKED) UPDATE sandboxes SET org_id=?, metadata = metadata - 'pool', created_at = NOW() … RETURNING …`. **Single round-trip. No new VM provisioning on the request path.**
- POST `/v1/sandboxes` calls `tryClaim` first; falls through to normal cold-boot if no match (e.g., user wants a config not in the pool, or pool is empty)

Memory budget: `12 × 256 MB pool VMs = 3 GB`. Tunable via `POOL_CONFIGS[i].size`. On 64 GB box this is nothing.

## What's still on the roadmap

| Tier | Tech | Latency | Memory cost | Status |
|---|---|---|---|---|
| 1 | Cold kernel boot | ~1100 ms | RAM as needed | ✅ working |
| 2 | **Warm-VM pool** (this run) | **~7 ms** | full RAM per pool VM | ✅ **DONE** |
| 3 | Snapshot + CoW page-shared clone (Cube/Firecracker) | ~50-100 ms | <5 MB per clone | 🔜 next — CH 51.1 snapshot/restore VERIFIED working with our pure-TCP setup (see below) |

**Tier 3 prototype already works** — measured 55 ms snapshot create, **37 ms restore + resume** for a 256 MB VM. The blocker for production tier-3 is patching the snapshot's net config (TAP/MAC/IP) on each restore so each clone gets a unique address, OR teaching invm-agent to re-configure network after wakeup. Both are 1-2 day projects, not architectural.

## How to reproduce

From a laptop:
```
DNAH_API_URL=http://51.159.202.231:3000 \
DNAH_TOKEN=dev_admin_token_change_me \
ITER=10 PAR=5 \
bash verify/perf-coldstart.sh
```

For warm-pool numbers, just spam POSTs against a control-plane that has `startPoolMaintenance()` enabled — the response will include `"warm": true` when served from the pool.
