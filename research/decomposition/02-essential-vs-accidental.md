# Essential vs accidental — line-item triage

> For each thing we have: KEEP / DROP / COLLAPSE, with a one-sentence
> reason. If you disagree on any item, mark it; that's the only block
> on starting the simplification.

## Tables — 21 → 16

| Table | Decision | Why |
|---|---|---|
| `sandboxes`            | **KEEP** | the resource |
| `host_commands`        | **KEEP** | polled queue works |
| `audit_events`         | **KEEP** | required for ops |
| `billing_events`       | **KEEP** | required for invoicing |
| `webhooks`             | **KEEP** | competitive feature |
| `webhook_deliveries`   | **KEEP** | retry queue for ↑ |
| `snapshots`            | **KEEP** | user feature |
| `volumes`              | **KEEP** | user feature |
| `templates`            | **KEEP** | core abstraction |
| `hosts`                | **KEEP** | required |
| `users`                | **KEEP** | auth |
| `orgs`                 | **KEEP** | tenancy |
| `org_members`          | **KEEP** | tenancy |
| `org_invites`          | **KEEP** | onboarding |
| `api_keys`             | **KEEP** | programmatic auth |
| `user_sessions`        | **KEEP** | dashboard cookie |
| `password_resets`      | **KEEP** | account recovery |
| `sessions`             | **DROP** | renamed from `vm_shell_sessions` — confirm 0 rows + unused, then drop |
| `session_commands`     | **DROP** | 0 rows, nothing writes |
| `host_bootstrap_tokens`| **DROP** | fold into `api_keys` with `scopes: ['host_bootstrap']` |
| `token_revocations`    | **DROP** | replace with `api_keys.revoked_at` (already exists) |

Net: −5 tables → 16 total. Migration is `DROP TABLE` for the unused
ones + a 20-line one-shot to copy `host_bootstrap_tokens` rows into
`api_keys`.

## API routes — 208 → ~140

### `sandboxes.ts` (80) — split, don't shrink

The 80 routes are mostly sub-resources. They're real product surface.
Don't drop them; **split the file**:

