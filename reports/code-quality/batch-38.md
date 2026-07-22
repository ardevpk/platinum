# Code Quality Review — Batch 38

Scope: 9 files (mostly test fences + 2 small utility modules).

---

## apps/api/src/compat/e2b/accessToken.ts
health: clean

74 lines, single responsibility (mint/verify HMAC envd access token), well-commented invariants (secret provenance, fail-closed default, short TTL). No findings above nit level. `currentSecret()`/`tokenTtlMs()` reading `process.env` lazily per-call is a deliberate, documented tradeoff for testability, not a smell.

No dead code, no TODO/FIXME.

---

## hosts/host-agent/cmd/host-agent/ptenv_encode_test.go
health: clean

Focused regression tests for a real historical bug (multiline env values silently dropped). Behavioral (round-trips actual encode/decode), not structural. No findings.

---

## apps/api/src/db-client-guards.test.ts
health: ok

- [MISSED-SIMPLIFICATION | 35-55 | test parses `db/client.ts` source text with a regex over the `connection:{...}` object literal to extract keys, rather than importing an exported allowlist/const and asserting against it | Code-judo: export `const CONNECTION_PARAMS = {...}` (or a `POOLER_SAFE_KEYS` sentinel) from `db/client.ts` and have this test `import` and validate it directly. A harmless rename of the `connection` variable, reformatting the object literal across multiple lines with computed keys, or switching to `Object.freeze({...})` will silently defeat the regex (either matching nothing — caught by the `keys.length > 0` guard — or, worse, matching an unrelated object). Source-text regex tests are proxy tests: they verify the text shape of the file, not the runtime behavior the comment claims to guard. This pattern repeats in `apiError.test.ts` (last test) and `reconciler.stuckstart.test.ts` (all four tests) — worth fixing once as a shared lesson. |

No dead code; this is a deliberate "FAA regression guard" per its header comment, so its existence is intentional, but the mechanism (string-scraping) is fragile relative to its stated importance (prevented a prod outage).

---

## apps/api/src/credits.negative.int.test.ts
health: clean

Real integration tests against a throwaway-org DB, testing actual `credits.ts` functions (`bumpBalance`, `grantTrialCredits`) end-to-end. Good shape: setup/teardown via `beforeAll`/`afterAll`, `dbTest()` skip-gate for no-DB environments. No findings.

---

## apps/api/src/apiError.test.ts
health: ok

- [MODULARITY | 64-71 | last test re-uses the source-text-scraping pattern (`readFileSync('./server.ts')` + regex) to assert the middleware is wired, instead of a behavioral/integration test that boots (or imports) the real Hono app and checks a live 404 response carries `{error, code}` | Code-judo: since `server.ts` presumably exports the `app` (or is importable), replace the regex assertions with `const res = await app.request('/does-not-exist'); expect(await res.json()).toMatchObject({code: expect.any(String)})`. That test both proves the middleware is wired AND proves it actually works, collapsing two failure modes (wiring vs. behavior) into one assertion the regex can't. |

Everything else (`deriveErrorCode`, `ensureErrorCode`, `err()`) is tested behaviorally against real exports — good.

---

## apps/api/src/scopes.test.ts
health: clean

Pure unit tests against real exported functions (`requiredScope`, `scopeAllows`, `terminalScopeAllowed`, `pathToResource`), no source-scraping, clear intent-documenting comments per test. Model example for this batch. No findings.

---

## apps/api/src/reconciler.stuckstart.test.ts
health: messy

- [MISSED-SIMPLIFICATION | 12-70 | entire file is source-text scraping: `readFileSync('./reconciler.ts')`, then `indexOf`/regex-slicing fixed byte windows (`i + 4500`, `i + 3000`, `i + 1600`, `i + 6000`) around a function body to assert ordering of branches and presence of substrings, rather than calling `reconcileStuckTransitions()` with mocked DB rows and asserting on the resulting SQL/state transitions | Code-judo: extract the pure decision logic out of `reconcileStuckTransitions` (e.g. a `decideReap(row): {op, state, releaseCapacity}` function) so it can be unit-tested with table-driven fixtures (row with `cmd_status='failed'`, `state='starting'` → expect `failed-start` + release; row with `host_fresh=false` → expect `continue`, etc.). This deletes all four brittle slice-offset assertions and the risk that unrelated code added between `i` and `i+N` silently truncates the test window (the file even has a comment at line 58-60 acknowledging a prior truncation bug from exactly this). This is the strongest instance of the pattern in the batch — the magic offsets (`4500`, `3000`, `1600`, `6000`) are themselves evidence the approach doesn't scale and needs re-tuning every time the function grows. |
- [LEGIBILITY | 38 | `const branch = seg.slice(seg.indexOf(...) - 80, seg.indexOf(...) + 20)` calls `indexOf` twice for the same string and hardcodes a `-80/+20` window purely to catch a nearby literal — inherently fragile to reordering nearby code | Minor consequence of the same root issue above; resolved by the same remedy (extract + unit test the decision function). |

Not dead — actively guards a real historical capacity-leak bug — but the test mechanism itself is the highest-severity structural smell in this batch given how brittle byte-offset windows are.

---

## apps/api/src/compat/compat.test.ts
health: clean

Pure unit tests against real exports (`matchE2bApiHost`, `matchEnvdHost`, `matchE2bServiceHost`, `extractCompatToken`), good edge-case coverage (case-insensitivity, port ranges, domain confusion). One structural note: `process.env.PT_E2B_DOMAIN = ...` set at module top-level before a dynamic `await import(...)` inside `describe()` — this is a documented, deliberate workaround for load-time env reads (comment explains why), not a smell to flag further.

No findings.

---

## apps/edge/src/observability.ts
health: clean

71 lines, single responsibility (Sentry init/capture/flush for the edge proxy), explicitly deduped against `apps/api/src/observability.ts` via a documented "same shape, trimmed" comment rather than sharing a base module. Given it's genuinely smaller (no tracing, no per-request context, no graceful-drain), duplicating a ~70-line file rather than building a shared abstraction is a reasonable call, but worth a light flag:

- [LAYER | apps/edge/src/observability.ts (whole file) vs apps/api/src/observability.ts | two independently-maintained Sentry bootstrap modules with overlapping `beforeSend` PII-redaction logic (header scrubbing) that must be kept in sync by hand across drift | Code-judo: extract the shared bits (NOISE list, header-redaction `beforeSend` filter, `flushSentry`) into a tiny shared `packages/observability-core` (or similar shared workspace package) that both `init` functions call into, taking only `{service, tracesSampleRate}` as the differentiating params. Low priority — only worth doing if the two files drift again in practice. |

No dead code, no TODO/FIXME.

---

## Dead files / unused exports
None of the 9 files appear dead — all are either actively-imported production modules (`accessToken.ts`, `observability.ts` in edge) or test files with clear regression-guard provenance tied to real historical incidents documented in their header comments.

## TODO/FIXME/hack markers
None found in any of the 9 files. All contain extensive "why" comments citing real incidents (dated), which is a good practice, not debt.
