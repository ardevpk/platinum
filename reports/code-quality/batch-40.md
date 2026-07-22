# Code Quality Review — Batch 40

## infra/fault-inject.sh
health: ok

- [MISSED-SIMPLIFICATION | 1-67 | Nearly all boilerplate (`H()`, `HC()`, `psql_()`, `H1/H2/W3` host-id constants, `cleanup()`+`trap`, `chk()` pass/fail helper, `st()`/`ho()` lookups) is duplicated verbatim/near-verbatim in `infra/migrate-final-verify.sh` | Extract a shared `infra/lib/e2e-common.sh` (curl wrappers `H`/`HC`, `psql_`, host-id constants, generic `chk`/`assert` helper, standard cleanup-trap factory) and `source` it from both scripts. Today a fix to the auth header or DB URL parsing must be hand-applied in two places — code judo: one file, two thin scripts that source it.]
- [LEGIBILITY | 6-7 | Secrets pulled via `sudo grep -oP ... /etc/platinum.env` duplicated in both scripts | Same shared-lib fix covers this — one `load_env()` helper.]
- [LEGIBILITY | 46-48 | Bash `&&`/`||` used as if/else for a print+set-PASS side effect (`[ cond ] && echo PASS || { echo FAIL; PASS=0; }`) — if the PASS echo itself ever fails/mismatches this silently inverts | Route these through the existing `chk` helper (already defined) instead of ad-hoc `&&`/`||` chains; `chk "$fs" running "..."` (or a `chk_oneof` variant) is the established pattern used elsewhere in the same file (line 15/30) — don't fork a second idiom.]

## apps/api/src/runtimes.test.ts
health: clean

No structural issues. Small, focused invariant tests with clear comments explaining intent. Good example of "lock the seam, not the implementation" testing.

## apps/web/app/_landing/faq.tsx
health: clean

- [LEGIBILITY | 56 | Inline style object duplicated per-link instead of a CSS class (`.pt-faq-link` alongside the already-used `.pt-faq`, `.pt-faq-q`, `.pt-faq-a`, `.pt-faq-mark` classes) | Minor, but for consistency with the rest of the file (which is otherwise fully class-driven per the landing.css convention documented in AGENTS.md) move this to a `.pt-faq-link` rule in landing.css.]

Otherwise this file is a good example of "single source of truth" — FAQ_ITEMS doubles as the JSON-LD source per the header comment, avoiding copy fork.

## hosts/host-agent/cmd/host-agent/snapshot_evict_test.go
health: clean

No findings. Tests fail-closed behavior explicitly (empty keep-set) which is exactly the kind of invariant test worth having.

## hosts/host-agent/cmd/host-agent/template_patch_guestpath_test.go
health: clean

- [BOUNDARY | 9-11 | `guestPathAllowed` is defined here as a hand-maintained *mirror* of the real check inside `patchTemplateFiles` (per the file's own comment: "Kept in lockstep... regression there is caught here") — two implementations of one security-critical regex-based validator, sustained only by comment discipline | Export the real predicate from the production file (e.g. `func guestPathAllowed(p string) bool` moved into template_patch.go and called by both `patchTemplateFiles` and this test) instead of duplicating it in test code. A copy-drift here is a path-traversal/injection vuln waiting to happen if someone patches the validator in one place and forgets the other.]

## packages/cli/src/config.ts
health: clean

No structural issues — small, well-commented, precedence rules (flag > env > profile > default) explicit and centralized in `resolveSettings`. Good example of documented invariants (patch semantics on undefined fields, first-profile-becomes-default).

## infra/migrate-final-verify.sh
health: ok

- [MISSED-SIMPLIFICATION | 1-65 | Same helper/constant duplication with `fault-inject.sh` as noted above (`H`, `psql_`, `TOK`/`DBURL` extraction, `H1/H2/W3`, `cleanup`+`trap`, `waitrun`/`st` pattern) | Same remedy: shared `infra/lib/e2e-common.sh`.]
- [LEGIBILITY | 20 | `ratecheck()` is a dense one-liner combining timing, tolerance math, and pass/fail side effect in a single semicolon chain, hard to modify safely | Break into a small multi-line function (timing capture, tolerance check, `chk`-style report) — no logic change, just line breaks for the one non-trivial piece of arithmetic in the file.]

## apps/api/src/test/factories.ts
health: clean

Well-designed: comment explicitly states the anti-pattern it avoids (ambient-row reliance), consistent `uniq()` id scheme, explicit ordering/cleanup contract documented. No findings.

## apps/api/src/api/sandboxes.agentready.test.ts
health: clean

No structural issues — tests are tightly scoped to `deriveAgentReady`/`deriveRuntimeReadiness`, comments explain the *why* (real incident/regression), not just the *what*.

---

## Dead code / unused exports / TODO markers
- None of the 9 files show TODO/FIXME/HACK markers.
- No file in this batch appears dead — all are either active tests guarding named incidents/invariants, active CLI config, active landing UI, or active ops scripts referenced by their own header comments as live runbooks.
- Duplicated logic flagged above (`guestPathAllowed` mirror; shell script helpers) is not dead code but drift-risk duplication — the most actionable structural finding in the batch.
