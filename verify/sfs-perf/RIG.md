# Shared-volume perf rig

A scaled-down copy of the production shared-volume topology on two lab hosts, plus a
benchmark harness (`run.sh`), profiler (`profile.py`), kill drill (`drill.py`) and the
correctness suites (`safety.sh`, see `SAFETY.md`). Built 2026-12-06 from `main` @ `de7a4fd7e307`.

## Topology

| | host A: allen-metal | host B: em-trusting-jang |
|---|---|---|
| role | the measured client (`pt-sharedfs mount`, like a prod host) | FoundationDB + MinIO + metad, and the second client |
| addresses | public 51.159.203.248, tailnet 100.85.91.114 | public 51.159.110.98, tailnet 100.84.113.65 |
| CPU / RAM | AMD EPYC 4245P 6c, 30 GiB | AMD EPYC 4245P 6c, 30 GiB |
| rig disk | `/srv/sfsperf` -> `/var/platinum/data/sfsperf` (XFS, md RAID0 of 2x Samsung MZVLQ1T0 NVMe) | `/srv/sfsperf` on `/` (ext4, md RAID1 of 2x Samsung MZVL21T0 NVMe) |

The prod shape is the same: hosts run one `pt-sharedfs mount` per volume
(`hosts/host-agent/cmd/host-agent/sharedfs.go:415-421`: `-metad -vol -cache -id -cache-mb -cred`)
and talk to metad over the network; metad runs `-kv fdb -durability s3` on its own box
(`infra/systemd/platinum-sharedfs-metad-fdb.service`, `infra/fdb/install-metad.sh`). hostd
(`internal/hostd`) is not used by any binary, so it isn't on the rig.

**Network.** A to B over the public interfaces (both Scaleway fr-par-2, 10 GbE): ping RTT
0.18-1.0 ms, avg ~0.35-0.6 ms (`run.sh` records it per run). The tailnet path is slower
(avg 1.16 ms) and wraps every packet in WireGuard, so the rig doesn't use it. Prod host-to-metad
RTT: not verified (prod is hands-off; the docs give none).

**Services on B** (systemd units, all `sfsperf-*`):

