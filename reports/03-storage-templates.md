# Report 03 — Storage & Template Lifecycle

Scope: CAS chunk distribution, rootfs reflinks, snapshot templates, disk-pressure archive, template eviction.

---

## TL;DR — top 5 surgical fixes

| # | Change | File:line | Effort |
|---|---|---|---|
| 1 | Singleflight timeout in CAS materializer | `materialize.go:129-140` | wrap with ctx |
| 2 | Skip failover when `backup_state IN ('pending','in_progress')` | `reconciler.ts:119-130` | WHERE clause |
| 3 | Block rootfs sweep while a reflink is in progress | `reaper.go:216` + `snapshot.go:499` | flock scope |
| 4 | Wait for `sandbox.delete` to finish before retrying builder | `warmPool.ts:343-354` | `waitCommand` |
| 5 | Scheduler admission accounts for CAS in-flight bytes | `scheduler.ts` | per-host counter |

---

## Failure-mode inventory (19)

1. **Disk fills mid-spawn** — scheduler counts live sandboxes, not in-flight CAS downloads. Admit 200 spawns → all try to materialize 4 GB templates → late ENOSPC on `pwrite`.
2. **Chunk download hung (S3 503)** — `materialize.go:129` singleflight `wg.Wait()` has no timeout; one hung first-caller blocks all followers forever.
3. **Sweep races reflink** — `sweepUnusedTemplateRootfs` (`reaper.go:186`) checks atime, but a concurrent `restoreClone` (`snapshot.go:499`) holds no read-lock against the sweeper. Window: ENOENT on second reflink.
4. **`scanSnapshotTemplates` stale by 60s** — `provisionPoolVM` (`warmPool.ts:420`) uses heartbeat metadata up to 60s old. Snapshot may have been swept between heartbeat and provision.
5. **Manifest ETag mismatch thundering herd** — operator re-chunkifies; every host invalidates sidecar; 200 concurrent re-materializations.
6. **Disk-pressure archive orphans rootfs.ext4** — reconciler enqueues `sandbox.archive`; if the rootfs sweeper also fires, the .ext4 disappears before the archive command starts.
7. **Cold template starts eviction clock too early** — eviction uses atime of `rootfs.ext4`; a template materialized but never booted is evicted in 72 h even though operator expects it warm.
8. **Template too big for smallest host class** — `restoreClone` reflinks the template; ENOSPC on a 16 GB host with 8 GB free.
9. **Last copy in fleet evicted** — per-host eviction is local; nothing prevents the fleet from losing the last reassembled rootfs while only sparse chunks remain.
10. **Pool VM provisioned on host without snapshot built** — partially mitigated by `scanSnapshotTemplates` heartbeat field + filter in `provisionPoolVM`; still vulnerable to 60s staleness (see #4).
11. **Locality vs eviction collision** — scheduler prefers hosts with chunks present; reaper evicts rootfs anyway; the chosen host then re-materializes from S3.
12. **Backup write races failover** — `reconciler.ts:119` failover query doesn't check `backup_state`; can restore from a half-uploaded backup.
13. **Singleflight + per-template lock together** — a hung manifest fetch holds both; second template, same template, can't proceed even though chunks differ.
14. **Manifest key drift on S3 prefix change** — sidecar references absolute key; operator changes `PT_S3_PREFIX`, hosts 404 silently and fall back to size-only validation (which can pass on corrupt cache).
15. **Multi-CP builder race** — `inflightBuilders` is in-process; two CPs both kick `sandbox.create` + `template.snapshot` for same target.
16. **Disk-pressure threshold is %, not GB** — 1 TB host at 80% has 200 GB free; threshold 85% won't trigger until 150 GB free. Backup tar can chew through that in minutes.
17. **Builder timeout + leaked CH** — `sandbox.delete` is fire-and-forget; CH process can stay alive holding the snapshot dir lock.
18. **Cross-region template pin** — templates pin a `hostId`; user spawns from a different region's host → 150–250 ms RTT to the pinned host's chunks.
19. **Flock contention on reflinks** — multiple restores all poll the same source rootfs lock; 50 ms polling × 200 concurrency = hot loop.

---

## Top 8 admin-UI gaps

1. **Template×host presence heatmap** — green=full rootfs warm, yellow=chunks only, red=missing; hover for atime.
2. **Disk-pressure leaderboard** — sort hosts by `(used/total)`; show category breakdown (templates, vms, cas-chunks, snapshots, archives).
3. **Stuck-materialization counter** — per host, per template, singleflight goroutines waiting > 30s.
4. **Template eviction timeline** — `host_events kind='template_evicted'` last 24h; show whether re-materialize happened after.
5. **Archive backlog** — count of sandboxes `state='archiving'` per host; red >3.
6. **Warm-pool builder board** — per pool config: target / current / in-flight builders with start times.
7. **Manifest ETag change feed** — emit an event when a template is re-chunkified; show how many hosts have stale sidecars.
8. **Snapshot inventory consistency check** — daily diff of heartbeat `snapshotTemplates` vs actual `/var/platinum/data/snapshot-templates/`; flag orphans/missing.

---

## Top 5 surgical fixes — details

### Fix 1 — Singleflight timeout
**File:** `hosts/host-agent/internal/cas/materialize.go:129-140`
Wrap `wg.Wait()` in a `context.WithTimeout` (default 5 min via `PT_CAS_MATERIALIZE_TIMEOUT_S`). Return error to all waiters when it expires. Unblocks the queue behind a wedged S3 call.

### Fix 2 — Failover excludes backup-in-flight
**File:** `apps/api/src/reconciler.ts:119-130`
Extend the WHERE: `AND COALESCE(backup_state,'none') NOT IN ('pending','in_progress')`. Prevents restoring from a half-uploaded backup.

### Fix 3 — Rootfs eviction + reflink atomic
**File:** `hosts/host-agent/cmd/host-agent/reaper.go:216`, `snapshot.go:499`
Acquire `flock(template_rootfs_path, LOCK_SH)` around the entire reflink path (`restoreClone`); take `LOCK_EX` in the sweeper around atime+unlink. Today the sweeper only takes the lock for the unlink step.

### Fix 4 — Builder cleanup is awaited
**File:** `apps/api/src/warmPool.ts:343-354`
After enqueueing `sandbox.delete`, `await waitCommand(...)` (it already exists for create/snapshot). Stops orphan CH processes on builder timeout.

### Fix 5 — Scheduler admits with CAS backlog in mind
**File:** `apps/api/src/scheduler.ts`
Surface `Materializer.inflightBytes()` via heartbeat metadata (`cas_inflight_mb`). Subtract that from `diskAllocatedGb` headroom during admission. Prevents the ENOSPC-during-pwrite class entirely.

---

## E2E verification plan

1. Wedge S3 (block the bucket via SG rule) → spawn 5 sandboxes on same template → 5 timeouts within 5 min instead of hung-forever (fix 1).
2. Take a backup of a running sandbox; mid-upload kill its host. Confirm failover skips that sandbox until backup completes/fails (fix 2).
3. Stress 50 concurrent restores of the same pool config while the reaper is running with `PT_TEMPLATE_EVICT_AFTER_HOURS=0` — zero ENOENT events (fix 3).
4. Manually slow `template.snapshot` to fail; confirm no CH process leak after maintain cycle (fix 4).
5. Saturate scheduler's CAS backlog (simulate slow S3 by 200 concurrent fetches) — confirm new spawns 503 with `cas_backlog_exceeded` instead of late ENOSPC (fix 5).
