# Inventory — exhaustive measurement

> Source of truth for the simplification round. Numbers are from the
> live `main` branch + prod DB at the time of writing.

## Codebase by component (real LOC, no node_modules)

| Component | LOC | Files | Density | Notes |
|---|---:|---:|---|---|
| `apps/api/src/`         | **8,671** | 27 | 321/file | Bun + Hono + Drizzle control plane |
| `apps/web/`             | 5,497 | 4  | 1,374/file | `dashboard.html` is 3,500 alone |
| `hosts/host-agent/`     | **3,875** | 2  | 1,938/file | one file is the entire Go agent |
| `infra/`                | 1,824 | 12 | — | bootstrap + systemd + scripts |
| `verify/`               | 4,606 | 18 | — | bash e2e suites (8 perf scripts, 2 e2e) |
| `research/`             | ~3,000 | 9 | — | this round's planning docs |
| **TOTAL real code**     | **~24 k** | ~62 | | excluding SDK node_modules |

The SDK source itself is `packages/sdk-ts/src/index.ts` — one file
~1,200 LOC. The 163 k LOC figure earlier was node_modules; SDK
proper is small.

## API surface — 208 routes total

| File | Routes | Resource | Verdict |
|---|---:|---|---|
| `sandboxes.ts` | **80** | sandbox lifecycle, exec, files, share, snapshot, fork, archive, backup, expose, migrate, ssh-keys, metrics, terminal, egress-policy | needs split |
| `auth.ts`      | 41 | signup, login, sessions, pw reset, org CRUD, member CRUD, invites, api-keys, /me, /config, change email/pw, delete-account | reasonable but big |
| `admin.ts`     | 16 | super-admin views, force ops | overlaps with cluster.ts, hosts.ts |
| `templates.ts` | 14 | template CRUD, build, snapshot | OK |
| `volumes.ts`   | 12 | volume CRUD, attach, detach | OK |
| `git.ts`       | 10 | git clone into sandbox | **drop** — not in brief, unused |
| `webhooks.ts`  | 10 | webhook CRUD, deliveries, retry | OK, isolate |
| `cluster.ts`   | 9  | host fleet mgmt, bootstrap tokens | overlap admin |
| `sessions.ts`  | 9  | in-VM shell sessions | not the same as user sessions! |
| `hosts.ts`     | 7  | host registry + internal command poll/complete | partly internal RPC, partly admin |

### sandboxes.ts (80 routes) — by sub-resource

| Prefix | Count | Examples | Notes |
|---|---:|---|---|
| `/:id/files/*`   | 10 | get, put, list, stat, find, grep, replace, watch, mkdir, delete | huge; mostly fine |
| `/:id/share/*`   |  7 | put, get, list, stat, mkdir, delete, info | virtio-fs ops |
| `/:id/expose/*`  |  3 | expose, unexpose, revoke | small |
| `/:id/snapshots*`|  2 | list, delete one | small |
| top-level         |  2 | POST /, GET / | the big CRUD |
| `/:id` itself     |  2 | GET, DELETE | |
| `/sweep-failed`   |  1 | mass cleanup | could be admin |
| lifecycle verbs   | 11 | start, stop, pause, resume, fork, clone, snapshot, restore, archive, backup, restore-from-backup | most live in this file |
| `/:id/exec` + `/run-code` + `/terminal` | 3 | code execution | small |
| `/:id/ssh-keys` + `/migrate` + `/expose` + `/metrics` + `/egress-policy` | 5 | misc | |

**The 80 routes are not 80 distinct things — they're maybe 20 things,
mostly grouped by sub-resource.** Splitting `sandboxes.ts` by
sub-resource gets us 6 files of ~10-15 routes each, all <500 LOC.

## DB tables — 21 total

Hot tables (live churn, large):

| Table | Size | Rows | Purpose | Verdict |
|---|---|---:|---|---|
| `sandboxes`         | 62 MB | 62 k | core resource | KEEP, source of truth |
| `host_commands`     | 58 MB | 65 k | polled job queue (per host) | KEEP, working well |
| `audit_events`      | 46 MB | 78 k | every API op | KEEP, narrow + add TTL |
| `billing_events`    | 35 MB | 100 k | uptime samples + create/delete | KEEP |

Warm tables (active but small):

