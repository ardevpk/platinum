# Code quality review — batch 48

## apps/api/src/stripe.ts
health: clean

No findings above nit level. Lazy singleton, pinned API version with rationale comment, clear error messages. This is the shape a config-gated client accessor should take — nothing to extract, nothing to delete.

## apps/web/app/_landing/cta-probe.tsx
health: clean

- [LEGIBILITY | 12-32 | two independent async DOM-patch effects live in one function with only a comment separating them | trivial: split into two named helper functions (`revealSignupIfOpen()`, `swapCtaIfSignedIn()`) called from the effect, so each one's failure mode is independently readable/testable — not required, current size (2 fetches) doesn't really justify it]

No structural issues. DOM-by-id patching is a deliberate compat shim per its own header comment (preserves the original static page's selectors); acceptable as documented, temporary integration debt rather than an in-repo abstraction problem.

## apps/web/app/_landing/journey/types.ts
health: clean

Pure interface/type file, single responsibility, comments explain the non-obvious fields (`local`, `mouse`, `grain`). Nothing to flag.

## infra/build-host-binaries.sh
health: ok

- [LEGIBILITY | 28-32 | three `go build` invocations inline in a bash -c heredoc string, one per binary, with duplicated `-buildvcs=false -ldflags=...` pattern | minor: could be a bash array/loop of (dir, ldflags, out) triples run inside the docker bash -c, but with only 3 entries and differing ldflags (host-agent gets a version stamp, the others don't) the inline form is arguably clearer than a parameterized loop — not a real problem]

Small, single-purpose, well-commented (explains WHY it's shared between deploy-bundle.sh and CI, why version stamping matters). Healthy infra script.

## apps/api/src/regionSql.test.ts
health: clean

Fence test with a real invariant justification in the header comment. The second test asserts against source-text regexes rather than executing the multi-region branch directly (can't flip `PT_REGION` at runtime since it's a module-load const) — this is a known trade-off the comment discloses honestly, not a hidden hack. Acceptable given the constraint; if `regionSql.ts` is ever refactored to accept region as a parameter instead of reading `PT_REGION` at import time, this source-regex test could become a real black-box test — worth a TODO but not urgent.

## apps/web/app/_landing/use-cases.tsx
health: clean

Small declarative content array + map. No logic to simplify. Matches the documented landing-page pattern (feature-art voxel system) described in AGENTS.md.

## apps/api/src/compat/core/pagination.ts
health: clean

Small, focused, each function does one clear thing (fingerprint/encode/decode/clamp limit). Cursor invalidation via fingerprint mismatch is the right way to invalidate stale pagination state without a DB round trip. No findings.

## infra/_stateful_cas.sh
health: messy

- [STRUCTURAL-REGRESSION | 6 | hardcoded absolute path to a DIFFERENT user's home directory: `/Users/vukasinkubet/dev/comp/apps/api/.env.local`, plus a hardcoded prod IP (`51.158.248.121`) and SSH key path (`~/.ssh/platinum_prod_ed25519`) committed into shared infra/ | this is a personal one-off debug/measurement script that leaked another engineer's local filesystem path into the repo; it cannot run for anyone else as-is. Either (a) delete it — it reads as a completed one-time CAS-dedup experiment (see header comment "measurement") whose result should have been captured in a doc/PR description, not left as a script, or (b) if it has ongoing value, parameterize the API key path via `$PLATINUM_API_KEY` env var / `--env-file` flag and the host via `$PT_PROD_HOST`, and move it under a `scripts/ops/` or `infra/tools/` location with a README noting it's a manual diagnostic, not part of any pipeline.]
- [MODULARITY | 9-14 | five single-letter/cryptic helper functions (`H`, `measure`, `poll_ready`, `wait_snaps`, `del`, `build`) each doing SSH + curl + python3 one-liner JSON parsing inline, duplicating the same `curl ... | python3 -c "..."` template-parsing idiom 3 times (`poll_ready`, `del`, and implicitly in `build`) | extract one `template_field(name, field)` helper that does the curl+python3-json-extract once, parameterized by which field to pull (`state` vs `id`); `poll_ready`/`del` become thin callers instead of re-embedding the same python3 script text twice]

This script is very likely DEAD/one-off: it's an ad-hoc measurement tool for a specific 2026-07-20-era experiment (CAS dedup on stateful templates), hardcodes another engineer's machine path, and has no caller/reference from other infra scripts (unlike `build-host-binaries.sh`, which documents being shared by two callers). Flag for deletion or relocation out of `infra/` into a personal-scripts area, and strip the credential-path/IP hardcoding before it's ever run by anyone but its original author.

## apps/api/src/spendLimits.test.ts
health: clean

Pure-logic unit tests with clear intent comments (UTC anchoring, fail-open semantics) — exactly the kind of narrow, well-justified test file this codebase should have more of. No findings.

---

## Dead files / unused exports / debt markers across this batch
- `infra/_stateful_cas.sh` — see above: hardcoded path to another engineer's home directory (`/Users/vukasinkubet/...`), reads as a completed one-off experiment script, strong DEAD candidate.
- No TODO/FIXME/HACK markers found in any of the 9 files.
- No unused exports observed — all exported functions (`getStripe`, `stripeWebhookSecret`, `billingConfigured`, `paginationFingerprint`, `encodeCursor`, `decodeCursor`, `pageSize`, the `JourneyScene`/`SceneBuildCtx`/`PointerInfo` types) are plausibly consumed elsewhere in their respective modules (stripe.ts by billing routes, pagination.ts by compat routes, types.ts by the journey scene implementations) — none of the 9 files is large enough to audit call sites within, but nothing here looks orphaned by construction.
