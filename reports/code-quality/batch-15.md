# Code Quality Review — Batch 15

Scope: `hosts/host-agent/internal/cas/materialize.go`, `hosts/host-agent/cmd/host-agent/share.go`,
`apps/api/src/scheduler.ts`, `apps/api/src/api/cluster.ts`, `apps/api/src/migration.ts`

---

## `hosts/host-agent/internal/cas/materialize.go` (481 lines)

**health: clean**

- [LEGIBILITY | 138-223 | `Materialize` mixes cache-freshness check, singleflight registration, and delegation to `doMaterialize` in one function | Minor: could split the ETag-freshness fast-path into `isFresh(rootfsPath, sidecarPath, manifestS3Key, expectedSize) (bool, error)`, but the current version is already well-commented and linear — not worth forcing.]
- [BOUNDARY | 20 | none — `MaterializeOptions`/`Materializer` fields are concrete, no interface{}/any smell | n/a]
- No dead code, no TODO/FIXME markers. Every non-obvious decision (singleflight follower timeout, sidecar ETag cache-busting, sha-verify-then-cache, v1/v2 codec dispatch) is justified with a dated incident reference. This is a model file for the rest of the batch — genuinely well-factored: `fetchChunk`, `s3GetChunkBlob`, `chunkKeyPrefixFromManifest` are each single-purpose and reused correctly (`chunkKeyPrefixFromManifest` avoids a per-host-prefix bug class entirely — that's the kind of code-judo this review rewards, already done here).

---

## `hosts/host-agent/cmd/host-agent/share.go` (466 lines)

**health: messy (but for a specific, named reason)**

- [STRUCTURAL-REGRESSION | 169 | `const shareEnabled = false` — the ENTIRE file (rewriteSnapConfigForRestore's fs-drop, rewriteSnapFsSocket, startVirtiofsd, attachShareHotplug, spawnVirtiofsdAt, superviseVirtiofsd, killVirtiofsd — ~300 of 466 lines) exists only to feed a hot-plug path that is permanently short-circuited at its single call site. Comment at 163-168 states "nothing in production uses /mnt/pt-share... no code references the share." | Delete `attachShareHotplug`'s body (or the whole call chain: `attachShareHotplug`→`spawnVirtiofsdAt`→`superviseVirtiofsd`→`killVirtiofsd`, ~250 lines) and the two config-rewrite helpers' fs-specific branches if genuinely nothing calls them outside this file. If the feature is expected to come back, park it on a git branch/tag instead of carrying 60%+ dead weight in the live binary — a disabled boolean is not a substitute for deletion, and it's actively misleading (a reader has to trace every function to discover none of it runs).]
- [MISSED-SIMPLIFICATION | 50-113 | `rewriteSnapConfigForRestore` and `rewriteSnapFsSocket` are 90% identical (read JSON, patch `memory.mergeable=false`, tmp+rename) differing only in whether `fs` is dropped vs. its socket rewritten | Extract a shared `rewriteSnapConfig(cfgPath string, patch func(map[string]any))` that does the read/unmarshal/marshal/tmp-rename plumbing once; each caller passes a 3-line patch closure (`delete(c,"fs")` vs `rewrite fs[*].socket`). Removes ~25 duplicated lines and one dual-maintenance surface for the tmp-write pattern.]
- No unused exports beyond the disabled path itself; no TODO/FIXME markers, but the `shareEnabled` flag itself functions as a permanent low-grade TODO ("re-enable the CP routes + SDK").

---

## `apps/api/src/scheduler.ts` (458 lines)

**health: ok**

- [BOUNDARY | 20 | `type DBOrTx = typeof db | any;` — `any` collapses the whole point of typing `dbOrTx` through 6 call sites (`tryAllocateOnAnyHost`, `schedule`, `scheduleOnHost`, `reserveCapacity`, `allocVsockCid`, `writeWithVsockCid`) | The comment justifies it as "Drizzle's PgTransaction generic is verbose," but Drizzle exports `PgTransaction<...>`/`NodePgDatabase` types precisely for this — `type DBOrTx = typeof db | Parameters<typeof db.transaction>[0] extends (tx: infer T) => any ? T : never` or simply importing Drizzle's transaction type once here removes the `any` leak fleet-wide through every function signature that takes `tx?: DBOrTx`.]
- [LEGIBILITY | 162-276 | `tryAllocateOnAnyHost` builds one large parameterized `sql` template covering capacity, health, disk-overcommit, family-compat, and a two-tier `ORDER BY` lottery in a single statement | This is justifiably one query (needs to stay atomic — `FOR UPDATE` + single `UPDATE...WHERE id IN (SELECT...)`), and the surrounding comments already explain each clause. Not a real finding — flagging only because of length; the decomposition into `hostHealthGate()`/`diskOverProvisionGate()` as named exported `sql` fragments (already done, lines 90-150) is exactly the right code-judo here, so no further extraction needed.
- Good separation: `hostHealthGate`, `diskOverProvisionGate`, `cpuAllocRatio`, `hostCpuRefusePct` are each named, independently testable policy fragments rather than inlined magic numbers — this is the right shape and should be the template other gate logic in the codebase follows.
- No dead code, no TODO/FIXME/hack markers. All exports (`schedule`, `scheduleOnHost`, `reserveCapacity`, `allocVsockCid`, `releaseCapacity`, `isVsockCidCollision`, `writeWithVsockCid`, `hostCpuRefusePct`, `hostHealthGate`, `diskOverProvisionGate`, `cpuAllocRatio`) read as actively used by the rest of `apps/api` (sandbox create/resume/migrate paths per comments).

---

## `apps/api/src/api/cluster.ts` (431 lines)

**health: ok**

- [MODULARITY | 51,86,101,135,229,282,313,342,382,397,408 | `const denied = requireAdmin(c); if (denied) return denied;` is manually repeated as the first line of all 11 route handlers | Register `requireAdmin` as Hono middleware once — `clusterRoute.use('*', async (c, next) => { const auth = c.get('auth'); if (!auth || auth.role !== 'admin') return c.json({error:'super-admin only'}, 403); await next(); })` — and delete the 11 call sites. Removes 11 duplicated guard lines and makes "this whole route group is admin-gated" a single visible fact instead of an invariant every handler must remember to uphold.]
- [LEGIBILITY | 135-214 | `.post('/hosts/:id/drain', ...)` (80 lines) does mode dispatch (`lazy`/`now`/`scheduled`) inline with three different side-effect branches plus a dry-run early return | Mild — the three modes are genuinely different work (stop-now vs. stamp-notice vs. no-op), and the handler is still linear/readable with good comments. Could extract `applyDrainMode(mode, running, id)` returning `{forced, notified, restartAfter}` to shrink the handler to ~30 lines and make each mode independently testable, but this is a nice-to-have, not urgent.]
- [SIZE | 408-431 | `.post('/hosts/providers/scaleway/provision', ...)` is a permanently-501 design stub gated behind `PT_SCALEWAY_PREVIEW` | Not a real finding today (explicitly documented as a stub with a linked design doc), but flagging as a **debt marker**: this is the file's de facto TODO — worth an actual `// TODO(scaleway):` tag or a tracked issue link rather than living as a silent 501 someone has to rediscover.]
- No dead code among the exported route handlers — all 11 endpoints look reachable from the dashboard per the file's own header comment. No FIXME/hack markers.

---

## `apps/api/src/migration.ts` (426 lines)

**health: messy**

- [MISSED-SIMPLIFICATION | 75-401 | `migrateSandbox` is a single 327-line function: gate checks (volume/region/microarch), an atomic claim, a 5-step state machine (stop → transfer-bytes fast-or-slow → flip host_id → start-or-settle → cleanup) all inlined in one `try`, with 4 variables (`fastPathOk`, `fetchMs`, `fetchResult`, `flipped`) hoisted above the `try` purely so the `catch` and the post-`try` summary log can read them | Decompose along the state-machine boundary the file's own header comment (lines 1-14) already describes: `assertMigratable(sbx, opts)` (volume/state/existence checks, lines 76-101) → `assertHostCompat(src, tgt)` (region+microarch gates, lines 103-133) → `claimForMigration(sandboxId)` (lines 165-170) → `transferBytes(src, tgt, sandboxId, startedRunning)` returning `{via, fetchMs, fetchResult}` (the fast/rsync branch, lines 193-316 — this alone is ~120 lines and is the single most reusable/testable unit here) → `finalizeOnTarget(...)` (step 4, lines 318-346) → `rollbackToSource(...)` (the catch body, lines 347-373). Each becomes independently unit-testable (currently none of this logic can be tested without a live DB + host-agent command loop mocked end-to-end); the top-level function shrinks to ~30 lines of sequencing plus try/catch/log, and the 4 hoisted mutable variables collapse into one returned result object from `transferBytes`.]
- [SPAGHETTI | 139-401 | Migration progress is tracked via ad-hoc DB `state` string writes scattered through the function (`'migrating'` set twice at 179/190, `'starting'` at 327/362, `'stopped'` at 345/368, plus the `flipped` boolean gating rollback direction) rather than a single state-transition table | The header comment already describes the intended FSM (`running → migrating → starting → running`, or `stopped`) — the code doesn't encode it as one, it's implicit across 6 separate `db.update(...).set({state: ...})` calls interleaved with side effects. A small explicit transition helper (`setState(sandboxId, next)`) wouldn't fix the deeper issue, but pulling the whole step sequence into the decomposition above (previous finding) would make each transition co-located with the step that causes it, which is most of the benefit without introducing a new FSM abstraction this single function doesn't need.]
- [BOUNDARY | 143-144, 291, 319 etc. | Heavy use of `(x as any)` casts on Drizzle rows (`(src.metadata as any)?.dataRoot`, `(cur.snapRefsRootfsKey ...)`, `(r as any[])[0]`) throughout | Consistent with the rest of the codebase's `db.execute(sql...)` escape hatch (same pattern seen in scheduler.ts/cluster.ts) — not a one-off smell specific to this file, so not flagging as a fresh finding, just noting the pattern is fleet-wide and a typed `db.execute` helper (`execOne<T>(query): Promise<T | undefined>`) would remove the repeated `(r as any[])[0]` cast at every call site across all three TS files in this batch.]
- No dead code; no TODO/FIXME markers. `migrationCompatReason` (58-73) is cleanly factored out and reused by both the migrate gate and `cluster.ts`'s drain-target selection exactly as the comment promises — good cross-file reuse, not duplicated.

---

## Summary

| File | Health |
|---|---|
| materialize.go | clean |
| share.go | messy (justified dead-code carrying) |
| scheduler.ts | ok |
| cluster.ts | ok |
| migration.ts | messy (one oversized function) |
