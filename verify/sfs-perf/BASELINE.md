# Baseline: main @ de7a4fd7e307 (2026-12-06)

Rig and method: RIG.md. Profiles and `/stats` deltas: `results/profile-*`. Every number below
comes from a run on this rig (paths given); a figure from elsewhere is marked as such.

Main table: `results/baseline-main-de7a4fd7e-plp-20261205T221939Z/` (3 reps, `plp` profile = prod-like
disks, `-durability s3` to local MinIO, A->B RTT avg 0.24 ms). "Prod" = the coordinator's prod
in-sandbox numbers; "target" = the peer numbers we were given (not measured here).

| metric | rig median (min-max) | local XFS on A | prod (sandbox) | target |
|---|---|---|---|---|
| mount: create / cold / warm | 28.9 (26.5-32.5) / 16.4 / 9.5 ms | | ~0.5 s (lab figure) | 50 ms |
| seq write 1 GiB, 1 stream | 740 (196-745) MiB/s | 3,950 | 175 MB/s | 1.18 GB/s |
| seq write, 4 streams (total) | 320 (263-527) MiB/s | 4,096 | | |
| seq read cold (metad cache) / cold from S3 | 392 (341-397) / 374 (328-381) MiB/s | 5,332 | 220 MB/s | ~1.2 GB/s |
| seq read warm (client cache) | 4,325 (634-4,347) MiB/s | | | |
| 4 KiB randwrite qd16 (write-back IOPS) | 65.5k (63k-77k) | 151k | 2.2k | 80k |
| 4 KiB randread qd16, fresh mount | 91.7k (88k-94k) | 219k | | 56k |
| fsync 4 KiB p50 / p99 | 5.96 (5.96-6.44) / 7.74 ms | 0.06 / 0.09 | 5.8 / 62 ms | 2 ms |
| O_SYNC 4 KiB p50 / p99 | 5.96 / 7.74 ms | 0.06 / 0.10 | | |
| small files create (10k x 8 KiB) | 18.5k/s, p50 0.05 ms | 49k/s | 840/s | 558/s |
| small files cold read | 1.9k/s, p50 0.48 ms | 15.3k/s | 1.0k/s | |
| find (10k files) cold | 0.71 s | 0.01 s | | |
| cross-host visibility after close, p50 / p95 | 0.06 / 0.29 ms | | | |
| git clone (fastapi, 3,320 files) | 0.75 s | 0.26 s | | |
| SQLite synchronous=FULL, 1 insert/txn | 29 txn/s (p50 43 ms): 10k in ~344 s | 6,762 txn/s | | |

