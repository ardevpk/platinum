# Code quality review — batch 23

## apps/api/src/scheduler.placement.int.test.ts
health: clean

- LEGIBILITY | 3-14 | header comment is dense but earns its keep (explains the source-guard + behavioral-replica double-belt pattern) — no action needed.
- No structural issues. The "replicate the exact WHERE clause as a literal string in the test + assert the source still contains it" pattern is duplicated by design across this file and (per its own comment) `scheduler.region.test.ts` — that's an intentional, documented convention, not spaghetti. If a third such replica shows up, it's worth extracting the "SOURCE guard: assert regexes against SRC" helper (lines 28-40) into a tiny shared `expectSourceContains(src, need)` utility in `./test/integration`, but two call sites don't justify it yet.
- No dead code, no TODO/FIXME. Test-only file, not exported.

## packages/sdk-ts/src/template.ts
health: clean

- MODULARITY | 143-161 | `build()` inlines a full alternate HTTP client (raw fetch + JSON parse + error mapping) as a fallback for when `dn.request` isn't a function — this is a second, hand-rolled copy of whatever `Platinum.request()` already does (timeout handling, error typing) minus the timeout handling. Remedy: since `PlatinumLike` already documents "a real `Platinum` instance is preferred", consider dropping the raw-fetch fallback entirely and requiring callers to pass a real client (or a documented minimal shim) — the fallback exists to support a `{url, token}` literal that no real caller in this repo appears to construct. If bare-literal support must stay, extract it to a standalone `rawRequest(base, token, method, path, body)` in errors.js/http.js so it isn't buried inside a template builder.
- LEGIBILITY | 163-194 | `build()`'s poll loop mixes queueing, polling, 404-tolerance, and deadline/timeout-throw in one function (~30 lines) — acceptable size, but the two nested try/catch + optional-chaining reads dense. Not worth breaking up at this size.
- Clean, well-documented factory + builder pattern elsewhere (`fromImage`/`fromPythonImage`/etc., chain ops, `compact()`). No dead exports — `Template`, `BuildStep`, `BuildOpts`, `BuildResult` are all part of the public SDK surface.

## apps/api/src/api/billing.userlimits.test.ts
health: clean

- No structural findings. Mock setup is a little heavy (5 `mock.module` calls) but each is justified by the "bun mock.module is process-global, avoid touching shared modules" comment, and the file explicitly documents the leak risk + its `afterEach` mitigation (line 65-69). This is a good pattern, not a smell.
- No dead code, no TODO/FIXME.

## apps/api/src/credits.ts
health: ok

- MISSED-SIMPLIFICATION | 59-89 | `addCredits()` branches into two near-duplicate paths (`if (stripeEventId) {...} else {...}`) that both end in "bump balance, insert a ledger row, return {applied,balanceMicros}" — but a unique constraint on a nullable column never conflicts for NULL values in Postgres (multiple NULLs coexist under `UNIQUE`), so `ON CONFLICT (stripe_event_id) DO NOTHING` is already safe to use unconditionally, whether `stripeEventId` is a real value or `null`. Remedy: collapse both branches into one path — always `INSERT ... ON CONFLICT (stripe_event_id) DO NOTHING RETURNING id`, treat "0 rows returned AND stripeEventId was provided" as the duplicate-event no-op, and drop the separate non-idempotent insert entirely. Deletes ~15 lines and the entire branch, and removes the asymmetry where manual grants (no key) get an ledger insert with `balance_after_micros` computed inline while Stripe-driven grants get an insert-then-backfill-UPDATE — one code path instead of two with different balance-snapshot timing.
- Everything else here is tight and well-invariant-documented: single `bumpBalance` helper reused by both `addCredits`/`useCredits`, `negative_since` handling centralized, idempotency contract explained up front. No dead code, no TODO/FIXME.

## apps/api/src/api/webhooks.ts
health: ok

- MODULARITY | 116-123, 134-143, 166-174 (also 104-107, 76-79) | The "select webhook by id scoped to org, 404 if missing" lookup is copy-pasted verbatim across `/test`, `/deliveries` GET, `/deliveries/:dlvId/retry` POST, and (as a delete/update variant) the PATCH and DELETE handlers — five near-identical `db.select().from(webhooks).where(and(eq(webhooks.id,id), orgScope(auth,webhooks))).limit(1)` + `if (!w) return 404` blocks. Remedy: extract `async function getOwnedWebhook(c, auth, id)` returning the row or short-circuiting with the 404 `Response`, and call it from all five handlers — removes ~15 duplicated lines and makes the "org-scoped 404" contract a single place to fix if it's ever wrong.
- LEGIBILITY | 145 | `sqlExpr\`webhook_id = ${id} ${status ? sqlExpr\`AND status = ${status}\` : sqlExpr\`\`}\`` — the empty-fragment-else-empty-string trick works but is a slightly fragile ad-hoc SQL-builder pattern; fine at one call site, would be worth a tiny `andIf(cond, frag)` helper if it recurs elsewhere in the codebase (not verified in this batch).
- No dead code. `WEBHOOK_EVENTS`/`assertDeliverableUrl`/`deliverToHook` are imported and used; nothing unused. No TODO/FIXME — the comments read as deliberate design notes (e.g. line 59-63 documents a real prior bug fix around org-scoping a super-admin).

