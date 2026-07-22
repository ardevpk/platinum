# Code Quality Review — Batch 51

Scope: 9 small utility/route/command files. Every file was read in full (all ≤17 lines). This is an unusually clean batch — no file approaches the size/complexity thresholds that would trigger a decomposition or state-machine finding.

---

## packages/cli/src/commands/regions.ts
health: clean

No findings. Thin, well-commented `citty` command: declares columns, calls `handler`, renders. Comment explains the semantic contract (canonical `--region` values) rather than restating the code. No dead code, no unused exports.

---

## apps/edge/src/previewToken.ts
health: clean

No findings. Single pure function with a precedence contract spelled out in the header comment and mirrored exactly in the `??` chain (query → `x-pt-token` → `x-pt-preview-token`). Explicitly kept import-free for unit-testability — good boundary discipline, not a smell.

---

## apps/web/app/robots.ts
health: clean

No findings. Standard Next.js `MetadataRoute.Robots` export, matches the documented crawl policy (dashboard/admin/cli-auth disallowed). Nothing to simplify.

---

## apps/web/app/admin/page.tsx
health: clean

No findings — this is intentionally a stub. It exists solely to `dynamic(..., { ssr: false })`-load `./admin-app` because `xterm` touches `self` at module-eval time and would crash SSR. The comment states the reason precisely; this is the correct code-judo (isolate the SSR-incompatible surface behind a boundary component) already applied, not a workaround to flag.

Note: `admin-app.tsx` itself is out of scope for this batch (AGENTS.md flags it as `@ts-nocheck`, ~lifted-verbatim legacy code) — worth a dedicated review pass later, but not reviewable here since it wasn't in the file list.

---

## apps/web/app/md/[...slug]/route.ts
health: clean

No findings. Route handler is a straight-line fetch → 404-guard → render. Comment explains why this path exists separately from `/docs/*.md` (avoids a proxy rewrite collision) — a real boundary decision, not accidental duplication.

---

## packages/cli/src/commands/open.ts
health: clean

No findings. Minimal `citty` command wired to `openUrl`. `note`/`paint` usage is consistent with sibling CLI commands (per the codebase's own conventions, not verifiable further in this batch).

---

## apps/web/app/llms-full.txt/route.ts
health: clean

No findings. Fetches all doc pages, maps through the same `getLLMText` helper used by `md/[...slug]/route.ts`, joins with a separator. Correctly reuses the canonical `getLLMText` (from `@/lib/llms`) rather than re-implementing per-page markdown extraction — good example of avoiding duplication between this file and the sibling `/md/[...slug]` route.

---

## apps/web/lib/og.ts
health: clean

No findings. Single-purpose descriptor function keyed off `page.slugs`, in lock-step with the `app/docs-og/[[...slug]]/route.tsx` handler per its own comment. No unnecessary abstraction — it's a plain object literal, not a wrapper.

---

## apps/api/src/cpRegion.ts
health: clean

No findings. Computes `PT_REGION` from `PT_REGION` env or a legacy `PT_LEADER_SCOPE='region:<x>'` fallback. The legacy-fallback branch is a real (documented) backward-compat need, not spaghetti — it's a single `??` chain, well-commented, and the file's "leaf module, zero imports" constraint (so both `leader.ts` and `regions.ts` can share it without pulling in `db/client`) is a deliberate, correctly-justified boundary design.

Minor legibility-only observation (not flagged as a finding — too trivial to rank): the fallback could be a tiny named helper (`parseLegacyLeaderScope`) if it ever grows a third source, but at one line it's not worth the extra indirection today.

---

## Dead code / unused exports / TODO markers

- No TODO/FIXME/HACK markers found in any of the 9 files.
- No file in this batch looks dead — each is either a live Next.js route (`robots.ts`, `admin/page.tsx`, `md/[...slug]/route.ts`, `llms-full.txt/route.ts`), a live CLI command registered presumably in the CLI's command table (`regions.ts`, `open.ts`), or a small shared utility with a documented single consumer/purpose (`previewToken.ts`, `og.ts`, `cpRegion.ts`).
- All exports observed (`extractPreviewToken`, `robots`, `Page`, `GET` ×2, `getPageImage`, `PT_REGION`, `regionsCommand`, `openCommand`) appear to be the intended public surface of their module (default route export, or a named export consumed by a sibling module per the file's own comments) — no evidence of orphaned exports within this file set.
