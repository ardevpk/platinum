# Code Quality Review — Batch 29

All 9 files are small (118–123 lines). This is a low-severity batch overall: no files near the size/complexity thresholds that usually produce STRUCTURAL-REGRESSION or MISSED-SIMPLIFICATION findings. Most files are well-commented, single-purpose, and read cleanly.

---

## infra/retroactive-archive.ts

health: clean

- [LEGIBILITY | 38-41 | `flag()` helper double-calls `args.indexOf`/lookup semantics are fine but `flag("--limit")` is invoked twice (once for the truthy check, once for the value) on line 48 | Minor: `const raw = flag("--limit"); LIMIT = raw ? parseInt(raw) : Infinity;` avoids the double parse-site; not worth a real fix, noted only for completeness.]

No structural issues. The header comment doing the "why a script not a bulk UPDATE" explanation is exemplary — this is what good change-management documentation looks like. One-off CLI script, does one job, no dead code, no unused exports.

---

## apps/api/src/api/sandboxes.template-resolve.int.test.ts

health: clean

Regression-guard integration test with a good "source guard" pattern (lines 115-122: asserts the fixed source shape via regex so the bug class can't silently regress). No findings. Well-scoped throwaway table, cleans up in `afterAll`.

---

## hosts/host-agent/internal/cas/codec_test.go

health: clean

Table of five focused unit tests, each with a clear one-line invariant in its doc comment (round-trip, legacy passthrough, short-blob panic guard, cross-version hash stability, corruption handling). No findings.

---

## infra/scripts/scaleway-gpu-provision.sh

health: ok

- [BOUNDARY | 46,59,69,100 | Every Scaleway API response is parsed by shelling out to `python3 -c '...'` inline (4 separate one-off inline scripts), no shared JSON-extraction helper, no error handling if the field is absent (`json.load(sys.stdin)["server"]["id"]` raises KeyError uncaught, script just dies with a python traceback instead of a clear message) | Code-judo: extract one `jq`-based helper (`jq -r '.server.id'` etc.) or a single `scw_json()` bash function wrapping the python one-liner pattern; consistent error messages instead of raw tracebacks on API-shape drift. Low priority for a manual one-off ops script.]
- [LEGIBILITY | 81-83 | GPU PCI address extraction chains `lspci | grep | head -1 | awk` inside a remote `ssh` string, fragile to `lspci` locale/format changes, no verification the result matched anything before prefixing `0000:` | Add a `[ -n "$GPU_BDF" ]` guard before use, mirroring the `IMAGE_ID` check.]

Otherwise this is honest, well-labeled ops tooling — the top-of-file comment correctly documents the Instance-vs-Elastic-Metal IOMMU limitation and the script doesn't oversell what it does. Manual/one-off script, low bar warranted.

---

## apps/web/app/_landing/journey-canvas.tsx

health: ok

- [LEGIBILITY | 100 | `const p = reduced ? getProgress() : getProgress();` — both ternary branches are identical, so `reduced` is computed (line 51) and threaded through but has no effect on this line; looks like an incomplete reduced-motion implementation (elsewhere reduced-motion is expected to skip parallax/pause the scene, but here it's a no-op branch) | Either wire `reduced` into an actual reduced-motion behavior (skip mouse parallax scenes, or clamp `dt`), or delete the ternary and call `getProgress()` directly — as written it's dead branching that misleads the reader into thinking reduced-motion is handled here.]

Otherwise this is a clean, well-disposed effect: full teardown (RAF, ResizeObserver, IntersectionObserver, listeners, renderer.dispose(), DOM node removal) — no leaks. The double `mgr.register(satellite)` is intentional and explained in the header comment.

---

## apps/api/src/hostCommandPolicy.ts

health: messy (single finding, otherwise fine)

- [MODULARITY | 1-118 | File mixes two unrelated concerns: a pure, dependency-free policy table (`POLICIES`, `policyFor`, lines 1-81) and a DB-side-effecting queue function (`enqueueHostCommand`, lines 83-118) that imports `ulid`, `db`, and `hostCommands` schema. The DB imports are also placed mid-file (line 83-85) after 80 lines of unrelated const/function — imports not at the top of the file is itself a legibility smell | Code-judo: split into `hostCommandPolicy.ts` (pure data: `OpPolicy`, `POLICIES`, `policyFor`) and `hostCommandQueue.ts` (`enqueueHostCommand`, importing the policy module). This lets any code that only needs `policyFor` (e.g. a future admin UI rendering the policy table, or a test) import a zero-dependency module instead of pulling in `db/client` transitively. Move all imports to the top of whichever file keeps `enqueueHostCommand`.]

The policy table itself (lines 22-77) is genuinely good — a per-op lookup table with inline rationale comments beats a scattered set of if/else timeout overrides at each call site. This is the "policy object" pattern the review prompt asks for, already done right; just needs the file split.

---

## apps/api/src/api/audit.ts

health: clean

Route is a single cohesive `GET /v1/audit` handler with a clear auth predicate (`canReadAudit`, lines 30-37, with an explicit and well-justified host-key exclusion) and a well-commented NULL-status filtering rule (lines 65-73). `intParam` (line 41) is a small, justified guard against Drizzle's NaN-limit footgun — not overengineered. No findings.

---

## apps/edge/src/previewToken.test.ts

health: clean

Mint/verify helpers mirror production code byte-for-byte (explicitly documented at the top) rather than importing production HMAC internals — a defensible test-isolation tradeoff given the header notes exactly which two production files they mirror. Good precedence-ordering test (lines 94-100) covering the multi-carrier-header ambiguity. No findings.

---

## apps/web/app/_landing/right-pane.tsx

health: ok

- [SPAGHETTI (mild) | 32-92 | Effect body branches into three fully separate scroll-wiring strategies (mobile window-scroll / reduced-motion wrapper-scroll / Lenis smooth-scroll) via nested early-returns, each duplicating the same "compute progress from scroll/limit, call `setProgress`" shape with slightly different event sources | Not severe enough to force restructuring given only 3 branches and the mobile/reduced/full-motion split is a real product requirement, but a `pickScrollStrategy(isMobile, reduced): { subscribe, unsubscribe }` factory would let `publish()` be defined once instead of being re-implemented per branch (mobile inlines its own instead of reusing `publish`).]

Otherwise clean: single effect, all three teardown paths correctly unsubscribe/destroy, no leaked listeners.

---

## Dead files / unused exports / TODO markers

- No file in this batch appears dead — each is either an active route (`audit.ts`), an active policy module wired into the host command queue, an active landing component, an active regression/unit test, or a documented one-off ops script referenced from its own header comment (`scaleway-gpu-provision.sh`, `retroactive-archive.ts`).
- No TODO/FIXME/HACK markers found in any of the 9 files.
- No unused exports spotted (all exported symbols — `canReadAudit`, `policyFor`, `enqueueHostCommand`, `OpPolicy`, `JourneyCanvas`, `RightPane` — are consumed elsewhere per their surrounding comments/imports).
