# DaytoNah — full architecture & LOC map

> Source of truth for "what runs where, how big is it, what talks to
> what." Measured against `main` HEAD (commit `e9f1413`) at writing.

## 1. The whole product, on one page

```
┌──────────────────────────────────────────────────────────────────────────────┐
│                       USER · SDK · CLI · AI AGENT                            │
└──────────────┬─────────────────────────────┬────────────────────────┬────────┘
               │ HTTPS                       │ HTTPS                  │ HTTPS
               ▼                             ▼                        ▼
       ┌────────────────┐          ┌──────────────────┐    ┌──────────────────┐
       │  TS SDK         │          │  Dashboard        │    │   curl / REST   │
       │  packages/      │          │  apps/web/        │    │   raw clients   │
       │  sdk-ts/        │          │  dashboard.html   │    │                 │
       │  ~1.2k LOC      │          │  ~3.5k LOC        │    │                 │
       └────────┬────────┘          └─────────┬─────────┘    └────────┬─────────┘
                │                             │                       │
                └─────────────────┬───────────┴───────────────────────┘
                                  │
                                  ▼
       ┌───────────────────────────────────────────────────────────────────────┐
       │                  Caddy edge (TLS, basic auth, routing)                 │
       │                  *.sbx.mikroos.com → port proxy                        │
       │                  api.mikroos.com → control plane                       │
       │                  web.mikroos.com → dashboard                           │
       └─────────────────────────────────────┬─────────────────────────────────┘
                                              │
              ════════════════ CONTROL PLANE (1 box) ════════════════
                                              │
       ┌──────────────────────────────────────▼────────────────────────────────┐
       │  Bun runtime · Hono router · Drizzle ORM · postgres-js                 │
       │  /opt/daytonah/apps/api (single process, port 3000)                    │
       │                                                                         │
       │  ┌─────────────────────┐   ┌─────────────────┐   ┌────────────────┐    │
       │  │ HTTP routes  ~190    │   │   Schedulers     │   │  Reconciler    │    │
       │  │  (8.5k LOC, 26 fs)   │   │  (FOR UPDATE     │   │  (10 s loop,   │    │
       │  │                      │   │   SKIP LOCKED)   │   │   self-heal)   │    │
       │  └──────┬───────────────┘   └──────┬──────────┘   └────────┬───────┘    │
       │         │                          │                       │            │
       │         │                          │                       │            │
       │         ▼                          ▼                       ▼            │
       │  ┌─────────────────────────────────────────────────────────────────┐    │
       │  │       PostgreSQL 18 · 19 tables · 254 MB                         │    │
       │  │  Hot:                                                            │    │
       │  │    sandboxes (62k rows, 62 MB)                                   │    │
       │  │    host_commands (65k rows, 59 MB) — polled job queue            │    │
       │  │    audit_events (77k, 47 MB)                                     │    │
       │  │    billing_events (100k, 36 MB)                                  │    │
       │  └────────────────────────┬────────────────────────────────────────┘    │
       │                            │                                            │
       │  Background workers (in-process):                                       │
       │    • startReconciler()  every 10 s                                     │
       │    • startPoolMaintenance()  every 30 s                                │
       │    • startBillingSampler()  every 60 s                                 │
       │    • startWebhookRetryLoop()  every 30 s                               │
       │                            │                                            │
       └────────────────────────────┼────────────────────────────────────────────┘
                                    │
                                    │  host_commands queue
                                    │  (FOR UPDATE SKIP LOCKED claim)
                                    │
              ═══════════════ PER-HOST FLEET (N boxes) ═══════════════
                                    │
              ┌─────────────────────┴─────────────────────┐
              │                                           │
              ▼                                           ▼
   ┌──────────────────────────┐              ┌──────────────────────────┐
   │  HOST 1                   │              │  HOST 2 ... HOST N        │
   │  /opt/daytonah/host-agent │              │                           │
   │  Go binary, 4k LOC, 7 fs  │              │                           │
   │                           │              │                           │
   │  Polls CP /commands/poll  │              │                           │
   │  every 25 ms (busy) or    │              │                           │
   │  250 ms (idle)            │              │                           │
   │                           │              │                           │
   │  ┌─────────────────────┐  │              │                           │
   │  │ pollLoop dispatch   │  │              │                           │
   │  │ → 20+ op handlers   │  │              │                           │
   │  └──────────┬──────────┘  │              │                           │
   │             │              │              │                           │
   │             ▼              │              │                           │
   │  ┌──────────────────────┐ │              │                           │
   │  │ launchCH() →         │ │              │                           │
   │  │   systemd-run --scope│ │              │                           │
   │  │   --slice            │ │              │                           │
   │  │   dnah-vms.slice     │ │              │                           │
   │  └────────┬─────────────┘ │              │                           │
   │           │                │              │                           │
   │           ▼                │              │                           │
   │  ┌─────────────────────┐  │              │                           │
   │  │ /dnah.slice/        │  │              │                           │
   │  │  dnah-vms.slice/    │  │              │                           │
   │  │  dnah-vm-sbx_X.scope│  │              │                           │
   │  │   ├ cloud-hypervisor│  │              │                           │
   │  │   └ virtiofsd       │  │              │                           │
   │  │  CPUWeight/MemMax/  │  │              │                           │
   │  │  IOWeight/TasksMax  │  │              │                           │
   │  └────────┬────────────┘  │              │                           │
   │           │                │              │                           │
   │           ▼                │              │                           │
   │  ┌────────────────────┐   │              │                           │
   │  │ /var/dnah/data/    │   │              │                           │
   │  │   vms/sbx_X/       │   │              │                           │
   │  │   ├ rootfs.ext4    │   │              │                           │
   │  │   │  (CoW reflink) │   │              │                           │
   │  │   ├ snap/          │   │              │                           │
   │  │   ├ share/         │   │              │                           │
   │  │   ├ api.sock       │   │              │                           │
   │  │   └ vsock.sock     │   │              │                           │
   │  │                    │   │              │                           │
   │  │ XFS-loop · 1 TB    │   │              │                           │
   │  │ reflink=1          │   │              │                           │
   │  └────────────────────┘   │              │                           │
   │                           │              │                           │
   │  Network:                 │              │                           │
   │   dnah-br0 (host bridge)  │              │                           │
   │     ↕                      │              │                           │
   │   dnah-tap-N (per VM)     │              │                           │
   │     ↕                      │              │                           │
   │   guest eth0 (10.42.x.y)  │              │                           │
   └───────────────────────────┘              └───────────────────────────┘
                │                                          │
                │ vsock (CID per VM)                      │
                │                                          │
                ▼                                          ▼
   ┌─────────────────────────────┐
   │ inside each microVM:          │
   │  invm-agent (Go, in-rootfs)   │
   │  serves vsock RPC on :18047   │
   │   ├ /exec                     │
   │   ├ /files                    │
   │   ├ /run-code (py/sh/node)    │
   │   └ /reconfigure_net          │
   └─────────────────────────────┘

   ┌────────────────────────────────────────┐
   │  External:                              │
   │   S3 (Scaleway)                        │
   │     daytonah/{archives,backups}        │
   │   Postgres on CP box (loopback)        │
   └────────────────────────────────────────┘
```