| Table | Rows | Purpose | Verdict |
|---|---:|---|---|
| `webhook_deliveries` | 1,178 | retry queue | KEEP if webhooks stay |
| `snapshots`          | 69 | user-snapshot metadata | KEEP |
| `volumes`            | 56 | persistent disks | KEEP |
| `user_sessions`      | 27 | dashboard cookies | KEEP |
| `orgs`               | 21 | tenants | KEEP |

Cold or dead tables (move/drop candidates):

| Table | Rows | Reason | Verdict |
|---|---:|---|---|
| `session_commands`   | 0 | never used | **DROP** |
| `host_bootstrap_tokens` | 0 | never written; fold into api_keys with scope='host_bootstrap' | **DROP** |
| `sessions`           | — | confusingly named — actually in-VM shell sessions, separate from user_sessions | **RENAME** to `vm_shell_sessions` or remove if unused |
| `token_revocations`  | — | one revoked_at column on api_keys would do this | **DROP** |
| `password_resets`    | — | small, keep | KEEP |
| `org_invites`        | — | small, keep | KEEP |
| `templates`          | 2 | KEEP | |
| `hosts`              | 2 | KEEP | |
| `org_members`        | — | KEEP | |
| `api_keys`           | 7 | KEEP | |
| `users`              | — | KEEP | |
| `webhooks`           | 1 | KEEP | |

**Drop candidates: 4 tables** (`session_commands`, `host_bootstrap_tokens`, `sessions` if unused, `token_revocations`). Each is a `DROP TABLE` if confirmed unused.

## The host-agent file (3,875 LOC in one main.go)

A single Go file containing:

| Section | Approx LOC | Responsibility |
|---|---:|---|
| Globals + vmEntry + ipMu/usedIPs | 100 | shared state |
| setupTAP / teardownTAP / IP alloc | 200 | network |
| egress-policy nft rules | 200 | network policy |
| KSM tuning | 50 | host mem |
| Heartbeat loop | 100 | CP↔host |
| pollLoop / command dispatch | 200 | command queue consumer |
| startVM (cold-boot) | 200 | CH launch + virtiofsd + cmd assembly |
| startVirtiofsd / killVirtiofsd | 80 | virtio-fs lifecycle |
| GPU pool detect + claim + release | 200 | VFIO |
| createVolume / attachVolume / detachVolume | 200 | volume disk ops |
| snapshotVM / restoreVM (user snap) | 400 | snapshot |
| restoreClone (warm pool) | 200 | warm-pool restore |
| snapshotTemplate / patchSnapshotConfig | 250 | template snapshots |
| pauseAndSave / loadAndResume | 200 | stop/start cycle |
| stopVM / stopVMKeepDisk / killCHAndWait | 200 | teardown |
| recoverRunningVMs / recoverOneFromDisk | 150 | restart recovery |
| watchCHExit + sweepOrphanCH + sweepOrphanTaps | 200 | reaper |
| vsock RPC proxy + cert validation | 250 | guest-RPC |
| s3 archive/unarchive | 250 | cold storage |
| sandbox.backup (continuous) | 200 | backup |
| systemd-run wrapper (just shipped) | 80 | cgroup |
| migration paths | 200 | host-to-host move |
| utility (log, http, json) | 250 | helpers |
| main() + init | 100 | |

**Suggested split** (no behavior change):
- `main.go` (~150 LOC) — entry + init + signal handling
- `vm/lifecycle.go` (~600 LOC) — startVM, stopVM, watchCHExit
- `vm/restore.go` (~500 LOC) — restoreVM, restoreClone, snapshotVM
- `vm/pause.go` (~200 LOC) — pauseAndSave, loadAndResume
- `network/tap.go` (~200) — setupTAP, teardown, IP alloc
- `network/egress.go` (~200) — nft rules
- `storage/volume.go` (~200) — create/attach/detach
- `storage/share.go` (~150) — virtiofsd
- `runtime/cgroup.go` (~80) — systemd-run wrapper
- `runtime/gpu.go` (~200) — VFIO pool
- `runtime/recovery.go` (~150) — recoverRunningVMs
- `runtime/reaper.go` (~200) — sweep orphans
- `cmd/poll.go` (~250) — pollLoop + dispatch
- `cmd/handlers.go` (~300) — per-op command handlers
- `s3/archive.go` (~250) — cold storage
- `vsock_proxy.go` (~250) — guest RPC

