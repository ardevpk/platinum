# Simplification plan — actionable steps

> Numbered passes. Each ships independently. Each preserves e2e-30.sh
> at 28/30 throughout. No half-merged states.

## PASS A — DB & route consolidation  (~1 day, low risk)

### A.1 — Drop dead tables (≤ 30 min)

```sql
-- after confirming 0 rows + no writes in last 24h
DROP TABLE session_commands;       -- 0 rows, no writers
DROP TABLE token_revocations;      -- replaced by api_keys.revoked_at (already exists)

-- migrate host_bootstrap_tokens → api_keys with scope tag, then drop
INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name, created_at)
  SELECT id, org_id, prefix, hash, '["host_bootstrap"]'::jsonb, label, created_at
    FROM host_bootstrap_tokens;
DROP TABLE host_bootstrap_tokens;

-- confirm `sessions` is unused (in-VM shell session table, not user_sessions)
SELECT count(*) FROM sessions WHERE created_at > now() - interval '7 days';
-- if 0: DROP TABLE sessions;
```

Code follow-ups:
- `apps/api/src/db/schema.ts`: remove the dropped pgTable declarations
- `apps/api/src/api/cluster.ts`: update host_bootstrap creation to write
  to api_keys with `scopes:['host_bootstrap']`
- `apps/api/src/auth.ts`: token-validate path checks for the scope
  on bootstrap-token requests

**Verification:** `e2e-30.sh` passes; `grep -r "host_bootstrap_tokens|session_commands|token_revocations" apps/` returns nothing.

**LOC delta:** −150 (schema + handlers + drizzle relations).

### A.2 — Drop `git.ts` (≤ 10 min)

```bash
git rm apps/api/src/api/git.ts
# remove the route mount in server.ts
```

**LOC delta:** −600 (the file + scattered helpers).

### A.3 — Investigate + drop `sessions.ts` if dead (~30 min)

```bash
grep -rn "v1/sessions\|/sessions/" apps/web/dashboard.html packages/sdk-ts
# if no references found → drop sessions.ts + the `sessions` table
# if used (terminal feature): rename to vm-shell.ts, document, keep
```

**Outcome:** either ≤ 0 LOC change (renamed) or −400 LOC (dropped).

### A.4 — Split `sandboxes.ts` (80 routes → 8 files) (~3 hours)

Mechanical move. Each new file `export const route = new Hono<...>()`,
mounted in `server.ts` at the same path. No route changes; pure
re-organization.

Order matters — the file's order of `.post()` chains is
significant for some matchers (e.g. `/sweep-failed` MUST be before
`/:id`). Preserve order within each new file.

**Verification:** every old curl path returns the same HTTP code +
body as before. `verify/e2e-30.sh` passes.

**LOC delta:** 0 (pure split).

### A.5 — Consolidate `admin.ts` + `cluster.ts` + `hosts.ts` admin pieces (~2 hours)

- New `apps/api/src/api/admin/operator.ts` ← operator views
- New `apps/api/src/api/internal/hosts.ts` ← host-agent RPC only
- Delete `cluster.ts`. Move its content.
- Slim `hosts.ts` to just the 3 RPC endpoints (heartbeat,
  commands/poll, commands/complete, register).

**LOC delta:** −200 (deduped helpers).

### PASS A totals

- **LOC:** ~−950
- **Files:** sandboxes.ts split (+7), cluster.ts dropped (-1),
  git.ts dropped (-1), admin/ folder structure (+2), net (+7)
- **Tables:** −4 (sessions, session_commands, host_bootstrap_tokens,
  token_revocations)
- **Routes:** −20 ish (drop git, drop sessions if dead, drop duplicate
  admin routes)
- **Verification:** e2e-30 28/30, e2e-deep 36/47 (no regressions)

---

## PASS B — host-agent split  (~1 day, low risk)

### B.1 — Move structurally identifiable sections to new files

In Go this is just moving funcs across `package main` files. No
import changes within `package main`. Order of operations:

```
hosts/host-agent/cmd/host-agent/
├── main.go              (keep: main, init helpers)
├── vm_lifecycle.go      (startVM, stopVM, stopVMKeepDisk, watchCHExit)
├── vm_restore.go        (restoreVM, restoreClone, snapshotVM, snapshotTemplate, patchSnapshotConfig)
├── vm_pause.go          (pauseAndSave, loadAndResume, stopSnapMeta)
├── net_tap.go           (setupTAP, teardownTAP, allocIP, releaseIP, ipMu)
├── net_egress.go        (applyEgressPolicy, egressChainName, nft helpers)
├── storage_volume.go    (createVolume, attachVolume, detachVolume, deleteVolumeFile)
├── storage_share.go     (startVirtiofsd, killVirtiofsd)
├── runtime_cgroup.go    (launchCH, initLaunchMode)
├── runtime_gpu.go       (initGPUPool, claimGPUs, releaseGPUs, detectGPUs)
├── runtime_recovery.go  (recoverRunningVMs, recoverOneFromDisk)
├── runtime_reaper.go    (sweepOrphanCH, sweepOrphanTaps, killOrphanCHForJail)
├── runtime_ksm.go       (tuneKSM)
├── cmd_poll.go          (pollLoop, heartbeatLoop, register)
├── cmd_handlers.go      (the case dispatch + per-op funcs)
├── s3_archive.go        (archive/unarchive ops)
└── proxy_vsock.go       (vsock RPC proxy)
```

Single `package main`, files split by concern. `go build` validates.

**Verification:** e2e-30 passes; `journalctl -u daytonah-host-agent`
shows no new errors after binary swap.

**LOC delta:** 0 (pure split).

### B.2 — While we're in there, dedupe identical CH-spawn code

`startVM`, `restoreClone`, `restoreVM`, `loadAndResume` all do:
- assemble args
- launch via launchCH
- chLog = openLogShared(...)
- cmd.Stdout = chLog
- cmd.SysProcAttr = setpgid
- cmd.Start()
- vms[sbxId] = &vmEntry{...}
- go watchCHExit(sbxId, cmd)
- wait for apiSock

Extract one helper: `spawnCH(sandboxID, jailDir, args, cpu, ramMb,
extras…) (*vmEntry, error)` that handles all of it. ~120 LOC saved
across 4 sites.

**LOC delta:** −120.

### PASS B totals

- **LOC:** −120 (after dedup)
- **Files:** 2 → 17
- **Behavior:** unchanged
- **Win:** navigation, test surface, future PRs touch one file not the whole thing

---

## PASS C — state machine reduction  (~2 days, MEDIUM risk)

### C.1 — Add new columns (~30 min)

```sql
ALTER TABLE sandboxes ADD COLUMN transitioning boolean NOT NULL DEFAULT false;
ALTER TABLE sandboxes ADD COLUMN target_state text;
ALTER TABLE sandboxes ADD COLUMN archive_location text;
ALTER TABLE sandboxes ADD COLUMN keep_memory boolean NOT NULL DEFAULT false;
```

ALTER ADD with constant defaults → instant on PG ≥ 11. Zero downtime.

### C.2 — Dual-write phase (~1 day)

Update the code to set BOTH old and new shape:

- `state = 'provisioning'` → ALSO write `transitioning=true, target_state='running'`. Eventually we'll just write `state='pending'` (later collapse step).
- `state = 'starting'` → also write `transitioning=true, target_state='running'` while `state` stays 'starting'.
- `state = 'archiving'` → ALSO write `target_state='stopped', transitioning=true` while still keeping `state='archiving'` until C.3 collapses.
- Etc.

Old API readers still see the 12-state model. New readers can use the
flag.

### C.3 — Migrate the SDK + dashboard to read new shape (~2 hours)

Update SDK:
```ts
type SandboxState = 'pending' | 'running' | 'stopped' | 'failed' | 'deleted';

interface Sandbox {
  state: SandboxState;
  transitioning: boolean;     // true during any verb-in-flight
  targetState?: SandboxState; // what the in-flight op aims for
  archiveLocation?: string;   // null = on host; set = offloaded
  keepMemory: boolean;
}
```

Update dashboard to display: "starting…" when
`state==='pending' && target_state==='running'`, "stopping…" when
`state==='running' && transitioning && target_state==='stopped'`, etc.

### C.4 — Collapse old state values (~4 hours)

Now that consumers don't care about the transient states, the DB can
collapse:

```sql
-- one-shot: collapse to the 5-state model
UPDATE sandboxes SET state = 'pending', transitioning = true, target_state = 'running'
  WHERE state IN ('provisioning', 'starting');
UPDATE sandboxes SET state = 'running', transitioning = true, target_state = 'stopped'
  WHERE state = 'stopping';
UPDATE sandboxes SET state = 'stopped', archive_location = archive_s3_key, transitioning = false
  WHERE state = 'archived';
UPDATE sandboxes SET state = 'stopped', archive_location = archive_s3_key, transitioning = true, target_state = 'stopped'
  WHERE state = 'archiving';
UPDATE sandboxes SET state = 'stopped', transitioning = true, target_state = 'running'
  WHERE state IN ('unarchiving', 'pausing');
UPDATE sandboxes SET state = 'stopped', keep_memory = true
  WHERE state = 'paused';
UPDATE sandboxes SET state = 'failed', transitioning = false
  WHERE state = 'failed-start';
```