## 2. LOC map — `apps/api/src/` (8,503 LOC across 26 files)

```
api/sandboxes.ts            ████████████████████████████████████  1994   80 routes
api/auth.ts                 █████████████                          703   41 routes
server.ts                   ████████████                           666    2 routes
invmAgent.ts                ████████                               433    (vsock RPC client)
api/templates.ts            ████████                               422   14 routes
db/schema.ts                ████████                               409    (19 tables)
api/admin.ts                ████████                               409   16 routes
reconciler.ts               ███████                                402    (self-heal loop)
warmPool.ts                 ███████                                385    (pool refill)
api/hosts.ts                ███████                                368    7 routes (internal RPC)
sandboxProxy.ts             ██████                                 354    (port-expose proxy)
api/volumes.ts              █████                                  286   12 routes
scheduler.ts                ████                                   205    (FOR UPDATE SKIP LOCKED)
auth.ts                     ████                                   204    (middleware)
api/cluster.ts              ███                                    183    9 routes
webhookEmitter.ts           ███                                    175    (retry loop)
snapshotSig.ts              ███                                    159    (Ed25519 sig)
billing.ts                  ███                                    143    (uptime sampler)
migration.ts                ██                                     116    (host→host move)
api/webhooks.ts             ██                                     113   10 routes
hostCommandPolicy.ts        ██                                     106    (per-op timeout/retry)
api/_helpers.ts             ██                                      79    1 helper (orgScope, requireSandbox)
hmac.ts                     █                                       64    (expose URL signing)
db/client.ts                █                                       53    (postgres-js + Drizzle)
db/retry.ts                 ▎                                       43    (40001/40P01 retry)
crypto.ts                   ▎                                       29    (sha256, b32, randomToken)
                                                            ─────────────
                                                                  8503    190 routes total
```