## hosts/host-agent/internal/cas/codec.go
health: clean

- No structural findings. The magic-byte auto-detect envelope (v1 raw / v2 zstd-prefixed) is a clean, minimal state machine for exactly two wire formats, decode dispatches on a single peek, and the "hash the raw bytes, never the compressed bytes" invariant is enforced by construction (encode/decode never touch hashing — that lives elsewhere). Lazy `sync.Once` singletons for encoder/decoder are the right amount of ceremony for a hot path.
- `CompressEnabled()` (190) is a thin one-line accessor over the unexported `compressEnabled` var — normally a smell, but it's explicitly justified (exposes a read-only view to callers in another file/package for a log line + tests) and costs nothing. Not flagging as a real issue.
- No dead code, no TODO/FIXME.

## apps/api/src/userSpendLimits.ts
health: ok

- MISSED-SIMPLIFICATION | 1-16 (whole file) vs `apps/api/src/spendLimits.ts` | The file's own header says it explicitly: "Mirrors the per-org machinery in spendLimits.ts, but keyed by (orgId, userId)". That means this repo now carries two parallel implementations of: a gate cache (`Map<key,boolean>` + `isXOverLimit`), a `LIMIT_THRESHOLDS` sweep with a dedup bitmask, month-rollover-on-read logic, and a "capped-only, fail-open" sweep loop (`evaluateUserSpendLimits`/`evaluateOne` here vs whatever `evaluateSpendLimits` does in spendLimits.ts) — one hand-copied field-by-field. Remedy (code judo): generalize into one `SpendLimitEngine<Scope>` module parameterized by (a) a key type (`orgId` alone vs `orgId:userId`), (b) a spend-fetcher (`getOrgSpendMicros` vs `getUserSpendMicros`), and (c) a row-source (`spend_limits` vs `user_spend_limits`), with a single sweep function, a single threshold/mask/notify routine, and a single cache. This deletes an entire duplicated file's worth of control flow rather than rearranging it — the two modules are structurally identical, only the scope key and one query differ.
- LEGIBILITY | 137-171 | `evaluateOne` mixes month-rollover DB write, spend lookup, cache write, and threshold-email loop in one function — reasonable at this size but would naturally split into `rolloverIfNeeded` / `notifyThresholds` once the org/user engines are unified (see above), since each half becomes shared code.
- No dead exports — `isUserOverLimit`, `getUserLimit`, `setUserLimit`, `listUserLimits`, `sumOtherUserLimitMicros`, `sumUserLimitMicros`, `evaluateUserSpendLimits` are all consumed per the header's own inventory (billing sampler + `/v1/billing/user-limits` routes, confirmed against `billing.userlimits.test.ts` in this batch, which mocks every one of them). No TODO/FIXME.

## hosts/host-agent/cmd/host-agent/boottest.go
health: clean

- No structural findings. Retry loop (`bootTestTemplate`, 99-153) is a plain bounded for-loop with clear per-attempt logging and an always-run teardown (`stopVM` on every branch) — no ad-hoc booleans or nested modes. `gateBuildOnBootTest` (166-173) is a clean two-outcome adapter over it.
- The extensive header/inline comments read as load-bearing design history (the virtiofsd-faithfulness fix, the socket-path-length bug, the CID-band collision reasoning) rather than debt — no TODO/FIXME markers, and nothing here reads as dead.
- `canonicalKernelPath()` (87-89) is a one-line wrapper around `filepath.Join(dataRoot, ...)` — trivial, but it's called from exactly one place with a comment explaining why it must match another hard-coded path in `main.go`; keeping it named/documented here is more legible than inlining, not less.

## apps/web/app/terms/page.tsx
health: clean

- No structural findings — this is static legal copy behind a shared `LegalShell` layout component; nothing to simplify. Not flagging content/legal accuracy (out of scope for a code-quality review).
- No dead code, no TODO/FIXME.

---

## Dead files / unused exports
- None of the 9 files appear dead — all show either direct route/consumer wiring (`webhooks.ts` mounted as `webhooksRoute`, `userSpendLimits.ts` exports consumed by both the billing route and its own test file, `credits.ts` exports used across billing/webhooks paths per its own header) or are load-bearing test/legal/build-gate files by nature.

## TODO/FIXME/hack markers
- None found in any of the 9 files. Comments throughout (especially `codec.go`, `boottest.go`, `webhooks.ts`) are design-rationale notes, not debt markers.
