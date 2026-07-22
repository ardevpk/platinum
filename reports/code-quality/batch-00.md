# Code Quality Review — batch-00

## apps/web/app/dashboard/page.tsx (6505 lines)

health: **messy** (structurally a god-file / god-component tree, but internally well-commented, no dead branches, no TODO/FIXME debt markers found)

Context: file is `@ts-nocheck`, explicitly documented in `apps/web/AGENTS.md` as a "verbatim port of dashboard.html … strict types come in the redesign pass." The findings below are what that redesign pass should fix — they are not oversights, they're the acknowledged debt, but should be named precisely so the redesign has a concrete plan instead of a re-transcription.

### Findings

1. **[SIZE | file-level, 6505 lines total, ~90 components/functions in one module]** — Entire dashboard (routing shell, ~30 feature panels: Sandboxes, Templates, Billing, Volumes, Cluster, AuditLog, ApiKeys, Webhooks, Account…, plus every modal/drawer/hook they use) lives in a single file.
   Remedy: split by feature-tab, one file per tab (`sandboxes/`, `templates/`, `billing/`, `volumes/`, `cluster/`, `audit/`, `api-keys/`, `webhooks/`, `account/`), each exporting its top component; hoist the shared primitives (`Modal`, `Drawer`, `Field`, `Callout`, `Badge`, `Pager`/`TablePager`, `useSorted`, `usePaged`, `useDebounced`, `useRowSelection`, `toast`, `confirm`, skeleton helpers) into a `dashboard/_shared/` module. `page.tsx` becomes just `App()` + the tab-route table. This is pure move-code, zero behavior risk, and is the natural first step before the planned JSX/type pass.

2. **[MISSED-SIMPLIFICATION | 6423-6461, `App()` tab body dispatch]** — A 14-branch `if/else if` chain selects the tab body, and 3 of those branches (`apps` 6426-6436, `volumes` 6437-6446, `cluster` 6447-6452) repeat the identical "flag disabled → `window.location.hash = 'sandboxes'` + render a fallback string" guard verbatim.
   Remedy: replace the chain with a declarative route table: `const TABS = { sandboxes: { render: () => h(Sandboxes,…) }, apps: { gate: me => me?.features?.appsEnabled, render: … }, volumes: { gate: …, render: … }, cluster: { disabled: true, redirectTo:'sandboxes', message:'moved to /_admin/' }, … }`, plus one `resolveTab(tab, me, TABS)` that applies the gate/redirect/render dispatch once. Deletes the 3x-duplicated bounce logic and turns "add a tab" into a data-table edit instead of another `else if`.

3. **[MISSED-SIMPLIFICATION | 6453-6491, `canManage` recomputed 4x]** — `me?.role === 'admin' || me?.orgRole === 'owner' || me?.orgRole === 'admin'` is copy-pasted at lines 6453, 6454, 6488, 6491 (and the equivalent `canView` again at 5466 inside `AuditLog`).
   Remedy: compute `const canManage = isOrgManager(me)` once in `App()` (and export the `isOrgManager()` predicate from the shared module for `AuditLog` to reuse), pass it down. One invariant, one place to change if the role model changes.

4. **[MODULARITY | 1661-2059, `Sandboxes()` ~410 lines]** — Single component owns: list fetch/poll/filter/sort/paginate state, 4 independent side-effects, 6 mutation handlers (`act`, `del`, `rename`, `bulkAct`, `bulkDelete`, `sweepFailed`), row-selection wiring, maintenance-banner derivation, AND the full table/toolbar/modals JSX.
   Remedy: extract `useSandboxesData({api, authedAt, stateFilter, query, limit, offset})` (fetch/poll/filter → `{data, loading, err, refresh}`) and `useSandboxActions({api, refresh, setData})` (act/del/rename/bulk*/sweepFailed) as hooks; leave `Sandboxes()` as composition + JSX only. Same shape recurs at smaller scale in `Templates` (3104-3309), `Cluster` (5017-5264), `Webhooks`/`ApiKeys` — same remedy applies once the pattern is named as a hook pair.

5. **[LEGIBILITY | 76, `clearToken`]** — Defined, documented as an intentional no-op shim "so we don't have to chase its references through the file" — but `grep` shows there are no remaining references to chase; it is simple dead code now.
   Remedy: delete `clearToken` (1 line + its comment).

### Not flagged (deliberately)
- Blanket `// @ts-nocheck` (line 1) and the `eslint-disable` block (line 10) are a boundary smell in isolation, but are the documented, temporary contract for this port — not re-flagging as a fresh finding.
- No `TODO`/`FIXME`/`HACK`/`XXX` markers found anywhere in the file (`grep` clean) — the extensive inline comments read as genuine design-decision records, not deferred work.
- Individual panels (`CreditsPanel`, `LimitsPanel`, `MemberCapsPanel`, `Modal`, `Drawer`, `Pager`/`TablePager`, `useSorted`) are each internally clean, single-purpose, well-commented — the DS primitives section (228-365) in particular is a genuine reuse layer, not duplicated ad hoc per-panel.

### Dead / unused
- `clearToken()` (line 76) — unreferenced, safe to delete (see finding 5).
- No unused exports: the file has exactly one export (`export default App`), everything else is module-private.