## 3. LOC map — `hosts/host-agent/` (4,004 LOC across 7 files)

```
cmd/host-agent/main.go      ████████████████████████████████████  3377    (entry + heartbeat + ops + VM lifecycle + S3 + vsock proxy + recovery + … )
cmd/host-agent/reaper.go    █████                                  189    (sweepOrphanCH, sweepOrphanTaps, killCHAndWait, killOrphanCHForJail)
internal/s3/s3.go           █████                                  175    (Scaleway S3 client)
cmd/host-agent/cgroup.go    ███                                     87    (launchCH, initLaunchMode, useSystemdRun, systemd-run wrapper)
cmd/host-agent/gpu.go       ██                                      79    (VFIO pool: initGPUPool, claimGPUs, releaseGPUs, detectGPUs)
cmd/host-agent/share.go     ██                                      69    (startVirtiofsd, killVirtiofsd)
cmd/host-agent/ksm.go       █                                       28    (tuneKSM)
                                                            ─────────────
                                                                  4004
```

`main.go` is still doing too much (target ~150 LOC of just entry/init).
Pending extractions per `04-simplification-plan.md` PASS B remaining:
`network_tap.go` (~250), `network_egress.go` (~200), `vm_pause.go`
(~200), `vm_restore.go` (~500), `storage_volume.go` (~200) — would
take main.go down to ~2,000 LOC.

## 4. Database — 19 tables, 254 MB

```
Hot (live churn):
  sandboxes            62 MB   62842 rows   THE resource
  host_commands        59 MB   65607 rows   polled-queue (FOR UPDATE SKIP LOCKED)
  audit_events         47 MB   77833 rows   every API op
  billing_events       36 MB   99999 rows   uptime samples

Warm (active, small):
  webhook_deliveries  1.4 MB    1778 rows   retry queue
  snapshots            128 kB    69 rows
  user_sessions        112 kB    27 rows
  hosts                104 kB     2 rows
  volumes               80 kB   101 rows
  templates            232 kB     2 rows
  api_keys              48 kB     7 rows
  orgs                  32 kB    21 rows

Cold (small, semi-static):
  org_members, org_invites, password_resets, users, webhooks,
  host_bootstrap_tokens, token_revocations
```

Recent retention (`d88f5bb` + `dbec78b`):
- `host_commands` done/failed > 7 d → DELETE (reconciler step 3.45)
- `sandboxes` soft-deleted > 30 d → DELETE (reconciler step 3.46)
- expect 5-10× shrinkage on `sandboxes` over next week as 95%-soft-
  deleted backlog (mostly pool builder failures) ages out.

## 5. Request flow — spawn (the hottest path)

