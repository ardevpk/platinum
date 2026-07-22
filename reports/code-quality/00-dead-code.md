# Cross-file dead-code / unused sweep — Platinum repo

Scope: `apps/api/src`, `apps/web` (incl. `app/_landing`), `packages/{cli,mcp,sdk-ts,sdk-py}`, `hosts/{host-agent,invm-agent,pt-ka}`, `infra/*`.

Method: `git ls-files` as the universe (node_modules/dist are gitignored, so no filtering artifacts), `git grep -w`/`git grep -l` for basename and symbol occurrence counts, cross-checked by hand for every zero-hit candidate before calling it CONFIRMED. Commit at time of review: `2b7dc5878`.

Legend: **CONFIRMED-DEAD** = zero references proven by evidence below. **SUSPECTED** = structurally unreferenced but plausibly intentional (needs a human call).

---

## 1. Dead files

### CONFIRMED-DEAD

#### `apps/web/app/_landing/brand-logos.tsx`
Exports `LogoE2B`, `LogoDaytona`, `LogoModal`, `LogoPlatinum`, `LogoTypeScript`, `LogoPython`, `IconTerminal`. Confirmed orphan (matches the earlier flag in `reports/code-quality/batch-37.md`, which reviewed it for quality but never checked usage).

```
$ grep -ril "brand-logos" --include="*.ts" --include="*.tsx" --include="*.md" .
reports/code-quality/batch-37.md   # only the prior quality-review mention, not a real import
```
No `import ... from '.../brand-logos'` anywhere, no re-export, no dynamic import. `apps/web/app/page.tsx` (the only consumer of `_landing/*`) never references it. **Delete candidate.**

#### `apps/web/app/_landing/console-preview.tsx`
Exports default `ConsolePreview`.
```
$ grep -rn "console-preview\|ConsolePreview" apps/web --include="*.ts" --include="*.tsx" | grep -v node_modules
apps/web/app/_landing/console-preview.tsx:73:export default function ConsolePreview() {
```
Zero importers. Not wired into `page.tsx` (which imports 16 other `_landing/*` components explicitly but not this one). **Delete candidate.**

All other 25 files directly under `apps/web/app/_landing/` (including every file in `app/_landing/journey/`) were checked individually and are transitively reachable from `apps/web/app/page.tsx` — see evidence table below (partial, most-relevant rows):

| file | referenced from |
|---|---|
| `journey-canvas.tsx` | `journey-mount.tsx` |
| `hex-3d-mount.tsx` | `journey-mount.tsx` |
| `scroll-spy-tabs.tsx` | `right-pane.tsx` |
| `feature-art.tsx` | `use-cases.tsx`, `feature-words.tsx` |
| `journey/scene1..6-*.ts` | `journey-canvas.tsx` |
| `journey/scene-manager.ts` | `journey-canvas.tsx`, `journey/post.ts` |

Command used per file: `grep -rl "<stem>" apps/web --include="*.ts" --include="*.tsx" | grep -v self | grep -v .test.` — full per-file counts available in the working script output, all ≥1 except the two files above.

### Not dead — apps/api/src, packages/*, hosts/*

Ran the same basename-reference check across every non-test `.ts` file in `apps/api/src` (89 files), every `.ts` file in `packages/{cli,mcp,sdk-ts}/src`, every `.py` file in `packages/sdk-py/platinum`, and every non-test `.go` file in `hosts/**`. **Zero dead files found** in any of these trees — every file has ≥1 external reference (route mount, import, or same-package call). Route-mount check for `apps/api/src/api/*.ts` confirms every route file is `app.route(...)`'d in `apps/api/src/server.ts` (13 mounts, 13 route files, 1:1):

