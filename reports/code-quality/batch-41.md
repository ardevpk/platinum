# Code Quality Review — Batch 41

## apps/web/app/_legal/legal-shell.tsx
health: clean

- [LEGIBILITY | 9-63 | heavy inline `style={{}}` objects throughout | not worth changing — file is a one-off shared shell for 2 legal pages, explicitly scoped to avoid leaking into `.landing-root`/dashboard CSS per the header comment; converting to a CSS module would be more churn than value here.]

No structural issues. Small, single-purpose server component; comment block accurately describes its scoping rationale. No dead code, no TODOs.

## infra/setup-data-raid0.sh
health: ok

- [LEGIBILITY | 42-43 | the size-listing loop is an inline `for` inside a `printf` argument list (`printf ... $(for p in ...; do echo ...; done)`), relying on word-splitting rather than a proper loop body | replace with a straightforward `for p in "${parts[@]}"; do printf '   %s (%s GiB)\n' "$p" "$(( $(blockdev --getsize64 "$p")/1024/1024/1024 ))"; done` — same output, no unquoted command-substitution word-splitting to reason about.]
- [LEGIBILITY | 61 | TB math done via three separate divisions/mods on one line (`sz/1000000000`, `sz/1000000000000`, `sz/100000000000%10`) | extract to a tiny `human_gb()`/`human_tb()` helper or just drop the redundant TB string (the GB figure alone is sufficient); not urgent.]

Well-guarded (root check, RAID-member exclusion, size floor, homehost=any documented with a real incident rationale). No TODOs/FIXME. Not dead — actively referenced from bootstrap flow per header comment.

## apps/api/src/dashboard-ui-guards.test.ts
health: messy

- [STRUCTURAL-REGRESSION | 17-30 | comment claims "the bug lived in BOTH the legacy static dashboard (apps/web/dashboard.html) and the live web dashboard ... so this guard checks both", but `apps/web/dashboard.html` no longer exists on disk (confirmed) and the `DASHBOARDS` array (line 28-30) has exactly one entry (`web`) | delete the stale "checks both" claim from the comment (lines 17-19) — it's describing a file/guard pairing that was true when the guard was written but is now false, and will actively mislead the next person who edits this test into thinking there's a second target to keep in sync. If the legacy dashboard.html guard row was deliberately dropped when the HTML file was deleted, say so in one line instead of leaving the "checks both" framing standing.]

Otherwise a fine, narrowly-scoped regression guard with a clear incident rationale. No unused exports (test file). No other TODO/FIXME markers.

## apps/web/app/_landing/docker-native.tsx
health: clean

No structural issues — small server component, data (`POINTS`) co-located with render, consistent with sibling landing components per AGENTS.md conventions. No dead code.

## apps/api/src/compat/e2b/host.ts
health: ok

- [MISSED-SIMPLIFICATION | 31-61 | `matchEnvdHost` (31-40) and `matchE2bServiceHost` (50-61) are near-duplicate: both lowercase+strip the port, check `.endsWith('.' + E2B_DOMAIN)`, split off the first label, and apply the identical `^(\d+)-([a-z0-9]+)$` regex to extract `{port, shortId}` — the only difference is which side of `port === ENVD_PORT` each one keeps | extract a single `parsePortHost(hostHeader): { port: number; shortId: string } | null` that does the domain-suffix check + regex parse once, then have `matchEnvdHost` do `const m = parsePortHost(h); return m && m.port === ENVD_PORT ? { shortId: m.shortId } : null;` and `matchE2bServiceHost` do `const m = parsePortHost(h); return m && m.port !== ENVD_PORT && m.port <= 65535 ? m : null;`. Deletes ~10 duplicated lines and makes the envd-vs-service split visibly the single branch point it conceptually is, instead of two independently-maintained regexes.]

Otherwise well-commented, small, and the domain-routing contract (control plane vs envd vs user service) is explicit. No dead exports — all three exported functions are the module's public surface consumed by the compat host-routing layer.

## apps/web/app/_landing/highlight.ts
health: clean

- [BOUNDARY | 38-43 | `highlighter` cache is a bare module-level `let` mutated via `??=` inside a function expression | acceptable idiom for a per-process singleton; not worth changing given the module comment explains why (server-only, zero client bundle cost).]

No real issues. Comment-to-code ratio is high but the theme/regex mapping (`HEX_TO_VAR`) genuinely needs the "keep in sync with PLATINUM_THEME" note.

## apps/web/app/_landing/journey-store.ts
health: clean

Textbook minimal pub-sub singleton with a documented reason for avoiding React Context (cross-island communication without pulling the static landing into the client bundle). `progress`/`score` are symmetric small state slices — no need to generalize into one generic subscribable-store abstraction; that would be over-engineering for two independent scalars with different update semantics (clamped vs additive).

## hosts/host-agent/cmd/host-agent/heartbeat_test.go
health: clean

Focused throttle test with a bounded poll helper (`waitFor`, 1s cap) instead of a blind sleep. No issues.

## hosts/host-agent/cmd/host-agent/gc_build_test.go
health: clean

Three tests each proving one invariant of the build-scratch reaper (stale removed / no-dir no-op / disk-headroom check doesn't panic) with a clear incident citation (2026-07-07 outage). No issues.

---

## Dead code / unused exports / debt markers
- `apps/web/dashboard.html` referenced by comment in `dashboard-ui-guards.test.ts:8,18` is DEAD — file does not exist in the repo. The comment is stale, not the test logic itself (the test only ever iterated the one real `DASHBOARDS` entry), but the "checks both" claim is actively wrong and should be corrected.
- No TODO/FIXME/HACK markers found in any of the 9 files.
- No unused exports observed: `e2b/host.ts`'s three exports and `journey-store.ts`'s six exports are all plausible/likely-consumed public surface for their respective modules (not verified against every call site, but nothing here looks orphaned by naming/shape).