```
Client                    CP (Bun)                  PG                Host-agent       Cloud Hypervisor
  │                          │                       │                    │                   │
  │ POST /v1/sandboxes        │                       │                    │                   │
  ├─────────────────────────▶│                       │                    │                   │
  │                          │  authenticate token    │                    │                   │
  │                          │  (getAdminOrgId        │                    │                   │
  │                          │   cached in memory)    │                    │                   │
  │                          │                       │                    │                   │
  │                          │  db.transaction(tx)── │ BEGIN              │                   │
  │                          │  ┌──────────────────┐ │                    │                   │
  │                          │  │ pg_advisory_     │ │                    │                   │
  │                          │  │ xact_lock(       │ │                    │                   │
  │                          │  │  hash("sbx-      │ │                    │                   │
  │                          │  │   spawn:"+orgId))│ │                    │                   │
  │                          │  └──────────────────┘ │                    │                   │
  │                          │  cap check (SUM)      │                    │                   │
  │                          │  inflight check       │                    │                   │
  │                          │                       │                    │                   │
  │                          │  ┌─ warm path ──────┐ │                    │                   │
  │                          │  │ tryWarmClaim(tx) │ │ UPDATE sandboxes  │                    │
  │                          │  │ FOR UPDATE OF s  │ │ SET org_id=user,  │                    │
  │                          │  │ SKIP LOCKED      │ │  metadata−'pool'  │                    │
  │                          │  └──────────────────┘ │ RETURNING ...      │                    │
  │                          │                       │                    │                   │
  │                          │  ┌─ cold path ──────┐ │                    │                   │
  │                          │  │ schedule(tx):    │ │ UPDATE hosts      │                    │
  │                          │  │  WITH cand AS    │ │ SET cpu_alloc+=N  │                    │
  │                          │  │  (FOR UPDATE     │ │  RETURNING id     │                    │
  │                          │  │   SKIP LOCKED)   │ │                    │                   │
  │                          │  │  INSERT sandbox  │ │ INSERT sbx (...,  │                    │
  │                          │  │  INSERT cmd      │ │   state='pro-     │                    │
  │                          │  │                  │ │   visioning')     │                    │
  │                          │  └──────────────────┘ │ INSERT cmd        │                    │
  │                          │                       │ COMMIT             │                    │
  │ {id,state:provisioning}  │                       │                    │                   │
  │◀─────────────────────────│                       │                    │                   │
  │                          │                       │                    │                   │
  │                          │ ── 25 ms ──           │  POST /commands/   │                   │
  │                          │                       │   poll?max=4       │                   │
  │                          │  WITH picked AS       │◀───────────────────┤                   │
  │                          │  (SELECT FOR UPDATE   │ FOR UPDATE         │                   │
  │                          │   SKIP LOCKED)        │ SKIP LOCKED        │                   │
  │                          │  UPDATE status=       │                    │                   │
  │                          │  in_progress          │                    │                   │
  │                          │ ────────────────────▶│                    │                   │
  │                          │                       │                    │ startVM:           │
  │                          │                       │                    │ ┌─ setupTAP        │
  │                          │                       │                    │ ├─ allocIP         │
  │                          │                       │                    │ ├─ startVirtiofsd  │
  │                          │                       │                    │ └─ launchCH ──────►│
  │                          │                       │                    │                   │ systemd-run --scope
  │                          │                       │                    │                   │ /dnah.slice/dnah-vms.slice/
  │                          │                       │                    │                   │ dnah-vm-sbx_X.scope
  │                          │                       │                    │                   │  ↓
  │                          │                       │                    │                   │ CH boots, 200 ms
  │                          │                       │                    │                   │  ↓
  │                          │                       │                    │ waitForGuestReady  │
  │                          │                       │                    │ (vsock dial :18047)│
  │                          │                       │                    │                   │
  │                          │                       │                    │ POST .../commands/ │
  │                          │                       │                    │   complete         │
  │ (client polls /v1/...)   │                       │ status=done,       │                   │
  │ ──▶                      │                       │ sandboxStateUpdate │                   │
  │                          │ UPDATE sandboxes      │ {state:'running',  │                   │
  │                          │   SET state='running' │  internalIp:10.42…}│                   │
  │ {state:'running'}        │                       │                    │                   │
  │◀─                         │                       │                    │                   │

  Warm-claim total latency: ~80 ms
  Cold-boot (warm pool empty, restore_clone): ~1.0 s
  True cold boot (no pool snapshot): ~3-10 s
```

## 6. Sandbox state machine (current 12 states)