| New file | Routes from | Purpose |
|---|---|---|
| `sandbox/lifecycle.ts` | POST /, GET /, GET /:id, DELETE /:id, /start, /stop, /pause, /resume, /fork, /clone, /migrate, /restore, /restore-from-backup, /sweep-failed | ~14 routes, the core resource |
| `sandbox/exec.ts` | /exec, /run-code, /terminal | 3 routes |
| `sandbox/files.ts` | /files/* | 10 routes |
| `sandbox/share.ts` | /share/* | 7 routes |
| `sandbox/snapshot.ts` | /snapshot, /snapshots, /snapshots/:id | 3 routes |
| `sandbox/archive.ts` | /archive, /backup, /restore-from-backup | (overlaps lifecycle — pick one home) |
| `sandbox/network.ts` | /expose, /expose/:port, /expose/revoke, /egress-policy, /ssh-keys | 5 routes |
| `sandbox/observability.ts` | /metrics, /audit search | 2 routes |

8 files, ~10-12 routes each. Same routes, much easier to navigate.

### `auth.ts` (41) — split too

| New file | Routes |
|---|---|
| `auth/identity.ts` | signup, login, logout, /me, /config, change-email, change-password, delete-account |
| `auth/sessions.ts` | session CRUD, list |
| `auth/api-keys.ts` | api-key CRUD |
| `auth/orgs.ts` | org CRUD, members, invites |
| `auth/password.ts` | reset request, reset confirm |

5 files of ~8 routes each.

### `admin.ts` + `cluster.ts` + `hosts.ts` (32 total) → **`admin.ts` + `hosts.ts` (split by audience)**

Today: three files, overlapping concerns:
- `admin.ts` — bare ADMIN_TOKEN endpoints
- `cluster.ts` — operator UI fleet mgmt
- `hosts.ts` — internal host-agent ↔ CP RPC + some admin

Reshape into two clean files:
- `admin/operator.ts` — all human-operator views (formerly cluster.ts
  + admin views in hosts.ts + admin.ts). Behind ADMIN_TOKEN or
  super-admin session. ~20 routes.
- `internal/hosts.ts` — host-agent ↔ CP RPC only. Behind
  per-host bootstrap-token auth. ~5 routes (heartbeat, commands/poll,
  commands/complete, register).

Drop `cluster.ts` filename; redistribute.

### `git.ts` (10 routes) — **DROP entirely**

Not in the brief. No customers using it. Re-adding is a 2-day task
when someone asks.

### `webhooks.ts` (10 routes) — KEEP, isolate

Move to `events/webhooks.ts` so it's clearly a sub-system.

### `sessions.ts` (9 routes) — investigate first

This is the IN-VM shell session API (terminal). Confirm it's actually
used by the dashboard's terminal feature. If used, keep; if dead code
that lost its caller, drop.

### `templates.ts` (14), `volumes.ts` (12), `webhooks.ts` (10) — KEEP

Right-sized.

**Net:** 208 → ~140 routes, 10 → ~15 files (more files, smaller each).

## TypeScript modules under `apps/api/src/`

| File | LOC | Decision | Why |
|---|---:|---|---|
| `server.ts`                | ? | KEEP | entry |
| `auth.ts`                  | ? | COLLAPSE into `auth/middleware.ts` | misnamed (this is auth MIDDLEWARE, separate from api/auth.ts which is auth ROUTES) |
| `scheduler.ts`             | 218 | KEEP | core |
| `warmPool.ts`              | 391 | KEEP | core |
| `reconciler.ts`            | 350 | KEEP | core |
| `billing.ts`               | 143 | KEEP | required |
| `migration.ts`             | ? | KEEP | feature |
| `invmAgent.ts`             | ? | KEEP | RPC plumbing |
| `sandboxProxy.ts`          | ? | KEEP | port-expose proxy |
| `webhookEmitter.ts`        | ? | KEEP if webhooks stay | |
| `snapshotSig.ts`           | ? | KEEP | snapshot signing (security) |
| `hmac.ts`                  | ? | KEEP | the expose URL signing primitive |
| `crypto.ts`                | ? | KEEP | tiny helpers |
| `hostCommandPolicy.ts`     | 80 | KEEP | the enqueue helper |
| `db/client.ts`             | 50 | KEEP | |
| `db/schema.ts`             | 415 | KEEP, prune unused tables | |
| `db/retry.ts`              | 40 | KEEP | |

The pruning happens at the `db/schema.ts` table-removal step.
Nothing to drop in this layer.

## host-agent — single file → split

See `01-inventory.md` for the proposed 16-file split. **No LOC change**,
just navigability.

## SDK — fill the gaps, don't restructure

| Namespace | State | Action |
|---|---|---|
| `dn.sandboxes.*` | mostly there | add: `clone`, `migrate`, audit search |
| `dn.volumes.*`   | **missing** | add full CRUD + attach/detach |
| `dn.snapshots.*` | partial | add list, delete |
| `dn.templates.*` | partial | add list, build |
| `dn.webhooks.*`  | missing | add full CRUD if webhooks stay |
| `dn.orgs.*`      | missing | add CRUD + member ops |
| `dn.me()`        | ✓ | |
| `dn.regions()`   | ✓ | |

Add `Sandbox` instance methods that mirror lifecycle verbs (already
there for most): `pause`, `resume`, `fork`, `clone`, `snapshot`,
`archive`, `migrate`, `restoreFromBackup`. Several exist; audit for
parity with the API.

Add `Volume` instance class: `attach(sbx)`, `detach()`, `delete()`,
`refresh()`.

## CLI — what is it today?

Let me check `apps/cli`...

```
no apps/cli/ directory
```

Right — no CLI exists yet. That's PASS D. Design: thin wrapper over the
SDK + table-rendering for list commands.

```
dn sandbox spawn --template kortix-computer
dn sandbox list
dn sandbox exec sbx_X 'python script.py'
dn sandbox stop sbx_X
dn volume create --size 10
dn volume attach vol_X --sandbox sbx_X
```

~500 LOC. Defer to its own pass.

## Verify scripts — 18 → 5

| File | Decision |
|---|---|
| `e2e-30.sh` | KEEP (golden path) |
| `e2e-deep.sh` | KEEP (bug hunt) |
| `perf-quick.sh` | KEEP |
| `perf-breakdown.sh` | KEEP if used; else drop |
| `cleanup-orphans.sh` | KEEP (ops tool) |
| `p0-features-e2e.sh` | **DROP** — superseded by e2e-30 |
| `p1-features-e2e.sh` | **DROP** |
| `p1-wave2-e2e.sh` | **DROP** |
| `p1-wave3-e2e.sh` | **DROP** |
| `p1-wave4-security-e2e.sh` | **DROP** (move security tests into e2e-deep) |
| `p1-wave5-tenant-isolation-e2e.sh` | **DROP** (same) |
| `p1-wave6-s3-archive-e2e.sh` | **DROP** (covered by e2e-30 flow 24+25) |
| `p1-wave7-continuous-backup-e2e.sh` | **DROP** if backup covered elsewhere |
| `p1-wave8-bounty-audit.sh` | **DROP** |
| `p2-hosts-and-types-e2e.sh` | **DROP** |
| `p3-virtiofs-share-e2e.sh` | **DROP** if covered by e2e-30 flow 15 |
| `PERF.md` | KEEP |
| `spec-audit.sh` | KEEP if useful |
| `stability-e2e.sh` | maybe |

Net: ~−2,500 LOC, 5 active scripts.

## What I'm NOT touching this round

- Cloud Hypervisor itself / virtiofs / KVM setup — works, leave it
- Database driver / Drizzle setup — works, leave it
- The dashboard tab structure — works, leave it
- Templates / warm-pool config — works, leave it
- S3 archive flow — works, leave it
- The cgroup work that just landed — works, leave it
- The 6 hot tables — they're hot for good reason

## The single decision blocker

You sign off on these (or push back):

1. **Drop `git.ts` + the 10 routes?** [Y/N]
2. **Drop `sessions.ts` after confirming dashboard's terminal feature
   doesn't use it?** [Y/N — if it IS used, keep but rename to
   `vm-shell.ts`]
3. **Drop `cluster.ts`, redistribute into `admin/operator.ts` +
   `internal/hosts.ts`?** [Y/N]
4. **Pause/resume → flag on stop/start?** [Y/N — see master doc Q1]
5. **Archive → orthogonal location field, not a state?** [Y/N — see Q2]
6. **Drop 4 unused tables (`sessions`, `session_commands`,
   `host_bootstrap_tokens`, `token_revocations`)?** [Y/N]

If you say YES to all, the simplification plan in
`04-simplification-plan.md` is the actionable list. If you push back
on any, I revise.

→ Continue in `03-target-architecture.md`.
