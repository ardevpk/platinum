# Platinum — Code-Quality Improvement Map

**Scope:** maintainability & health only (NOT prod-readiness or security). Synthesized from 53 per-file review batches (`batch-00.md` … `batch-52.md`) + the cross-file dead-code sweep (`00-dead-code.md`). Repo @ commit `2b7dc5878`, ~83k LOC / 358 files.

**How to read this:** every finding is evidence-backed with `file:line`. The roadmap at the end is the execution order. Deletions in §5 marked SAFE were re-verified by grep in this pass; two batch claims were corrected (noted inline).

---

## 1. Executive Summary

### Overall health grade: **B−**

The codebase is **healthier than its size suggests**. The dominant pattern across all 53 batches: *small, single-purpose files with load-bearing "why" comments are the norm* (~70% of reviewed files rated clean/ok). Debt is **concentrated, not diffuse** — it lives almost entirely in a dozen giant god-files and a recognizable set of copy-paste patterns, while the leaf modules, tests, and utilities are genuinely well-factored. There is **almost no marked debt** (near-zero TODO/FIXME/HACK across the whole tree) and **very little truly dead code**.

What keeps it from a B/B+: the 12 files over 1000 lines contain multiple 500–1300-line god-functions that fuse 8–28 unrelated concerns, and the same 5–6 duplication patterns recur across dozens of files. Neither is a correctness problem today — it's a *velocity and blast-radius* problem: these files are where changes are risky and reviews are hard.

Grade rubric: logic quality A−, file/function granularity C, duplication discipline C+, dead-code hygiene A−, boundary/typing discipline B−.

### The 5 biggest structural problems

1. **`apps/web/app/dashboard/page.tsx` — 6505 lines, ~90 functions in one module.** The single largest structural liability. God-components (`Sandboxes()` alone is ~410 lines fusing fetch/poll/sort/paginate/6 mutations/full JSX). Acknowledged debt in `apps/web/AGENTS.md` as a pending redesign. (batch-00)

2. **God-functions that are really undecomposed state machines.** `handle()` in host-agent `main.go` (~1300-line 28-case switch, batch-01); `cycle()` in `reconciler.ts` (~1236 lines, ~24 concerns as numbered comments, batch-04); `POST /` sandbox-create in `sandboxes.ts` (~580 lines, batch-03); `POST /:id/heartbeat` (~510 lines) + `/commands/complete` (~380 lines) in `hosts.ts` (batch-06). These are single functions doing 8–28 jobs with shared mutable locals across branches.

3. **Copy-paste route/handler scaffolding at scale.** The "template build" flow is duplicated 4× in `templates.go` (batch-13) and 6× in `templates.ts` (batch-08); the `try/catch → fail()` wrapper is repeated per-handler in 4+ compat route files (batches 21, 28); the "resolveSandbox → withRecovery → toolError" glue repeats across 13 MCP tool handlers (batch-07). Hundreds of lines that a single combinator would delete.

4. **Hand-rolled protocol/transport code inlined into callbacks.** Raw HTTP/1.1 chunked-decode + frame-stripping state machines live inside `Bun.serve` socket callbacks (`server.ts:1533-1598`, batch-05) and `sandboxProxy.ts:443-705` (batch-12), and every invmAgent RPC op is hand-forked into "local vsock" vs "via-proxy" bodies (batch-12). Real, testable protocol logic masquerading as glue code.

5. **`any`-laundering at typed boundaries.** A typed `Hono<{Variables:{auth}}>` is declared then defeated by `(c: any, next: any)` + `c.get('auth') as AuthCtx` everywhere (batch-05); `ws.data as any` a dozen times; `guestExec` returns `(any, error)` forcing compensating coercion helpers across 5+ Go call sites (one such coercion already caused a real bug, batch-19). The type system is repeatedly *told* rather than *asked* at exactly the security/transport boundaries where it matters most.

### The 5 highest-leverage code-judo moves

1. **`handle()` → `map[string]cmdHandler` dispatch table** (host-agent `main.go`). Collapses a 1300-line switch into a per-domain handler file set; deletes the shared-mutable-locals hazard entirely. (batch-01)

2. **Extract `finishTemplateBuild()` / `runTemplateFromDockerScript()` helpers.** Kills the 4×-in-`templates.go` + 6×-in-`templates.ts` build duplication — the single largest LOC cut available, ~300+ lines. (batches 08, 13)

