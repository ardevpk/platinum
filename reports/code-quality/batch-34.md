# Code Quality Review — Batch 34

Scope: 9 files (5 API test files, regions.ts, Avatar.tsx, a Go host-agent test, and
the Daytona compat DTO/adapter pair).

Overall: this batch is unusually healthy — small, single-purpose files with high
comment-to-code ratio explaining *why*, not just *what*. No file exceeds ~90
lines; no function exceeds ~40 lines. No STRUCTURAL-REGRESSION findings. The one
real pattern worth flagging is a **testing-methodology smell** (source-text/regex
assertions instead of behavioral assertions) in one test file.

---

## apps/api/src/reconciler.bootretry.test.ts

health: ok (fragile test methodology, not fragile production code)

- [BOUNDARY | 14-91 | The entire file tests `reconciler.ts` by reading it as a
  string (`readFileSync`) and asserting with `.includes()`/regex against the
  raw source text, rather than importing `reconcileFailedColdBoots` and
  `reapNegativeBalances`-style functions and driving them with real/mocked
  inputs | This proves tokens exist in the file, not that the guard behaves
  correctly — a syntactically-valid but logically-inverted rewrite (e.g.
  flipping the `>=` in `failedHosts.length >= maxAttempts`, or excluding the
  wrong hosts) can still satisfy every `.includes()`/regex check here. Remedy:
  extract `reconcileFailedColdBoots`'s host-exclusion and budget-exhaustion
  logic into a pure, unit-testable function (`nextBootRetryHost(failedHosts,
  maxAttempts, candidates)` returning either a host id or a terminal marker)
  and assert on its *return value* for a table of inputs, the way
  `reconciler.reaper.int.test.ts` in this same batch drives real behavior
  through `reapNegativeBalances`. Keep at most one lightweight
  "this guard is still wired into the loop" text-anchor test
  (`SRC.includes('await reconcileFailedColdBoots()')`), not eight of them.]
- [LEGIBILITY | 67-73 | `BOOTDRAIN` is extracted by locating a string anchor
  (`'BOOT-HEALTH auto-drain'`) then slicing between `'WITH bad AS'` and
  `'RETURNING'` — three chained `indexOf` calls coupled to exact SQL literal
  text in `reconciler.ts` | Any cosmetic SQL reformatting (renaming the CTE,
  reflowing the query) silently breaks this test's slice logic in ways not
  obviously test-related. Same remedy as above: test the compiled predicate
  behaviorally (e.g. seed `failed_start` events for N distinct templates
  against a test DB and assert the host actually gets drained), not by
  parsing SQL text out of the source file.]

No dead code / no unused exports (single-purpose test file, nothing exported).
No TODO/FIXME markers.

---

## apps/api/src/api/auth.hostscope.test.ts

health: clean

Behavioral test — mounts the real `authRoute` over a stubbed DB, exercises the
actual `mint()` HTTP path, and asserts on both status code and side-effect
(nothing inserted). This is the right shape for a regression fence and stands
in useful contrast to the bootretry file above. No findings.

No dead code, no TODO markers.

---

## apps/api/src/regions.ts

health: clean

- [MODULARITY | 61-86 | `resolveRegionToDatacenters` and
  `normalizeToPublicRegion` each call `getRegions()` once and then
  `knownDatacenters()` (which itself calls `getRegions()` again internally),
  so a single logical "resolve this region" operation reads the app_config
  cache map 2-3 times | Cheap today (comment confirms: "a cheap Map lookup"),
  but it's duplicated fan-out for no reason. Remedy: thread a single resolved
  `R = getRegions()` through a `knownDatacenters(R)` overload/local closure
  instead of each helper re-deriving it — a minor internal refactor, not
  urgent given current cost, but avoids the pattern spreading as more helpers
  get added.]
