# Target architecture — the fortress

> Drawn explicitly so you can see what we're collapsing toward
> BEFORE we touch any code. Numbers are post-simplification.

## The whole system on one page

```
                ┌────────────────────────────────────────────────────────┐
                │                  USER / AI AGENT                       │
                └──────────┬─────────────────────┬───────────────────────┘
                           │ HTTPS               │ HTTPS
                           ▼                     ▼
                  ┌──────────────┐      ┌──────────────────┐
                  │  SDK (ts/py) │      │  Dashboard (web) │
                  └──────┬───────┘      └────────┬─────────┘
                         │                       │
                         └───────────┬───────────┘
                                     ▼
       ─────────────────────  CONTROL PLANE  ──────────────────────
       ┌──────────────────────────────────────────────────────────┐
       │  Bun + Hono + Drizzle/Postgres-js · single binary         │
       │                                                           │
       │  ┌─────────────┐  ┌─────────────┐  ┌─────────────────┐    │
       │  │ HTTP routes │  │  Scheduler  │  │  Reconciler     │    │
       │  │  (~140)     │  │ FOR UPDATE  │  │  (10 s cycle)   │    │
       │  └──────┬──────┘  │ SKIP LOCKED │  │ self-heal drift │    │
       │         │         └──────┬──────┘  └────────┬────────┘    │
       │         │                │                  │             │
       │         ▼                ▼                  ▼             │
       │  ┌──────────────────────────────────────────────────┐     │
       │  │  Postgres (16 tables, ~62k sandboxes prod)        │     │
       │  └──────┬───────────────────────────────────────────┘     │
       │         │ host_commands (FOR UPDATE SKIP LOCKED queue)    │
       └─────────┼────────────────────────────────────────────────┘
                 ▼
       ─────────────────────  PER-HOST FLEET  ──────────────────────
                 │
                 │ HTTPS poll  /commands/poll  /commands/complete
                 │
       ┌─────────┼────────────────────────────────────┐
       │         ▼                                    │
       │  ┌──────────────────────────────────┐        │
       │  │   host-agent (Go, ~16 files)     │        │
       │  │   ├ vm/      lifecycle, restore  │        │
       │  │   ├ network/ tap, egress         │        │
       │  │   ├ storage/ volume, share       │        │
       │  │   ├ runtime/ cgroup, gpu, reaper │        │
       │  │   ├ cmd/     poll, dispatch      │        │
       │  │   └ s3/      archive             │        │
       │  └──────┬───────────────────────────┘        │
       │         │ systemd-run --scope                │
       │         ▼                                    │
       │  ┌──────────────────────────────────┐        │
       │  │  /dnah.slice/dnah-vms.slice/     │        │
       │  │  └ dnah-vm-sbx_X.scope (cgroup)  │        │
       │  │    ├ cloud-hypervisor            │        │
       │  │    └ virtiofsd                   │        │
       │  └──────────────────────────────────┘        │
       │                                              │
       │  ┌──────────────────────────────────┐        │
       │  │  Per-sandbox storage (XFS loop) │        │
       │  │  ├ rootfs.ext4 (CoW reflink)    │        │
       │  │  ├ snap/ (CH snapshot)          │        │
       │  │  ├ share/ (virtio-fs mirror)    │        │
       │  │  └ vsock.sock                   │        │
       │  └──────────────────────────────────┘        │
       │                                              │
       │  Network: dnah-br0 ─ dnah-tap-N ─ guest eth0│
       └──────────────────────────────────────────────┘
```

That's it. ~3 boxes of code (CP, host-agent, dashboard) + ~2 boxes of
external (Postgres, S3) + cloud-hypervisor + KVM.

## Sandbox lifecycle — collapsed 5-state model

```
                          POST /v1/sandboxes
                                  ▼
                          ┌───────────────┐
                          │   pending     │ (transitioning=true,
                          │               │  target_state=running)
                          └────────┬──────┘
                                   │
                       host-agent boots CH
                                   │
                          ┌────────▼──────┐
                          │   running     │ (transitioning=false)
                          └─┬───────────┬─┘
                            │           │
                       /stop│           │/snapshot,/exec,/files…
                            │           │ (in-place ops, no state change)
                            ▼           ▼
                  ┌──────────────┐   …
                  │   stopped    │ (keep_memory ∈ {true,false},
                  │              │  archive_location ∈ {null, 's3://…'})
                  └──┬────────┬──┘
              /start │        │ DELETE
                     │        ▼
                     │   ┌──────────┐
                     │   │ deleted  │ (soft, deleted_at set; reaped later)
                     │   └──────────┘
                     ▼
                  (back to running)


    Across ANY state, on failure:
                          ┌──────────┐
                          │  failed  │ (terminal; capacity released;
                          │          │  user can delete; not restartable)
                          └──────────┘
```

5 stable states: `pending, running, stopped, failed, deleted`.

Three orthogonal flags on the row (not states):
- `transitioning: bool` — true during pending→running, running→stopped,
  stopped→running, *→failed transitions. SDK polls until false.
- `target_state: text` — what the operation in flight is aiming for.
  Visible to user (`"starting…"`, `"stopping…"`, `"archiving…"`).