3. **`cycle()` → `reconciler/` directory of small named functions.** ~24 concerns become ~24 files; `cycle()` becomes ~30 lines of sequential calls. Pattern already half-done (7 of 24 extracted). (batch-04)

4. **One `guarded(handler)` / `errorBoundary` combinator for compat routes.** Deletes the repeated `try/catch → fail()` wrapper across `controlPlane.ts` (8×), `toolbox.ts` (12×), and makes "forgot error handling" structurally impossible. (batches 21, 28)

5. **`guestExec` returns typed `guestResp` struct, not `any`** (host-agent `vsockclient.go`). Deletes `exitCodeOf`/`asString` coercion helpers and every `map[string]any` cast at 5+ call sites; closes a bug class that already bit prod once. (batch-19)

---

## 2. Giant-File Decomposition Plan

Every file >1000 lines, ranked by pain (size × concern-count × change-frequency). Verified line counts.

### Tier 1 — decompose first (highest pain)

**`apps/web/app/dashboard/page.tsx` — 6505 lines** (batch-00)
- Split into a `dashboard/` directory: one file per top-level tab component (`Sandboxes.tsx`, `Templates.tsx`, `Cluster.tsx`, `Webhooks.tsx`, `ApiKeys.tsx`, `Volumes.tsx`, `Apps.tsx`), plus `dashboard/primitives.tsx` (Modal, Drawer, Pager, useSorted — already clean) and `dashboard/App.tsx` (shell + tab routing).
- Replace `App()`'s 14-branch if/else tab dispatch (`6423-6461`) with a declarative `TABS` route table + `resolveTab()`. Fold the 3× copy-pasted "flag disabled → bounce to #sandboxes" guard into it.
- Extract `isOrgManager(me)` predicate (the role check copy-pasted 5× at `6453,6454,6488,6491,5466`) into the shared module; compute once, pass down.
- Split each god-component into `useXData` + `useXActions` hooks + pure composition. `Sandboxes()` (`1661-2059`) is the template: `useSandboxesData` + `useSandboxActions`.

