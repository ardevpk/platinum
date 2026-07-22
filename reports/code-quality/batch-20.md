# Code quality review — batch 20

## infra/scripts/get-vmlinux.sh
health: ok

- [MODULARITY | 133-136 & 143-146 | Literal duplication of the `for cand in "/usr/lib/modules/$KVER" "/lib/modules/$KVER"; do if has_all_req ...` probe block, run once before the apt-install fallback and again after it | Extract `find_src_modules(KVER)` returning the resolved `src` path (or empty), call it twice instead of repeating the loop body.]
- [LEGIBILITY | 194-260 | Two near-duplicate "derive kver from vmlinux via `file`, then call `ensure_guest_modules`" blocks — one in the "already present" early-return branch (206-214), one at the tail of the fresh-download path (258-260) | Factor `derive_kver_from_vmlinux(DEST) { file -b ... }` once and call `ensure_guest_modules "$(derive_kver_from_vmlinux "$DEST")" ...` from both call sites.]
- Otherwise this is a well-organized, heavily-commented ops script — functions are single-purpose (`has_all_req`, `depmod_regen`, `dep_resolves_all`, `pin_guest_kernel_apt`), `set -euo pipefail` + fail-loud discipline is consistent, and the load-bearing "why" comments (drift/autoremove bug) are exactly the kind worth keeping.

## apps/api/src/observability.test.ts
health: clean

No structural findings. Fake-ingest-server + envelope parser is a clean, reusable test harness; each `describe` block covers one concern (shipping, noise filter, redaction, crash-safety, disabled path) without overlap. Subprocess isolation for the cold-import/no-DSN cases is the right call instead of faking module reset.

## apps/web/app/api/chat/route.ts
health: ok

- [MODULARITY | 164-258 | `POST` is one ~95-line function interleaving five different concerns: rate limiting, question extraction, sensitive-topic gate, retrieval + off-topic gate, prompt assembly, and manual `fullStream` piping | Split into `extractQuestion(messages)`, `classifyIntent(question, docs)` (returns `{kind: 'sensitive'|'offtopic'|'answer', payload}`) dispatched via a small switch, and `pipeAnswerStream(result)` for the ReadableStream plumbing. The route body becomes a 4-line dispatcher.]
- [LEGIBILITY | 42-46 & 69-73 | `BASE_URL.replace(/\/+\$/, '')` trailing-slash stripping is inlined at the one call site that needs it (health probe) but `BASE_URL` itself is used raw elsewhere — the invariant "BASE_URL may or may not have a trailing slash" is implicit | Normalize once at module load (`const BASE_URL = (env ?? default).replace(/\/+$/, '')`) so every consumer can assume no trailing slash.]
- Retrieval (`corpus`/`retrieve`) and the guardrail regex bank are appropriately simple for the stated scope (term-overlap, no vector DB) and well-commented on intent — not over-engineered.

## hosts/host-agent/cmd/host-agent/template_patch.go
health: clean