16 files, same LOC, navigable by concern. Drop `cmd/host-agent/` prefix
since there's no other binary to coexist with.

## State machine — current 12 states

```
                            ┌─────┐
                            │ nil │
                            └──┬──┘
                          POST /v1/sandboxes
                               ▼
                       ┌──────────────┐
                       │ provisioning │
                       └──┬───────────┘
              ┌───────────┼──────────────┐
              ▼           ▼              ▼
        ┌─────────┐  ┌──────────┐  ┌──────────────┐
        │ running │  │ starting │  │ failed-start │
        └──┬──┬───┘  └─────┬────┘  └──────────────┘
           │  └──────┬─────┘
           ▼         ▼
      ┌────────┐ ┌─────────┐
      │ paused │ │ stopping│
      └────────┘ └────┬────┘
                      ▼
                ┌─────────┐
                │ stopped │
                └──┬─────┬┘
       ┌──────────┘     └────────┐
       ▼                          ▼
  ┌───────────┐            ┌──────────┐
  │ archiving │            │  deleted │
  └─────┬─────┘            └──────────┘
        ▼
  ┌──────────┐
  │ archived │
  └──┬───────┘
     ▼
  ┌─────────────┐
  │ unarchiving │
  └──┬──────────┘
     ▼
  (back to running)
```

12 states. Transitions are mostly correct (we fixed several races
last week). But **users + SDK consumers + reconciler + dashboard all
have to model these 12 states**. Most are transient — `provisioning`,
`starting`, `stopping`, `pausing`, `archiving`, `unarchiving` are all
just "currently transitioning, please poll again."

Proposed 5-state model (Pass C):

```
pending  → running  → stopped  → deleted
            ↑    ↓
            └────┘
   (failed)
```

Transient states become a `transitioning: true` flag on the row:

```
{ id, state: 'running', transitioning: true, target_state: 'stopped', error: null }
```

Archive becomes orthogonal:

```
{ id, state: 'stopped', archive_location: 's3://daytonah/sbx_X.tar.zst' }
```

Pause becomes a `/stop?keep_memory=true` flag:

```
{ id, state: 'stopped', keep_memory: true }   // can resume fast
{ id, state: 'stopped', keep_memory: false }  // cold restart
```

Same expressivity, half the state count, simpler reasoning.

## Verify suite — 4,606 LOC across 18 scripts

8 of them are `perf-*.sh` or `p<N>-wave<M>-*.sh` from earlier rounds.
Many are stale (test features that were rewritten). The two that
matter today:

- `verify/e2e-30.sh` — golden path (28/30 passing)
- `verify/e2e-deep.sh` — bug-hunt (36/47 passing, rest are script
  pedantry; finds real bugs)

**Verdict:** delete the stale `p1-wave*` scripts; keep e2e-30 +
e2e-deep + the perf-quick + cleanup. ~−2,500 LOC.

## SDK — `packages/sdk-ts/src/index.ts` ~1,200 LOC

Covers most lifecycle ops but **missing**:
- volumes namespace (`dn.volumes.create/list/attach/detach`)
- snapshots list/delete (only `sandbox.snapshot()` create)
- restore-from-backup
- clone (different from fork)
- direct webhook CRUD
- audit search
- billing query

These all exist on the API. Filling the SDK is mechanical.

## Dashboard HTML — 3,500 LOC single file

React via `h()` helper (no JSX). 7 tabs (sandboxes, volumes, templates,
snapshots, webhooks, audit, account). Reasonable density per tab
(~500 LOC each), but **one file means**: no code review by surface,
no per-tab git blame, no lazy load. Split into per-tab files at some
point — not urgent.

## So what's actually load-bearing

The 3 things that, if they break, break the product:

1. **`POST /v1/sandboxes` + the spawn handler** (warmclaim → coldboot → host_command enqueue → CH start)
2. **The host-agent's CH lifecycle** (startVM, stopVM, watchCHExit, recoverRunningVMs)
3. **The reconciler** (capacity recompute, stuck-provisioning reaper, stranded-volume detach, ghost-cmd reaper)

Everything else is plumbing. The bar is to make these 3 things rock-
solid and shed accidental complexity around them.

→ Continue in `02-essential-vs-accidental.md`.
