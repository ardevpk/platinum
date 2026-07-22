# Code Quality Review — Batch 14

Scope: `apps/api/src/api/apps.ts`, `apps/web/app/_landing/journey/scene1-satellite.ts`,
`apps/api/src/auth/index.ts`, `apps/api/src/api/billing.ts`,
`hosts/host-agent/cmd/host-agent/reaper.go`

---

## apps/api/src/api/apps.ts (558 lines)

health: **ok**

- **MODULARITY | apps.ts:258,309,322,343,353,365,378,386,399,432,457,473,482,500,524,542** — `const g = gate(c); if (g) return g;` is manually repeated at the top of every one of ~16 handlers (POST/GET/PATCH/DELETE across the whole route + `appSbxOp`). This is exactly what Hono middleware is for.
  Remedy: `appsRoute.use('*', async (c, next) => { if (!appsEnabled(...)) return c.json({error:'no such route',code:'not_found'},404); await next(); })` once, before `.post('/', ...)`. Deletes ~16 duplicate lines and removes a class of "forgot the gate on the new route" bugs.

- **DUPLICATION | apps.ts:76-79 vs 176-179** — `signState`/`verifyState` (GitHub CSRF) and `gitWebhookSecret` (push-to-deploy HMAC) both do `process.env.EDGE_HINT_SECRET || process.env.ADMIN_TOKEN || 'pt-...-dev'` then `createHmac('sha256', ROOT).update(purpose + ':' + id)...slice(...)`. Same derivation pattern, two copies.
  Remedy: one `deriveSecret(purpose: string, id: string, len = 24): string` helper; both call sites become one-liners.

- **DUPLICATION | apps.ts:237-249 vs 402-410** — `CreateBody` and the inline PATCH body schema both redeclare `health_path`/`cpu`/`ram_mb`/`disk_gb` with the same bounds. Drift risk (bounds already differ slightly nullable-vs-not).
  Remedy: factor a shared `AppShapeZ` partial-able zod object and `.extend()`/`.partial()` it in both places.

- **BOUNDARY (minor) | apps.ts:438,446,531,546** — `sandboxesRoute`/`templatesRoute` are dynamically `import()`ed inline in 4 different handlers (documented as circular-import avoidance). Fine as a workaround, but worth a single top-of-file note plus a tiny `lazyRoutes()` accessor instead of four separate `await import(...)` call sites, so the "why" lives in one place.

Otherwise this file is a good example of "thin handlers over a rollout state machine" — validation, masking (`maskSource`/`maskEnv`/`maskConnection`), and the deploy state machine are cleanly separated. No dead code, no unused exports spotted.

---

## apps/web/app/_landing/journey/scene1-satellite.ts (547 lines)

health: **ok**

- **DEAD CODE | scene1-satellite.ts:532-546** — `makeGlow()` is defined (builds a radial-gradient canvas texture) but never called anywhere in the file or referenced externally. Also **`ACCENT`** (line 18) is declared and never used.
  Remedy: delete `makeGlow` and `ACCENT`, or if a "throat glow sprite" was meant to use it (the code even removed the glow sprite material in `makeEngine()` per the comment at line 353-354 "No throat glow sprite — that read as a stray circle"), the dead helper is a leftover from that removed feature — delete it.

- **LEGIBILITY** — the file is long (547 lines) but it is declarative Three.js geometry construction (bus/wing/dish/antennae/engine builders), not control-flow spaghetti; each `make*` method is a self-contained primitive builder already extracted from `update()`/`build()`. No further decomposition is obviously better — splitting into multiple files would mostly relocate, not reduce, complexity given the shared private state (`disposables`, materials) each builder touches. Not flagging as SIZE.

- `update()` (line 421-502, ~80 lines) is the one function doing real orchestration (freeze/aim/dolly/ignition phases). It's already narrated by comments per phase; a `smooth(phase, a, b)` easing helper is reused well. Borderline but under the 150-line bar — no action needed.

Well-commented, clean disposal (`disposables` array + idempotent `dispose()`/`build()`). No obvious duplication beyond the two dead symbols above.

---

## apps/api/src/auth/index.ts (537 lines)

health: **ok**