| what | where | notes |
|---|---|---|
| FoundationDB 7.3.81 (prod's pin, `infra/fdb/versions.sh`) | `127.0.0.1:4600-4603`, data `/srv/sfsperf/fdb` | `single ssd-redwood-1`; 1 stateless, 1 transaction (log), 2 storage; 4 GiB/process. Prod is `double` over 3 boxes (27 processes), so prod commits cross the network: rig commit p50 ~0.8 ms (PLP) vs prod US 3.3 ms (memory note, not re-measured) |
| MinIO (built from tag `RELEASE.2025-04-22T22-12-26Z` with `go install`: Docker Hub and quay.io refuse the image, dl.min.io returns 410) | `127.0.0.1:9300` (console :9301), data `/srv/sfsperf/minio`, bucket `sfsperf` | creds in `/srv/sfsperf/s3.env` (0600), never printed |
| metad `git:<sha>+fdb7.3.81` (`/srv/sfsperf/bin/pt-sharedfs-fdb`) | ops `:7700`, chunks+pprof `:7701` | args in `/srv/sfsperf/metad.env` (`METAD_ARGS`), log `/srv/sfsperf/metad/metad.log`, chunk cache `/srv/sfsperf/metad/chunks` (`-cache-max 100G`) |

Current `METAD_ARGS`: `-kv fdb -cluster /etc/foundationdb/fdb.cluster -listen 0.0.0.0:7700 -http 0.0.0.0:7701 -chunks /srv/sfsperf/metad/chunks -cache-max 100G -durability s3 -s3-endpoint http://127.0.0.1:9300 -s3-region us-east-1 -s3-bucket sfsperf -s3-prefix rig -allow 127.0.0.1/32,51.159.203.248/32,51.159.110.98/32,100.64.0.0/10`.
Not like prod: no `cred` in `-allow` (no credential check per hello), no `-vol-root`, no `-files`,
FDB client threads 3 (`kv_fdb.go:64`: `min(4, NumCPU/2)`; prod has 4).

**Client mounts** (made by `sfsbench.py mount`): `pt-sharedfs mount -metad 51.159.110.98:7700
-http 51.159.110.98:7701 -vol V -cache /srv/sfsperf/client/<a|b>-N -id ... -cache-mb 474
-debug 127.0.0.1:7710 /srv/sfsperf/mnt/<a|b>`. 474 MiB is the host-agent default for a 30 GiB
host (`sharedfs.go` `sharedfsDefaultCacheMB`: 1/64 of RAM). Client config in effect: CTO `stream`,
AsyncClose OFF, JournalSync 1 s, NegTimeout 0, experiments `[wbehind]` only (`client2/exps.go:44`;
the mount log's `fuse init` line is recorded per run). Extra flags under test go in
`SFSPERF_MOUNT_ARGS` (e.g. `-x all`).

## Disk profiles: `plp` (default) and `disk`

The rig's NVMe are client drives with a volatile write cache and no power-loss protection, so
every fsync is a device cache flush: 4 KiB write+fsync is 1.0 ms on A and **5.0 ms on B**, and
a 512 KiB chunk store (write, fsync, rename, dir fsync) is 15 ms on B. Prod's PM9A3 have PLP,
where a flush costs about nothing. `rig.sh plp on` sets every NVMe queue on both hosts to
`write through`, so the kernel sends no flushes: B's 4 KiB fsync becomes 0.074 ms. With it, rig
fsync p50 is 5.9 ms, against 5.8 ms measured in a prod sandbox. `rig.sh plp off` restores `write
back`. A reboot also restores it, so re-run `plp on` after one. **While `plp` is on, a power cut
of a rig host can lose its last writes**; the rig accepts that. `run.sh` records the profile
(`env.disk_profile`).

## Sharing the rig (several agents): the lock

All load and every change on B goes through one lock, `/tmp/sfsperf.lock` on jang, taken **in
the same ssh call that does the work**:

```
ssh jang 'flock -w 1800 /tmp/sfsperf.lock timeout 900 <bench command>'
```

Never hold the lock with `sleep`/`cat`/an idle shell, and never hold it longer than 15 min
(`timeout 900` enforces that). The harness follows this itself:
- `run.py` sends every B command through `lockworker.py`, started as `flock -w 1800
  /tmp/sfsperf.lock timeout 900 python3 lockworker.py` in one ssh call. The worker runs what the
  orchestrator sends on that ssh's stdin and exits on EOF, so the lock goes away when the run
  ends or dies, or after 15 min. One rep (about 7 min) per lock; other agents can get in
  between reps.
- `profile.py` and `drill.py` hold it for their whole (short) run; `rig.sh` takes it for
  `up/down/reset/deploy/metad-args`; `safety.sh` takes it per test package.
- A command on B outside the lock raises an error in `run.py` (`sh()`).

Because the rig is shared, a run records the client and metad builds, `METAD_ARGS`, the disk
profile and the RTT. `SFSPERF_EXPECT=git:<sha> run.sh ...` aborts if the deployed build isn't
that one, and every rep aborts if the build changed since the first. **`rig.sh deploy` and
`rig.sh metad-args` change the rig for everyone**: put the baseline build back
(`rig.sh deploy <main worktree>`) when you're done.

## Commands (from the Mac, in this directory)

| | |
|---|---|
| `./rig.sh status` | units, versions, FDB, firewall rule, mounts, reachability |
| `./rig.sh up` / `down` | start / stop MinIO + metad (+ FDB on up); `down` unmounts every bench client |
| `./rig.sh reset` | wipe the store: FDB keys (`clearrange "" \xff`), the bucket, metad's chunk cache; `metad-init`; start |
| `./rig.sh deploy [WORKTREE]` | build `pt-sharedfs` (static client) and `pt-sharedfs-fdb` (metad, `infra/fdb/build-sharedfs-fdb.sh --native`, go1.26.10) from WORKTREE's working tree on B; install on both hosts; restart metad. Uncommitted changes are included (`-dirty`) |
| `./rig.sh metad-args '...'` | replace METAD_ARGS and restart metad |
| `./rig.sh plp on\|off\|status` | disk profile (above) |
| `./run.sh LABEL [--runs 3] [--only s1,s2] [--local-ref]` | the benchmark (below) |
| `./profile.py fsync\|seqwrite\|seqwrite4\|seqread\|mount` | pprof of metad and client + `/stats` deltas during one workload |
| `./safety.sh [WORKTREE] [ci fuse fdb named drill]` | correctness suites (SAFETY.md) |

Env overrides (or a `rig.env` file here): `SFSPERF_A`, `SFSPERF_B`, `SFSPERF_METAD`,
`SFSPERF_HTTP`, `SFSPERF_KEY`, `SFSPERF_CACHE_MB`, `SFSPERF_MOUNT_ARGS`, `SFSPERF_RA_KB` (sets the
mount's bdi `read_ahead_kb`; 0 = kernel default 128), `SFSPERF_EXPECT`.

## What `run.sh` measures

Each rep makes a fresh volume; each metric is the median of the reps, with min/max (`table.md`,
`summary.json`; every sample in `raw.json`). All write timings run from open to the last close
with the fsync inside, because a shared volume publishes at close. All data is unique per 4 KiB
page (`sfsbench.py` `Unique`): the chunk store is content-addressed, so a repeated buffer would
measure dedupe (the first version of this harness showed 2.4 GiB/s that way).

| section | what |
|---|---|
| mount | `create_ms`: first mount of a new name (`client2/conn.go:99` sends `Create: true`, so this IS the volume create); `cold_ms`: new cache dir + page cache dropped; `warm_ms`: same cache dir right after. Time = process start until `/proc/mounts` shows `fuse.sfs2` AND `stat`+`readdir` of the root succeed. A remount is never data-warm: client2 empties its data cache at every mount (`client2/client.go:421-438`) |
| seqwrite | 1 GiB, 1 MiB writes, fsync, close: 1 stream; and 4 streams x 1 GiB (aggregate) |
| seqread | B writes 1 GiB; A reads it through a fresh mount: `cold` (client cache empty, metad cache warm), `cold_s3` (metad cache dropped too, `POST /cache/drop`, `metad/server.go:643`: every chunk from the bucket), `warm` (client disk cache, page cache dropped), `pagecache` |
| rand | fio 4 KiB randwrite qd16 libaio on a 1 GiB file (O_DIRECT accepted; IOPS = write-back into the client cache, the final fsync isn't counted in fio's IOPS), then randread qd16 on a fresh mount (warms within the first ~1k chunk fetches) |
| fsync | 4 KiB write+fsync loop, 15 s: p50/p95/p99; same with O_SYNC |
| small | 10k x 8 KiB create+write+close (p50/p99 per file), stat all (warm), then a fresh mount: `find` cold, stat all, read all (data cold) |
| vis | write on one host, poll (open+read, 0.5 ms) on the other, 100 trials each way; `sym_*` = mean of both directions, which cancels the clock offset (raw directions differ by ~0.8 ms) |
| agent | `git clone` of a local bare mirror of fastapi (`/srv/sfsperf/cache/repo.git` on A, HEAD `0124309edd2a`, 3,320 files) + `git status`; SQLite `synchronous=FULL`, journal DELETE, 1 insert per txn: 10k txns or 120 s (reports txn/s and `sqlite_10k_est_s`) |
| `--local-ref` | the same workloads on A's local XFS, as the reference |

## Gotchas

- **jang's firewall** (`inet platinum_filter input`) drops new inbound TCP. `rig.sh up` adds
  `ip saddr 51.159.203.248 tcp dport 7700-7701 accept comment "sfsperf-rig"`. A firewall reload or
  reboot drops it, and then A's mount fails with `dial tcp ...:7700: i/o timeout`.
- **A failed mount leaves a plain directory**: a `stat` on it succeeds and writes land on local disk.
  `sfsbench.py mount` checks `/proc/mounts` for `fuse.sfs2` before it counts a mount as ready.
- `/var/platinum/data` on A is mode 0700: use `sudo` (`/srv/sfsperf` is a symlink into it).
- Both host-agents (polling the `rig-ci` CP at allen-metal:3700) still run; the rig doesn't touch
  them. Never re-point them to a scratch CP. Their `PT_VM_DISK_MBPS=200 / IOPS=10000 /
  NET_MBPS=500` limits apply to virtio-blk and virtio-net only, not to the vsock channel that
  carries shared volumes into a guest (`vm_ratelimit.go:30-31`).
- Port 9100 on jang is taken (MinIO uses 9300).
- Old lab state left in place: `/etc/foundationdb/*.bak-*` (the sfslab3 conf is saved as
  `foundationdb.conf.bak-sfsperf-20261206`), `/var/lib/sfslab-fdb*`, `~/sfslab` on A.

## What this setup changed (and how to undo it)

- jang: FoundationDB packages 7.3.63 -> 7.3.81; `/etc/foundationdb/foundationdb.conf` and
  `fdb.cluster` replaced (backups `*.bak-sfsperf-20261206`); units `sfsperf-minio`, `sfsperf-metad`;
  `/srv/sfsperf`; nft rule `sfsperf-rig`; `~/go/pkg/mod` toolchain go1.26.10.
- allen-metal: `/var/platinum/data/sfsperf` (+ `/srv/sfsperf` symlink); toolchain go1.26.10.
- Both: NVMe `write_cache` while `plp` is on.
- Deleted: nothing outside `/srv/sfsperf`.
- Undo: `rig.sh down; sudo systemctl disable sfsperf-metad sfsperf-minio foundationdb`; remove
  `/srv/sfsperf` on both and the nft rule; restore the FDB conf backups.

## Not on the rig (yet)

- **The sandbox path.** In prod a guest reaches the host mount through vold's node-share hub over
  vsock (`host-agent/cmd/host-agent/vol_share.go`, `internal/nodefs`). Every number here is the
  host mount. Adding a VM needs a sandbox from the `rig-ci` CP (an API key this setup doesn't
  have).
- **Prod S3 latency.** MinIO is on loopback (PUT 4-32 KiB p50 ~9 ms on the `disk` profile, far
  less with `plp`); Scaleway object storage is remote: `docs/internal/sharedfs-deploy.md`
  (2026-11-20, from allen-metal) gives a `-durability s3` chunk PUT of ~60 ms, p90 110-240 ms
  (a doc, not re-measured). A `tc netem` delay on lo:9300 would model it (not built).
- FDB `double` replication across boxes; metad `cred` checks; two metads.
