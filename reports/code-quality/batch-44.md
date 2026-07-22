# Code Quality Review — Batch 44

Scope: 9 files (infra script, 4 backend test/harness files, 2 web files, 2 CLI files).
General note: this batch is unusually clean — small, single-purpose files with load-bearing comments explaining *why*, not just *what*. No file exceeds ~140 lines; no function exceeds ~50 lines. No STRUCTURAL-REGRESSION or SPAGHETTI findings survived. Findings below are mostly BOUNDARY/LEGIBILITY nits plus one MISSED-SIMPLIFICATION.

---

## infra/restart-edge-proxy.sh
health: clean

- [LEGIBILITY | 46 | `curl` health check accepts any 2xx/3xx/4xx as "healthy", so an edge proxy returning 404/403 for everything (e.g. misrouted or auth-misconfigured) still reports success | Narrow the accepted set to the specific codes the proxy is expected to emit at `/` (e.g. redirect-to-app or a known 404 page), or hit a dedicated `/healthz` route instead of `/` so the check has a single well-known "correct" response instead of "anything that isn't 5xx/connection-refused".]
- No dead code, no TODO/FIXME. Redaction regex for the journalctl dump is a nice touch (avoids leaking DB creds/bearer tokens in a diagnostic paste).

## apps/api/src/reconciler.autodrain.test.ts
health: clean

- Pure regression-fence test (parses source text with string offsets rather than executing the reconciler). This is a deliberate, well-documented pattern for pinning a security-relevant invariant (allow-list vs deny-list) — no findings. Comment at top gives full incident context; nothing dead.

## apps/api/src/test/integration.ts
health: clean

- Small, single-purpose harness (DB_READY probe + dbTest wrapper). No findings. Good canonical home for integration-test skip logic — `scheduler.region.int.test.ts` correctly reuses it rather than duplicating a DB-probe.

## apps/web/app/docs/(guides)/layout.tsx
health: clean

- [LEGIBILITY | 41 | `themeSwitch={{ enabled: false }}` plus a hand-placed `<ThemeSwitch>` in a sibling `.pt-theme-corner` div is an easy-to-miss coupling — a future edit to `DocsLayout`'s default theme-switch slot could silently produce two switches or none, and nothing enforces the pairing | Not urgent, but a one-line comment already partially covers this (line 40); consider co-locating the override rationale with the `ThemeSwitch` render itself (line 46) too, so both ends of the split are self-documenting.]
- No dead code.

## apps/web/app/_landing/wheel-forwarder.tsx
health: clean

- [BOUNDARY | 34-38 | `lenis.scrollTo(lenis.targetScroll + e.deltaY * scale, {})` — `getLenis()` return type/shape isn't visible here, so `lenis.targetScroll` and the empty-options-object call are unverified against the Lenis API from this file alone | Not a defect I can confirm without reading `journey-store.ts`, but worth a type-check pass: if `getLenis()` returns `any`, this is a silent-`any` boundary smell — confirm `journey-store` exports a typed Lenis instance, not `any`.]
- Otherwise a tight, well-commented effect; cleanup is correct; no dead code.

## packages/cli/src/auth.ts
health: clean

- [LEGIBILITY | 32 | Two env vars honored (`PLATINUM_API_KEY`, legacy `PT_TOKEN`) checked in two different places (`getToken` and `tokenSource`) with the same precedence, duplicated | Extract a single `envToken(): string | undefined { return process.env.PLATINUM_API_KEY || process.env.PT_TOKEN }` used by both `getToken` (line 31-32) and `tokenSource` (line 49) — removes the risk of the two lists drifting if a third legacy var is ever added.]
- No dead code; credentials-file format and 0600 permission handling are appropriately minimal.

## packages/cli/src/commands/api.ts
health: ok

- [MISSED-SIMPLIFICATION | 24-33 | Method/path parsing has two near-identical branches (positional `METHOD` + `target`, vs single quoted `"METHOD /path"` string) each with its own regex/condition, both funnelling into the same `method`/`path` assignment | Collapse to one normalization step: first join `path` and `args.target` (if present) with a space into one working string, then run the single `/^(GET|POST|...)\s+(.+)$/` regex once against that joined string, else treat the whole thing as `path`. Removes one of the two duplicated branches and the special-casing of "does target exist".]
- Rest of the file (stdin/`@file`/literal JSON body resolution, query-string parsing) is compact and appropriately un-abstracted for a passthrough command.

## apps/api/src/status.test.ts
health: clean

- Pure boundary-value test table for SLI mappers; no findings. Good practice: explicit threshold edges (0.95/0.80/0.50) tested at both sides.

## apps/api/src/scheduler.region.int.test.ts
health: clean

- Same regression-fence + live-DB-behavior pattern as the autodrain test, correctly reuses `dbTest`/`intPg` from the shared harness instead of reimplementing a probe. No findings.

---

## Dead files / unused exports
None found in this batch — every file was traced to a live call site (`WheelForwarder` ← `app/page.tsx`; `apiCommand` ← `packages/cli/src/main.ts`; `restart-edge-proxy.sh` ← referenced from `.github/workflows/deploy-hosts.yml`; test files are picked up by the bun test runner; `integration.ts` is imported by `scheduler.region.int.test.ts`).

## TODO/FIXME/hack markers
None in this batch. `packages/cli/src/auth.ts` and `commands/api.ts` both have deliberate "legacy env var, still honoured" comments — these read as intentional back-compat, not unaddressed debt.