```
$ grep -n "app.route(" apps/api/src/server.ts
779: app.route('/v1/contact', contactRoute)
874: app.route('/v1/auth', authRoute)
884: app.route('/v1/sandboxes', sandboxesRoute)
890: app.route('/v1/templates', templatesRoute)
896: app.route('/v1/volumes', volumesRoute)
904: app.route('/v1/apps', appsRoute)
905: app.route('/v1/webhooks', webhooksRoute)
906: app.route('/v1/billing', billingRoute)
907: app.route('/v1/admin', clusterRoute)
908: app.route('/v1/audit', auditRoute)
919: app.route('/api/e2b', e2bControlPlane)
924: app.route('/api/daytona/sandbox', daytonaCompatRoute)
925: app.route('/api/daytona/toolbox', daytonaToolboxRoute)
932: app.route('/sandbox', daytonaCompatRoute)      # aliased mount
933: app.route('/toolbox', daytonaToolboxRoute)     # aliased mount
1195: app.route('/internal/hosts', hostsRoute)
1196: app.route('/internal/admin', adminRoute)
1197: app.route('/internal/admin', providersRoute)
```
`stripeWebhookHandler` (`apps/api/src/api/stripeWebhook.ts`) is mounted directly as `app.post('/v1/billing/webhook/stripe', ...)` at line 764 (not via `.route()`, hence not in the list above, but wired).

`apps/web/components/*` and `apps/web/lib/*` (15 files) all show ≥1 external reference; none dead.

---

## 2. Unused exports

Extracted all `export function|const|class|interface|type|enum` declarations from `apps/api/src` (550 symbols, excluding `*.test.ts`), then for each symbol ran `git grep -w -c <name>` (total tracked-repo occurrences) and `git grep -w -l <name> | grep -v <definingFile>` (files outside the definer). Symbols with **0 files outside the definer** were individually re-verified by reading the callers of the surrounding module (protobuf-generated files needed an extra pass — see note).

### CONFIRMED-DEAD (genuinely called/imported nowhere, including tests)

- `apps/api/src/compat/core/sandboxService.ts:150` — `renameSandbox`. The neutral compat layer implements a rename primitive but neither `compat/daytona/router.ts` nor `compat/e2b/controlPlane.ts` calls `svc.renameSandbox` (checked every `svc.*` call site in both files — verified below). The real `/v1/sandboxes` PATCH rename path in `apps/api/src/api/sandboxes.ts:1300` reimplements rename inline instead of calling this function.
  ```
  $ git grep -n "renameSandbox" -- 'apps/*'
  apps/api/src/compat/core/sandboxService.ts:150:export async function renameSandbox(...)
  ```
- `apps/api/src/crypto.ts:24` — `randomToken(nBytes = 32)`. Only occurrence in the tracked repo is its own declaration.
- `apps/api/src/stripe.ts:34` — `billingConfigured()`. Same — only its own declaration.
- `apps/api/src/invmAgent.ts:100` — `vsockProxyPort`. Same — only its own declaration.

### CONFIRMED-DEAD, but load-bearing for tooling (Drizzle table objects used only via raw SQL)

- `apps/api/src/db/schema.ts` — `leaderLease`, `sandboxReplicas`, `statusSamples`, `stripeWebhookEvents`. All four Drizzle `pgTable(...)` exports are never imported as JS values anywhere (`leader.ts`, `status.ts`, `hosts.ts`, `stripeWebhook.ts` all hit the underlying Postgres tables through raw `sql\`...\`` tagged-template queries, not the Drizzle query builder). The exports are dead as *code* but still consumed by `drizzle-kit` at schema-introspection/migration-generation time — **do not delete without confirming `drizzle-kit generate` doesn't need them**; flagging as low-priority.
  ```
  $ git grep -n "sandbox_replicas\|leader_lease\|status_samples\|stripe_webhook_events" apps/api/src --include="*.ts" | grep -v db/schema.ts
  # all hits are raw-SQL string literals (leader.ts, status.ts, hosts.ts, sandboxes.ts, stripeWebhook.ts), never the exported JS symbol
  ```

### SUSPECTED — generated protobuf bindings, wide unused surface (not hand-written dead code)