**`hosts/host-agent/cmd/host-agent/main.go` — 4003 lines** (batch-01)
- `handle()` (`1504-2804`, 28-case switch) → `map[string]cmdHandler` dispatch, each case in a per-domain file: `commands_sandbox.go`, `commands_template.go`, `commands_snapshot.go`, etc.
- Extract `finishTemplateBuild(...)` from the 4 near-identical `template.build_from_{spec,context,git,image}` cases (`2446-2582`).
- Collapse the 3 hand-rolled per-sandbox transient stores (`pendingEnvVars`, `skipVirtiofsForSandbox`, `bootRetrying`, `287-409`) into one generic `sandboxScratch[T]`.
- Collapse the 5 copy-pasted background-sweep goroutines in `main()` (`692-801`) into one `every(name, interval, fn)` helper.
- Move the misplaced `str`/`asStringSlice`/`shellArgs`/`jsonStr`/`ulidShort` helpers (used only by `templates.go`) out of `main.go`; rename `ulidShort` (it's `UnixNano()%1e9`, not a ULID).

**`apps/web/app/admin/admin-app.tsx` — 3187 lines** (batch-02)
- *Constraint:* `apps/web/AGENTS.md` documents this as a deliberate verbatim `@ts-nocheck` port with an explicit "don't convert piecemeal" instruction. The one-file/htm/no-types macro shape is planned. Do the below only as part of a sanctioned rewrite, not piecemeal.
- The real win: extract one `<AsyncTable>` component. ~10 view components (`CommandsTab`, `SandboxesTab`, `AuditView`, `EventsView`, `BillingView`, `TopOrgsView`, `OrgsView`, `InvitesTab`, +inline) repeat an identical loading/error/empty/table branch verbatim — ~250-350 lines deleted, each future list view shrinks to ~15 lines.

**`apps/api/src/api/sandboxes.ts` — 2975 lines** (batch-03)
- `POST /` create handler (`638-1216`, ~580 lines) → pipeline: `resolveRuntimeAndTemplate()` → `resolveSpec()` → `resolveRegionAndGpu()` → `spawnInTransaction()` → `runPostSpawnEffects()`.
- Alias `/:id/pause` to the `/:id/stop` handler (`1942-1966` is a byte-for-byte copy of `2594-2609`, and is missing `/stop`'s `wait_for_state` support as a result — a latent bug).
- Extract `unarchiveAndRepick(sbx, auth)` (duplicated `2007-2047` vs `2636-2669`).
- Extract shared env-injection-into-argv (`1355-1366` vs `2556-2569`).
- Route the hand-rolled path-traversal checks (`1405-1523,1767-1778`) through the existing `sanitiseGuestPath()`.
- Delete the disabled virtio-fs share feature: `shareDispatch` (`586-621`) + 6 commented-out `/share/*` registrations (`1687-1701`) — ~90 lines of inert code (see §5).

**`apps/api/src/reconciler.ts` — 2068 lines** (batch-04)
- `cycle()` (`113-1349`, ~1236 lines, ~24 concerns) → `reconciler/` directory: `hostHeartbeat.ts`, `hostFailover.ts`, `phantomRunning.ts`, `commandHygiene.ts`, `volumeHygiene.ts`, `ttlSweeps.ts`, `autoLifecycle.ts`, `diskPressure.ts`, `hostAutoDrain.ts`, `backups.ts`, `capacity.ts`. `cycle()` collapses to ~30 lines of sequential calls. (7 of 24 concerns are already extracted — follow that pattern.)
- Extract `sweepAuditRetention()`, `sweepSoftDeletedSandboxes()`, `sweepFailedStartTTL()`, `sweepDeprecatedTemplates()` from the cadence-gated block (`735-826`).
- Hoist the ~15 `await import('./hostEvents'|'./scheduler'|'./db/schema')` dynamic imports to static top-level (unless a real cycle exists — then document it once).
- *Spaghetti evidence:* two unrelated concerns both labeled step "3.6" (`1004` and `1267`) — proof of hand-insertion without renumbering.

### Tier 2 — decompose next

**`apps/api/src/server.ts` — 1750 lines** (batch-05)
- Extract host-installer bundle generation (`149-651`, incl. a 315-line bash script built via JS template-literal concat) to `src/routes/installBundle.ts`; move the bash body to a real `.sh.tmpl` file.
- `Bun.serve({fetch})` (`1358-1489`) → ordered array of edge matchers + one shared `resolveUpgrade()` helper (upgrade logic duplicated at `1420-1425` & `1450-1455`).
- Pull the inline HTTP/1.1-upgrade parser + frame-stripper (`1533-1598`) into a typed `VsockPtyFrameParser` state machine (unit-testable off-socket).
- Extract a `featureGate(key)` middleware factory (the `cfgBool(...) ? next() : 404` gate is copy-pasted ~10×, `889-933`).

**`apps/api/src/api/hosts.ts` — 1642 lines** (batch-06)
- `POST /:id/heartbeat` (`498-1007`, ~510 lines, 8+ jobs) → `mergeHeartbeatMetadata`, `detectStaleOwnedSandboxes`, `reapPhantomSandboxes`, `computeReapableDisk`, `computeWarmSet`, `computeOrphanTemplates`, `computeTemplateManifests`; route becomes orchestration only.
- `POST /:id/commands/complete` (`1057-1436`, ~380 lines) → explicit op-keyed handler table (in-transaction + post-commit), not cascading ifs.
- Collapse the double import of the `hosts` table (`hosts` + `hosts as hostsTable`, line 7).

**`hosts/host-agent/cmd/host-agent/snapshot.go` — 1361 lines** (batch-07)
- Extract `materializeSnapshotClone(...)` — the reflink→patchConfig→write→symlink recipe is triplicated (~150 lines) across `restoreVM` clone branch (`260-312`), non-clone branch (`313-391`), and `restoreClone` (`736-780`), and has already drifted between copies.
- Extract `postCloneNetworkingHandshake` (duplicated `470-499` vs `870-934`).
- Decompose `restoreVM` (~325 lines) and `restoreClone` (~237 lines) along the seams: `prepJailDir` / `loadSnapshotSource` / `launchRestoredCH` / handshake.

**`packages/mcp/src/server.ts` — 1280 lines** (batch-07)
- `buildServer` (`220-1280`, ~1060 lines, 11 tools inline) → `registerExecTools`/`registerFsTools`/`registerSandboxManageTools`/`registerReadOnlyTools` over a shared `ToolCtx`.
- Extract one `defineSandboxTool(...)` wrapper for the `notes → resolveSandbox → withRecovery → catch→toolError` scaffold repeated at 13 call sites.

**`apps/api/src/api/templates.ts` — 1183 lines** (batch-08)
- Collapse the 6 near-identical build routes (`566-1006`, ~500 lines: `/from-image`, `/from-spec`, `/from-build`, `/from-git`, `/from-patch`, + `resolveImageSpecToTemplate`) into one `createBuildingTemplate()` orchestrator.
- Replace the `{value}|Response` / `{deny}` ad-hoc union returns of `pickBuildHost`/`resolveTemplateScope` (`60-141`) with a thrown typed `HttpError` + one error-handler (kills the `instanceof Response`/`'deny' in scope` short-circuits at ~13 sites).
- Extract one shared `CaptureConditionSchema` (zod schema duplicated verbatim 4× at `170-174,485-489,585-589,803-807`).

**`infra/scripts/template-from-docker.sh` — 1150 lines** (batch-08)
- Extract the 3 embedded guest-side shell programs (`pt-init`, `pt-apply-env`, `pt-app` at `543-848` & `1033-1095`, incl. a heredoc-in-heredoc with manual escaping) to standalone guest script files rendered via `envsubst`.
- Extract the guest-kernel-module resolution/copy/decompress logic — it is **duplicated verbatim** with `build-guest-rootfs.sh:169-244` (per its own comment) and drift here has already caused a real incident → shared `infra/scripts/lib/embed-guest-kernel-modules.sh` sourced by both (batch-19).

**`apps/api/src/api/admin.ts` — 1098 lines** (batch-09)
- Extract `parsePage(c)` (limit/offset/q parsing copy-pasted 5×) and a generic `paginatedRaw()` (the full filters→query→count→camelize→envelope pattern duplicated 5×, `64-120,959-995`).
- Extract shared `queryHostEvents()` (`/hosts/:id/events`, `/sandboxes/:id/events`, `/events` are the same query with different predicates, `803-855`).
- Delete the 4 redundant inline `role !== 'admin'` checks (`870,961,1002,1051,1074`) — dead-weight under `server.ts:853-857`'s global `/internal/*` admin middleware.

---

## 3. Top Code-Judo Simplifications (most complexity deleted per unit effort)

| # | Move | Before → After | Effort | Est. LOC cut |
|---|---|---|---|---|
| 1 | `templates.go` build dedup (batch-13) | 4 copies of `resolveTemplateBuilderScript` + `runTemplateFromDockerScript` tail → 1 helper each, called 4× | M | ~150 |
| 2 | `templates.ts` build routes (batch-08) | 6 handlers repeating parse→pickHost→scope→insert→enqueue → `createBuildingTemplate()` | M | ~250 |
| 3 | `handle()` dispatch table (batch-01) | 1300-line switch, shared mutable locals → `map[string]cmdHandler` + per-file handlers | L | structural (safer, not fewer LOC) |
| 4 | `guarded()`/`errorBoundary` combinator (batches 21,28) | per-handler `try/catch→fail()` in controlPlane (8×), toolbox (12×) → 1 HOF | S | ~40 + a whole bug class |
| 5 | `defineSandboxTool()` wrapper (batch-07) | 13× `resolveSandbox→withRecovery→toolError` glue → 1 wrapper | M | ~100 + bug class |
| 6 | `guestExec` typed return (batch-19) | `(any,error)` + `exitCodeOf`/`asString` coercion at 5+ sites → return `guestResp` | S | deletes helpers + closes bug class |
| 7 | `Transport` interface in invmAgent (batch-12) | every RPC op forked local-vs-proxy at each call site → 2 impls chosen once | M | ~150 |
| 8 | `<AsyncTable>` in admin-app (batch-02) | ~10 verbatim loading/error/empty/table branches → 1 component | M | ~250-350 |
| 9 | `sandboxScratch[T]` (batch-01) | 3 hand-rolled mutex+map transient stores → 1 generic | S | ~60 |
| 10 | Collapse `credits.addCredits()` branches (batch-23) | idempotent vs non-idempotent paths → one always-`ON CONFLICT` insert (NULL never conflicts) | S | ~15 + removes if/else |
| 11 | `SpendLimitEngine<Scope>` (batch-23) | `userSpendLimits.ts` duplicates `spendLimits.ts` field-by-field → one generic parameterized by scope key | L | a module's worth |
| 12 | `featureGate(key)` middleware (batch-05) | `cfgBool()?next():404` copied ~10× → 1 factory | S | ~30 |
| 13 | `withDeadline()` in sdk-ts (batch-09) | AbortController/timer plumbing hand-duped 3× → 1 helper | S | ~60 |

---

## 4. Spaghetti / Boundary / Abstraction Hotspots (grouped, ranked)

### A. God-functions (fix pattern: extract-by-concern → orchestrator)
Ranked worst-first: `handle()` main.go 1300 (batch-01) · `cycle()` reconciler 1236 (batch-04) · `POST /` sandboxes 580 (batch-03) · heartbeat 510 (batch-06) · complete 380 (batch-06) · `restoreVM`+`restoreClone` 560 combined (batch-07) · `buildServer` 1060 (batch-07) · `migrateSandbox` 327 (batch-15) · `buildSnapshotTemplate` 245 (batch-10) · `proxySandboxRequest` 260 (batch-12). All share one remedy: name each concern, extract to its own function/file, leave a thin sequential orchestrator.

### B. Inlined protocol/transport in callbacks (fix pattern: extract typed state machine)
`server.ts:1533-1598` HTTP-upgrade+frame parser in socket callback (batch-05) · `sandboxProxy.ts:443-705` HTTP/1.1 chunked-decode fused with routing (batch-12) · `invmAgent.ts:238-366` length-prefixed-ack decode copy-pasted (batch-12). Pull into `VsockPtyFrameParser`, a raw-HTTP-client module, `decodeStreamedAck()`.

### C. `any` at typed boundaries (fix pattern: type the boundary tightly)
Systemic: `(c: any, next: any)` + `c.get('auth') as AuthCtx` throughout server.ts/routes (batch-05) · `ws.data as any` ×dozen (batch-05) · `guestExec → (any,error)` (batch-19, already caused a bug) · `DBOrTx = typeof db | any` through 6 scheduler signatures (batch-15) · GitHub API responses all `any` (batch-27) · `billingGate` `Executor.execute(q:any):Promise<any>` (batch-39) · `orgScope(table:{orgId:any})` — the one function whose job is a security boundary (batch-39) · docs page-data `as any` casts (batches 32,37,50,51). Drizzle exposes a real transaction type; Hono exposes `Context`/`Next`; define minimal response interfaces for the ~5 GitHub endpoints used.

### D. Split-brain "two idioms for one operation" (fix pattern: pick one path)
`hostEvents.insertEvent` raw-SQL vs drizzle-builder for the same insert, fields hand-mapped twice (batch-30) · `invites.ts` mixes `db.execute(sql)` and query-builder for equivalent reads (batch-27) · `sandboxService.setLifecycleTimers` writes DB directly, breaking the file's own "everything through internalRequest" invariant + re-implements scope-check/audit (batch-22). Each is a future-drift trap: one field addition must be mirrored in two places.

### E. Non-atomic multi-write sequences (fix pattern: wrap in transaction)
`auth/index.ts:192-232` signup does org-insert → member-insert → session-patch → credit-grant as 5 sequential non-atomic writes in a swallowing try/catch — a mid-sequence failure silently leaves a user with an org but no member row (batch-14). Wrap the triplet in `db.transaction`.

### F. Layer leaks / misplaced code (fix pattern: move to owning module)
`hostCommandPolicy.ts` mixes a pure policy table with a DB-side-effecting queue fn + mid-file imports (batch-29) · `reaper.go` header says "three concerns" but ~220 lines of unrelated storage-eviction logic accreted (split → `reaper.go` + `evict.go`, batch-14) · main.go helpers used only by templates.go (batch-01).

### G. Fragile "grep-the-source" tests (fix pattern: extract pure predicate, test its return value)
A **systemic testing anti-pattern** across `apps/api/src/*.test.ts`: `reconciler.stuckstart.test.ts` (magic byte-offsets `4500/3000/1600/6000`, batch-38 — worst instance) · `reconciler.bootretry.test.ts` (batch-34) · `sandboxes.resize.test.ts` (batch-35) · `billing.storage.test.ts` (batch-47) · `deploy-migrate.test.ts` (batch-47) · `db-client-guards.test.ts` (batch-38) · `hostHealthGate.test.ts` (batch-33) · `admin-ui-guards.test.ts` (batch-46). These pass on textually-present-but-dead code and break on harmless reformatting. Remedy: extract the guarded logic into small exported predicates (`isResizable(state)`, `decideReap(row)`, `clampRetention(...)`) and assert on return values; keep at most one text-anchor per invariant. This is the highest-leverage *test-suite* improvement.

---

## 5. Dead Code

### SAFE to delete now (re-verified by grep in this pass)

- **`apps/web/app/_landing/brand-logos.tsx`** — zero importers. All 7 logo exports orphaned. (00-dead-code §1)
- **`apps/web/app/_landing/console-preview.tsx`** — zero importers; not wired into `page.tsx`. (00-dead-code §1)
- **`apps/web/app/_landing/hex-3d-mount.tsx`** + **`apps/web/app/_landing/hex-3d.tsx`** — superseded by `journey-mount.tsx`/`journey-canvas.tsx`. ✅ *Re-verified this pass:* `page.tsx` imports `JourneyMount`, and every remaining `hex-3d`/`Hex3D` mention in live files (`journey-mount.tsx:4`, `journey-canvas.tsx:6`, `journey/env.ts:5`, `landing.css:11`) is a **comment referencing the old file**, not an import. (batch-50)
- **`apps/api/src/compat/core/sandboxService.ts:150` `renameSandbox`** — ✅ *re-verified:* zero callers anywhere (the real rename path in `sandboxes.ts:1300` reimplements it inline). (00-dead-code §2)
- **`apps/api/src/billingGuard.ts:21` `BillingEnforcementNotWiredError`** — ✅ *re-verified:* only its own definition exists, nothing imports/throws it; the "kept for import compat" comment is false. (batch-45)
- **`apps/api/src/crypto.ts:24` `randomToken`**, **`apps/api/src/stripe.ts:34` `billingConfigured()`**, **`apps/api/src/invmAgent.ts:100` `vsockProxyPort`** — each appears only at its own declaration. (00-dead-code §2)
- **`apps/web/app/dashboard/page.tsx:76` `clearToken()`** — documented no-op shim, zero call sites. (batch-00)
- **`admin-app.tsx:728-730` `STORAGE_DOT`** (unreferenced array) + **`admin-app.tsx:835` `${ChevronRight ? '' : ''}`** (no-op debug ternary). (batch-02)
- **5 personal scratch scripts** hardcoded to one engineer's laptop path (`/Users/vukasinkubet/.../.env.local`), zero refs: `infra/_loadtest_templates.sh`, `infra/_migrate_steps.sh`, `infra/_purehost_spawn.sh`, `infra/_stateful_cas.sh`, `infra/_statefultest.sh`. Also `infra/_castest.sh` (same pattern; note it *is* referenced once from `infra/test/multihost-cas/README.md` — update that reference if deleting). (00-dead-code §4, batches 43,47,48,49)
- **The disabled virtio-fs share feature (TS side):** `sandboxes.ts` `shareDispatch` (`586-621`) + 6 commented-out `/share/*` routes (`1687-1701`); `sdk-ts/src/index.ts:880-913` commented-out `share` API. Feature disabled 2026-07-15, absent from OpenAPI, unreachable. Git history already preserves "straight revert." (batches 03, 09)
- **`admin.ts`** 4 redundant inline `role!=='admin'` checks (`870,961,1002,1051,1074`) — no-ops under global middleware. (batch-09)

### VERIFY first (structurally unreferenced but plausibly intentional)

- **`hosts/host-agent/cmd/host-agent/share.go`** — ⚠️ **batch-15's "entire file is DEAD, delete it" is WRONG as stated.** *Re-verified this pass:* `attachShareHotplug` is actively **called** (as a goroutine) from `main.go` (`1667,2103,2339`) and `pause.go:684`. The file compiles and links; deleting it alone breaks the build. It is *inert* (guarded by `const shareEnabled = false` at line 169, which early-returns `attachShareHotplug`), not *unreferenced*. To remove it you must also remove the call sites and the `wantShare` plumbing in main.go/pause.go. Treat as a coordinated feature-removal, not a file deletion.
- **`seedBaker.ts:84-183` dynamic-pool block** (`DYNAMIC_SNAPSHOTS=[]` permanent no-op) — ⚠️ `isDynamicPoolTemplate` **is imported and called** by `sandboxes.ts:1048` (verified). It always returns false today, so the block is *inert* but not unreferenced. Removing it means also removing that call site. (batch-10)
- **`db/schema.ts`** `leaderLease`, `sandboxReplicas`, `statusSamples`, `stripeWebhookEvents` — dead as JS (all accessed via raw SQL) but may be needed by `drizzle-kit generate`. Confirm before touching. Also `stripeWebhookEvents` table + `webhooks.secret` column are self-marked "drop in a later PR" — verify the backfill/migration finished. (00-dead-code §2, batch-11)
- **`process_pb.ts` / `filesystem_pb.ts`** ~70 unused generated protobuf exports — expected for generated bindings; do not hand-trim. (00-dead-code §2)
- **`infra/migrate-tsc-verify.sh`** + other one-off verification scripts (`boot-watchdog-test.sh`, `retroactive-archive.ts`, `bench-template-build.sh`, `cleanup-orphans.sh`, `faa-test.sh`) — hardcoded to historical prod host IDs / self-documented one-offs; confirm with author, then archive vs keep. (batches 37, 00-dead-code §4)
- **`regions.ts:50 knownDatacenters`** — exported but zero external callers; drop the `export`. (batch-34)
- **`backends.ts` `BACKENDS`/`NotSupportedError`** — intentional forward-declared seam (empty today); keep but add a lint/test so it can't rot forever. (batch-31)

---

## 6. Duplication to Consolidate

Grouped by fix; all cross-referenced above but consolidated here for a single sweep:

- **Template-build flow** — 4× (`templates.go`, batch-13) + 6× (`templates.ts`, batch-08). *Highest LOC.*
- **Per-handler `try/catch→fail()`** — controlPlane 8× (batch-28), toolbox 12× (batch-21), + others. → `guarded()`.
- **MCP tool scaffold** — 13× (batch-07). → `defineSandboxTool()`.
- **micros↔usd conversion** — ~12× in `billing.ts` (batch-14). → `toUsd`/`toMicros`.
- **ram/storage unit-conversion SQL `CASE WHEN`** — 5 reader fns (batch-16). → one SQL fragment/view.
- **"explicit override → tier → default" resolution** — 4× in `config.ts` (`orgLimits`/`appsEnabled`/`volumesEnabled`/`orgMaxApps`, batch-16). → generic `resolveOrgField<T>()`.
- **Pagination parse + paginated query** — 5× in `admin.ts` (batch-09). → `parsePage()`/`paginatedRaw()`.
- **AbortController/deadline plumbing** — 3× in sdk-ts (batch-09). → `withDeadline()`.
- **Org-scoped webhook lookup + 404** — 5× (`webhooks.ts:116-174`, batch-23). → `getOwnedWebhook()`.
- **Email template shell** (`esc`/`C` palette/`MONO`/HTML shell) — verbatim across `usageLimit.ts`/`invite.ts` (batch-24). → `email/templates/_shell.ts`.
- **SDK error subclasses** — 7× identical constructors (batch-27). → `defineError(name)` factory.
- **base64url decoder `fromB64u`** — 2× in `apps/edge/src/server.ts` (batch-10).
- **Sentry bootstrap** — `apps/edge/observability.ts` vs `apps/api/observability.ts` (batch-38). → shared package.
- **Semaphore gates** — 3× in host-agent `buildio.go` (batch-17). → one `gate` type.
- **CLI registry fetch** — `update.ts` vs `commands/update.ts` (batch-43). → `registry.ts`.
- **Infra bash duplication** — `guestPathAllowed` mirror in test (batch-40, security-relevant drift risk); poll-until loops hand-copied 4× in several e2e scripts (batches 42,45,48); shared `infra/lib/e2e-common.sh` + `vfio-bind.sh` for provider scripts (batches 32,40,45); NAT-setup drift between `03-network.sh` top-level and generated boot unit (batch-30, latent behavioral bug).
- **`chRemoteCtx` reimplemented as local closure** in `pause.go:345` (batch-12).
- **Adapter DB-mock chains** hand-rolled 3× across compat tests (batch-35). → `testUtils/dbMock.ts`.
- **Hardcoded `https://platinum.dev`** across sitemap/llms/robots (batches 50). → one `SITE_URL`.

---

## 7. Tech-Debt Markers

**Near-zero marked debt** — a genuine strength. Across all 53 batches, essentially **no TODO/FIXME/HACK/XXX** were found in reviewed files. The only tracked markers:
- **`templates.ts:30` `TODO(P2)`** — `ORG_MAX_SIZE_MB` is a flat constant while the analogous template-count cap is already tier-aware via `orgLimits()`. (batch-08)
- **Self-documented "drop later" deprecations** (not TODO-tagged but real): `db/schema.ts` `stripeWebhookEvents` table (`696`, "drop in a later PR") and `webhooks.secret` plaintext column (`248`, "drop once backfilled"). Verify the migrations landed. (batch-11)
- **Documented deliberate stubs** (not debt): `backends.ts` forward-declared seam (batch-31); `daytona/router.ts:248` toolbox catch-all P2/P3 placeholder (batch-20); `hetzner.sh` provider stub (batch-50); `completion.ts` "deep completion is a follow-up" (batch-46).

The flip side: because there are almost no markers, the debt is *invisible in the code* — it lives in file size and duplication shape, which is exactly what this map exists to surface. The `apps/web/AGENTS.md` "redesign pass" note on `dashboard.tsx`/`admin-app.tsx` is the closest thing to a tracked structural-debt ledger.

**Doc/code drift to fix (cheap):** `apps/web/AGENTS.md` calls `scroll-spy-tabs.tsx` "IntersectionObserver-driven" but the file explicitly is NOT (batch-25); `dashboard-ui-guards.test.ts:17-19` comment claims it "checks both" dashboards but the second (`dashboard.html`) was deleted (batch-41).

---

## 8. Prioritized Roadmap

### Phase 0 — Quick wins (hours, ~zero risk): delete dead code
1. Delete the SAFE items in §5: `brand-logos.tsx`, `console-preview.tsx`, `hex-3d-mount.tsx` + `hex-3d.tsx`, `renameSandbox`, `BillingEnforcementNotWiredError`, `randomToken`, `billingConfigured`, `vsockProxyPort`, `clearToken()`, `STORAGE_DOT`, the no-op ternary, the 5 personal scratch scripts, the disabled share-feature TS blocks (sandboxes.ts + sdk-ts), the 4 redundant admin role checks. **Risk: minimal** (all grep-verified zero-reference). Do NOT touch share.go/seedBaker dynamic-pool/schema tables (VERIFY tier).
2. Fix the two doc-drift comments (AGENTS.md scroll-spy, dashboard-ui-guards "checks both").
3. Drop the stray `export` on `knownDatacenters`.

### Phase 1 — Safe extracts (days, low risk): the code-judo table
Do §3 items #1, #2, #4, #6, #9, #10, #12, #13 first — all S/M effort, mechanical, high LOC/bug-class payoff, no behavior change. Add the missing `/pause` `wait_for_state` fix while aliasing it to `/stop` (batch-03). Land the `guarded()`/`defineSandboxTool()`/`finishTemplateBuild()` combinators. **Risk: low** — pure refactors with existing test coverage; add golden-value tests where §4-G predicates get extracted.

### Phase 2 — Giant-file splits (weeks, medium risk): §2 Tier 1 then Tier 2
Order: `reconciler.ts` `cycle()` (pattern already half-established, best-tested) → `main.go` `handle()` dispatch table → `sandboxes.ts` create pipeline → `hosts.ts` heartbeat/complete → `snapshot.go` clone helpers → then Tier 2 (`server.ts`, `mcp/server.ts`, `templates.ts`, `admin.ts`, `template-from-docker.sh`). **Risk: medium** — these are hot paths; each split needs behavioral tests locked *before* moving code. `dashboard.tsx` and `admin-app.tsx` are the biggest but are explicitly sanctioned-rewrite territory per AGENTS.md — schedule as dedicated projects, not incremental.

### Phase 3 — Deep structural reframes (project-scale, higher risk)
- `Transport` interface in invmAgent + extract the raw-HTTP/vsock protocol modules from `server.ts`/`sandboxProxy.ts` (§4-B) — makes transport unit-testable, but touches every RPC path. **Risk: medium-high.**
- `SpendLimitEngine<Scope>` unifying `spendLimits.ts` + `userSpendLimits.ts` (batch-23). **Risk: medium** (billing-adjacent).
- Wrap the signup write-sequence in a transaction (batch-14) — small change, but semantics-sensitive; verify no partial-state callers depend on current behavior. **Risk: medium.**
- Kill the "grep-the-source" test anti-pattern fleet (§4-G) by extracting pure predicates — spread across ~8 test files; do opportunistically alongside the Phase 2 splits that touch the same production code. **Risk: low, high long-term value.**
- Type the `(c: any, next: any)` / `ws.data as any` / `guestExec any` boundaries (§4-C) — mechanical but wide; best done file-by-file as each giant file is split. **Risk: low.**

---

*Compiled from `reports/code-quality/batch-{00..52}.md` + `00-dead-code.md`. Every finding is traceable to a `file:line` in those reports; dead-code deletions and the two corrected batch claims (share.go, seedBaker/hex-3d) were re-verified by grep at commit `2b7dc5878`.*