- **STRUCTURAL-REGRESSION | auth/index.ts:192-232** — `user.create.after` performs 5 sequential, non-atomic writes (insert org → insert member → update session.activeOrganizationId → grant trial credits → 2 audit calls) with only a `try/catch` that logs and swallows. A failure between steps (e.g. after org insert, before member insert) leaves an org with no owner member, or a user with an org but no `activeOrganizationId`, and the `catch` hides it — the user still appears "signed up" with broken state.
  Remedy: wrap the org+member+session-patch triplet in `db.transaction(async (tx) => {...})` (grantTrialCredits/audit can stay outside the transaction since they're best-effort/idempotent per the existing comments) so partial signup state is impossible.

- **MISSED-SIMPLIFICATION | auth/index.ts:312-430** — the `hooks.after` handler is one `switch (ctx.path)` with ~14 cases inlined in a single ~120-line closure (audit-tap dispatch). It's already the right *shape* (dispatch table) but is inlined as a giant switch instead of being a first-class table.
  Remedy: hoist to a module-level `const AUDIT_HANDLERS: Record<string, (ctx, emit) => Promise<void> | void> = { '/sign-in/email': ..., '/callback/:id': ..., ... }` and have the hook do `await AUDIT_HANDLERS[ctx.path]?.(ctx, emit)`. Each handler becomes independently testable and the hook body shrinks to ~15 lines.

- **LEGIBILITY | auth/index.ts:135-143** — two near-duplicate comment blocks both explaining "Auto-create a personal organization…" back to back (an edit that didn't delete the superseded paragraph). Harmless but signals an uncommitted cleanup pass.
  Remedy: delete the first (lines 135-140), keep the second.

Everything else (signup-gate hook, admin bootstrap reconciliation, cookie/session config) is clearly justified by adjacent comments and appropriately defensive (try/catch around non-critical side effects, `sync: true` on security-relevant audit writes). No dead exports found; `Auth` type and `reconcileAdminEmails` are both consumed elsewhere per the header comment.

---

## apps/api/src/api/billing.ts (510 lines)

health: **clean**

- **DUPLICATION | billing.ts:117,120-121,353,370-376,391-394,407-408,438-439,444-445,460,489** — the `micros ↔ usd` conversion (`v == null ? null : v / 1_000_000` and `Math.round(v * 1_000_000)`) is repeated inline ~12 times across `/account`, `/limits` GET/PUT, `/user-limits` GET/PUT, `/auto-topup`.
  Remedy: two one-line helpers `toUsd(micros: number | null): number | null` / `toMicros(usd: number | null): number | null` (colocated here or in `credits.ts` if other files share the pattern) — collapses every one of those call sites to a single readable expression and removes the risk of an inconsistent `null` check creeping into one of the dozen copies.

- **MODULARITY (minor) | billing.ts:93-103,300-343** — the checkout-session status cache (`ckCache`, a hand-rolled `Map<string,{body,exp}>` with a `size > 5000 → clear()` bound) is a bespoke ad-hoc cache. It's small and well-commented, but if any other route in this codebase needs a TTL cache the same pattern will likely be re-copied. Worth a canonical `ttlCache<T>()` utility if a second call site appears — not urgent now (single use, well-scoped).

This file is a strong example of the target shape: thin Hono routes, one authorization helper (`canManageBilling`) reused everywhere money/limits are touched, invariants (Σ member caps ≤ org cap) enforced at the single write path, webhook vs. route split cleanly explained in the header comment. No dead code, no TODO/FIXME markers.

---

## hosts/host-agent/cmd/host-agent/reaper.go (494 lines)

health: **ok**

- **MODULARITY | reaper.go:1-21 header vs 239-462** — the file's own header comment says "Three concerns in this file" (CH orphan sweep, TAP orphan sweep, kill primitives), but the file actually contains a *fourth* concern that was added later without updating the header: template-rootfs eviction (`sweepUnusedTemplateRootfs`, `templateManifestBackedInS3`) and snapshot-template eviction (`sweepUnusedSnapshotTemplates`, `snapshotLastTouched`) — ~220 lines, storage GC, unrelated to process reaping.
  Remedy: split into `reaper.go` (process-level: `sweepOrphanCH`, `sweepOrphanTaps`, `killCHAndWait`, `killOrphanCHForJail`) and a new `evict.go` (`sweepUnusedTemplateRootfs`, `templateManifestBackedInS3`, `sweepUnusedSnapshotTemplates`, `snapshotLastTouched`). Same package, so this is a pure file split — zero behavior risk — and the stale header comment stops lying about file contents.

- **DUPLICATION | reaper.go:37-78 vs 467-493** — `sweepOrphanCH` and `killOrphanCHForJail` both run `pgrep -af cloud-hypervisor`, filter `strings.Contains(line, "/usr/local/bin/cloud-hypervisor")`, and parse `fields[0]` as pid / hunt `--api-socket` in the fields. Same parse logic, two independent copies (one also extracts `apiSock`, one just filters by `jailDir` substring on the raw line).
  Remedy: extract `listCHProcesses() ([]chProc, error)` returning `{pid int; apiSock string; jailDir string}` (derive jailDir as `filepath.Dir(apiSock)`), then both `sweepOrphanCH` and `killOrphanCHForJail` filter that one slice instead of independently shelling out and re-parsing `pgrep` output.

- Everything else — `killCHAndWait`'s SIGTERM→wait→SIGKILL→flock-poll sequence, the fail-closed keep-set guard in `sweepUnusedSnapshotTemplates`, the atime/mtime fallback in `snapshotLastTouched` — is well-reasoned, defensively commented, and each function does one thing. No TODO/FIXME/hack markers found; no dead functions (all are wired from `main.go`'s tickers per the comments).

---

## Summary of files scanned for dead/unused/debt markers
- No `TODO`/`FIXME`/`HACK` comments found in any of the 5 files.
- Dead code: `makeGlow()` and `ACCENT` in `scene1-satellite.ts` (unused).
- Stale doc debt: `reaper.go` header comment ("Three concerns") no longer matches file contents; `auth/index.ts` has a leftover duplicate comment paragraph (lines 135-140).
- No unused exports identified (`appsRoute`, `handleGithubCallback`, `handleGitPush`, `auth`, `reconcileAdminEmails`, `Auth`, `billingRoute`, `SatelliteScene` all appear wired from their respective mount points per the header comments).