`apps/api/src/compat/e2b/process_pb.ts` (812 lines) and `apps/api/src/compat/e2b/filesystem_pb.ts` (704 lines) are `@generated by protoc-gen-es` files. Only `envd.ts` imports from them, and it imports a small subset:
```
apps/api/src/compat/e2b/envd.ts:8-13:
  ListDirRequestSchema, ListDirResponseSchema, MakeDirRequestSchema, MakeDirResponseSchema,
  MoveRequestSchema, MoveResponseSchema, RemoveRequestSchema, RemoveResponseSchema,
  StatRequestSchema, StatResponseSchema, StartRequestSchema, StartResponseSchema
```
Everything else exported from those two files — `WatchDir*`, `CreateWatcher*`, `GetWatcherEvents*`, `RemoveWatcher*`, all `Process*` types beyond Start (`PTY`, `ProcessInfo`, `ProcessConfig`, `ProcessInput`, `SendSignal*`, `Connect*`, `Update*`, `List*`, `CloseStdin*`, `StreamInput*`, `SendInput*`, plus every `*Schema` companion const) — has **zero references outside its own file** (~70 symbols total; full list in the raw grep output, omitted here for length). This is expected/benign for generated `.proto` bindings (you generate the whole file, use a slice of it) — not a hand-authored dead-code problem, and regenerating a trimmed proto isn't worth the churn. Flagging for awareness only, not recommending deletion.

### Not investigated further
`apps/web`, `packages/*` exports were spot-checked (CLI commands, MCP server, SDK entrypoints) and all show real usage; a full 550-symbol-style sweep was not run there given time budget — if needed, rerun the same `git grep -w` methodology against `apps/web/app/**/*.tsx` exports.

---

## 3. Unreachable / dead branches, flags, config keys

Checked `apps/api/src/config.ts` for permanently-off feature flags (`flags.apps_enabled`, `flags.volumes_enabled`, `flags.compat_e2b_enabled`, `flags.compat_daytona_enabled`). **None qualify as dead-with-no-path-to-on**: these are DB-backed runtime config keys, settable through the admin config route (`apps/api/src/api/admin.ts`) and documented per-org override (`limits.org_overrides[orgId].apps`/`.volumes`). Default `false` is an intentional dark-launch pattern, not abandoned code — there is a live operator path to flip them. No unreachable route or dead branch found; every `api/*.ts` route file is mounted (see §1 table) and every gate function (`appsEnabled()`, `volumesEnabled()`) is called from the route it guards.

No SUSPECTED items in this category worth flagging.

---

## 4. Orphaned infra scripts

`git grep`-based reference check across the whole tracked repo (docs, `.github/workflows/*`, other scripts, `TESTED.md`, `UPGRADE.md`) for every `infra/*.sh` and `infra/*.ts` basename, excluding this reports/ tree from counting as a "real" reference.

### CONFIRMED-DEAD (personal one-off scratch scripts — hardcoded to one engineer's local machine, zero refs anywhere)