- `archive_location: text?` — null = on host. Set = offloaded.
  `/start` knows to unarchive first.
- `keep_memory: bool` — set true by `/stop?keep_memory=true` to enable
  fast pause-style restart.

Transitions are reversible (running ⇄ stopped ⇄ deleted-soft) except
`failed` which is terminal.

## API surface — collapsed 140 routes

| Namespace | Count | Sub-files |
|---|---:|---|
| `/v1/sandboxes`    | ~40 | lifecycle (14) + exec (3) + files (10) + share (7) + snapshot (3) + network (5) |
| `/v1/volumes`      | ~7  | flat file |
| `/v1/snapshots`    | ~3  | flat file (cross-sandbox snapshot view) |
| `/v1/templates`    | ~12 | flat file |
| `/v1/webhooks`     | ~10 | events/webhooks.ts |
| `/v1/auth`         | ~30 | identity (8) + sessions (5) + api-keys (5) + orgs (8) + password (3) |
| `/v1/admin/*`      | ~20 | operator views |
| `/internal/hosts`  | ~5  | host-agent ↔ CP RPC only |
| `/v1/me`, `/v1/regions`, `/v1/config` | 3 | top-level |
| **TOTAL**          | **~140** | down from 208 |

Dropped: `git.ts` (10) + `sessions.ts` if unused (9) + redistributed
admin/cluster (saves ~5).

## DB schema — collapsed 16 tables

```
─── tenancy ───
users · orgs · org_members · org_invites · user_sessions · password_resets · api_keys

─── core resources ───
sandboxes · snapshots · volumes · templates · hosts

─── queue + audit ───
host_commands · audit_events · billing_events

─── events (optional) ───
webhooks · webhook_deliveries
```

16 tables. Each one earns its keep. Sandboxes carries:
- `state` ∈ {pending, running, stopped, failed, deleted}
- `transitioning bool`
- `target_state text`
- `archive_location text?`
- `keep_memory bool`

Drops `state` values: provisioning, starting, stopping, pausing, paused,
archiving, archived, unarchiving, failed-start (collapses to `failed`).

## host-agent — 16 files, 3,875 LOC total

```
hosts/host-agent/cmd/host-agent/
├── main.go              ~150 LOC  entry, init, signal handling
├── vm/
│   ├── lifecycle.go     ~600 LOC  startVM, stopVM, watchCHExit
│   ├── restore.go       ~500 LOC  restoreVM, restoreClone, snapshotVM
│   └── pause.go         ~200 LOC  pauseAndSave, loadAndResume
├── network/
│   ├── tap.go           ~200 LOC  setupTAP, IP alloc, teardown
│   └── egress.go        ~200 LOC  nft per-sandbox egress policy
├── storage/
│   ├── volume.go        ~200 LOC  createVolume, attachVolume, detachVolume
│   └── share.go         ~150 LOC  virtiofsd lifecycle
├── runtime/
│   ├── cgroup.go         ~80 LOC  systemd-run launchCH wrapper
│   ├── gpu.go           ~200 LOC  VFIO pool (detect, claim, release)
│   ├── recovery.go      ~150 LOC  recoverRunningVMs after restart
│   ├── reaper.go        ~200 LOC  sweepOrphanCH + sweepOrphanTaps
│   └── ksm.go            ~50 LOC  KSM tuning
├── cmd/
│   ├── poll.go          ~250 LOC  pollLoop + heartbeat
│   └── handlers.go      ~300 LOC  per-op command handlers
├── s3/
│   └── archive.go       ~250 LOC  archive/unarchive offload
└── proxy/
    └── vsock_rpc.go     ~250 LOC  vsock proxy for CP-host-guest RPC
```

Same total LOC, navigable.

## What's missing (post-simplification gaps)

1. **CLI** — doesn't exist yet. PASS D. ~500 LOC.
2. **SDK volume + webhook + org namespaces** — exist on API, not in SDK.
   PASS D, ~200 LOC.
3. **Operator runbook** — no doc on "host died, what do I do".
   PASS E.
4. **Multi-CP support** — billing + reconciler assume single CP. Not
   a 1-week-trial requirement; defer.
5. **Tiered slices (premium CPU guarantee)** — research doc has the
   design; ship when billing tier exists.
6. **Adaptive overcommit via PSI** — research doc has the design;
   ship after observability is wired.
7. **Network bandwidth QoS (tc-htb)** — research doc; ship if a
   noisy network neighbor shows up.

These are all DEFERRED, not blocking. The trial brief is met without
them.

## Bar this gets us to

| Brief criterion | Status post-PASS C |
|---|---|
| Did you ship real infrastructure, not mocks? | ✓ already |
| Is the architecture compatible with bare metal + massive scale? | ✓ already |
| Are boot times + DX taken seriously? | ✓ ~80 ms warm claim |
| Is the system secure + operable? | ✓ cgroup isolation + smaller surface |
| Failures, cleanup, reconciliation? | ✓ reconciler + reaper + cgroup self-heal |
| Can become a real company-scale cloud product? | ✓ with the surface reduction this round delivers |

→ Continue in `04-simplification-plan.md` for the actionable steps.
