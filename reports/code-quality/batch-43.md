# Code Quality Review — Batch 43

Scope: 9 files, all small (53-56 lines each). This is a "shrapnel" batch — mostly scripts/tests/tiny modules, not core logic. No file exceeds the size thresholds, so findings are limited to structural/duplication/legibility issues, not decomposition.

---

## infra/_loadtest_templates.sh

One-shot manual load-test script with a hardcoded absolute path to another engineer's home dir and a hardcoded prod IP/host key.

- [BOUNDARY | line 7 | `PK=$(grep ... /Users/vukasinkubet/dev/comp/apps/api/.env.local ...)` — hardcoded to a specific developer's local machine path, not portable/runnable by anyone else | Read from `$PLATINUM_API_KEY` env var or a repo-relative `.env.local`, falling back to the hardcoded path only as a last resort, or just document it as a "run on vukasinkubet's machine only" script in a comment]
- [LEGIBILITY | lines 12,14,15,53 | repeated inline `python3 -c "import sys,json;..."` one-liners for JSON extraction (4 near-duplicate variants) | Extract a single `jq`-based helper (jq is already implied to be available given other scripts in this batch use it) or one shared python snippet function, to cut the 4 duplicated JSON-parsing one-liners down to 1]
- Health: **ok** — it's a disposable ops script, not shipped code; hardcoded personal path is the only real smell. Likely intentionally ephemeral (name-prefixed `_loadtest_templates.sh`, matches sibling `maint-test.sh` pattern of ad hoc verification scripts kept in `infra/`).

---

## apps/api/src/api/templates.global-scope-guard.test.ts

Excellent regression-fence test — reads source and asserts structural invariants (single mint-site for global scope, every insert scoped). This is exactly the "pin the structure so it can't regress" pattern that should be encouraged elsewhere in this codebase.

- [LEGIBILITY | line 47-53 | regex-based source-string assertions (`src.match(/insert\(templates\)/g)`, `/return \{ orgId: null \}/g`) are inherently brittle against reformatting (e.g. multiline `insert(templates)` calls, prettier changing spacing) | Not urgent, but note the fragility: a future formatter run or refactor that reflows these expressions could produce false failures/passes. If this pattern spreads to more files, consider an AST-based check (ts-morph) instead of regex-on-source for durability]
- Health: **clean** — well-motivated, well-commented, does what a regression guard should. No action needed.

---

## apps/web/lib/remark-expandable-tables.ts

Tight, single-purpose remark plugin. Good shape.

- [LEGIBILITY | line 39 | `kids[i] = wrapper as unknown as RootContent` double-cast to force an `MdxJsxFlowElement` into a `RootContent` slot | Minor boundary smell (the type system disagrees, and the fix is "trust me"), but this is a well-known unavoidable pattern for mdast-util-mdx-jsx nodes not being in the base mdast type union — acceptable as-is, just flag as reference if this cast pattern gets copy-pasted into other remark plugins so it doesn't silently drift]
- [LEGIBILITY | line 51-53 | bare `catch {}` swallowing any tree-shape error silently | Deliberate and commented ("Never break the build on an unexpected tree shape") — acceptable trade-off for a build-time plugin, but worth at minimum a dev-mode `console.warn` inside the catch so a broken markdown tree doesn't silently stop collapsing tables with zero signal]
- Health: **clean**.

---

## packages/cli/src/update.ts (notifier) + packages/cli/src/commands/update.ts (installer)

These two files are a matched pair (notifier vs. installer) and duplicate the same npm-registry-fetch shape.

- [MISSED-SIMPLIFICATION | update.ts:11-12,45-48 vs commands/update.ts:11,17-20 | both files independently define `PKG = '@platinum-dev/cli'` and hand-roll a `fetch('https://registry.npmjs.org/${PKG}/latest', { headers: {accept: 'application/vnd.npm.install-v1+json'} })` call with their own AbortController/timeout wiring | Extract one shared `fetchLatestVersion(timeoutMs): Promise<string|null>` (and the `PKG` const) into a small shared module, e.g. `packages/cli/src/registry.ts`, imported by both `update.ts` (1.5s cap, fire-and-forget) and `commands/update.ts` (10s cap, awaited) — removes the duplicated URL/header/PKG/timeout boilerplate from two files that will drift if the registry URL or accept header ever needs to change (already have differing timeout values, next time someone touches one and forgets the other)]
- [LEGIBILITY | update.ts:24-28 | hand-rolled semver-ish comparator (`newer()`) splits on `.` and compares up to 3 numeric parts, silently treats non-numeric parts as 0 (no `-beta`/`-rc` handling) | Fine for this codebase's apparent plain `x.y.z` versioning; just note it will silently misorder prerelease tags if the CLI ever ships `1.2.3-rc.1` — not urgent, flag only if prereleases get introduced]
- Both files: health: **ok** — clean individually, but duplication across the pair is real and cheap to fix.

---

## infra/maint-test.sh

Same "manual E2E ops verification script" pattern as `_loadtest_templates.sh` — psql/curl orchestration with a bash state machine via string comparisons. Appropriately scoped for what it is.

- [LEGIBILITY | line 52 | `[ "$m" = "" ] || [ "$m" = "null" ] && echo OK || echo FAIL` — classic `A && B || C` bash bug pattern (if the `&&` branch's echo ever fails/exits nonzero, the `||` branch also fires) | Low risk here since `echo` essentially never fails, but this is a known-fragile bash idiom; the safer form is an explicit `if/then/else`. Same idiom appears at lines 34, 37, 39, 44, 47 with an actual `if` at 34 but the `A && B || C` shorthand at 52 specifically — worth normalizing to `if` everywhere in the file for consistency, not just line 52]
- Health: **ok** — disposable prod-verification script, does its narrow job; not core product code.

---

## packages/cli/src/commands/key.ts

Clean citty-subcommand module: table columns declared once, four small subcommands (`list`, `create`, `rm`, `scopes`) each doing one HTTP call + render. This is the shape every CLI command file in this package should have.

- Health: **clean**.

---

## apps/api/src/reconciler.restore-reaper.test.ts

Another source-reading structural-regression fence (same family as the templates guard test), verifying the restore-reaper branches never regress into destroying data. Well-targeted, well-commented on the incident it guards against.

- [LEGIBILITY | lines 39-40 | branch-boundary detection via `fn.indexOf('continue;')` / `fn.indexOf('} else {')` with a magsafe-net `idx + 600` fallback if neither delimiter is found | Same brittleness class as the templates guard test: relies on exact source formatting/control-flow shape of `reconciler.ts`. A refactor of that function's control flow (e.g. early return instead of `continue`, or braces reformatted) would silently degrade this into checking the wrong slice — the `end = idx + 600` fallback masks that risk rather than failing loud. Consider asserting `ends.length > 0` explicitly (fail the test if neither delimiter was found) instead of silently falling back to a fixed-width slice, so a control-flow refactor in reconciler.ts fails LOUD in this test rather than potentially passing on a mis-sliced blob]
- Health: **ok** — valuable regression fence; the fallback-slice brittleness is the one thing worth hardening.

---

## apps/web/app/_landing/journey-noise-bg.tsx

Tiny, focused component: subscribes to a progress store, imperatively drives opacity/visibility on a ref (correctly avoiding re-renders per the doc comment), lazy-loads the shader lib client-side only. Matches the landing design system's documented "no React state for scroll-driven visuals" convention.

- Health: **clean**.

---

## Dead files / unused exports / TODO markers

- No dead files detected in this batch — all 9 are either referenced test fences for real source files (`templates.ts`, `reconciler.ts`), a live remark plugin, a live CLI command pair, a live landing component, or clearly-labeled manual ops-verification scripts (`_loadtest_templates.sh`, `maint-test.sh`) that are expected to be run by hand rather than imported.
- No TODO/FIXME/HACK markers found in any of the 9 files.
- `packages/cli/src/update.ts` exports `updateCheck` — presumed called from the CLI entrypoint (not in this batch to confirm); no evidence of it being unused, just not verified here.
