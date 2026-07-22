# Code quality review — batch 50

Scope: 9 small/utility files (largest is 24 lines). No file exceeds any size threshold; review is calibrated accordingly — this batch is mostly clean, so findings are sparse and mostly about a dead file and one duplication.

---

## apps/api/src/billingGuard.test.ts
health: clean

- No findings. 24-line unit test, three cases, each asserts the documented "never throws" invariant. Comment explains *why* (advisory-not-refusal migration) instead of restating the code. Good example file.

---

## apps/web/lib/llms.ts
health: clean

- [LEGIBILITY | line 8 | `const data: any = page.data;` widens the whole downstream page-data object to `any`, so `data.title`, `data.description`, `data.getText`, `data.getSchema` are all unchecked property probes | Remedy: `InferPageType<typeof source>['data']` almost certainly already types `title`/`description`; the two capability checks (`getText`/`getSchema`) are the only genuinely dynamic bits — narrow with `'getText' in data` against the real union type instead of blanket `any`, or define a small `LlmSourcePage = { title?: string; description?: string } & ({ getText: ... } | { getSchema: ... })` union so the two branches are exhaustive by type rather than by runtime duck-typing.]
- Otherwise a well-commented, single-purpose function; no dead code.

---

## infra/scripts/providers/hetzner.sh
health: clean

- No findings. Deliberate stub with `exit 2` and a clear comment on the real implementation contract. Not dead — it's a documented placeholder in an active provider-abstraction pattern (see hcloud/other provider scripts presumably alongside it).

---

## apps/web/app/sitemap.ts
health: clean

- [BOUNDARY | line 8 | `base = 'https://platinum.dev'` is a hardcoded literal duplicated across sitemap.ts, llms.txt/route.ts (implied `https://platinum.dev${p.url}`), and likely robots.ts/layout.tsx per AGENTS.md | Remedy: hoist to one exported `SITE_URL` constant (e.g. `lib/site.ts`) and import it everywhere the origin is stamped, so a domain change is a one-file edit instead of a grep-and-replace.]

---

## apps/api/src/regionSql.ts
health: clean

- No findings. Textbook single-purpose predicate builder with the invariant (no-op until PT_REGION is set) spelled out in the header comment. This is the canonical home the llms.txt hardcoded-URL finding above should imitate.

---

## infra/scripts/onfailure-alert.sh
health: clean

- No findings. Comment explains a genuinely non-obvious systemd escaping gotcha (why this can't be inlined in the unit file) — exactly the kind of comment that prevents someone "simplifying" it back into a regression.

---

## apps/web/app/llms.txt/route.ts
health: clean

- [BOUNDARY | line 11 | `(p.data as any).description` — same `any`-cast pattern as lib/llms.ts, duplicated here | Remedy: same fix as llms.ts — type `source.getPages()` page data once (or reuse a shared `PageMeta` type) instead of re-deriving the cast at each call site.]
- [BOUNDARY | line 9/12 | `https://platinum.dev` hardcoded again (see sitemap.ts finding) | Remedy: same `SITE_URL` constant.]

---

## apps/web/app/_landing/journey-mount.tsx
health: clean

- [MISSED-SIMPLIFICATION | journey-mount.tsx:8-13 vs hex-3d-mount.tsx:8-13 | Two files are structurally identical — both are `'use client'` wrappers whose entire body is `dynamic(() => import(X), { ssr: false, loading: () => <div .../> })` exported as a default component, differing only in the import path and the loading placeholder's inline style | Remedy: extract one generic factory, e.g. `function makeSsrOffMount(loader: () => Promise<{default: ComponentType}>, loadingClassName?: string, loadingStyle?: CSSProperties)` in a shared `_landing/dynamic-mount.tsx`, and have both `journey-mount.tsx` and any future canvas mounts call it with one line each. This is the generalizable version of "same pattern as the old hex-3d-mount.tsx" the file's own comment already admits to copy-pasting.]

---

## apps/web/app/_landing/hex-3d-mount.tsx
health: DEAD

- [STRUCTURAL-REGRESSION / DEAD FILE | hex-3d-mount.tsx (whole file, and its import target hex-3d.tsx) | `apps/web/app/page.tsx` imports `JourneyMount` from `./journey-mount`, not `Hex3DMount` — grep across `apps/web` (excluding `.next` build output) shows zero source references to `hex-3d-mount` or `Hex3DMount`; only stale `.next/**` chunk maps from a prior build still mention it | Remedy: delete `hex-3d-mount.tsx` and `hex-3d.tsx` (verify the latter has no other importer first) now that `journey-mount.tsx`/`journey-canvas.tsx` supersede them — the file's own comment ("same pattern as the old hex-3d-mount.tsx") confirms it was left behind by the migration rather than kept intentionally.]

---

# Summary of dead/unused

- **DEAD**: `apps/web/app/_landing/hex-3d-mount.tsx` (and likely `apps/web/app/_landing/hex-3d.tsx`, its sole import target) — superseded by `journey-mount.tsx` + `journey-canvas.tsx`, no live source references remain.
- No TODO/FIXME/HACK markers found in any of the 9 files (hetzner.sh's "not yet implemented" is a deliberate documented stub, not a debt marker).
- No unused exports found beyond the dead file itself.