`disk` profile (B's NVMe flushing, as installed), single rep before the lock existed
(`results/disk-profile-run0-20261205T215418Z.log`) and the durability A/B
(`results/ab-durability-node-20261205T220451Z`):

| metric | `disk`, -durability s3 | `disk`, -durability node | `plp`, s3 |
|---|---|---|---|
| fsync p50 / p99 | 41.4 / 57.9 ms | 23.4 / 58.1 ms | 5.96 / 7.74 ms |
| seq write 1x / 4x | 434 / 192 MiB/s | 748 / 392 MiB/s | 740 / 320 MiB/s |

Notes on reading it:
- Rig vs prod: the rig is the host mount; prod numbers go through the guest's vsock path. The rig
  also has a local S3. Small-file create (18.5k/s vs 840/s) and randwrite (65k vs 2.2k) differ
  by 20-30x, so most of what prod loses is outside the client/metad data path measured here.
- randwrite IOPS are write-back into the client cache, and the publish at the final fsync isn't
  counted (fio semantics). Compare with targets measured the same way only.
- Visibility is measured from close returning. close waits for the publish to commit and for
  this client's stream to apply it (`client2/data.go` `settleRound`), so the other host often
  already has the change by then.
- Spread: rep 2's 1x write stalled in its fsync (4.9 s). Other agents' daemons on B run outside the
  lock, so use >= 5 reps for seqwrite before calling a change.


## Where the time goes, per metric

### fsync (4 KiB write + fsync)

Measured (`results/profile-fsync-20261205T220856Z`, plp, 2,000 fsyncs; client and metad `/stats`):
- Each 4 KiB fsync publishes the file's whole tail chunk: **516 KB sent per fsync**
  (`bytes_sent` 1.03 GB / 2,000), i.e. ~126x write amplification. On the `disk` profile it was
  474 KB per fsync (`profile-fsync-20261205T220038Z`).
- Client publish (hash + zstd of that chunk) p50 0.32 ms; lease batch commit p50 1.52 ms
  (metad `batch` 1.41 ms, FDB commit 0.77 ms, GRV 0.19 ms). The rest, ~4 ms of the 5.9 ms p50, is
  the chunk PUT. Its stages have no timer on main (PR #3882 adds `chunk_put` stages).
- Per fsync, metad stores 1 chunk, then the packer makes 1 pack PUT + 1 recipe PUT to S3, with
  ~32 KB of new piece bytes (format-2 FastCDC dedupes the unchanged part of the tail chunk).
- CPU is not the limit: metad 24% of one core, client 7% over 20 s.
- Disk flushes dominate on non-PLP disks: `disk` profile p50 41 ms vs `plp` 5.9 ms.
  `-durability node` instead of `s3` (`disk` profile): 41 -> 23 ms, so ~18 ms of it was the S3 wait.

The ack chain with `-durability s3` is serial (`metad/store.go:653-683`, `metad/packer.go:17-31`):
local write + fsync + rename + dir fsync -> upload queue (batch fill up to 1 ms,
`batchFillAck`) -> worker re-reads and re-verifies the local copy, cuts it, looks up the
catalog -> pack PUT -> recipe PUT -> waiter woken. Then the client commits its lease batch
(`client2/fs.go:973-982` -> `leaseops.go:555` `flushFor` -> `lease.go:1007` `syncLeaseBy`),
after the PUT and not overlapped with it.

Hypotheses, biggest first:
1. **Stop re-sending the whole tail chunk on every fsync** (client2 `data.go:1094` publish).
   Send only the dirty range as a patch/piece, or let metad build the chunk from its copy plus
   the delta. Today ~516 KB moves, gets hashed twice and cut into pieces per 4 KiB fsync. Expected:
   chunk PUT ~4 ms -> ~1 ms; fsync p50 ~5.9 -> ~3 ms on plp, more on slow disks and real S3.
2. **Overlap the lease batch commit with the chunk PUT** (client2 `Fsync` publish then
   `flushFor`, serial). PR #3882 names this next step. Expected: up to -1.5 ms p50 (the batch
   commit), so ~2 ms becomes reachable together with 1.
3. **Shorten the S3-durable ack chain** (`store.go:678`): start the S3 upload from the bytes in
   memory at accept, in parallel with the local store, and drop the re-read + re-verify
   (`packer.go` step 1) for a chunk this process just verified (`acceptChunk`). On the `disk`
   profile the local store alone is 15 ms (B's 512 KiB write+fsync+rename+dir fsync); with
   real S3 the PUT is the floor (sharedfs-deploy.md gives ~60 ms per chunk PUT: a doc, not
   re-measured). Expected: removes local-store + queue + re-verify (2-15 ms by profile) from
   every durable ack. Durability is unchanged: the ack still waits for S3.

Open question (not verified): prod in-sandbox fsync p50 is 5.8 ms (coordinator's prod
benchmark). With `-durability s3` and a remote S3, every fsync includes a PUT to Scaleway, and
that doesn't fit in 5.8 ms. The guest's FSYNC does reach the client (`host-agent
internal/nodefs/file_linux.go:261-267` forwards it to the host mount), so check prod metad's
`-durability` (`/etc/platinum/sharedfs-metad-fdb.env`, read-only) before trusting the comparison.

### Sequential write (1 MiB writes, 1 GiB, fsync, close)

Measured: the writes land in the client cache at ~3 GB/s (1 GiB in 0.36 s), then fsync waits
~1 s for the uploads (`seqwrite.1x_fsync_s`). metad runs at ~1.5 cores during a 4 GiB write
(`profile-seqwrite-20261205T221216Z`): **44% in sha256** (accept: `acceptChunk`/`verifyState`;
the packer's re-read verify; per-piece hashes), 23% syscalls (local chunk store writes), 17%
building packs, 8% FastCDC `gearScan`. One stream is faster than four (`4x_mib_s` < `1x_mib_s`
on both profiles). On `disk`: `-durability node` 434 -> 748 MiB/s (1x) and 192 -> 392 (4x).

Hypotheses:
1. **Hash each byte once on metad.** The upChunk already carries `mid` (sha state) for fresh
   chunks (`packer.go` upChunk); pass the accept-time digest through instead of re-reading and
   re-verifying in the packer, and reuse it for the pieces where they cover the chunk. Expected:
   about -40% metad CPU per byte, so 1.3-1.6x where metad CPU-bound (4 streams, many clients).
2. **Don't write + fsync every chunk to local disk before the S3 upload** with `-durability s3`
   (the local copy is a cache there, `install-metad.sh` header): upload from memory and write
   the cache copy asynchronously, without fsync. Expected: removes 2 disk writes and a flush per
   MiB from the critical path; on the `disk` profile this is the 434 -> 748 MiB/s gap.
3. **Find the 4-stream regression.** Suspects, not yet measured: the single upload `batcher`
   with 8 `packWorkers` (`packer.go:33`), where every ack waits for its batch's pack PUT and then
   its recipe PUTs; the client's process-wide write-behind budget of 64 chunks
   (`wbehind.go:21-22`) split across files. Also B's 6 cores are shared by metad, MinIO and FDB:
   check `profile.py seqwrite4` with B's total CPU before blaming code. Expected: 4 streams >= 1
   stream, i.e. >= 750 MiB/s on plp.

### Sequential read, cold (another host wrote it)

Measured (`profile-seqread-20261205T221259Z`, 4 GiB cold from metad's cache): 352 MiB/s with
client at 52% and metad at 23% of one core, so neither CPU is the limit. 4,096 GETs of 1 MiB in
11.6 s. The client verifies every chunk's sha256 on receipt (`dedupe.Verify`, 32% of client
CPU). Cold-from-S3 (metad cache dropped) is close to cold-from-metad-cache on the rig (MinIO is
local). Warm (client disk cache) is ~4.3 GB/s, page cache ~15 GB/s.

Hypotheses:
1. **Readahead depth/latency.** The client allows 32 speculative GETs (`readahead.go:33-38`,
   `specSlots`), and the kernel FUSE bdi readahead is 128 KiB (PR #3882 sets 1 MiB). One unlocked
   A/B of `read_ahead_kb` 1024 was slower (319 vs 394 MiB/s); it ran while other agents were
   loading the rig, so re-run it under the lock (`SFSPERF_RA_KB=1024 run.sh ra1m --only seqread`).
   Measure per-GET latency next: 352 GETs/s at 32 in flight means ~90 ms each, far above the RTT.
2. **Serve the GET without a disk read when the chunk is hot**, and look at metad's GET handler
   (each GET reads the local chunk file; under `-cache-max` eviction it re-fetches). Expected:
   unknown until the per-GET timing above exists.
3. **Larger GETs or HTTP/2 multiplexing** (one 1 MiB GET per request over 64 HTTP/1.1
   connections, `client2/http.go:78`). Expected: matters only after 1 and 2; the target
   (~1.2 GB/s remote cold) needs ~3.4x.

### Mount (start to usable root)

Measured: create (first mount of a new name) 29-44 ms, cold 15-17 ms, warm 8-25 ms. The
client reports itself ready after 5-23 ms (`ready ... in` in `client.log`). The rest is process
start (16 MiB Go binary) and polling. The "~0.5 s" figure is not reproduced by the client alone,
so it sits in layers the rig doesn't run: host-agent `sharedfsStartSlot` (`sharedfs.go:396-438`),
its reconcile loop, and the node-share into the guest (`vol_share.go`). Not verified.

Hypotheses:
1. **Time the host-agent attach path** (reconcile tick, pid/mount polling, `ShareReroot`,
   guest mount). It is where 0.5 s can come from; measure before changing the client.
2. **Mount FUSE in parallel with the metad hello** (`client2/mount.go:32` `Start` dials and
   says hello before `fuse.NewServer` at `:106`). Expected: -1 RTT + hello (~3-10 ms).
3. **Volume create**: `allocinos` p50 ~11 ms in metad `/stats` (first mount); fold the create's
   transactions into one. Expected: create 29-44 -> ~15 ms.

### Small files (10k x 8 KiB)

Measured: create 18.5k/s at p50 0.05 ms, because a lone writer holds a lease and ops go to the
local journal, then to metad in batches. Cold read through a fresh mount: ~1.9k files/s, p50 0.47 ms.
8 KiB files are not inline (`wire2.InlineMax` 8 KiB but `-inline-keep` default 64 B,
`metad/server.go:65`), so each is its own chunk: one GET per file, serially in a reader.
Prod in-sandbox (coordinator's figures): create 840/s, cold read 1.0k/s. The gap to the rig's
18.5k/s create is the guest path (vsock node-share), not modelled here.

Hypotheses: (1) prefetch a directory's small-file chunks when it is listed or the first one is
read (`metad/fileahead.go` does this along one file, not across files); (2) keep files up to
8 KiB inline (metad `-inline-keep -1`, the old behaviour, `cmd/sharedfs/metad.go` flag help) and measure the metadata growth (`flag
DB size growth`); (3) the guest path for creates: measure per-op cost through vold's hub.

## VM disk caps (PT_VM_DISK_MBPS / IOPS / NET_MBPS)

Not measured on the rig: a caps-on/off run needs a sandbox, and making one needs an API key on
the `rig-ci` control plane that both rig hosts poll (allen-metal:3700), which this setup doesn't
have. What the code says (`hosts/host-agent/cmd/host-agent/vm_ratelimit.go`):
- The caps are CH token buckets on virtio-blk (each guest disk: root, block volumes, scratch) and
  virtio-net. **The vsock channel is never limited (`:30-31`), and shared volumes reach the
  guest over vsock**, so the 200 MB/s / 10k IOPS caps don't apply to shared volumes. Sandbox
  root/block-disk numbers (~200 MB/s, ~9k IOPS) are the cap. Shared-volume numbers are the
  data path.
- Every bucket refills over 1,000 ms with `size` = the per-second rate (`:61`, `:130-141`), so a
  full bucket is at most one second of burst. `one_time_burst` is written as 0 on restore
  (`:168`); CH v52.0 (`infra/ch/build-patched-ch.sh`) has the field.

Proposal (to measure once a sandbox can be made): keep the sustained per-disk rate as the
noisy-neighbour bound, and add (a) a `one_time_burst` per disk (e.g. 2-4 GB and 100k ops) so
boot, `npm install` and image pulls run at device speed once; (b) a longer refill window (size =
rate x 5, refill 5 s) so short bursts above the rate pass; (c) rates per size tier rather than
one host-wide value. The host's total is what protects neighbours: sum of tier rates
<= what the NVMe sustains. Measure on the rig: fio seq/rand inside a sandbox with caps off,
current caps, and (a)+(b).

## Agent workload

git clone runs at 2.9x local (0.75 vs 0.26 s): good, because a lone writer works under a lease.
**SQLite is the outlier: 43 ms per `synchronous=FULL` txn against a 6 ms fsync** (local: 0.14 ms).
A rollback-journal txn creates `-journal`, writes and fsyncs it, writes the db, fsyncs the db and
unlinks the journal. That is at least two fsyncs, each republishing a tail chunk (~0.5 MB here),
plus a create and an unlink. Next: count the FUSE ops and publishes per txn (client `/stats`
`publishes`, `/fuseops`) and A/B `journal_mode=WAL` (`sfsbench.py sqlite --journal wal`). The
fsync hypotheses above apply, 1 (no whole-chunk republish) most of all.
