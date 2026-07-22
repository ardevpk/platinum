# Code Quality Review — Batch 28

Scope: 9 files, all under ~130 lines. This is a small, well-curated batch — most
files are narrow, single-purpose, and clean. No file in this batch is a
size/decomposition problem. Findings below are the code-judo-relevant ones only.

---

## apps/api/src/compat/core/dispatch.ts
health: **clean**

- [MODULARITY | 87-92 & 114-119 | Query-string building is duplicated verbatim between `internalRequest` and `internalRequestRaw` | Extract a shared `buildQueryString(query?: Record<string,string|number|undefined>): string` helper used by both. Six lines of identical filter/map/join logic exist twice for no reason — this is the one clear "delete, don't rearrange" opportunity in the file.]

Otherwise excellent: the file-top comment explains *why* it re-composes the guard stack in-process rather than re-implementing it, the middleware order is numbered and each step says what invariant it preserves (scope parity with `/v1/sandboxes`, spend gate mirrors `server.ts`, audit safety net). No dead code, no unused exports.

---

## apps/api/src/openapi/generate.test.ts
health: **clean**

No structural findings. Good test hygiene: synthetic Hono app isolates generator logic from `server.ts` boot side effects, comments explain *why* (CI has no DB, coverage-by-construction). No duplication worth extracting — each test targets a distinct generator concern (path templating, tag carve-out, registry overlay, graceful degradation).

---

## apps/api/src/api/billing.access.test.ts
health: **clean**

No structural findings. The `mock.module` boundary is explicitly justified (avoids bleeding stubs into other suites via bun's process-global mock scope) rather than left as an implicit gotcha — this is exactly the kind of invariant that should be documented and is. The `for (const [label, auth] of [...])` loop cleanly avoids copy-pasting the owner/admin/platform-admin assertions three times — good use of table-driven tests instead of triplicated blocks.

---

## hosts/host-agent/cmd/host-agent/gpu.go
health: **clean**

No structural findings. `claimGPUs`'s comment documents a real prior bug (partial-claim race) and why the current all-or-nothing form fixes it — this is a case where an explanatory comment earns its keep instead of being noise. `detectGPUs`'s BDF-shape check (`len==12`, colons/dot at fixed offsets) is a bit magic-number-y but it's a one-off, well-commented format check, not worth abstracting further at this size.

---

## apps/api/src/email/templates/invite.ts
health: **clean**

No structural findings. Deliberately dependency-free (no React) with a documented rationale (email-client compat); `esc()` is applied consistently to every interpolated value. `ROLE_BLURB` as a `Record` keyed off the prop union is the right shape (exhaustive, no default-case fallback needed). No unused exports.

---

## apps/api/src/billing.emitdelete.test.ts
health: **clean**

No structural findings. Tests are named after the business invariant they assert (stopped-vs-running billing windows, zero-elapsed no-op, legacy null-`stoppedAt` fallback) rather than after implementation details — this is what makes billing correctness tests valuable long-term. The inline mock of `./db/client` is scoped to exactly the two query shapes `emitDelete` makes; no over-mocking.

---

## apps/web/app/privacy/page.tsx
health: **clean**

Pure content component, no logic to critique. One n-line: `legal@kortix.com` / `info@kortix.com` are hardcoded twice each (contact + section 12) — trivial, not worth flagging as a real finding given this is static legal copy that changes rarely and by design should read as a finished document, not be templated.

---

## apps/web/app/_landing/journey/post.ts
health: **clean**

No structural findings. Four focused factory functions (crossfade → bright-pass → blur → present), each returning one `THREE.ShaderMaterial` for one pipeline stage; naming and ordering match the pipeline comment at the top. GLSL is inlined per-stage rather than over-abstracted into a shared "shader builder," which is the right call at 4 materials — premature abstraction here would be the actual smell.

---

## apps/api/src/compat/e2b/controlPlane.ts
health: **ok**

- [MISSED-SIMPLIFICATION | 38-118 | Every one of the 8 route handlers repeats the identical `try { ... } catch (e) { return fail(c, e); }` wrapper | Push the try/catch into a small HOF/dispatcher, e.g. `const h = (fn: (c) => Promise<Response>) => async (c) => { try { return await fn(c); } catch (e) { return fail(c, e); } };` and register routes as `e2bControlPlane.post('/sandboxes', h(async (c) => { ... }))`, or better, a tiny middleware `c.use('*', errorBoundary)` that lets handlers throw `CompatError` directly and centralizes the catch. This deletes ~8 repeated 3-line try/catch wrappers and makes the actual per-route logic (currently buried inside try-blocks) the visually dominant content of the file.]

Otherwise well-structured: auth middleware, one shared `fail()` translator for `CompatError`→envelope, `/sandboxes` and `/v2/sandboxes` correctly share one `listHandler` instead of duplicating list/filter/pagination logic, and the catch-all `501` at the bottom makes unmapped surface explicit rather than silently 404ing.

---

## Cross-file notes
- No dead files detected in this batch — all 9 are referenced production code, tests, or content (imports resolve to real modules: `sandboxesRoute`, `billingRoute`, `svc.*`, `scene-manager` presumably consuming `post.ts`'s exports, `LegalShell`).
- No unused exports spotted (every exported function in `dispatch.ts`, `invite.ts`, `post.ts`, `controlPlane.ts` is either imported elsewhere per the file's own header comments or is the file's sole reason to exist).
- No TODO/FIXME/HACK markers in any of the 9 files. Comments that reference past bugs (`gpu.go`'s claimGPUs race, `billing.emitdelete.test.ts`'s "C2 fix, 2026-07") are retrospective explanations, not open debt markers.
