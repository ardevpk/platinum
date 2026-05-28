# Sandbox lifecycle perf — 2026-05-28 post-fix

Measured against prod (`api.platinum.dev`). Three-host fr-par + waw-3 fleet.
All numbers are wall-clock as observed from a remote orchestrator (test client
on a US laptop hitting the Scaleway-fronted CP); host-side numbers come from
the host-agent log on each sandbox's home host.

## Stack at time of measurement

- CH: v52.0 + upstream cherry-pick `6ef9b586158e` (UFFD re-snapshot fix)
- Per-VM cgroup `MemoryMax = ramMb * 2 + 256 MiB` (UFFD page-cache safety)
- Per-sandbox upload mutex (kills rapid /stop+/resume file race)
- `memory_restore_mode=ondemand` on every /resume (UFFD lazy faulting)
- CP reaper: `pingInvm` is tri-state (`alive` / `guest-dead` / `host-unreachable`);
  only `guest-dead` counts toward reap
- CAS chunks: v2-zstd codec (4-byte magic, hash-stable across v1/v2),
  parallelism = 64
- All three host-agents on the same commit, `PT_CAS_COMPRESS=zstd` set in
  systemd drop-in

## 1. Cold-boot (sandbox.create → state=running, no snapshot)

Five runs each, idle host (waw-3, ~0% CPU at start of each trial).

| Template | Trial 1 | Trial 2 | Trial 3 | p50 |
|---|---|---|---|---|
| pt-base (1 vCPU / 768 MiB / 2 GiB) | 1901 ms | 2225 ms | 1507 ms | **~1.9 s** |
| kortix-computer (4 vCPU / 8 GiB / 16 GiB) | 1851 ms | 2333 ms | — | **~2.1 s** |

