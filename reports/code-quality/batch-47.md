# Code quality review — batch 47

## apps/api/src/billing.storage.test.ts
health: ok

- [BOUNDARY | 12,29-38 | Test asserts against the raw source text via regex (`readFileSync` + `.test(BILL)`) instead of importing and exercising the actual billing functions | Code-judo: export the pure arithmetic (`storageMicros(quantity, unitPriceMicros)`) and the SQL-fragment builder from `billing.ts`, then unit-test the exported function/values directly. Regex-over-source-text tests break silently on any harmless refactor (renaming a var, reformatting the ternary) while giving zero protection against the actual computation being wrong when called — they can't tell "the string `/ 3600` still appears somewhere" from "the code path that runs on the request is not the code path being matched."]
- Good instinct behind the test (locking a real past incident — 3600x overbill, flag-default-on) but the regex-on-source-text technique is the wrong tool; a golden-value unit test on the extracted pure function would be both stronger and shorter.
- No TODO/FIXME. Not dead — guards a real prior incident.

## packages/cli/src/commands/configure.ts
health: clean

- No structural findings. Small, single-purpose command: prompt/verify/persist. Verifies the key against `/v1/auth/me` before persisting (good — avoids saving a dud). No dead code, no debt markers.

## infra/_statefultest.sh
health: messy — likely DEAD / personal scratch script, should not be in the repo as-is

- [STRUCTURAL-REGRESSION | 2 | Hardcoded path to a *different developer's* home directory (`/Users/vukasinkubet/dev/comp/apps/api/.env.local`) and a hardcoded prod IP (`51.158.248.121`) + personal SSH key path (`~/.ssh/platinum_prod_ed25519`) baked into a script that lives under `infra/` alongside real infra tooling | This is a one-off manual probe script personalized to one engineer's machine — it cannot run for anyone else and will silently no-op (`PK` empty) rather than error. Code-judo: either delete it (it reads as debug scratch, not a repeatable test — no assertions, only prints for human eyeballing) or, if it must be kept, move it out of `infra/` into a `scripts/adhoc/` (or an individual's own workspace) and parameterize host/key/env-file path via flags or env vars so it isn't machine-bound. As written it also fails silently (`grep` on a missing file → empty `PK` → every curl 401s with no clear error), which is exactly the kind of ambiguous failure the rest of this codebase's tests explicitly avoid (contrast with deploy-migrate.test.ts's "fail loud" philosophy).]
- [MODULARITY | 5,38 | The `poll()`/cleanup-by-name JSON parsing pattern (`python3 -c "import sys,json;..."`) is repeated 3× inline instead of factored into one helper | Extract a tiny `tpl_field <name> <jsonpath>` bash function wrapping the python one-liner, called from `poll`, the from-image block, and cleanup — same in spirit to consolidating the duplicated size-class SQL in billing.ts.]
- No test assertions at all — it's a shell script of curl calls + human-read echo, not a repeatable regression test despite living next to `deploy-migrate.test.ts` in review scope. Suspect this is a leftover manual investigation script (filename underscore-prefix `_statefultest.sh` also suggests "scratch/ignore me" convention) — flag as likely DEAD/should-be-removed-or-relocated.

## apps/api/src/hmac.ts
health: clean

- Tight, well-commented module: mint-only, with the verify intentionally kept in Go on the host to avoid a second canonical implementation drifting (documented at line 35-38) — a good example of avoiding duplication rather than committing it. `DEFAULT_SECRET` fail-closed check at load time (line 7-9) is exactly the "explicit contract, no silent fallback" pattern the review is looking for. No findings.

## apps/api/src/deploy-migrate.test.ts
health: ok (same anti-pattern as billing.storage.test.ts)

- [BOUNDARY | 14,16-22 | Same "assert against raw shell-script text via `indexOf`/regex" pattern as billing.storage.test.ts, applied to `deploy-bundle.sh` | These are effectively linting the deploy script's *prose*, not verifying deploy behavior — a comment mentioning `cp-swap.sh` before the real invocation would false-positive-pass; a valid reorder using a different invocation string would false-negative-fail. If this ordering invariant matters enough to guard (it clearly does — it's protecting against a real prior prod outage), consider a lightweight shellcheck/dry-run harness that actually executes deploy-bundle.sh against a stub environment, or at minimum tighten the matched patterns to be robust to reformatting. As a static documentation-of-intent check it's acceptable, but should not be mistaken for behavioral coverage.]
- Both this file and billing.storage.test.ts share the exact same "grep the source" test methodology — worth calling out as a systemic pattern across apps/api/src/*.test.ts, not just isolated nits in two files. If more of these exist, factor a shared `assertSourceInvariant(file, pattern, message)` helper to at least DRY the boilerplate.

## apps/api/src/compat/core/auth.ts
health: clean

- Well-scoped adapter: extracts vendor-specific credential conventions (e2b header vs daytona bearer) then delegates to the single canonical `authenticate()` — no new trust path, correctly documented as intentional (line 6-7, 32-33). No findings.

## apps/web/app/_landing/theme-toggle.tsx
health: clean

- Minimal, does one thing. `try/catch` around `localStorage.setItem` for private-mode is a reasonable defensive default, not a silent-fallback smell (failure is inert — theme still applies to the DOM this session). No findings.

## apps/web/app/_landing/feature-words.tsx
health: clean

- Pure presentational component, data-driven via a small typed `CARDS` array, no client state. No findings.

## packages/cli/src/commands/audit.ts
health: clean

- Straightforward list command using the shared `render`/`Column` table helper and `handler`/`GLOBAL_ARGS` conventions consistent with configure.ts — good reuse of canonical CLI scaffolding rather than a bespoke table printer. No findings.
