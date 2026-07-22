# Code quality review — batch 21

## apps/api/src/api/templates.delete-building.test.ts
health: clean

- LEGIBILITY | 61-92 | Hand-rolled chainable `makeSelect`/`makeUpdate` drizzle stubs duplicate a pattern likely reused across many test files in this repo | If other `*.test.ts` files build similar drizzle-mock chains, extract a shared `testdb.ts` helper (`makeSelect(rowsForTable)`, `makeUpdate(captureFn)`) once and import it — not urgent here since the file is self-contained and well commented, but worth checking for repo-wide duplication before adding a 3rd copy.
- No TODO/FIXME markers. Not dead — this is an active regression-lock test with a detailed narrative comment explaining the exact bug it fences. Well-scoped, single-responsibility, good docstring-as-spec style.

## apps/api/src/status.ts
health: clean

- LEGIBILITY | 171-211 | `renderStatusHtml` inlines a full HTML/CSS document as one large template literal mixed with row-building logic | Not a real problem at this size (self-contained public page, no framework) — only worth splitting into `STATUS_CSS` + row-template constants if this file grows further; flagging only for awareness, not asking for a change.
- No TODO/FIXME markers. Pure-function split (`capacityStatus`, `provisioningStatus`, `overall`) is exactly the right shape — unit-testable, no hidden state in the SLI math. Comments explain *why* thresholds/exclusions exist, not just what — a good example file.

## apps/api/src/compat/e2b/envd.ts
health: ok

- MODULARITY | 131-161 | `handleFilesystemRpc` dispatches on `method` via a 5-arm `if` chain, each arm decode→call→encode | Turn it into a `const HANDLERS: Record<string, (input, auth, sandboxId) => Promise<Response>>` dispatch map (ListDir/Stat/MakeDir/Remove/Move), looked up once in `handleEnvdRequest`'s route match. Deletes the linear chain and the shared "not implemented" fallback becomes a single map-miss check instead of a trailing `return envdError(501, ...)`.
- LEGIBILITY | 204-232 | `handleEnvdRequest` mixes auth/revalidation, path-prefix stripping, and a second route-matching if/regex chain (health/files/filesystem/process) in one function | Minor: the regex route matching could move into the same dispatch-table idea as above (route → handler), but the function is short enough (≈25 lines) that this is optional polish, not required.
- No TODO/FIXME markers. Good invariant comments (protobuf timestamp clamp, `unwrapShellCommand` rationale, JSON-vs-BigInt writeInfo split) — nothing dead here, every branch is a real e2b SDK compat shim.

## apps/web/app/_landing/hex-3d.tsx
health: ok

- LEGIBILITY | 26-164 | Single ~140-line `useEffect` inlines renderer setup, scene/camera, geometry, material, 4 lights, mouse-parallax state, resize handling, animation loop, and cleanup all in one closure | Extract pure factory helpers colocated in the same file — `createRenderer(mount)`, `buildHexMesh()`, `addLights(scene)` — each returning what the effect needs, with the effect body reduced to composition + the animation loop + cleanup. Behavior-preserving; makes the "3 lights for a reason" comment attach to a named function instead of inline code, and makes each piece independently testable/reviewable.
- No TODO/FIXME markers, not dead — actively imported per `app/_landing` AGENTS.md as the eventual WebGL swap-in for `metallic-hex.tsx`. Cleanup path (dispose renderer/geom/mat/envMap, remove listeners) is correctly exhaustive — no leak.

## infra/deploy-hosts.sh
health: messy