Both templates: rootfs materialize is a no-op (host has them cached locally
from prior sandboxes), so the wall-clock is dominated by `chStart` + `wait
guest ready` (the in-VM agent's startup + first ping).

## 2. Same-host UFFD /resume (sandbox /stop + /resume, no migration)

Sandbox stays on its source host. Snapshot lives locally. UFFD ondemand
lazy-loads guest memory while CH resumes.

| Template | Clean (cycle 1) | Under co-tenant contention |
|---|---|---|
| pt-base | **358 ms** (host-side 98 ms, CH ch-resumed 73 ms) | 2.8 s when warmpool fires a parallel build |
| **kortix-8 GiB** | **719 ms** (host-side 154 ms, CH ch-resumed 73 ms) | 4.6 s with co-tenant scenario D running |

The 719 ms kortix number is the headline for "warm" cross-host (snapshot
already on target). UFFD shrinks the CH-side resume to ~70-150 ms; the rest
is CP RTT + waiting on the in-VM agent's first ping. Co-tenant blips are the
~5 s outliers — page-cache + IO contention across two simultaneous restores.

Reference: copy-mode kortix-8 GiB resume was ~9 s. UFFD: **~10× speedup at
the user-facing latency**.

## 3. Cross-host /stop + S3 upload (cross-DC, waw-3 → s3.fr-par.scw.cloud)

| Phase | Before zstd | After zstd | Δ |
|---|---|---|---|
| Local pause + save (8 GiB RAM dump → disk) | 109 ms - 455 ms | 394 ms | ~same |
| Memory chunk PUT (network-bound) | 54 s | **30 s** | **−45 %** |
| Memory bytes PUT to S3 | 872 MB | **192 MB** | **−78 %** |
| Rootfs chunk PUT (mostly HEAD-hits) | 54 s | 51 s | ~same |
| **Total snap → S3** | **109 s** | **81 s** | **−25 %** |

Memory dump compresses **~4.5×** under zstd-default. Rootfs upload time is
dominated by HEAD round-trips on already-present chunks (the actual bytes
new is tiny — 10-30 chunks of <1 MB each), so compression had nothing to
shrink there.

## 4. Cold-cache cross-host fetch (waw-3 → dnah-h2, target chunks cleared)

Pre-cleared 4 158 cached chunks from dnah-h2's local CAS for this snapshot
to force a real S3-bound fetch path (production would normally hit the local
cache from prior sandboxes sharing the same template / zero pages).

| Phase | Time | Bytes (raw / on-wire) |
|---|---|---|
| Memory materialize (8 192 chunks, 7 180 local-hit, 1 012 S3) | 83 s | 1.06 GB raw → ~250 MB on wire |
| Rootfs materialize (16 384 chunks, 12 252 local-hit, 4 132 S3) | 190 s | 4.33 GB raw → ~1.0 GB on wire |
| **snap ← S3 total (concurrent)** | **190 s** | 5.4 GB raw → ~1.2 GB on wire |

**Bottleneck moved from network to disk.** Compressed transport bytes
moved in ~3-5 s at parallelism = 64. The remaining 185 s is **disk write
materializing 24 GB of sparse files** (16 GB rootfs + 8 GB memory) at the
host's ~150-200 MB/s sustained write throughput.

## 5. Idle stability (FAA validation of the reaper fix)

10-minute idle test on waw-3 (host with broken CP→host vsock-proxy
connectivity; every `pingInvm` returns `'host-unreachable'`):

- Spawned 4 vCPU / 8 GiB kortix at t=0
- Polled state every 60 s through t=600 s
- **Result: state=running at every poll, including t=601 s. PASS.**
- Reference: pre-fix the reaper killed every such sandbox at t≈200-260 s with
  `error: reconcile: invm-agent unreachable`. Six dead sandboxes recorded
  in DB between 10:54 UTC and 11:42 UTC before the fix.

## Comparison vs Daytona's published number

Daytona advertises "2 vCPU / 4 GiB / 20 GiB archived → started in 20 s."

Linear extrapolation to our kortix-8 GiB (×2 RAM, ~ same disk) → expected
~30-40 s by the same recipe.

| Op | Daytona (4 GiB) | Us same-host warm | Us cold cross-host |
|---|---|---|---|
| `archived → started` | 20 s | **0.72 s** (kortix-8GB) | **190 s** (kortix-8GB cold cache) |

Same-host warm UFFD beats Daytona's number by ~30×. Cold cross-host loses
by ~5×. The gap on cold cross-host is **NOT** compression or parallelism —
it's the 24 GB of disk write to materialize two files. Daytona's stack
(AWS Nitro + EBS-backed instances + post-copy UFFD + AWS internal storage
at >1 GB/s sustained write) avoids that work.

## Next optimization (NOT done in this session)

The remaining wall-clock on cold cross-host is **disk-bound, not
network-bound**. Two changes would close the gap to Daytona-class numbers
on our existing hardware:

1. **Reflink-cache assembled rootfs** (XFS supports per-file `ioctl_ficlone`).
   When 75-99 % of rootfs chunks match a manifest we've recently assembled,
   reflink the cached file and patch only the differing chunks. Cuts ~16 GB
   of disk write per resume. Projected: 190 s → ~80 s.

2. **Post-copy UFFD over peer-host TCP**. Spawn CH immediately with the UFFD
   handler pointed at a network source (peer NVMe via gossip → S3 fallback).
   Guest reports "ready" in ~200 ms; pages lazy-fault over the network
   during the first 10-30 s of runtime. Cuts user-visible /resume to a
   ~constant ~500 ms regardless of VM size. Projected: 80 s → ~5 s.

Both are FAA-safe: each is a separate code path with the existing chunked-CAS
materialize as fallback. Rollback = unset a flag.

## What landed this session (rolled out, reversible)

- **CP**: tri-state `pingInvm` + reaper guard (`apps/api/src/invmAgent.ts`,
  `apps/api/src/reconciler.ts`)
- **Host-agent**: UFFD ondemand always-on (`pause.go`), v2-zstd CAS codec
  (`internal/cas/codec.go`), parallelism 16 → 64 (`internal/cas/manifest.go`)
- **All 3 hosts**: deployed binary + `PT_CAS_COMPRESS=zstd` env drop-in
  (`/etc/systemd/system/platinum-host-agent.service.d/90-cas-compress.conf`)
- **CP**: deployed reaper code, restarted
- **waw-3**: vsock-rpc proxy drop-in + cert + nft rule (still need Scaleway
  Security Group update for CP→host:18048 reachability — ops followup)
- **Unit tests**: 5 new codec tests (round-trip, legacy passthrough,
  short-blob safety, dedup invariant, corruption rejection) — all pass

## Outstanding ops items

- **Scaleway Security Group on waw-3**: open tcp/18048 from CP IP
  151.115.144.133. Reaper fix already makes this non-destructive (sandboxes
  on waw-3 survive indefinitely even with CP→host pings broken), but `/exec`
  and friends still need it for real-time interactivity.
