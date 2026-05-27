# Report 09 — Migration & HA Contingency

Scope: host loss + auto-failover, live `sandbox.migrate`, S3-backup posture, CP single-point, volumes during move.

---

## TL;DR — top 5 surgical fixes

| # | Change | File:line | Effort |
|---|---|---|---|
| 1 | Failover retries across hosts (3 hosts before terminal) | `reconciler.ts:131-169` + main.go | counter + skip-list |
| 2 | Backup staleness gate — refuse restore if `last_backup_completed_at` > 1.5× interval | `reconciler.ts:134` + schema | new column |
| 3 | S3 restore timeout (10 min default) + DLQ to next host | `main.go` restore_from_backup | `context.WithTimeout` |
| 4 | Kernel-compat pre-flight before restore | host-agent restore | template kernel hash compare |
| 5 | Volume replication on migrate or refuse with clear error | `migration.ts:50-87` | enumerate + replicate-or-409 |

---

## Failover ladder (current behavior)

| Scenario | Current behavior | Gap |
|---|---|---|
| Host lost, no backup | `failed-start`, total loss | None — by design but org needs to KNOW this upfront |
| Host lost, fresh backup | Reconciler step 1.5 enqueues `restore_from_backup` (`reconciler.ts:134`) | RTO 30–120 s scheduling + restore |
| Restore host missing kernel | Immediate `failed-start` | No retry on a different host |
| S3 unreachable | Stuck `restoring` forever | No timeout, no DLQ |
| Lost host comes back during restore | Host-agent reaps stale VM via heartbeat diff (60 s grace) | ~30 s split-brain window where `/exec` may route wrong |
| Restore actually fails on new host | No fallback host | Stuck `restoring`; only manual recovery |
| Stale backup | Restores garbage state | No staleness check |
| Region affinity broken on failover | Cross-region restore | Latency surprise for end-users |
| Volume attached but migrate runs | Volume left on original host; guest mount path becomes dangling | Silent data loss |
| CP host dies | PG + buckets gone | RTO = restore from `pg_dump` (manual today) |
| S3 bucket loss | All backups gone | No multi-region |

---

## Failure-mode inventory (13)

1. **Sandbox without backup loses everything on host loss.** Designed-in; needs UI surfacing.
2. **Fresh-backup auto-failover works** at `reconciler.ts:131-169` — RTO 30–120 s.
3. **Kernel-not-found on the restore host** → immediate `failed-start`, no other-host retry.
4. **S3 unreachable during restore** → stuck `restoring`. No timeout, no DLQ, no retry.
5. **Lost-host comes back during restore** → 30-s split-brain window.
6. **Restore failure terminal** → no `launch_retries`-style fallback for restore.
7. **CP single point** — PG + in-memory rate buckets + scheduler. RTO on CP host loss = hours, manual.
8. **PG unavailable** → reconciler stalls, no failover for as long as DB is down.
9. **Stale backup blindspot** — `backup_s3_key` set but `last_backup_at` is days old; restore loads ancient state with no warning.
10. **Region affinity not sticky on failover** — region pin honored at spawn (`scheduler.ts:92`), not at restore.
11. **Failover during spawn burst** — restored sandboxes land on a host that scheduler is about to overload.
12. **Volumes don't move with sandbox** — `migration.ts:50-87` only copies `vms/<id>/`. `volumes.attached_to` stays on source.
13. **Orphan rootfs on recovered host** — manual cleanup story; reaper handles but operator approval required.

---

## Top 6 admin-UI gaps (admin POV)

1. **Backup freshness badge per sandbox** — `last_backup_completed_at` vs `backup_interval_min`. Red if > 1.5× interval. Tooltip "data at risk if host dies".
2. **Failover queue + per-sandbox RTO** — "47 pending restores, avg 45 s remaining, this sandbox in slot #12".
3. **Kernel presence × host matrix** — which hosts can restore which template; flag templates with < 2 viable hosts (single-host risk).
4. **Split-brain audit entry** — emit a `host_events` row when reconciler observes the same sandbox claimed by two hosts.
5. **Per-org backup-coverage gauge** — % of running sandboxes with `backup_interval_min > 0`. Alert < 30%.
6. **Manual failover button** — from a failed-restore sandbox, "Retry on host X" picks any host with the kernel + capacity. Currently `POST /:id/restore-from-backup` exists but the UI doesn't expose the "pick another host" flow.

---

## Top 5 surgical fixes — details

### Fix 1 — Failover retries across hosts
**File:** `apps/api/src/reconciler.ts:131-169`
Add a JSON array `restore_failed_hosts` to the sandbox's `metadata`. On `restore_from_backup` failure, append the failed host and retry scheduling, skipping anything in that list. After N retries (default 3), terminal `failed-start` with reason "exhausted restore targets". Same pattern as `launch_retries` on cold-boot.

### Fix 2 — Backup staleness gate
**File:** schema + `apps/api/src/reconciler.ts:134`
Add `last_backup_completed_at TIMESTAMPTZ`. The backup-completion code path sets it on S3 success only (not on `backup_state='pending'`). Failover branch refuses to restore if `NOW() - last_backup_completed_at > 1.5 × backup_interval_min` — instead flips to `failed-start` with reason "backup too stale". Prevents silent state-loss-on-restore.

### Fix 3 — S3 restore timeout + DLQ
**File:** `hosts/host-agent/cmd/host-agent/main.go` (restore path)
Wrap S3 download in `context.WithTimeout(PT_S3_RESTORE_TIMEOUT_S || 600s)`. On timeout/503/connection-reset, return a recoverable error so the CP retries on a different host (fix 1's loop). Stops the "stuck restoring forever" class.

### Fix 4 — Kernel-compat pre-flight
**File:** host-agent restore path
Before `startVM`, check the host's kernel hash against the template's expected kernel. Mismatch → return a structured error so the CP picks a different host. Today restore fails inside CH with a noisy message; this surfaces the right reason and triggers fix 1's retry.

### Fix 5 — Volume migration
**File:** `apps/api/src/migration.ts:50-87`
After the `vms/<id>/` transfer, enumerate `volumes WHERE attached_to = sbx_id`. For each: replicate the backing file to target host's volume store (reflink/rsync), or refuse the migrate with a structured 409 listing the volumes that need to be detached first. Removes the silent data-loss path.

---

## Out-of-scope-for-this-app contingencies (still worth documenting)

These are operational rather than code changes; surface them in `OPS.md`:

- **CP backup posture** — cron `pg_dump` to S3 every 30 min (RPO ≤ 30 min). Restore runbook in OPS.
- **Multi-CP HA** — when it lands, requires either Postgres advisory locks for rate state, or a shared in-memory store. Documented as N× looser today.
- **S3 cross-region replication** — bucket policy / replication rule outside the app; document the dependency.

---

## E2E verification plan

1. Manually flip a host to `lost`; trigger restore for a sandbox where the only viable host lacks the kernel → confirm retry on a second host with kernel (fix 1+4).
2. Set `last_backup_completed_at` to 4 × interval ago; trigger failover → confirm refusal with "backup too stale" instead of corrupt restore (fix 2).
3. Block the S3 bucket via SG; trigger restore → confirm 10-min timeout + retry on a different host (fix 3).
4. Migrate a sandbox with one attached volume → confirm volume backing file lands on the target host before flip, or migrate rejects with 409 (fix 5).