- [BOUNDARY (nit) | 50-51 | `knownDatacenters` is `export`ed but has zero
  external callers (grep confirms 0 references outside this file) — it's only
  used internally by `isKnownDatacenter`, `resolveRegionToDatacenters`, and
  `normalizeToPublicRegion` | Drop the `export` keyword (or keep exported only
  if there's a known near-term external consumer) — an unused export widens
  the module's public contract for no reason.]

Good practices worth crediting: `DEFAULT_REGIONS` was deliberately split into
a leaf module (`regionsDefault`) specifically to avoid a `config.ts` ↔
`regions.ts` import cycle — that's exactly the kind of structural
foresight this review is looking for elsewhere. `myDatacenters()`'s
empty-list → null fail-open guard (comment at line 29-33) is a good example of
an explicit, documented invariant rather than a silent special-case.

No dead code (file itself is fully wired in), no TODO/FIXME markers.

---

## apps/api/src/reconciler.reaper.int.test.ts

health: clean

Real-DB integration test with proper setup/teardown (throwaway org/host/
template/sandbox, cleaned in `afterAll`), flags dependency-injected
(`ReapFlags`) specifically to avoid mutating global config cache — noted in
the file's own header as a deliberate fix for a driver-level bug the unit
layer couldn't catch. This is the model this batch's `bootretry` test file
should follow. No findings.

No dead code, no TODO markers (the header describes a *shipped* fix, not an
outstanding one).

---

## apps/api/src/api/templates.maxsize.test.ts

health: clean

Same well-shaped pattern as `auth.hostscope.test.ts`: mounts the real route,
stubs only the DB/host-command boundary, imports the actual `ORG_MAX_SIZE_MB`
constant from the module under test rather than hardcoding an expected value
(so it stays correct if the cap changes) — a small but real code-judo choice
that eliminates a whole class of "test drifted from implementation" bugs. No
findings.

No dead code, no TODO markers.

---

## apps/web/app/dashboard/Avatar.tsx

health: clean

Small, single-responsibility component: load-failure fallback via `useEffect`
keyed on `src`, referrer-policy documented with a concrete reason (Google's
403 behavior), inline `PlaceholderHead` kept private (not exported) since it
has no other consumer. Good example of "just enough" abstraction — no wrapper
indirection, no unnecessary prop surface. No findings.

No dead code, no TODO markers.

---

## hosts/host-agent/cmd/host-agent/snapshot_restorecleanup_test.go

health: clean

Root-gated integration test (self-skips without `PT_HOST_INTEGRATION=1` and a
real root/bridge environment) that drives the actual `restoreVM` down a real
error path via fault injection (pre-creating `jailDir/snap` as a file to force
`MkdirAll` to fail) and asserts on real OS state (`usedIPs` map + `ip link
show`). This is a strong example of testing behavior, not text — contrast with
`reconciler.bootretry.test.ts` above. No findings.

No dead code, no TODO markers.

---

## apps/api/src/compat/core/types.ts

health: clean

Pure DTO/type module. The file's own header states the architectural
invariant plainly: "core/sandboxService.ts is the ONLY code that turns a
neutral DTO into a Platinum internal call. Add a 3rd vendor => one new adapter
folder, zero changes here." That's the target shape for a vendor-compat layer
— no findings against it. `id`-vs-`fullId` split is explicit and its DNS-safety
rationale is spelled out (avoids a class of "why are there two id fields"
confusion). `export type { AuthCtx }` re-export is a legitimate boundary
re-export (compat callers shouldn't reach into `../../auth` directly), not an
identity-wrapper smell.

No dead code, no TODO/FIXME markers. (Not able to confirm from this file alone
whether every field of `NeutralSandbox`/`NeutralCreateSpec` is consumed by
every adapter — worth a follow-up grep if e2b's adapter is reviewed in another
batch — but nothing here indicates unused fields.)

---

## apps/api/src/compat/daytona/adapters.ts

health: clean

Pure functions, no I/O, matches its own header contract exactly
("Daytona request <-> neutral DTO ... No I/O"). Unit-conversion comments
(GiB↔MB, minutes↔days, lossy round-up policy) are attached directly at the
point of conversion rather than left implicit — this is the right place for
that documentation to live given the DTO boundary crosses two different unit
systems.

- [LEGIBILITY (nit) | 33-45 | `toDaytonaState` is a `switch` over the full
  `NeutralState` union with no `default` — correct today only because the
  switch is exhaustive over every current member of `NeutralState` | If
  `NeutralState` (defined in `compat/core/types.ts`) ever gains a member
  without a corresponding case here, TS will only catch it if
  `noImplicitReturns`/exhaustiveness checks are enabled project-wide; if not,
  this silently returns `undefined` for the new state. Cheap insurance:
  add `default: { const _exhaustive: never = s; return _exhaustive; }` so a
  future `NeutralState` addition is a compile error here instead of a runtime
  `undefined` state leaking into the Daytona response.]

No dead code, no TODO/FIXME markers.
