# Code quality review — batch 35

## apps/api/src/api/sandboxes.clone-collision.test.ts
health: clean

- [LEGIBILITY | 26-53 | `mock.module('../db/client', ...)` builds a hand-rolled fake query-builder chain (`select/from/where/orderBy/offset/limit`) duplicated near-identically in `templates.collision.test.ts` and `router.list.test.ts` (each file reinvents its own chain shape) | Extract a tiny shared `fakeSelectChain(queue)` test helper into a `src/testUtils/dbMock.ts` used by all three files — same behavior, one definition instead of three ad-hoc copies.]
- No TODO/FIXME. Well-commented, single-purpose regression test with a clear bisection story (old vs fixed behavior). No dead code.

## apps/api/src/api/sandboxes.resize.test.ts
health: ok

- [MISSED-SIMPLIFICATION | 22-28, 54-87 | Tests assert code invariants by regex/substring-scanning the *raw source text* of `sandboxes.ts` and the Go `main.go` (`resizeHandler()` slices between string offsets, `/reserveCapacity\(/.test(...)`) rather than exercising the compiled behavior | These "fence" tests can pass on code that's textually present but dead/unreachable, and break on harmless refactors (renaming a variable inside the guarded expression breaks `h.includes('sbx.state !== ...')`). Prefer promoting each invariant into a small exported predicate/policy function (e.g. `isResizable(state)`, `reservesCapacityFor(size)`) that real request-level tests (like `sandboxes.clone-collision.test.ts`) exercise directly; keep at most one source-grep test as a last-resort cross-language (Go) fence, not six.]
- Otherwise a well-motivated regression fence with clear invariant documentation in the header comment; each test is short and single-assertion.

## packages/cli/src/output.ts
health: clean

- No findings above nit level. Small, single-responsibility rendering module (table/JSON/YAML) with clear separation (`cell`, `toTable`, `toYaml`, `scalar`). Good example file for the codebase.

## infra/scripts/scaleway-gpu-host-install.sh
health: ok

- [BOUNDARY | 61-63 | `REGION=fr-par` / `ZONE=fr-par-2` are hardcoded into the generated `/etc/platinum/host.env`, but the script is otherwise parameterized (bootstrap token, API URL as argv) | Promote region/zone to optional argv (`$3`, `$4`) or env-var overrides with these as defaults — a script this close to being reused for a second Scaleway zone will otherwise get silently forked-and-edited instead of parameterized.]
- [LEGIBILITY | 40 | `EXT_IF=$(ip -o route get 1.1.1.1 | awk ...)` — external interface is auto-detected with no fallback/validation if the awk pipeline returns empty (silently produces an nftables rule with `oifname ""`) | Add an explicit `[ -n "$EXT_IF" ] || { echo "cannot detect external if"; exit 1; }` guard right after detection, consistent with `set -euo pipefail`'s fail-fast intent elsewhere in the file.]
- Otherwise a reasonably tight, idempotent (checks `ip link show`, `nft list table`) bootstrap script with a good numbered-step structure and a useful inline comment explaining slice-install ordering (lines 67-70).

## apps/api/src/liveUtil.test.ts
health: clean

- No findings above nit level. Good use of small factory helpers (`ago`, `res`, `vmDisk`, `org`, `admin`) to keep each test to one assertion line; clear boundary-condition coverage (freshness cutoff, per-state, per-role). Comment block motivates the tests with the real shipped bug.

## apps/api/src/api/templates.collision.test.ts
health: clean

- [LEGIBILITY | 22-34 | Same hand-rolled fake `selectChain` pattern as noted in the clone-collision file | Same remedy: share one `fakeSelectChain` helper across the DB-mocking test files.]
- Otherwise clean: table-driven via the `fromBuild()` helper, one behavior asserted per test, good incident-linked header comment.

## apps/web/app/layout.tsx
health: ok

- [LEGIBILITY | 76-81 | The no-flash theme-boot script is authored as a single minified, unformatted JS string inside `dangerouslySetInnerHTML` (`"(function(){try{...}})();"`, one line, no internal whitespace) | Author it as a normal multi-line function in the file (or a co-located `.ts` snippet) and inline it via `` `(${bootTheme.toString()})();` `` or a template literal with real formatting; the current form is unreviewable/undiffable in a PR (any future tweak shows as one opaque line changing).]
- Otherwise a small, purposeful root layout: font setup, metadata, and one documented pre-hydration script; the `suppressHydrationWarning` and route-scoping comments are good context for future editors.

## apps/api/src/compat/daytona/router.list.test.ts
health: clean

- [LEGIBILITY | 19-23 | Third copy of the same ad-hoc DB-mock/spy pattern used in the two API test files above (here spying `sandboxService`'s two list functions instead of `db`, but same shape of duplicated boilerplate across the compat-test suite) | Same as above — not urgent given the small file count, but worth a shared `testUtils` module once a 4th test needs it.]
- Otherwise a precise, well-organized `describe`/`it` suite covering the fast-path vs fetch-all decision matrix (single state / multi-state / Daytona-only filter / non-default sort) — good exhaustive boundary coverage in a small file.

## apps/api/src/db/migrate.ts
health: clean

- No findings above nit level. The baseline-adoption branch (52-71) is inherently special-case logic, but it's isolated, single-purpose, and heavily commented with the *why* (pre-existing prod DB never tracked by drizzle) — this is the right amount of complexity for what it does, not spaghetti. Clear success/failure exit-code contract in the `main().then().catch()` chain.

## Cross-file observations
- No file in this batch appears DEAD/unreferenced — all are either active tests guarding real shipped-bug regressions, or actively-loaded infra/app entrypoints (root layout, migrate script, install script).
- No TODO/FIXME/HACK markers found in any of the 9 files.
- No unused exports spotted (all exports in `output.ts` — `useColor`, `paint`, `render`, `Column` — are the module's public surface for CLI commands).
- Recurring low-grade duplication: 3 of the 4 API test files independently hand-roll a fake Drizzle `select` chain object. Not urgent, but a natural `testUtils/dbMock.ts` extraction the next time a 4th consumer appears.
