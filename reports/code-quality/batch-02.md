# Code quality review — batch 02

Scope: `apps/web/app/admin/admin-app.tsx` (3187 lines).

Context that matters for calibrating severity: this file is explicitly documented
(`apps/web/AGENTS.md`) as a **verbatim lift** of the old `apps/web/admin.html` —
`@ts-nocheck`, `htm` tagged-template + `React.createElement` preserved on purpose,
with an explicit note "don't try to convert to JSX or add types piecemeal — do it
as one focused pass." So the file's *macro* shape (one big file, htm templates,
no types) is a known, planned debt, not an oversight. The findings below focus on
things that are unplanned debt: real duplication, an inconsistency against the
file's own stated invariant, and dead code — plus the size finding, since 3187
lines is large even for a "temporary" file that stuck around across many
iterations (`v8 · 2026-06-19` build tag, i.e. it's actively still growing).

## `apps/web/app/admin/admin-app.tsx`

- **[STRUCTURAL-REGRESSION | line 63-96, 626-703, 871-887, 2174-2180]** The file's own header comment declares `apiFetch` as "Single fetch chokepoint for the whole admin panel" specifically so no component can flood the backend and so an open circuit breaker (429/403/503 → 20s cooldown) is honored fleet-wide. But `HostActions.setState` (L626), `HostActions.evacuate` (L652), `HostActions.remove` (L680), `HostCard.rollHost` (L882), and `TemplateRow.onDelete` (L2174) all call raw `fetch(...)` directly instead of `apiFetch`. These are exactly the destructive/high-blast-radius admin actions (quarantine, delete host, drain, roll agent, delete template) — if the backend starts 429/403/503-ing, these mutations neither trip the breaker nor respect one already tripped by a concurrent GET poll, defeating the stated purpose of the chokepoint for the highest-risk calls. Remedy: route every mutation through `apiFetch` (it already does no dedup on non-GET, so there's no cost) — delete the 5 raw-fetch call sites and standardize on one path, matching what `SandboxRow`, `ConfigView`, `OrgTiersView`, `NewTemplateModal`, `NewHostModal`, `InvitesTab` already do correctly.

- **[MISSED-SIMPLIFICATION | ~10 call sites: `CommandsTab` L1328, `SandboxesTab` L1385, `AuditView` L1414, `EventsView` L1467, `BillingView` L1519, `TopOrgsView` L1795, `OrgsView` L1819, `InvitesTab` L2842, plus the `loading/err/empty/table` branch inline in `ConfigView`/`OrgTiersView`/`CapacityView`]** Every one of these ~10 components repeats the identical four-way branch — `loading&&!data → <SkelTable .../>`, `err → <div class="text-red-400">`, `rows.length===0 → empty message`, else `<table><thead>...<tbody>{rows.map(...)}</tbody></table>` — with only the column list, skeleton `cols`, and row-renderer varying. This is the single biggest lever in the file: extract one `<AsyncTable heads cols renderRow rows loading err emptyMessage skeletonRows />` component (or a `useAsyncTableView` hook returning `{Loading, Error, Empty, Table}` render props) once, and every one of these ~10 view components collapses from ~25-40 lines of table scaffolding to just its column defs + row renderer. Would delete an estimated 250-350 lines net and make every future admin list view a 15-line component instead of a 40-line copy-paste.

- **[SPAGHETTI | line 193-206, 383-396]** The dialog system (`_dlgSeq`/`_dlgListeners`/`_dlgCurrent`/`_dlgSet`/`_dlgOpen`/`_dlgResolve`) is a hand-rolled module-level mutable singleton + manual pub-sub, reimplementing what `useSyncExternalStore` (React 18/19, already available here) or a 10-line Zustand-style store gives for free with less boilerplate and no "last open wins" footgun comment to remember. Low urgency (it's self-contained, well-commented, and works), but if this file is ever split up, this is the piece most likely to grow bug-prone — replace with `useSyncExternalStore(subscribe, () => _dlgCurrent)` in `DialogHost` and drop the manual `_dlgListeners` Set.

- **[SIZE | whole file, 3187 lines]** One file mixes: fetch/circuit-breaker infra, a full dialog framework, ~15 design-system primitives (Btn/IconBtn/Skel*/Modal/Field/Input), the hosts/sandboxes/templates/commands/audit/events/billing/orgs/tiers/finance/invites views (each a self-contained mini-app), a terminal (xterm+websocket) modal, and the root `App`/`Shell`/`NAV` routing. Given the file is explicitly slated for a later JSX/TS pass (per AGENTS.md), the lowest-risk next step (before or independent of the TS conversion) is a **directory split by concern, not by rewrite**: `admin/lib/{api.ts, dialogs.tsx}`, `admin/primitives.tsx` (Btn/IconBtn/Skel*/Modal/Field/Card/Badge), `admin/views/{hosts,sandboxes,topology,commands,audit,events,billing,orgs,tiers,finance,invites,config}.tsx`, `admin/shell.tsx` (NAV + Shell + App). Each view file becomes small; `admin-app.tsx` becomes a thin barrel. This is a pure move (no behavior change), so it doesn't conflict with "don't convert piecemeal" — it just stops one file from growing to 4000+ lines before the real redesign pass lands.

- **[BOUNDARY | line 835]** `${ChevronRight ? '' : ''}` — a no-op ternary that always evaluates to `''` regardless of the condition; leftover debug/placeholder code. Delete it (0 behavior change).

- **[LEGIBILITY | line 728-730]** `STORAGE_DOT = ['●']` is defined but never referenced anywhere in the file (confirmed via grep) — the storage-panel legend hardcodes `'●'` inline instead (L744). Dead export; delete.

- Credit: `Card`/`Badge`/`Btn`/`IconBtn`/`Field`/`Input`/`Pager`/`useFetch`/`usePaginated`/`useDebounced` — the shared primitives and hooks section (L107-523) is genuinely clean: small, single-purpose, well-commented on the *why*, and consistently reused across every view below it. `OrgTiersView`'s tier/override resolution logic (L1919-1928, `resolveCaps`) is a good example of an explicit, well-documented precedence chain (org override → tier → default) rather than a tangle of nullable booleans.

**Health: messy** — not because of any single defect, but because the documented-as-temporary "one giant file" state has now accumulated enough real duplication (the ~10x repeated async-table scaffold) and one real invariant violation (raw `fetch` bypassing the stated single chokepoint) that it's due for the split, independent of the planned TS/JSX pass.
