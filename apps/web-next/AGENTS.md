<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# Platinum web-next — orientation for agents

Migration target for the old static `apps/web/` (index/dashboard/admin/docs HTML files). 1:1 feature parity is shipped; the landing has a fresh "platinum metallic" redesign.

## Stack
- Next.js 16 (App Router) · React 19 · Tailwind v4 · TypeScript · bun
- No shadcn yet — existing custom primitives carried over from `apps/web/`. Add shadcn only when redesigning dashboard/admin.

## Routes
| URL | File | Notes |
|-----|------|-------|
| `/` | `app/page.tsx` | Server component, new platinum-themed split landing |
| `/docs` | `app/docs/page.tsx` | Scalar API reference. Server-builds the live `/openapi.json` + repo `docs/*.md` guides into one document (`_docs/build-spec.ts`), themed platinum via `customCss` (`_docs/theme.ts`). Try-it rides the same-origin `/` proxy |
| `/dashboard` | `app/dashboard/page.tsx` | Full SPA, ~3400 LOC, **@ts-nocheck** — lifted verbatim from `apps/web/dashboard.html` |
| `/_admin` | rewritten to `/admin` → `app/admin/page.tsx` | **@ts-nocheck**, uses htm + xterm + lucide |

## API proxying
All `/api/*`, `/v1/*`, `/internal/*`, `/openapi.json`, `/docs/*.md` are rewritten in `next.config.ts` to `process.env.NEXT_PUBLIC_API_ORIGIN` (default `https://api.platinum.dev`). Cookie auth (`pt.session_token`, Domain=`.platinum.dev`) works because the frontend and the API share the apex. Browser sees same-origin.

## Landing design system (`app/_landing/`)
Scoped under the `.landing-root` class so it cannot leak into `globals.css` (which dashboard + admin still depend on).

- `landing.css` — CSS-var palette `--pt-50…950`, `.pt-metal` gradient text, `.pt-sheen` animation, `.pt-frame*` hairlines, `.pt-corners` + `.pt-tick-bl/br` for machined `+` corner marks, `.pt-btn-*`, `.pt-cell`, `.pt-element` (periodic-table-style Pt badge), `.pt-grain` (inline-SVG noise).
- `metallic-hex.tsx` — SVG hex with `feSpecularLighting` filter, animated point-light, axonometric offset for fake extrusion, gentle mouse-parallax tilt. **Placeholder for eventual WebGL** — swap in via `dynamic(import, { ssr: false })` when ready, don't add Three.js to the main bundle.
- `right-pane.tsx` + `scroll-spy-tabs.tsx` — the scrollable right column with `IntersectionObserver`-driven sticky tabs.
- `install-code.tsx` — tabbed CLI/SDK/MCP/Skill code block.
- `cta-probe.tsx` — preserves the original sign-in detection that swaps the hero CTA on a live session.

Theme rules:
- Sharp edges only (`border-radius: 0` is forced inside `.landing-root`).
- Primary text colour is the platinum gradient (`.pt-metal`); use sparingly on headlines and inline keywords.
- Purple (`--pt-purple #a78bfa`) is for accents only — the "new" pill bullet, code `pt-kw`, the inner glow on the hex, and code tokens. Never for body text or chrome.
- Mono typography (JetBrains Mono). Wide tracking (`tracking-[0.16-0.22em]`) on uppercase labels.

## Dashboard + admin
Lifted verbatim from the static pages, including the `React.createElement(...)` and `htm` template styles. Both files start with `// @ts-nocheck` because they were untyped JS. **Don't try to convert to JSX or add types piecemeal** — that's the next phase, do it as one focused pass per page.

SSR caveats: any `useState(() => location.…)` / `useState(() => window.…)` initialiser must guard `typeof window === 'undefined'` (Next renders an initial pass on the server even for `'use client'` pages). The dashboard already has one such guard (top of `App()`); add more if you touch initialisers.

xterm: `apps/web-next/app/admin/page.tsx` re-publishes `window.Terminal` and `window.FitAddon.FitAddon` from the npm packages so the original `new window.Terminal(...)` references resolve. Don't remove the global re-publish unless you also refactor the terminal modal.

## What's left (in order)
1. Verify production build (`bun run build`) — not done yet because memory was tight; the typecheck passed.
2. Cutover deployment — swap `apps/web/vercel.json` to point at `apps/web-next/`, or set up `web-next` as its own Vercel project.
3. Redesign dashboard in the platinum theme (CSS re-skin first, JSX/TSX conversion second).
4. Redesign admin the same way.
5. Replace the SVG hex with a real WebGL piece, lazy-loaded.
6. Add shadcn primitives for the upcoming dashboard/admin redesigns.