```
                              POST /v1/sandboxes
                                       │
                                       ▼
                      ┌────────────────────────────┐
                      │  provisioning              │ ←─── DB row created
                      └─────────────┬──────────────┘      ↓ host-agent runs startVM
                                    │
       ┌────────────────────────────┼──────────────────────────┐
       ▼                            ▼                          ▼
  ┌─────────┐               ┌──────────────┐         ┌──────────────────┐
  │ running │               │   starting   │         │  failed-start    │
  └──┬──┬───┘               └──────┬───────┘         │  (terminal,      │
     │  └───────────┬───────────────┘                 │   capacity free) │
     │             ▼                                  └──────────────────┘
     │          ┌─────────┐
     │  /pause→ │ pausing │ → paused → /resume → starting → running
     │          └─────────┘
     │ /stop
     ▼
  ┌──────────┐
  │ stopping │
  └─────┬────┘
        ▼
   ┌─────────┐  /start         ┌──────────┐
   │ stopped │ ─────────────── │ starting │ → running
   └────┬────┘                  └──────────┘
        │ /archive
        ▼
   ┌────────────┐               ┌──────────┐
   │ archiving  │ ───────────── │ archived │ (S3-offload)
   └────────────┘               └────┬─────┘
                                      │ /start (implicit unarchive)
                                      ▼
                                 ┌──────────────┐
                                 │ unarchiving  │ → running
                                 └──────────────┘

   DELETE → 'stopping' → 'deleted' (capacity released, soft-deleted)
            (eventually hard-DELETE >30d via reconciler)
```

Proposed collapse (`03-target-architecture.md`): 5 states + 3 flags.
Deferred — risky, not urgent.

## 7. Reconciler responsibilities (apps/api/src/reconciler.ts, 402 LOC, every 10 s)

```
┌──────────────────────────────────────────────────────────────────┐
│ cycle() — runs every CYCLE_MS = 10 s                              │
│                                                                    │
│  0) UPDATE hosts SET state='lost' WHERE last_heartbeat > 5min     │
│                                                                    │
│  1) UPDATE sandboxes SET state='failed-start', deleted_at=NOW()   │
│       WHERE state='provisioning' AND age > 5min                   │
│     releaseCapacity(cpu, ram, disk, GPUs) for each                │
│                                                                    │
│  2) Phantom ping: vsock dial running sandboxes; 3 misses →        │
│       failed-start + release                                       │
│       (every 5th tick for user sbxes, every tick for pool VMs)    │
│                                                                    │
│  3) UPDATE host_commands SET status='failed'                       │
│       WHERE pending >10min AND sandbox.deleted_at IS NOT NULL     │
│                                                                    │
│  3.1) UPDATE host_commands status='pending', picked_at=NULL,       │
│         attempts++  WHERE in_progress past visibility_timeout      │
│         AND attempts+1 < max_attempts   (per-op retry)            │
│       SET status='failed' if attempts exhausted                    │
│                                                                    │
│  3.2) (every 30th tick) DELETE host_commands ghost rows           │
│         WHERE sandbox_id NOT IN sandboxes (7d window)             │
│                                                                    │
│  3.3) DELETE volumes WHERE state='pending' AND age > 5min         │
│         (orphan pending sweep)                                     │
│                                                                    │
│  3.4) UPDATE volumes detach where attached_to is dead              │
│                                                                    │
│  3.45) DELETE host_commands WHERE done/failed AND age > 7d        │
│         (TTL)                                                      │
│                                                                    │
│  3.46) DELETE sandboxes WHERE deleted_at < NOW() - 30d            │
│         (hard-delete TTL)                                          │
│                                                                    │
│  3.5) Auto-lifecycle:                                              │
│         running > auto_stop_minutes → stopping                     │
│         stopped > auto_archive_days → archiving                    │
│         archived > auto_delete_days → deleted                      │
│                                                                    │
│  3.6) Continuous backup of running sandboxes (1/host/cycle)        │
│                                                                    │
│  4) Capacity reconciliation: UPDATE hosts SET cpu_allocated=       │
│        SUM(cpu) WHERE state NOT IN (failed,archived,stopped,deleted)│
│        (heals drift from leaky bookkeeping paths)                  │
└──────────────────────────────────────────────────────────────────┘
```

