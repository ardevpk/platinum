# Code quality review — batch 11

Scope: `apps/web/app/dashboard/OrganizationTab.tsx`, `apps/web/app/dashboard/AppsTab.tsx`, `apps/api/src/db/schema.ts`

---

## apps/web/app/dashboard/OrganizationTab.tsx (769 lines)

**health: ok**

Well-typed, well-commented, decoupled via props (`api`/`me`/`toast`/`confirm`) from the legacy `page.tsx` host. Genuinely clean in structure — one concern (org identity/members/invites) with small presentational helpers (`Card`, `SegmentBar`, `QuotaCell`, `Chip`) factored out.

| severity | line | issue | remedy |
|---|---|---|---|
| MISSED-SIMPLIFICATION | 104, 429-435 | `view: 'organization' \| 'members'` prop plus `showMembers`/`showOrg` consts are both hard-wired to `true` ("Members lost its own nav item" — the prop is now vestigial per the comment). All call sites conditioned on these two booleans (`showOrg && (...)`, `showMembers && (...)`, `showMembers && isOwnerOrAdmin && ...`) are therefore dead branches disguised as live conditionals. | Delete the `view` prop from `OrganizationTabProps`, delete `showMembers`/`showOrg`, and unwrap the three `{showX && (...)}` blocks to unconditional JSX. Grep callers of `<OrganizationTab view=…>` in `page.tsx` and drop the now-unused prop there too. |
| MODULARITY | 225-356, 361-427 | `InviteModal` and `ReceivedInvitesModal` are full standalone drawer/dialog components (130 and 65 lines) defined inline in the same file as the tab that uses them, each with their own escape-key/scroll-lock effects that duplicate the same pattern. | Extract to `OrganizationTab/InviteModal.tsx` and `OrganizationTab/ReceivedInvitesModal.tsx` (or a small shared `useEscapeToClose()` hook to dedupe the two nearly-identical `useEffect(() => { document.addEventListener('keydown', …) })` blocks at 249-255 and 368-372). Not urgent — file is well under the 1000-line flag — but worth doing if this file grows further. |
| LEGIBILITY | 127-138 | `loadSeenInvites`/`saveSeenInvites` do manual try/catch JSON localStorage plumbing that's a common pattern likely duplicated elsewhere in the dashboard (toast/dismissal "seen" state is a recurring UI need). | If a second "seen"-tracking UI shows up elsewhere in dashboard, promote this pair into a tiny shared `useSeenSet(key)` hook rather than re-copying it. Not worth doing preemptively for one call site. |

No dead code, no unused exports, no TODO/FIXME markers.

---

## apps/web/app/dashboard/AppsTab.tsx (764 lines)

**health: messy**

Explicitly `@ts-nocheck` + `React.createElement` port (per file header and `AGENTS.md`, converting to JSX/TS is an intentionally deferred later phase — noted, not re-litigated here). Independent of that migration debt, the file mixes four separate UI surfaces in one module with no internal file boundaries.