- [LEGIBILITY | 49-132 | `patchTemplateFiles` is a single ~85-line function walking 4 numbered stages (materialize → patch loop → fsck → upload) | Borderline-fine as is (each stage is already delegated to a named helper and the numbering doubles as documentation), but if it grows again, stage 2's per-file loop (90-115) is the natural next extraction into `applyPatchFile(rootfs, f, work, i)`.]
- Validation (`guestPathRe`, `hasDotDot`), the debugfs script builder, and the fsck bitmask interpretation are each isolated, well-commented, and testable in isolation — this is a good example of "explicit contract over silent fallback" (rejects ambiguous guest paths, verifies post-write size instead of trusting debugfs's exit code).

## hosts/host-agent/cmd/host-agent/presence.go
health: clean

No structural findings. `scanPresence`, `scanDiskUsage`, `scanSnapshotTemplates` are each single-purpose, the mtime+count cache in `scanDiskUsage` is a well-justified, narrowly-scoped optimization (documented false-negative tradeoff), and the fixed category list is a deliberate simplification (stable UI colour assignment) rather than an accidental one.

## apps/api/src/compat/daytona/router.ts
health: messy

- [SPAGHETTI | 80-164 | The `GET /` list handler is one 84-line function mixing: Daytona→native filter translation, a fast-path/slow-path branch, in-memory `.filter()` with 10 ANDed conditions, and a `sortable()` switch — all inline | Extract `translateListFilters(c)` (query→typed filter object), `filterRows(rows, filters, labels)`, and `sortRows(rows, sort, order)` as standalone functions. The handler becomes: parse → try fast path → else fetch-all → filter → sort → paginate, each a one-line call.]
- [MISSED-SIMPLIFICATION | 133-138 vs 143-151 | Field-name mapping between Daytona vocabulary and native columns is duplicated in two shapes: the `.filter()` block re-derives `s.ramMb/1024` and `s.diskGb` inline for min/max, and `sortable()` re-derives the same fields (`s.ramMb`, `s.diskGb`) again for sorting, with `memory` meaning "MB" in one place and untouched in the other | Define one `FIELD_ACCESSORS: Record<string, (s) => number|string>` (`memory: s => (s.ramMb ?? 0) / 1024`, `disk: s => s.diskGb ?? 0`, …) and reuse it from both `filterRows` and `sortRows` — deletes the double bookkeeping and the risk of the two drifting (e.g. sort uses raw `ramMb` while filter uses `ramMb/1024`, which is already a latent unit-mismatch smell).]
- [BOUNDARY | 26-30 | `fail(c, e)` and `daytonaError` type params as `any`/`unknown` throughout the file (`c: any`, `sbx: any`) even though `Vars`/`AuthCtx` are already typed | Type the Hono context generic consistently (`Context<{ Variables: Vars }>`) instead of `any` on every handler-local helper — the file already imports `AuthCtx`, it's just not threaded through the helpers.]
- The lifecycle/interval/preview endpoints (166-245) are each a clean 3-5 line passthrough to `svc.*` — good shape, keep that pattern; it's only the list endpoint that grew unchecked.
- Not dead: `daytonaCompatRoute.all('*', ...)` (248-250) is an intentional 501 stub for unimplemented toolbox routes — flagged in the file's own header comment as "P2/P3", a tracked debt marker rather than an oversight.

## apps/web/app/_landing/console-preview.tsx
health: ok

- [MODULARITY | 38-69 | `sceneAt(t)` hand-computes `target` and `row` via two parallel chains of nested ternaries over 10 named timeline constants (`K.toNew`, `K.clickNew`, …) — adding/reordering a beat requires touching both ternary chains in sync | Replace `K` + the ternary chains with a single ordered keyframe array `[{ at: 0, target: 'park', row: '' }, { at: K.toNew, target: 'newBtn' }, ...]` and a lookup (`keyframes.findLast(k => t >= k.at)`) that derives both `target` and `row` from the same table — one source of truth for the choreography instead of two.]
- Everything else (DOM-measured cursor waypoints, IntersectionObserver + visibilitychange gating, `prefers-reduced-motion` static frame) is appropriately scoped, self-contained, and well-commented for what is fundamentally a hand-authored animation — not a candidate for a state-machine library.

## packages/cli/src/commands/mcp.ts
health: clean

- [LEGIBILITY | 228-236 | `cursor` and `windsurf` branches in `init`'s run body are identical 2-line `report(ctx, Name, path(), writeMerged(...))` calls, only `claude` has genuinely different logic (shells out for `--global`) | Minor: a lookup table `{ cursor: () => cursorPath(!!args.project), windsurf: windsurfPath }` plus one shared `report(...)` call would shave a few lines, but the current three-branch `if` is already legible — low priority, not worth forcing a dispatch table for 2 near-duplicate lines.]
- Good separation of concerns: `serverEntry`/`wrap` (data shape), `writeMerged` (merge-not-clobber file I/O with backup), `parsePermissions`/`truthyEnv` (input parsing) are each small, named, single-purpose helpers. The frozen-contract comments (stdout=protocol-only, no-token-by-default) are enforced structurally, not just documented.

## apps/api/src/api/volumes.ts
health: ok

- [MODULARITY | 30-125 | `POST /` (create) is a ~95-line handler doing host resolution, volume-row insert, allocate-command enqueue+wait, then an optional attach sub-flow (enqueue+wait+update) inline | Extract `resolveTargetHost(auth, body)` (the 3-way host_id/sandbox_id/scheduler branch, 37-54) and `tryAutoAttach(host, id, body, sizeGb)` (95-123) as named functions. The handler reads as: resolve host → allocate volume → maybe auto-attach → respond, each a call, instead of one long sequential block.]
- [LEGIBILITY | 103, 117, 124 | Three near-identical response-shape literals (`{ id, size_gb, mount_path, host_id, state, ... }`) are hand-built at each of the three create-response exit points, with slightly different key sets each time (easy to let one drift from the others on a future edit) | Build a `baseVolumeResponse(id, body, hostId)` helper once and spread `auto_attach`/`state` overrides on top at each exit point — matches the `baseResp` pattern already used at line 103 but not reused at 117/124.]
- Attach/detach/delete handlers (150-235) are each a clean, consistent 15-20 line "load → validate → enqueue → wait → update → audit → respond" shape — good template to lift the create handler's sub-flow into, since attach here is basically identical logic to the one inlined inside POST /.
- `audit()` (239-241) is exactly the "thin wrapper" pattern called out by the reviewer instructions, but it's honestly justified — it fixes the call signature to always pass `sync: true`, which is a real invariant (documented) worth a named seam rather than a call-site convention five different route files would otherwise have to remember.

## Dead files / unused exports / TODO markers
- None of the 9 files appear dead — all are wired into active routes/CLI commands/build.
- `apps/api/src/compat/daytona/router.ts:248-250` — explicit, tracked stub (`not_implemented`, 501) for toolbox process/fs/git routes; documented in the file header as "P2/P3", not an accidental gap.
- No stray `TODO`/`FIXME`/`HACK` comments found in any of the 9 files; debt is instead documented inline as prose (e.g. get-vmlinux.sh's drift postmortem, volumes.ts's "was the bug that made volumes appear stuck forever" comment at line 73-75) rather than left as markers.