## 8. Hot path vs cold path inventory

```
HOT (every spawn, every exec, every poll):
  spawn handler (sandboxes.ts POST '/'):        ~150 LOC inside tx
  scheduler.schedule() / scheduleOnHost():       50 LOC + CTE
  warmPool.tryClaim():                          40 LOC + CTE
  /commands/poll (hosts.ts):                    18 LOC + CTE
  /commands/complete (hosts.ts):                120 LOC
  authenticate() (auth.ts):                     80 LOC (cached admin org)
  enqueueHostCommand:                           20 LOC
  host-agent pollLoop:                          250 LOC
  host-agent startVM/launchCH:                  200 LOC + systemd-run

WARM (per minute or less):
  reconciler.cycle():                           400 LOC
  warm-pool maintenance:                        300 LOC
  billing sampler:                              140 LOC
  webhook retry:                                170 LOC

COLD (per hour or less):
  audit_events INSERT:                          5 LOC
  templates CRUD:                               420 LOC
  webhooks CRUD:                                110 LOC
  admin ops:                                    410 LOC
```

## 9. External dependencies

| Dep | Where | Critical? | Failure mode |
|---|---|---|---|
| Cloud Hypervisor v51.1 | `/usr/local/bin/cloud-hypervisor` | YES | no spawn |
| virtiofsd v1.10.0 | `/usr/local/bin/virtiofsd` | YES | no virtio-fs share, falls back gracefully |
| Postgres 18 | localhost:5432 | YES | CP can't serve |
| Scaleway S3 | s3.fr-par.scw.cloud | YES (for archive/backup) | archive/backup only |
| systemd | host OS | YES | spawn loses cgroup isolation (still functional) |
| `ip`, `nft`, `pgrep`, `xargs`, `dd` | coreutils | YES | various host-agent ops fail |
| Bun runtime | CP box | YES | CP doesn't run |
| Go 1.22+ | for builds | NO at runtime | only build step |

## 10. Numbers that earn their keep

- **190 routes**, but 80 of those are sub-resources of `/v1/sandboxes/:id/*`. True distinct nouns: ~9 (sandboxes, volumes, snapshots, templates, hosts, webhooks, sessions/auth, billing, audit).
- **8.5k LOC API + 4k LOC host-agent** for full Daytona/E2B parity, including snapshot, archive, fork, expose, warm pool, billing, webhooks, reconciler. For comparison: Daytona OSS server core is ~30k LOC of Go.
- **19 DB tables.** Each carries weight. The DB-integrity audit (e2e-deep flows 30-33) is green: 0 ghosts, 0 orphans, 0 stuck commands, 0 insane capacity.
- **Spawn latency, warm path: ~80 ms.** Competitive vs E2B's 200-500 ms, sub-1-second goal MET.
- **Spawn latency, cold-boot via warm-pool restore_clone: ~1.0 s.** Within the sub-1-second target on the happy path; kortix-computer is ~1.5-3 s due to 8 GB CoW restore.
- **e2e-30: 28/30 green** (3 expected skips for closed signups, 0 failures on warm pool).
- **e2e-deep: 34/48** — 14 "failures" decompose to 8 fixture-cascade + 4 test-script + 2 minor real findings.

## 11. What's actually load-bearing

Three things, if they break, the product breaks:

1. **`POST /v1/sandboxes` + spawn transaction** (sandboxes.ts:228-555 +
   scheduler.ts + warmPool.ts). One advisory-locked tx covering
   cap-check → warm-claim → cold-boot placement → INSERT × N.
2. **host-agent's `startVM` + `launchCH`** (main.go:1163-1390 +
   cgroup.go). The CH spawn path with systemd-run scope. Failure here
   = no new sandboxes.
3. **Reconciler's capacity-reconciliation step** (reconciler.ts:295-330).
   Heals drift from leaky bookkeeping. Without it, host.cpu_allocated
   slowly diverges from reality and scheduler 503s falsely.

Everything else is replaceable, rewriteable, or shed-able.