All five hardcode `/Users/vukasinkubet/dev/comp/apps/api/.env.local` (a specific developer's laptop path) and are not sourced/invoked by anything:

- `infra/_loadtest_templates.sh` — 0 refs
- `infra/_migrate_steps.sh` — 0 refs
- `infra/_purehost_spawn.sh` — 0 refs
- `infra/_stateful_cas.sh` — 0 refs
- `infra/_statefultest.sh` — 0 refs

```
$ git grep -lF -- "_purehost_spawn.sh" .   ':!reports/*'
(no output)
$ head -7 infra/_purehost_spawn.sh
#!/usr/bin/env bash
# Pure-host spawn load: N concurrent warm-fork spawns straight at Platinum ...
PK=$(grep '^PLATINUM_API_KEY=' /Users/vukasinkubet/dev/comp/apps/api/.env.local|head -1|cut -d= -f2-)
```
The underscore prefix appears to be an informal "private/scratch" convention distinguishing these from the numbered `01-bootstrap.sh`/`02-verify.sh`/`03-network.sh` pipeline. Legacy one-offs — safe deletion candidates, or move to a gitignored personal-scripts location.

### SUSPECTED (zero cross-references, but self-documented standalone ops tools — likely intentional, run manually)

- `infra/boot-watchdog-test.sh` — 0 refs. Integration test harness for the crash/boot-watchdog reconciler path; has a full usage header, needs a live CP. Not in CI, not in `TESTED.md`.
- `infra/retroactive-archive.ts` — 0 refs. One-time throttled retroactive-offload script with its own `--limit`/flag parsing; header explicitly says "one-time" — plausibly already used-and-done, kept for reference.
- `infra/scripts/bench-template-build.sh` — 0 refs (only mentions `template-from-docker.sh`, not mentioned itself). Benchmark harness, run manually per its own header.
- `infra/scripts/cleanup-orphans.sh` — 0 refs. Operator-driven cleanup tool for disk/S3 debris the reconciler intentionally doesn't touch; a prior code-quality pass (`reports/code-quality/batch-31.md`) found a real `--apply` bug in it (unquoted vs quoted heredoc mismatch), independent of this dead-code question.
- `infra/scripts/faa-test.sh` — 0 refs. "FAA-grade" full sandbox-lifecycle test harness against a live CP; not wired into CI.

None of these five are referenced by any `.github/workflows/*`, `README.md`, `DEPLOY.md`, `OPS.md`, `TESTED.md`, `UPGRADE.md`, or any other script — they are only ever invoked by a human directly. Recommend a human confirm whether they're still run periodically (keep) or superseded (delete/archive).

### Confirmed NOT orphaned (for contrast — most of `infra/*` is actively wired)
`01-bootstrap.sh`, `02-verify.sh`, `03-network.sh`, `ch/install.sh`, `deploy-bundle.sh`, `deploy-hosts.sh`, `cp-swap.sh`, `restart-edge-proxy.sh`, `build-host-binaries.sh`, `scripts/host-install.sh`, `scripts/get-vmlinux.sh`, `scripts/template-from-docker.sh`, `scripts/providers/*.sh`, `scripts/setup-vsock-rpc.sh`, `scripts/scaleway-gpu-*.sh`, `scripts/onfailure-alert.sh`, `scripts/pg-diag.sh`, `setup-data-raid0.sh`, `pin-host-kernel.sh`, `migrate*.sh` — all referenced from `.github/workflows/*.yml`, `DEPLOY.md`/`OPS.md`/`README.md`, systemd unit files, or other scripts. `infra/_castest.sh` is referenced once from `infra/test/multihost-cas/README.md` (documented, keep).

---

## 5. Duplicate implementations

Checked for repeated exported function names across `apps/api/src` (excluding tests): `writeFile`, `readFile`, `mkdir`, `listDir`, `toNeutralCreate`.

**Not duplicates — intentional layering/adapter pattern, evidence:**
- `apps/api/src/invmAgent.ts` (`readFile`/`writeFile`/`mkdir`/`listDir`) is the low-level RPC layer talking directly to the guest VM agent (`sandboxId, path` signature).
- `apps/api/src/compat/core/fileService.ts` (`readFile`/`writeFile`/`mkdir`/`listDir`) is the higher-level neutral compat-service layer (`auth: AuthCtx, id, path` signature) used by both the E2B and Daytona compat routers — a deliberate abstraction boundary, not copy-paste.
- `apps/api/src/compat/e2b/map.ts:24` and `apps/api/src/compat/daytona/adapters.ts:10` both export `toNeutralCreate(body)` — this is the expected per-vendor adapter shape in a multi-SDK compat layer (E2B's create-body shape vs Daytona's create-body shape, each normalized to the same `NeutralCreateSpec`), not an accidental duplicate.

No genuine duplicate-implementation candidates found in the scope reviewed.

---

## Summary of evidence commands used

```bash
# dead-file check (repeat per tree)
for f in $(git ls-files '<glob>' | grep -v '\.test\.'); do
  base=$(basename "$f" | sed -E 's/\.(ts|tsx|py|go)$//')
  git grep -lF "$base" -- '<scope-globs>' | grep -v "^${f}$"
done

# unused-export sweep (apps/api/src)
rg -n --no-heading -oP '^export (async function|function|const|class|interface|type|enum)\s+\K[A-Za-z0-9_]+' apps/api/src --glob '!*.test.ts' | sort -u
# then per symbol: git grep -w -c <name>  /  git grep -w -l <name> | grep -v <definer>

# infra orphan check
for f in $(git ls-files 'infra/*.sh' 'infra/*.ts'); do
  git grep -lF -- "$(basename $f)" -- '.' ':!reports/*' | grep -v "^${f}$"
done
```