Update scheduler/reconciler/spawn handlers to only write the new
states. Reconciler's capacity-exclude set becomes
`('failed', 'stopped', 'deleted')`.

### C.5 — Drop the old archive_s3_* columns (~30 min)

`archive_s3_bucket, archive_s3_key, archive_s3_etag, archived_size_bytes`
fold into `archive_location` (parsed back when needed). Save 4 columns.

### PASS C totals

- **LOC:** ~−400 (less branching in handlers, simpler reconciler, simpler dashboard state badges)
- **States:** 12 → 5
- **Columns added:** 4 small
- **Columns removed:** 4 archive_*
- **Risk:** medium — touches reconciler + scheduler + complete handler
- **Mitigation:** dual-write phase lets us roll back without data loss

---

## PASS D — SDK + CLI fill-in  (~1 day, low risk)

### D.1 — SDK gaps (~3 hours)

```ts
// in packages/sdk-ts/src/index.ts

dn.volumes.create(opts: { sizeGb, sandboxId?, hostId?, mountPath? })
dn.volumes.list()
dn.volumes.get(id)
dn.volumes.delete(id)
// instance class:
volume.attach(sandboxId, mountPath?)
volume.detach()

dn.snapshots.list({ sandboxId? })
dn.snapshots.delete(id)
dn.snapshots.get(id)

dn.templates.list()
dn.templates.build(opts: { fromImage, ... })

dn.webhooks.create({ url, events })
dn.webhooks.list()
dn.webhooks.delete(id)
dn.webhooks.deliveries(id, { status?, limit? })

dn.orgs.list()
dn.orgs.create({ name })
dn.orgs.members(id)
dn.orgs.invite(id, { email, role })

// Sandbox class additions:
sandbox.clone()                       // already? check
sandbox.migrate({ targetHostId })
sandbox.restoreFromBackup()
sandbox.audit({ limit? })
```

**LOC delta:** ~+200 (additions, no shrinkage).

### D.2 — CLI from scratch (~5 hours)

`apps/cli/src/index.ts`. Use commander.js or yargs. ~500 LOC for full
parity with the SDK.

```bash
dn auth login
dn auth logout
dn sandbox spawn --template kortix-computer --cpu 4 --ram 8192 --disk 4
dn sandbox list
dn sandbox get sbx_X
dn sandbox exec sbx_X 'python script.py'
dn sandbox stop sbx_X
dn sandbox start sbx_X
dn sandbox snapshot sbx_X
dn volume create --size 10
dn volume attach vol_X --sandbox sbx_X --mount /data
dn template list
```

Distribute as a Bun-compiled standalone binary (bun build --compile).

**LOC delta:** +500 net new.

---

## Cumulative impact

| Pass | Risk | Days | LOC Δ | Files Δ | Tables Δ | Notes |
|---|---|---|---:|---:|---:|---|
| A — DB + routes | LOW | 1 | −950 | +5 | −4 | mechanical mostly |
| B — host-agent split | LOW | 1 | −120 | +14 | 0 | navigation win |
| C — state machine | MED | 2 | −400 | 0 | 0 | data migration; reversible |
| D — SDK + CLI | LOW | 1 | +700 | +CLI | 0 | net add — but fills the gap |
| **TOTAL** | | **5** | **−770** | +19 net | **−4** | functional parity preserved |

After: ~7,700 LOC API, ~3,750 LOC host-agent, ~16 tables, ~140 routes,
5 states. Same product, smaller surface.

## How we sequence on the calendar

Day 1: PASS A — dropTables, drop git.ts, investigate sessions.ts
Day 2: PASS A — split sandboxes.ts + consolidate admin
Day 3: PASS B — host-agent split + helpers dedup
Day 4-5: PASS C — state machine, dual-write phase + cutover
Day 6: PASS D — SDK fill-in + CLI
Day 7: documentation pass, operator runbook, final e2e

If you sign off, I start Day 1 with PASS A.1 (the 30-min table drops)
as a reversible proof of method.

→ End of decomposition docs. Awaiting Vukasin sign-off.
