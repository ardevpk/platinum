# Code quality review — batch 16

## apps/web/app/_landing/feature-art.tsx (426 lines)
health: ok

- [MISSED-SIMPLIFICATION | 314-336 vs 394-425] `UseCaseArt` and `FeatureArt` each recompute `minX/maxX/minY/maxY`, `tx/ty`, and the shadow ellipse geometry with near-identical inline math (only difference: `UseCaseArt` also folds in `scene.extend`, `FeatureArt` also folds in `ghostCells`). `ucFit` (304-311) duplicates the same bounds-to-scale formula a third time. Remedy: extract one `fitScene(bounds, extend?) -> {s, tx, ty}` + one `shadowFor(bounds, tx, ty, s)` helper used by all three call sites; the two components shrink to "compute cells+extras, call the shared fitter, render."
- [MODULARITY | 20-27, 70-90] `faces()`, `bounds()`, `sorted()`, `VoxelGroup`, `ghostOutline` form a small reusable "voxel projection" mini-library sitting inline in a component file. Fine at current size, but if a third consumer shows up (dashboard's own `eaVoxelSvg` this was ported from — see header comment) this should become a shared `voxel.ts` module instead of being copy-drifted a second time.
- [LEGIBILITY | 314-337] `UC_SCALE` is a module-level `Math.min(...Object.values(UC_SCENES).map(ucFit))` computed at import time from a `Record` whose declaration appears above it — correct but easy to break silently if `UC_SCENES` gains a scene later requiring `extend`; no comment ties them together beyond the one at 301-303 (which is good) — no action needed, just noting fragility.
- No dead code; both default and named exports (`UseCaseArt`, `HallmarkArt`, default `FeatureArt`) appear consumed per AGENTS.md (feature-words.tsx, use-cases.tsx, docker-native.tsx).

## apps/api/src/billing.ts (420 lines)
health: ok

- [SPAGHETTI | 240-243, 267-269, 300-320, 349-378, 393-407] The same three cost/unit conversions — (a) `ram_mb`×10 vs `ram_gib`×1024 → MB-seconds, (b) storage `quantity × unit_price_micros / 3600` → µ$, (c) the resulting `by_event`/`by_sandbox` rollup shape — are hand-rewritten as raw SQL `CASE WHEN size_class = ...` in five different functions (`getOrgUsage`, `getUserSpendMicros`, `getSandboxUsage`, `getOrgUsageBySandbox`, `getOrgUsageSeries`). A unit-price or size_class rename requires editing five near-identical SQL blocks in lockstep. Remedy: define one SQL fragment/CTE (or a Postgres view `billing_events_normalized(size_class_norm, cost_micros)`) that performs the ram_mb/ram_gib and storage/3600 normalization once, and have all five readers `SELECT ... FROM billing_events_normalized`.
- [BOUNDARY | 226-229] `sampleUptime`'s per-row loop does `emitUptimeRow(...).catch(() => {})` and `emitStorageRow(...).catch(() => {})` sequentially per sandbox — for a large fleet this serializes N×2 awaited DB round trips per 60s tick. Not urgent (sampler already isolates per-row failures) but worth a `Promise.allSettled` batch if fleet size grows; flagging as SIZE-adjacent efficiency note, not urgent.
- Genuinely clean: pricing-as-config indirection (`cfgNumber(K.CPU_PRICE)` etc.), the `debitCredits`/`orgEnforced` scoping+caching, and the extensive inline comments explaining non-obvious billing edge cases (stopped-vs-running delete window, GiB-second unit-price rescale) are a model for this kind of file — no complaint, just crediting it.

## apps/api/src/config.ts (413 lines)
health: ok

- [MISSED-SIMPLIFICATION | 299-332, 339-346, 351-358, 362-375] `orgLimits`, `appsEnabled`, `volumesEnabled`, and `orgMaxApps` all reimplement the same three-tier resolution policy — "explicit per-org override wins → else the org's named tier → else the global default" — as four separate hand-rolled functions, each with its own `try { ... } catch { return def }` and its own `cfgJson<Record<string, ...>>(K.ORG_OVERRIDES)` lookup. This is the textbook case for a single generic: `resolveOrgField<T>(orgId, field, { override: OvEntry, tierField, globalDefault })` (or a small `OrgOverridePolicy` object) that all four call. Today, adding a fifth per-org-resolvable knob means copy-pasting the pattern a fifth time (already happening: `apps`, `volumes`, `maxRetentionDays`, `auditMaxRows`, `auditMaxAgeDays`, `sandboxes/inflight/templates` are 6+ near-duplicate resolutions across two functions).
- [BOUNDARY | 244-249, 276-280] `isValid`/`effective` type-switch on a string `CfgType` tag with parallel `number|boolean|string|object` typing — acceptable given the registry is genuinely heterogeneous and DB-sourced (an `unknown` boundary has to live somewhere), but note `effective()` returns `object` for `'json'` while callers immediately cast via `cfgJson<T>()` — the contract is implicit ("trust the caller's T"); a comment already flags this is deliberate, so no action, just noting the widened `any` surface at the JSON boundary is real and unavoidable given DB-backed config.
- REGISTRY itself (33-193) is a flat, well-commented data table, not logic — 160 lines of it is fine; it is the correct place for this data and shouldn't be decomposed further.
- No TODO/FIXME/dead code found; `K` constants (196-238) are exactly the right guard against typo'd keys.

## hosts/host-agent/cmd/host-agent/snapshot_s3.go (403 lines)
health: clean

- No structural findings. Two clear responsibilities (upload/download), well-scoped helpers (`untarBytesInto`, `isUnder`, `refsBucket`), explicit fallback/idempotency reasoning in comments, and the parallel-materialize error-draining loop (243-275) is correct and doesn't leak goroutines. `postSnapRefs`/`postSnapRefsCleared`/`postReplicaArrived` are thin but each hits a distinct endpoint with distinct semantics — not pass-through bloat.
- Nothing dead observed; every exported function is referenced from the pause/migrate lifecycle per the file's own header comment (would need the callers to fully confirm, but no orphan signature here).

## apps/web/app/_landing/journey/scene5-quark.ts (396 lines)
health: ok

- [MODULARITY | 203-311] `update()` is ~108 lines doing 8 sequential physics passes (spring forces, repulsion, integrate+contain, bond-break, annihilation, coupling, transform-sync, flash decay) inline in one method. Each pass is already delimited by a comment banner, which makes the split mechanical and low-risk: extract `applySprings()`, `applyRepulsion()`, `integrateAndContain(dt)`, `breakOverstressedBonds()`, `resolveAnnihilations(t)`, `resolveCoupling()`, `syncTransforms()`, `advanceFlashes(dt)` as private methods called in sequence from `update()`. Purely mechanical (no shared mutable locals cross pass boundaries besides `ps`/`dt`/`t`), so this is a safe, high-value readability win, not a rewrite.
- [LEGIBILITY | 158-172] `spawn()` sets `p.rim` twice for the antiquark case (163 sets it conditionally via ternary, 164 immediately overwrites unconditionally for `kind === 1`) — the ternary at 163 is dead for `kind===1` since 164 always re-sets it. Small but is exactly the kind of "special-case bolted on after the fact" this review flags: fold into one branch (`p.rim.setHex(kind === 1 ? ACOL[1] : QCOL[colIdx % 3])`) and delete line 164.
- Otherwise well-isolated (`JourneyScene` interface, `disposables[]` lifecycle, pooled particles) — a self-contained landing decoration, appropriately scoped for what it is.

## apps/api/src/webhookEmitter.ts (365 lines)
health: clean

- No structural or spaghetti findings. SSRF guard (`isBlockedIp`, `v6Hextets`, `embeddedV4`) is dense but each function has one job and the fail-closed defaults are explicit and commented. The claim-lease + `FOR UPDATE SKIP LOCKED` retry loop (293-323) is a correct, non-obvious concurrency pattern explained inline rather than hidden.
- Minor duplication only: the `deliver()` call + outcome-branch (success/failed/dead_letter) shape is repeated between `deliverToHook` (257-273) and `retryDueOnce`'s per-row loop (340-362) with slightly different field sets (`attempt` present only in the retry path). Not worth extracting — the two call sites have genuinely different bookkeeping (insert-a-row vs update-existing-row), forcing a shared helper would just add an indirection layer for ~10 shared lines.
- No TODO/FIXME/dead exports found; `WEBHOOK_EVENTS`/`isBlockedIp`/`assertDeliverableUrl` are all consumed elsewhere per the file's own comments (webhooks.ts validation, "send test" endpoint).
