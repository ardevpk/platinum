# Sandbox lifecycle — the state machine, the invariants, the edges

> Names every state a sandbox can be in, every transition the system can
> make, what guarantees each transition holds (capacity, jail dir, audit,
> billing), and what fires it. Source of truth for anyone writing
> automation around the API or debugging "why is my sandbox stuck in X?".
>
> Grounded against `apps/api/src/db/schema.ts::sandboxes.state`,
> `apps/api/src/api/sandboxes.ts`, `apps/api/src/reconciler.ts`,
> `apps/api/src/api/hosts.ts::commands/complete`, and the host-agent's
> `handle()` dispatcher.
>
> Pairs with `research/disaster-recovery.md` (which states the recovery
> guarantee for each failure) and `research/billing-overcommit-and-contingency.md`
> (which states what each state costs and when capacity gets released).

---

## 0. The state set

A sandbox is in exactly one of:

| State | Means | Allocates host capacity? | Has jail dir on disk? | Has CH process? |
|---|---|---:|---:|---:|
| `provisioning` | row exists; host command queued; CH not yet up | ✅ | being created | not yet |
| `running` | CH is alive, invm-agent reachable | ✅ | ✅ | ✅ |
| `stopping` | `sandbox.stop` enqueued, awaiting host completion | ✅ | ✅ | ✅ (being torn down) |
| `stopped` | `pauseAndSave` succeeded; stop-snap on disk; CH gone | ❌ | ✅ (rootfs + stop-snap kept) | ❌ |
| `starting` | `sandbox.start` enqueued after `stopped` | ✅ | ✅ | ❌ (being launched) |
| `archiving` | `sandbox.archive` enqueued; tar+S3 in progress | ❌ | ✅ (being torn down) | ❌ |
| `archived` | tarball on S3 (and optionally local cache); jail gone | ❌ | ❌ | ❌ |
| `unarchiving` | `sandbox.unarchive` enqueued; fetching from S3 | ❌ | being recreated | ❌ |
| `resuming` | `sandbox.restore` (or clone/fork) enqueued — restoring from a memory snapshot | ✅ | ✅ | being launched |
| `failed-start` | host-agent reported a failure mid-launch or mid-restore | ❌ (released on transition) | optional (depends on what was created) | ❌ |
| `deleted` | terminal — `deleted_at` is also set | ❌ | ❌ (reaped by sweep) | ❌ |

The capacity column reflects what `reconcileHostCapacity` in
`scheduler.ts:23` counts as "live": anything NOT in (`failed-start`,
`archived`, `archiving`, `stopped`, `deleted`).

---

## 1. The full transition diagram

```
                                    ┌─────────────────┐
                                    │     (create)    │
                                    │  POST /v1/      │
                                    │   sandboxes     │
                                    └────────┬────────┘
                                             │
                              warm-claim     │     cold-spawn
                                  ▼          │          ▼
                            ┌──────────┐     │    ┌──────────────┐
                            │  running │     │    │ provisioning │
                            │ (warm)   │     │    └──────┬───────┘
                            └────┬─────┘     │           │
                                 │           │  host-agent reports done
                                 │           │           ▼
                                 │           │     ┌──────────┐
                                 │           │     │ running  │
                                 │           │     └────┬─────┘
                                 │           └──────────┤
                                 │                      │
              ┌──────────────────┴──────────────────────┼──────────────────────┐
              │                                         │                      │
              ▼                                         ▼                      ▼
       POST /:id/stop                          POST /:id/snapshot       POST /:id/delete
              │                                         │                      │
              ▼                                         │                      ▼
        ┌──────────┐                                    │              ┌──────────┐
        │ stopping │                                    │              │ deleting │
        └────┬─────┘                                    │              │ (transient)│
             │  pauseAndSave done                       │              └────┬─────┘
             ▼                                          │                   │
        ┌──────────┐                              (no state change)         ▼
        │  stopped │                                    │              ┌──────────┐
        └────┬─────┘                                    │              │  deleted │
             │                                          │              │ (terminal)│
             │  POST /:id/start          ┌──────────────┘              └──────────┘
             ▼                           │
       ┌──────────┐                      │
       │ starting │                      │
       └────┬─────┘                      │
            │  loadAndResume done         │
            ▼                            │
       ┌──────────┐                      │
       │  running │ ◀───┐                │
       └──────────┘     │                │
                        │                │
            ┌───────────┴──────────────────────┐
            │                                  │
   POST /:id/archive                  POST /:id/restore
   (only when stopped)              (returns to running via 'resuming')
            │                                  │
            ▼                                  ▼
     ┌──────────┐                        ┌──────────┐
     │archiving │                        │ resuming │
     └────┬─────┘                        └────┬─────┘
          │  tar + S3 upload done             │ CH --restore done
          ▼                                   ▼
     ┌──────────┐                        ┌──────────┐
     │ archived │                        │  running │
     └────┬─────┘                        └──────────┘
          │
          │  POST /:id/start (implicit unarchive)
          ▼
     ┌────────────┐
     │unarchiving │
     └─────┬──────┘
           │  fetch from S3 + restore done
           ▼
       ┌──────────┐
       │  running │
       └──────────┘

Any of the above transitions can fail → `failed-start` (terminal-ish,
the row is also `deleted_at = NOW()`; capacity released).
```

