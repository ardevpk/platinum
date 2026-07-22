# Code Quality Review — Batch 22

Scope: 9 files across apps/api, hosts/host-agent, apps/web. No TODO/FIXME/HACK markers found in any of these files. No files in this batch look DEAD — all are wired in (tests exercise real routes via `mock.module` + dynamic `import`; `providers.ts` and `sandboxService.ts` are imported by their route trees; `economics.tsx` is a landing section; the Go files are referenced from `cmd/host-agent`).

---

## apps/api/src/api/profile.test.ts

health: **clean**

- No structural findings. Good shape: a hand-rolled DB stub scoped to exactly the calls the route makes, behavioral tests plus cheap "source guard" regex tests that pin the cookie-safety invariant described in the file banner. This is a reasonable, low-ceremony test style — nothing to extract, nothing oversized (219 lines, single concern).
- [LEGIBILITY | 190-219 | source-guard tests assert via regex against `readFileSync`'d source rather than behavior | acceptable given the invariant (a docstring-only rule: "avatar never touches bauth_user.image as a data URL") has no natural behavioral test surface; if this pattern spreads to many more files it's worth a tiny `assertSourceContains(file, pattern)` helper, but with 4 call sites here it's not worth abstracting yet.

## apps/api/src/compat/core/sandboxService.ts

health: **ok**

- [SPAGHETTI | file:5-6 vs 177-205 | `setLifecycleTimers` contradicts the file's own stated architecture | The file header states: "Vendor adapters call these functions; they never touch the native route or the DB directly... Control-plane ops go through in-process dispatch (internalRequest) so the full create/expose/billing path is reused verbatim." `setLifecycleTimers` (177-205) is the one function that breaks this: it does `db.update(sandboxes)...` directly, and — because it skips `internalRequest` — has to re-implement its own scope check (`scopeAllows(...)`, 181-183) and its own `auditRaw(...)` call (191-202), duplicating authz/audit logic that `internalRequest` already centralizes for every other function in this file. Remedy: add a native route (e.g. `PATCH /:id/timers`) that does the same DB write + audit server-side, and have this function call it through `internalRequest` like every sibling function. That deletes the bespoke scope check and the duplicated `auditRaw` call, and restores "one dispatch path" as an actual invariant instead of a comment.]
- [BOUNDARY | 156-162, 91-98 | silent try/catch fallback swallows re-fetch failures as "use the incomplete row" | `lifecycle()` and `createSandbox()` both do `try { return await getSandbox(...) } catch { return rowToNeutral(rawResult) }`. Any error from the re-fetch — including a real auth/DB failure, not just "row not fully materialized yet" — is silently discarded and papered over with a partially-populated `NeutralSandbox`. Callers can't tell a "fully hydrated" row from a "we ate an error and gave you what we had" row. Remedy: narrow the catch to the specific case it's meant to cover (e.g. re-fetch 404 right after a state-changing call), and let unexpected errors from `getSandbox` propagate — or explicitly mark the fallback shape (e.g. `partial: true`) so it's not indistinguishable from a full read.]
- [BOUNDARY | 36-57 | `rowToNeutral(row: any)` masks two distinct input shapes (native-route camelCase vs raw DB snake_case) behind blanket `??` chains | Every field does `row.x ?? row.x_snake_case`, because the function is fed both a create/lifecycle response and a raw DB row with no shared type. This works but the `any` erases the real invariant ("this function accepts either of exactly two known shapes"). Remedy: define the two input shapes explicitly (a small union type) so the mapping is exhaustive/checked instead of defensive-by-convention; would also catch the day a third caller feeds it a differently-cased shape.
- Otherwise well-organized: one function per lifecycle verb, `unwrap<T>` is a clean single-purpose error boundary, `resolveFullId`'s case-insensitivity rationale is documented inline. `listSandboxes` / `listSandboxesPage` cleanly separate the "fetch everything" and "one page" cases rather than overloading one function with a mode flag.

## apps/api/src/audit.test.ts

health: **clean**

- No structural findings. Tight, well-organized `describe` blocks matching the module's actual surface (`actorTypeOf`, `sourceOf`, `canReadAudit`, `audit()`, `auditSafetyNet`). The safety-net tests in particular do real work verifying negative cases (idempotent lifecycle no-ops, route-miss vs matched-handler 404, redirects) rather than only happy paths. Nothing to extract or shrink.

## hosts/host-agent/internal/family/family.go

health: **clean**

- No structural findings. Single exported entry point (`Detect`) as the file banner promises; the classification tables (`microarchFor`, `shortVendor`) are pure data-driven switches with no cross-cutting state. The comment block justifying the `<vendor>-<microarch>-<region>` key design is unusually good documentation of a non-obvious domain constraint (CH's CPUID restore check) — this is exactly the kind of context that prevents future "why not just use the raw CPU string" regressions.

## hosts/host-agent/internal/s3/s3.go

health: **clean**

- No structural findings. Narrow wrapper surface (Upload/Download/Stat/Delete + Key/Bucket helpers) as advertised; each method owns its own bounded timeout with a documented rationale (the multipart-upload timeout formula in particular records a real production incident, not a guess). `Mc()` escape hatch for callers needing the raw client is a reasonable, explicitly-documented "no wrapper for everything" boundary rather than a growing façade.

## hosts/host-agent/cmd/host-agent/cgroup.go

health: **clean**

- No structural findings. `useSystemdRun` / `useBuildSlice` are two independent capability-probe booleans, each with a documented reason they can't be merged (a host can have `pt-vms.slice` without `pt-builds.slice`), so this isn't the "tangled one-off boolean" anti-pattern — it's two genuinely independent facts about host provisioning state, each read once at startup and branched on once per call site. `launchCH` / `launchVirtiofsd` share the "systemd-run wrap vs bare exec fallback" shape but the two `wrap` arg lists are different enough (memory/CPU math only applies to the VM, not to virtiofsd) that a shared helper would need its own mode flag — not obviously a win over the current duplication.

## apps/api/src/api/sandboxes.naming.test.ts

health: **clean**

- No structural findings. Same well-scoped DB-stub + behavioral + source-guard pattern as `profile.test.ts`; covers the real edge cases that matter for a per-org unique constraint (pre-check 409, race-condition 23505 backstop, no-op skip, soft-delete 404).

## apps/api/src/api/providers.ts

health: **ok**

- [BOUNDARY | 144-148 | provider-script location resolved by probing two hardcoded, guessed filesystem paths | `scriptCandidates` guesses `${process.cwd()}/../../infra/scripts/providers/...` (dev) or `/opt/platinum/infra/scripts/...` (prod) and picks whichever `existsSync`. This bakes a deploy-topology assumption into application code and will silently break (500, not a config error) the day either path changes. Remedy: resolve via an env var (e.g. `PT_SCRIPTS_DIR`, defaulting to one of today's two paths) so deploy topology is a config concern, not a guessed-path list embedded in the route handler.]
- [LEGIBILITY | 185-191 | `credsToEnv` has no `default` branch | `Kind` is a closed union so every case is handled today, but the function's return type allows falling through if `Kind` ever grows without a matching case here (TS narrowing will catch it at the call site with strict settings, but it's worth an explicit `default: return assertNever(kind)` so the failure mode is a compile error, not a silently-empty env object at runtime.]
- Otherwise a clean, single-purpose admin route file: per-kind zod schemas colocated with the `CredsByKind` dispatch map keep "add a new cloud provider" to one place; `requireAdmin`/`publicShape` are small, real (non-passthrough) helpers.

## apps/web/app/_landing/economics.tsx

health: **ok**

- [LEGIBILITY | 34-42 | competitor pricing table is a hardcoded literal inside a client component, with the supporting research (10+ more vendors, full rate breakdowns) living only in a comment block (10-24) | Not urgent, but if this table is touched often (per the file's own "keep the comment block in sync when touching numbers" note) it's a candidate to move to a small `pricing-data.ts` co-located file, separating "data that needs quarterly research updates" from "component that renders it." Would also let a future non-landing surface (e.g. a pricing page) reuse the same table without re-deriving it from a `.tsx`.
- No other structural findings — `Picker`/`Slider` are small, real, reusable presentational components (not passthrough wrappers), `monthly()`/`money()` are pure and easy to unit-test, and the render logic (sort competitors, compute `savePct`) is linear and easy to follow at this size (~200 lines).
