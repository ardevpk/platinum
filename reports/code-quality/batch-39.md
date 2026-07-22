# Code quality review — batch 39

9 files. All are small (≤70 LOC) except journey-quote.tsx's animation math, which is dense but bounded. No file in this batch is anywhere near the 1000-line / 150-line-function thresholds, so the review is mostly BOUNDARY/LEGIBILITY/MODULARITY level — no STRUCTURAL-REGRESSION or MISSED-SIMPLIFICATION found in this batch.

---

## apps/api/src/billingGate.ts
health: clean

- [LEGIBILITY | 26 | `Executor` type is `{ execute: (q: any) => Promise<any> }`, fully untyped in/out | Low priority: drizzle's `sql` template already produces a typed `SQL` param; could type `execute<T>(q: SQL): Promise<T[]>` and let call sites specify row shape instead of casting `as any[]` at every call site (lines 46, 63). Not urgent — comment explains the structural-typing reason.]
- [BOUNDARY | 46, 63 | `as any[]` cast on every raw-SQL result | Introduce a tiny `queryRows<T>(ex, sql)` helper in this file that does the cast once, so `rows[0]?.internal` / `rows[0]?.balance` get inferred types at the two call sites instead of `any`.]
- Both exported predicates (`billingEnforcedFor`, `creditGateBlocked`) are used live in `billing.ts`, `api/billing.ts`, `api/sandboxes.ts` (7 call sites) and covered by `billingGate.int.test.ts`. No dead code. Good file: clear doc comment on fail-open rationale, DI'd flags for testability, tight scope.

## apps/api/src/api/_helpers.ts
health: clean

- [LEGIBILITY | 36 | `orgScope(auth, table: { orgId: any })` — `orgId: any` weakens the one function whose whole job is a security boundary | Type `table: { orgId: SQL.Aliased | PgColumn }` (or use drizzle's `AnyColumn`) instead of `any`, so a caller passing the wrong column can't silently compile. Given the docstring's own words ("makes the security boundary explicit"), the boundary itself should be typed as tightly as drizzle allows.]
- [LEGIBILITY | 56 | `waitForCommand` polls with `Bun.sleep(pollMs)` and a wall-clock `Date.now()` loop, no cancellation / abort signal | Fine at present scale (9 call sites, bounded timeouts); if a caller ever needs to abort early (e.g. request cancelled), this will need an `AbortSignal` param. Not urgent, just a growth seam to note.]
- Genuinely good extraction: both helpers replace duplicated logic (41x and 9x per the header comment) and are used at all the call sites they claim (`orgScope` in 10 files, `waitForCommand` in 3). No dead code.

## packages/cli/src/commands/volume.ts
health: clean

- [BOUNDARY | 9-11 | `COLS` `get()` accessors do `r.size_gb ?? r.sizeGb ?? '-'` / `r.attachedTo ?? r.attached_to ?? '-'` to paper over the API's inconsistent camelCase-vs-snake_case response shape (documented at line 5-6: GET returns camelCase, POST returns snake_case) | This is a symptom fix in the CLI for a real API-layer inconsistency. The correct fix lives upstream in the API's response serialization (should return one casing convention everywhere), not by hardening every CLI consumer against both shapes. Flag for the API team; not fixable in this file alone.]
- Otherwise a clean, formulaic citty command module — same shape as the rest of the CLI, no local invention. `rm`/`delete` and `list`/`ls` aliases are the only "cleverness" and both are intentional UX conveniences.

## infra/cp-swap.sh
health: ok

- [BOUNDARY | 35 | `want=$(grep ... || true)` under `set -euo pipefail` — silent-death footgun already bit them once in prod (per the comment) | Comment explains the fix is correct as-is; no further action, but worth noting this class of bug (pipefail + no-match grep) likely recurs elsewhere in `infra/*.sh` — worth a repo-wide grep audit outside this batch.]
- [MODULARITY | 39-54 | Health-poll loop (`for i in $(seq 1 30); do curl ...; done`) is inlined once here; likely duplicated in other deploy scripts (e.g. host-agent swap, if one exists) | Not verifiable in this batch, but if a sibling script has the same 10-line curl-retry-grep pattern, extract to `infra/lib/health-poll.sh` sourced by both. Flag to check on next infra script batch.]
- Well-commented, correct blue-green swap with real auto-rollback semantics (stop new, keep old, `exit 1`). Good file for a bash deploy script.

## apps/web/app/_landing/journey-quote.tsx
health: ok

- [LEGIBILITY | 41-51 | Fade in/out timing math (`smoothstep` calls with band-specific magic constants `0.14`, `0.86`, `0.48`, `0.55`, `0.08`, `0.4`) is a hand-tuned state machine encoded as inline arithmetic with a ternary embedded in the `fadeOut` formula (line 50: `... * (idx === 5 ? 1 : 0)`) | The comments do explain *why*, which saves this from being unreviewable, but the six magic numbers plus the "foam→cube swap dip" ternary are exactly the kind of "one-off booleans tangling control flow" pattern the review is asked to flag. Concrete remedy: extract a small table `const BAND_TIMING = [{fadeInEnd:0.14, fadeOutStart:0.86}, ...]` per band index (or per band-pair for the split last band) and replace the inline literals with `BAND_TIMING[i].fadeInEnd` etc. Doesn't reduce LOC much but turns tuning into editing a table instead of re-deriving smoothstep algebra.]
- [BOUNDARY | 58 | `shown.current !== idx && (op < 0.08 || op > 0.4 || shown.current === -1)` — a heuristic ("normally invisible, but on fast scroll force it anyway") baked directly into the render-time condition | This is a real, documented UX compromise (comment lines 53-57 explain it well) — acceptable as-is; flagging only because it's the kind of imperative special-case that's easy to regress if someone edits the surrounding thresholds without re-reading the comment. No action needed beyond keeping the comment in sync.]
- Single default export, used once (`app/page.tsx`). Not dead. The imperative-DOM-mutation style (writing directly to `el.style`/`el.textContent` instead of React state) is a deliberate, reasonable perf choice for a scroll-driven per-frame update — correctly avoids re-render churn.

## infra/_migrate_steps.sh
health: messy (likely DEAD)

- [DEAD CODE SUSPECT | whole file | No caller found anywhere in `infra/` (`grep -rl _migrate_steps.sh infra` → zero hits) and it's a one-time `dnah→platinum` rename/migration script (referenced hosts/paths `/tmp/ha`, `/tmp/ia`, `/tmp/ka`, `/tmp/infra-new/` imply it's invoked manually via scp+ssh, not from another script) | This reads as a completed one-off migration runbook (per user's memory: "justavps sunset → platinum.dev LIVE on prod (2026-07-21)" and "dnah" naming matches the old brand). If the migration is done, delete the file (or move it to a `infra/archive/` or the runbook doc) rather than let it rot in the live infra tree where the next reader will assume it's still exercised. Confirm with user before deleting since it may be kept intentionally as a runbook.]
- [LEGIBILITY | 3 | `set -uo pipefail` (no `-e`) — every following command relies on manual `|| true` instead of the shell's fail-fast, so a real failure mid-script (e.g. `install` failing) is silently swallowed and the script keeps going, ending in a possibly-broken half-migrated state reported only via the diagnostic echoes at the bottom | If this script is kept as a real runbook, add `-e` and remove the redundant `|| true` guards from steps that are supposed to be load-bearing (installs, mounts) — currently a failed `install -m0755 /tmp/ha /usr/local/bin/host-agent` would not stop the script.]
- Substantial sequential orchestration (stop services → migrate data → migrate config → install binaries → rewrite units → rebuild bridge/nft → restart → verify) with no rollback path if a mid-sequence step fails — acceptable for a manual one-shot cutover script but worth flagging if it's meant to be re-run/idempotent (it is written idempotently per-step with `-f`/`-d` guards, so re-run is roughly safe modulo the `-e` point above).

## apps/api/src/compat/core/execService.ts
health: clean

- [LEGIBILITY | 44-53 | `parts`/`run`/`line` construction mixes three concerns (cwd prefix, env prefix, final join) in one linear sequence of mutations to `run` and `parts` | Minor; could be `const segments = [cwd && \`cd ${shellq(cwd)}\`, env ? wrapWithEnv(base, env) : base].filter(Boolean).join(' && ')` to make the "each concern contributes zero-or-one segment" shape explicit, but current version is short enough (10 lines) that this is a nit, not a structural issue.]
- Good file: single shared `unwrapExec` eliminates duplicate response-unwrapping between `exec` and `runCode`; `shellq` is documented as mirroring the native implementation for behavioral parity. No dead exports — both `exec`/`runCode` are the vendor-compat surface (used by adapter layers per the header comment).

## apps/api/src/compat/core/fileService.ts
health: clean

- [DUPLICATION | 13, 20, 26, 32, 46, 54, 61 | `const full = await resolveFullId(auth, id);` repeated verbatim at the top of all 7 exported functions, and `check(res.status, (res.body as any)?.error)` repeated 5 times | Minor, common in this compat-layer style (matches execService.ts's pattern). Could collapse with a tiny wrapper: `async function withId<T>(auth, id, fn: (full: string) => Promise<T>)` but the current form is arguably more readable/greppable for a small vendor-compat surface — flagging as a candidate only, not a strong recommendation.]
- [BOUNDARY | 42 | `mtimeMs: e.mtime_ms ?? (typeof e.mtime === 'number' ? e.mtime : undefined)` duplicated identically at line 51 | Extract a 1-line `toMtimeMs(e: any)` helper shared by `listDir` and `stat` to kill the duplicate ternary — small but a real duplicate-logic instance per the review's "Duplication" category.]
- Otherwise a clean, consistent vendor-neutral shim; every exported function is used by the wider compat layer (adapter files not in this batch). No dead code visible.

## apps/api/src/api/contact.ts
health: clean

- [BOUNDARY | 34 | `field()` closure trusts `MAX` keys to exactly match expected body fields; if a new field is added to `MAX` without updating the explicit `field('x')` calls below, it silently does nothing — low risk given the small closed set | Not worth restructuring at this size (5 fields); would only matter if the form grows significantly, at which point loop over `Object.keys(MAX)` and build a `fields` record generically.]
- Mounted and reachable (`server.ts:779`), rate-limited, correctly fails soft on email delivery (comment confirms `sendEmail` never throws). No dead code, no TODO/FIXME markers. Solid small route file — good example of "one thing, done completely" (rate limit, validation, escaping, sending) with no over-abstraction.

---

## Summary of debt markers found
- No TODO/FIXME/HACK/XXX comments in any of the 9 files.
- One suspected DEAD file: `infra/_migrate_steps.sh` (no callers found in-repo; looks like a completed one-time migration runbook that should either be archived/deleted or explicitly documented as an intentional manual runbook).
- No unused exports found — every exported function/type in this batch has at least one live call site (verified via grep for billingGate.ts, _helpers.ts, contact.ts, journey-quote.tsx).