---

## 2. The transitions, exhaustive

Read as: **before → after** | _trigger_ | _who flips_ | _side effects_.

| # | Before | After | Trigger | Who | Side effects |
|---|---|---|---|---|---|
| 1 | (no row) | `provisioning` | POST /v1/sandboxes (cold path) | sandboxes.ts handler in db.transaction | INSERT sandboxes row + `sandbox.create` host_command + `emitCreate` billing |
| 2 | (no row, claim) | `running` | POST /v1/sandboxes (warm-claim wins) | warmPool.ts::tryClaim | UPDATE existing pool sandbox: orgId, created_at=NOW(), started_at=NOW(); pool flag cleared |
| 3 | `provisioning` | `running` | host-agent commands/complete for `sandbox.create` | hosts.ts::commands/complete | sets started_at, internal_ip |
| 4 | `provisioning` | `failed-start` | host-agent commands/complete fail OR reconciler "stuck >5min" | hosts.ts (live path) / reconciler.ts:61 | releases capacity; sets deleted_at; flips attached volumes to available |
| 5 | `running` | `stopping` | POST /:id/stop | sandboxes.ts:1119 | enqueues `sandbox.stop`, audit row |
| 6 | `stopping` | `stopped` | host-agent commands/complete for `sandbox.stop` | hosts.ts | releases capacity; stopped_at = NOW() |
| 7 | `stopped` | `starting` | POST /:id/start | sandboxes.ts:1137 | enqueues `sandbox.start` |
| 8 | `starting` | `running` | host-agent commands/complete for `sandbox.start` | hosts.ts | started_at = NOW() (UPDATE only if not already set) |
| 9 | `starting` | `failed-start` | host-agent reports start failure (e.g. CH OOM, snapshot writeback) | hosts.ts | releases capacity; deleted_at = NOW() |
| 10 | `stopped` | `archiving` | POST /:id/archive (running rejected with 409) | sandboxes.ts:994 | enqueues `sandbox.archive`; capacity already released (was stopped) |
| 11 | `archiving` | `archived` | commands/complete for `sandbox.archive` | hosts.ts | persists archive_s3_bucket/key/etag/size; jail dir reaped on host |
| 12 | `archived` | `unarchiving` | POST /:id/start (auto-unarchive branch) | sandboxes.ts:1154 | enqueues `sandbox.unarchive`; cross-host scheduler MAY pick a new host_id |
| 13 | `unarchiving` | `running` | commands/complete for `sandbox.unarchive` | hosts.ts | rebuilds jail dir from S3; CH resumed |
| 14 | `running` | `resuming` | POST /:id/restore OR /clone OR /fork | sandboxes.ts:1355,1389,1459 | enqueues `sandbox.restore`/`clone`; allocates fresh sandbox row for clone/fork |
| 15 | `resuming` | `running` | commands/complete for `sandbox.restore`/`clone` | hosts.ts | started_at = NOW() if not set |
| 16 | `running` | (delete sequence) | POST /:id/delete | sandboxes.ts | enqueues `sandbox.delete`, transitions to `deleted` on completion |
| 17 | any non-terminal | `deleted` | commands/complete for `sandbox.delete` | hosts.ts | deleted_at = NOW(); releases capacity; detaches volumes |
| 18 | `running` (no activity > N min) | `stopping` | reconciler.ts:278 (auto_stop_minutes > 0) | reconciler step 3.5 | enqueues `sandbox.stop`; ephemeral default 15 min |
| 19 | `stopped` (> N days) | `archiving` | reconciler.ts:296 (auto_archive_days > 0) | reconciler step 3.5 | enqueues `sandbox.archive`; ephemeral default 7 d |
| 20 | `archived` (> N days) | `deleted` | reconciler.ts:313 (auto_delete_days > 0) | reconciler step 3.5 | deleted_at = NOW() ; ephemeral default 30 d |
| 21 | `running` (phantom: invm-agent unreachable 3× consecutive) | `failed-start` | reconciler.ts:117 | reconciler step 2 | releases capacity; deleted_at = NOW() |
| 22 | `running` (host hardware lost > 5 min) | (today: STAYS `running`) | nothing automated | — | **GAP** — see disaster-recovery.md §3 |