- MISSED-SIMPLIFICATION | 101-223 | The entire per-host remote procedure (~120 lines: installs, gate checks, edge-proxy restart+probe, host-agent restart+recovery verification) is embedded as a quoted heredoc-style string passed to `ssh "$H" "..."`, forcing every `$` that must evaluate remotely to be escaped as `\$` throughout | Code-judo: extract this block verbatim into `infra/scripts/deploy-host-remote.sh` (a normal, shellcheck-able, unit-testable script with real `$var` syntax — no backslash-escaping tax). rsync already ships the whole repo tree to `$H:/tmp/pt-staging/`, so just `ssh "$H" "sudo bash /tmp/pt-staging/infra/scripts/deploy-host-remote.sh"`. Deletes the entire escaping-correctness class of bug (a stray un-escaped `$foo` here silently evaluates on the *laptop* instead of the host — currently unverifiable by inspection) and lets the remote logic be linted/tested standalone.
- SPAGHETTI | 101-223 | The remote block interleaves unrelated concerns — binary installs, systemd slice install, edge-proxy dependency sync + restart-gate, host-agent restart + VM-recovery gate — as one long sequential string with `exit 11..16` sprinkled through it | Once extracted (previous finding), split into named functions/sections (`install_binaries`, `sync_edge_deps_and_restart`, `restart_host_agent_and_verify`) inside the new script, each returning a distinct exit code range. Same behavior, but a future "add gate #7" change touches one function instead of threading through a 120-line string.
- No TODO/FIXME markers. The header comment block (why-not-CP, why-per-host-ssh-alias, why-explicit-fleet-list) is excellent context; script is not dead — it's the documented second half of the deploy flow.

## apps/api/src/spendLimits.ts
health: clean

- No structural findings. `evaluateSpendLimits` → `evaluateOne` → `notifyLimit`/`notifyAlert` → `emailOrg` is a clean top-down decomposition; the threshold table (`LIMIT_THRESHOLDS`) replacing hardcoded percent checks is exactly the "policy object over scattered conditionals" move this review looks for — already done. Cache invalidation on `setUsageLimits` (recompute-inline instead of waiting for the sampler) is a correct, well-commented design choice, not a special-case hack.
- No TODO/FIXME markers, nothing dead.

## apps/web/lib/remark-code-tabs.ts
health: clean

- No structural findings. Small, single-purpose remark plugin; `groupRun`/`processParent`/`walk` is a clean recursive-descent shape, `try/catch` at the top-level `walk` call is a deliberate "never break the build" fail-open, not a silent-swallow smell (comment justifies it). `LABELS`/`CLIENT_LANGS` tables replace what would otherwise be if/else chains — good.
- No TODO/FIXME markers, nothing dead.

## packages/cli/src/main.ts
health: ok

- MODULARITY | 67-78, 139-150 | `hoistGlobalFlags` and `nextWord` each independently re-implement "skip this token, and if it's a `VALUE_FLAGS` member also skip its value" over the same `VALUE_FLAGS` set | Extract one shared primitive, e.g. `function flagSpan(tokens, i): number` (returns 1 or 2 depending on whether `tokens[i]` is a value-flag), and have both `hoistGlobalFlags`'s while-loop and `nextWord` call it. Removes the duplicated `VALUE_FLAGS.has(a) && ... !argv[i].startsWith('-')` condition that currently has to be kept in sync by hand in two places.
- No TODO/FIXME markers, nothing dead. `walk`/`unknownCommand`/`levenshtein` did-you-mean flow is a nice, self-contained piece — good use of a small pure `levenshtein` rather than pulling a dependency.

## apps/api/src/compat/daytona/toolbox.ts
health: ok

- MISSED-SIMPLIFICATION | 49-216 | Every one of the 12 route handlers repeats the identical `try { ... } catch (e) { return fail(c, e); }` wrapper (12 occurrences) | Code-judo: introduce `const guarded = (h: (c) => Promise<Response>) => async (c) => { try { return await h(c); } catch (e) { return fail(c, e); } };` and register routes as `daytonaToolboxRoute.post('/:id/process/execute', guarded(async (c) => { ... }))`. Deletes ~24 lines of boilerplate and makes it structurally impossible to add a 13th route that forgets the try/catch (a real risk today since it's copy-paste per handler).
- BOUNDARY | 15, 17-20 | `err()`/`fail()` return loosely-typed plain objects (`{ statusCode, message, code }`) with `e: unknown` cast through `(e as any)?.status` | Minor: type `fail`'s catch input as `unknown` and narrow via `e instanceof CompatError` (already done) then `e instanceof Error`, dropping the `(e as any)?.status` any-cast for non-Error, non-CompatError throws (rare but currently silently reads `undefined` as `500` through an untyped path — behaviorally fine, just untyped).
- No TODO/FIXME markers. `readBulkPaths`'s bounded-concurrency worker pool with a hard byte cap (125-156) and the streaming multipart response (169-196) are both well-reasoned, comment-justified pieces — genuinely good code, not flagged.
