# Shared-volume safety suites

Run these on every optimisation before believing its numbers. `safety.sh` runs them on the
rig's B host (jang: FoundationDB, `/dev/fuse`, root), one locked ssh call per test package
(RIG.md, "Sharing the rig"). Logs go to `B:/srv/sfsperf/res/safety-<sha>-<utc>/`.

```
verify/sfs-perf/safety.sh                       # this checkout, tiers ci fuse fdb named
verify/sfs-perf/safety.sh ../other-worktree fdb # one tier of another worktree
verify/sfs-perf/safety.sh drill                 # the live kill drill (needs the rig up)
```

| tier | command (in `hosts/sharedfs`) | what it proves |
|---|---|---|
| `ci` | `go test -race -timeout 14m <pkg>` for every package | exactly CI's go job (`.github/workflows/tests.yml` "build + test", in-memory store). Includes the history checker short run (`internal/checker` `TestCleanRunHasNoAnomalies`, `TestCleanRunSharedGroups`, `TestTimeTravelUnderGC`), the acked-durability checker under long partitions (`internal/checker/acked` `TestAckedUnderLongPartitions`), and client2's lock, lease and proof cases |
| `fuse` | `go test -race -c ./internal/client2` then `sudo -E SFS_FUSE_TEST=1 client2.test -test.run 'FUSE\|Fuse'` | the real-kernel tests that CI skips (they need root + `/dev/fuse`): `fuse_linux_test.go`, `fuse_proof_linux_test.go` (EEXIST/ENOENT proofs, git mktree from another mount, open under rename stress), `evict_linux_test.go`, `fastfuse_linux_test.go` |
| `fdb` | `SFS_FDB=1 SFS_FDB_CLUSTER=/etc/foundationdb/fdb.cluster SFS_FDB_CLIENTS=4 go test -tags fdb -timeout 14m <pkg>` for metad, checker, checker/acked, client2 | the same suites on the real FoundationDB store prod runs (keys under fresh `sfstest-*`/`chk-*` prefixes, wiped after). CI never runs them on FDB; `kv_fdb_test.go` runs only with `SFS_FDB_CLIENTS>=2` |
| `named` | `-run 'LockFailover\|LockHostDeath\|NeverContradictServer\|Acked\|CleanRun\|TimeTravel\|CheckerResolves'`: `-race -count=3` on the memory store, then once on FDB | the lock / durability / history cases called out for this push, repeated to catch flakes: `lockfailover_test.go` (metad dies under a held flock/POSIX lock; waiter's metad dies; kill mid-request), `lockhostdeath_test.go` (holder host dies: flock, POSIX, trylock, epoch), `proof_test.go` `TestNeverContradictServer`, the checker and acked suites |
| `drill` | `drill.py` against the live rig | end to end on the real mounts: A writes 4 KiB records with pwrite+fsync and logs each acknowledged one to local disk; `kill -9` of A's client mid-run, remount on the same cache (journal replay), resume; `systemctl restart sfsperf-metad` mid-run; then B mounts fresh and reads back every acknowledged record. Any record missing or torn fails it |

Other suites, not in `safety.sh`:
- Postgres store: the same packages with `SFS_PG=<dsn>` (scratch DB with `CREATE SCHEMA sharedfs`,
  `max_connections >= 3000`). Prod runs FDB, so the rig doesn't run Postgres. On origin/main,
  4 metad tests are known to fail against PG (memory note 2026-11-26; PR #3882 reports 9).
- Long and lab-only switches: `SFS_LONG=1`, `SFS_LANDSCALE`, `SFS_HOTCHECK`, `SFS_LOCK_BENCH=1`
  (`grep -rn 't.Skip(' --include='*_test.go' hosts/sharedfs` lists them).
- No power-cut drill for shared volumes exists in `verify/` or `research_notes/`. `drill.py`
  covers process death (client, metad), not host power loss. The `plp` profile turns off flushes,
  so a power-cut drill needs `rig.sh plp off` first.

## Baseline: main @ de7a4fd7e307 (2026-12-06)

RESULTS_PLACEHOLDER