Transitions 18-21 are the **reconciler** automatic edges. 22 is the
known auto-failover gap.

---

## 3. The invariants (what NEVER happens)

These should hold at every reconciler cycle and after every transition.
Violations indicate a real bug:

1. **No double-allocation.** `hosts.cpu_allocated == SUM(sandboxes.cpu)
   WHERE state NOT IN ('failed-start','archived','archiving','stopped','deleted')`.
   Reconciled by `reconcileHostCapacity` every 10 s. Drift > the live
   sum + 0 is the burst-leak bug we fixed earlier.

2. **No orphan host_commands.** Every row in `host_commands` with
   `sandbox_id` references a live sandbox row. Swept every 5 min by
   reconciler step 3.2 — modern code paths also clear the host_commands
   inline when deleting a sandbox (warm-pool failed-start GC).

3. **No phantom resource lock.** A sandbox in `running` with
   `internal_ip IS NOT NULL` has an invm-agent that responds to ping (or
   gets phantom-reaped within 3 × 50 s).

4. **Capacity-releasing states release ALL capacity.** Every transition
   into `stopped`/`deleted`/`failed-start` calls `releaseCapacity` for
   cpu/ram/disk/gpus (`hosts.ts:234` enforces; previously failed-start
   was missed and bled capacity until the next reconciler cycle).

5. **Volumes don't hold dead sandboxes.** Every `volumes.attached_to`
   references a non-failed-start non-deleted sandbox (transition 17 + 4
   detaches; reconciler step 3.4 catches drift).

6. **`deleted_at IS NOT NULL ⇒ state ∈ (deleted, failed-start)`.** The
   reverse is also true for terminal flips (every `failed-start` from
   reconciler/host paths also sets deleted_at). Manual transitions in
   the API never set `deleted_at` without also setting state.

7. **`hostId IS NULL ⇒ state ∈ (provisioning, failed-start, deleted)`.**
   Anything alive on a host has a host_id; if host_id was NULL'd by FK
   cascade (host hard-removed), the sandbox is mid-failover or about to
   be reaped.

---

## 4. The "stuck in X" decoder ring

Each row below names a state, what it SHOULD transition to, what's likely
wrong if it doesn't, and the fastest way to unstick.

| Stuck in | Should become | Likely cause | Fastest fix |
|---|---|---|---|
| `provisioning` > 5 min | `running` or `failed-start` | host-agent crashed mid-create; reconciler step 1 will reap | wait one cycle (≤10s) |
| `starting` > 3 min | `running` | host-agent crashed mid-start; nothing reaps this state today | manual `sandbox.delete` + respawn |
| `stopping` > 90 s (8 GiB) | `stopped` | pauseAndSave timing out; visibility_timeout=120s reaped → `failed-start` | wait visibility timeout (120s); will flip to failed-start if truly broken |
| `archiving` > 30 min | `archived` | S3 upload failed; max_attempts=3 retries; then stays here | check `host_commands.error_message` for the archive cmd; manual `sandbox.delete` if S3 is permanently down |
| `unarchiving` > 10 min | `running` | S3 download slow OR target host out of cap | check audit; consider routing to a different host via /migrate |
| `resuming` > 15 min (visibility_timeout) | `running` or `failed-start` | restore took longer than 900s; reconciler will reap to failed-start | wait 15min; reap is guaranteed |
| `failed-start` | (terminal) | — | already terminal; can stay for 30 d before TTL deletes |
| `deleted` (deleted_at IS NULL) | impossible | shouldn't exist — bug | manual fix: `UPDATE sandboxes SET deleted_at = NOW() WHERE state='deleted' AND deleted_at IS NULL` |

---

## 5. State-aware endpoint matrix

Which API endpoints accept which states. `409` means "wrong state for
this op".