| severity | line | issue | remedy |
|---|---|---|---|
| SIZE / MODULARITY | 253-547 | `NewAppModal` is a single ~295-line function component: git-connection state, repo picker, image catalog/search, source-kind switch, slug derivation, resource fields, env editors, and submit — all in one closure with ~25 `useState` calls. | Split by concern: `useGitConnections()` hook (conns/ghApp/connId/repos/patMode/addPat/connectApp, lines 287-337), `useAppFormState()` hook for the source/config field state + `deriveSlug`/`effectiveSlug`/`sourceValid`, and presentational subcomponents `SourceStep` (lines 416-499) and `ConfigureStep` (lines 502-542). The wizard shell (stepper + footer + submit) stays in `NewAppModal`. |
| SIZE / MODULARITY | 550-725 | `AppDetailModal` is a second ~175-line function component doing data loading, 4 mutation actions (deploy/stop/start/restart/rollback), log polling, and 5 sub-views (releases/build/hook/env/logs) all inline via nested ternaries in one giant `h(...)` tree. | Extract each `view === 'x' && h(...)` block (releases table, build-log pane, webhook pane, logs pane) into its own small component (`ReleasesPanel`, `BuildLogPanel`, `WebhookPanel`, `LogsPanel`), keeping `AppDetailModal` as the tab shell + action-bar + data fetching. |
| MODULARITY | whole file | Four independent components (`AppsTab`, `NewAppModal`, `AppDetailModal`, `EditEnvSection`) plus 6 free helper functions (`EnvEditor`, `envToRows`, `rowsToEnv`, `hasSealedUntouched`, `sourceLabel`, `stateTone`/`dplTone`, `Logo`) live in one 764-line file with no exports besides `AppsTab`. | Once the `@ts-nocheck` port is converted (per the AGENTS.md "next phase" plan), split into `AppsTab/index.tsx`, `AppsTab/NewAppModal.tsx`, `AppsTab/AppDetailModal.tsx`, `AppsTab/EnvEditor.tsx`, `AppsTab/helpers.ts`. Not urgent standalone — the AGENTS.md doctrine explicitly defers piecemeal restructuring of this file until the typed rewrite — but worth doing *as part of* that rewrite rather than a second pass. |
| DUPLICATION | 96-103, 189, 199, 634-635, 666-667 | `sourceLabel`/URL-strip (`.replace(/^https?:\/\//, '').replace(/\/$/, '')`) pattern is repeated 4 times (lines 195, 624, 635, 667) instead of a single helper. | Extract a `prettyUrl(url)` helper alongside `sourceLabel` and use it at all 4 call sites. |
| BOUNDARY | whole file | `@ts-nocheck` + blanket `/* eslint-disable @typescript-eslint/no-explicit-any, ... */` means every prop, API response shape (`a.state`, `d.status`, `app.deployments`, etc.) is implicitly `any` with no compile-time contract between this file and the `/v1/apps` API. | Out of scope to fix here (explicitly deferred per AGENTS.md), but flagging: when the typed pass happens, the `App`/`Deployment`/`EnvRow` shapes used throughout (state machine values `running|deploying|created|degraded|stopped|failed`, deployment status `live|healthy|building|booting|superseded|failed`) should become real union types shared with the API's own type, replacing the ad-hoc `stateTone`/`dplTone` lookup objects with a typed exhaustive switch. |

No dead code — file is wired into `page.tsx` (import + `tab === 'apps'` route). No TODO/FIXME markers found (the file's own header calls out `@ts-nocheck` as intentional, not an oversight).

---

## apps/api/src/db/schema.ts (746 lines)

**health: clean**

Long, but it's a flat Drizzle table-definition file (28 tables, ~1 export each) with unusually good comment discipline explaining every non-obvious column, index, and historical incident that motivated it. This is the right shape for this kind of file — no decomposition is warranted; splitting by "domain" (hosts/sandboxes/billing) would just add import indirection for a file that's read top-to-bottom rarely and grepped by column name often.

| severity | line | issue | remedy |
|---|---|---|---|
| BOUNDARY (debt, documented) | 696-700 | `stripeWebhookEvents` table is explicitly commented `DEPRECATED — no longer written to`, kept only for old-row queryability, with an explicit "drop in a later PR" TODO. | Confirm no code path still reads/writes it (`grep -rn stripeWebhookEvents apps/api/src`), then drop the table + write a migration, or leave a tracked ticket — it's precisely the kind of "temporarily permanent" debt that never gets removed once schema.ts stops being read end-to-end. |
| BOUNDARY (debt, documented) | 248-251 | `webhooks.secret` is commented "Legacy plaintext HMAC secret... kept nullable for the migration window... Drop in a follow-up once all rows backfilled." | Same as above — check whether the backfill actually completed; if so, this is a live TODO to close out (drop column + migration), not just a comment. |
| LEGIBILITY (non-issue, confirmed intentional) | 237-239 | Comment-only "tombstone" for the removed `sessions`/`session_commands` tables. | No action — this is good practice (explains *why* something is absent), not a smell. |

No unused exports detected — `apps`/`appDeployments` re-export (line 746) and every `export const` table are referenced by the migration/query layer (not verified line-by-line here, but nothing in this file itself is dead weight). No non-documented TODO/FIXME/HACK markers beyond the two deprecation comments above, which are already self-tracking.