| Endpoint | Accepts | Notes |
|---|---|---|
| POST /sandboxes/:id/exec | `running` | requires `internal_ip IS NOT NULL` (sets via `loadRunning`) |
| POST /sandboxes/:id/stop | `running` only | pool VMs blocked too (`metadata.pool=true` → 409) |
| POST /sandboxes/:id/start | `stopped`, `archived` | archived → cross-host scheduler picks a new host if original is gone |
| POST /sandboxes/:id/snapshot | `running` | doesn't change state — snapshot is a side-channel op |
| POST /sandboxes/:id/restore | `running` | flips to `resuming` then back to `running` |
| POST /sandboxes/:id/clone | `running` | source stays running; CLONE is a NEW row in `resuming` |
| POST /sandboxes/:id/fork | `running` | source stays running; FORK = snapshot + clone in one shot |
| POST /sandboxes/:id/archive | `stopped` only | running → 409 (must /stop first) |
| POST /sandboxes/:id/backup | `running` | doesn't change state; live filesystem backup |
| POST /sandboxes/:id/restore-from-backup | (any with backup) | flips to `failed-start` on failure; cross-host capable |
| POST /sandboxes/:id/pause | `running` | pool VMs blocked |
| POST /sandboxes/:id/resume | `stopped` (via pauseAndSave) | symmetric to /pause |
| DELETE /sandboxes/:id | any non-terminal | always works; idempotent on terminal |
| POST /sandboxes/:id/migrate | `stopped` | requires S3 archive present |
| GET /sandboxes/:id/files/* | `running` | needs invm-agent reachable |
| POST /sandboxes/:id/share/* | any (even `stopped`) | virtio-fs share dir lives on disk independent of CH process |

---

## 6. Where the state machine breaks down today

1. **`stopped` after `pauseAndSave`** is opaque to the user. They can't
   tell from the API "your VM is stopped, restart it" vs "we evicted
   you, you must rehydrate". Both look identical. Should expose
   `last_stop_reason: 'user' | 'auto_stop_idle' | 'host_drained'`.

2. **`failed-start` is too terminal.** Some failures are transient
   (cgroup OOM during a snapshot, host briefly out of capacity). Today
   the user has to manually delete + respawn. A `failed-start →
   retrying` self-transition for "rerunnable" failures would smooth
   the experience. Spec'd but not built.

3. **No `paused` state.** /pause and /resume return state='stopped'
   instead of a distinct 'paused', so the dashboard can't show a
   different UI for "the user paused this" vs "auto-stop did". They're
   structurally identical (both via `pauseAndSave`); just need a flag.

4. **No `migrating` state.** sandbox.migrate goes `stopped → unarchiving
   → running` BUT during the migration the host_id changes and there's
   no atomic "this sandbox is mid-migration, no API ops please" state.
   Concurrent /start during a migration races.

5. **State changes ARE audited but NOT idempotent against replays.** If
   a host-agent retries `commands/complete` after a CP restart, we
   re-fire `emitCreate` billing + re-audit + re-webhook. The webhook
   recipient sees a duplicate. Idempotency key on commands/complete
   would close this.

6. **`resuming` doesn't carry a hint of WHICH op started the resume.**
   The same state covers /restore, /clone, /fork, and /restore-from-
   backup. A `resume_reason` column would let the dashboard show the
   right spinner.

---

## 7. Recommended additions (none blocking for v1)

| Priority | Add | Rationale |
|---|---|---|
| P2 | `last_stop_reason` text | helps users + ops debug "why did this stop" |
| P2 | `paused` distinct from `stopped` | dashboard UX + lets us discount the `paused` billing class separately |
| P3 | `migrating` ephemeral state | safer concurrent-op semantics during /migrate |
| P3 | `resume_reason` text | smaller; just a debug aid |
| P3 | `failed-start → retrying` self-transition | smoother UX for transient failures |
| P4 | Idempotency key on commands/complete | dedup billing/audit/webhook on retried completes |

None of these change the topology — they enrich the existing states
without breaking the SDK contract.

---

## 8. References

- `apps/api/src/db/schema.ts::sandboxes` — column definition (state is
  `text`, no DB-level enum; values defined only in code)
- `apps/api/src/api/sandboxes.ts` — handlers for stop/start/snapshot/
  restore/clone/fork/pause/resume/archive/migrate
- `apps/api/src/api/hosts.ts::commands/complete` — the state-flip side
  for every async host op
- `apps/api/src/reconciler.ts` — automatic edges (auto-stop, auto-
  archive, auto-delete, phantom-reap, stuck-provisioning)
- `apps/api/src/warmPool.ts::tryClaim` — the warm-claim path that
  short-circuits a fresh `running` sandbox without ever going through
  `provisioning`
