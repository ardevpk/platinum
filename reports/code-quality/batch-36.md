# Code Quality Review — Batch 36

Scope: 9 files (infra scripts, CLI, API core, tests).

---

## infra/scripts/bench-template-build.sh
health: ok

- [LEGIBILITY | 55-58 | median-computation `awk` embeds a manual bubble-sort + median in a one-line-dense `END` block | this is a throwaway bench script, not product code — acceptable as-is; if it grows more stats (p90/stddev) extract to a small `median.awk` file rather than densifying this block further]
- [MODULARITY | 40-64 | main loop mixes: image/repeat iteration, subprocess invocation, awk-based log parsing, and cleanup all inline | fine at this size (~85 lines); no action needed unless repeat-count/step logic grows]

No dead code, no TODO/FIXME. Self-contained, well-commented, does one job. Genuinely clean file for its purpose (dev/bench tooling, not shipped code).

---

## apps/web/lib/openapi.ts
health: clean

- [LEGIBILITY | 45-62 | `loadSpec()` does path-filtering, tag-filtering, and tag-grouping all inside one nested double-loop with `delete` mutation of the object being iterated | works correctly (delete-during-for-in on already-materialized `Object.entries` arrays is safe), but could be split into `filterHiddenPaths(spec)` → `filterHiddenTags(spec)` → `groupPlatformTags(spec)` as three named passes for readability. Not urgent — the file is 84 lines and well commented.]

No dead code. Single well-scoped responsibility (spec fetch+transform for docs). One of the cleanest files in this batch — comments explain *why* for every transform, which is the bar to hold others to.

---

## packages/cli/src/commands/webhook.ts
health: clean

- [BOUNDARY | 25 | `r.secret_returned_once ?? r.secret` and elsewhere (`deliveries` COLS: `r.event || r.eventType`, `r.response_code ?? r.responseCode`, `r.attempts ?? r.attempt`) — the CLI defensively reads both snake_case and camelCase API field names | this signals the API's actual response shape is unstable/inconsistent across endpoints (undocumented dual-casing). The fix belongs upstream in the API (pick one casing, likely snake_case per the rest of `/v1/webhooks`) — the CLI compensating in 4+ places is a symptom, not a CLI bug. Grep the API webhook routes for camelCase leakage and normalize there; then delete the `??`/`||` fallbacks here.]

No dead code, no TODOs. Declarative command definitions, consistent shape across list/create/update/test/deliveries/retry/rm. Good file.

---

## infra/migrate-verify.sh
health: ok

- [LEGIBILITY | 13-16 | hardcoded host IDs (`H1`, `H2`, `W3`) and a real CPU-model string (`W3_REAL`) baked into the script | expected for a fleet-specific verification script pinned to specific prod hosts; not a defect, just note it will silently rot/no-op if those hosts are ever decommissioned or their CPU strings change (heartbeat overwrites `cpuModel`, per the comment at line 58-59) — consider a `--host1/--host2/--host3` CLI override so the script survives fleet churn without an edit.]
- [DUPLICATION | 40-53 vs 56-80 | round-loop pattern (loop N times, act, poll `state()`, assert, log PASS/FAIL) is repeated twice with slightly different bodies | could extract a `run_round "$desc" <fn>` helper, but each block's assertions are meaningfully different (gate-refuses vs rollback-after-forced-bypass) — low payoff, skip.]

No TODO/FIXME. This is an ops verification/runbook script, not shipped code — its job (prove non-destructive migration rollback) is done clearly with explicit trap-based cleanup.

---

## apps/api/src/retention.clamp.test.ts
health: clean

No structural findings. Tests the real resolver via a minimal `db.select()` stub rather than re-implementing the logic under test (good — avoids the classic "test re-derives the same formula" trap, except the last test at line 74-82 which *does* re-implement the create-handler clamp formula locally since the handler itself isn't imported/exercised). That duplication is explicitly flagged in the file's own comment (line 71-73) as an intentional stopgap pending a fuller e2e — acceptable, self-documented debt, not silent.

- [BOUNDARY | 74-76 | the create-handler clamp math is copy-pasted into the test rather than imported from wherever the real handler defines it | if the handler's clamp expression exists as a standalone exported function (not inlined in a route body), import and test it directly instead of re-deriving the formula — eliminates the risk of the test and the implementation drifting apart silently. If it's not extracted, this is the actual missed-simplification: extract `clampRetention(requested, orgMax, ceiling)` out of the route handler into config.ts next to `orgLimits`/`RETENTION_CEILING_DAYS`, then this test can assert against the real function.]

---

## packages/cli/src/util.ts
health: clean

No structural findings. Small, single-purpose (arg spread, error rendering, spinner, prompts). `fail()`'s special-case for gated-404 (lines 24-31) is a legitimate one-off UX improvement, well isolated, not spreading into a broader conditional tangle. Good file.

---

## apps/api/src/hostHealth.ts
health: clean

No structural findings. Single background loop (`startHostReachabilityProbe` → `probeAllHosts`), clear responsibility, good incident-driven comments (references the actual waw-3 partition incident). `_warnedUnmappedDcs` module-level Set for one-time-warn is a reasonable minimal-state pattern, not a smell at this scope.

---

## apps/api/src/compat/e2b/map.ts
health: clean

No structural findings. Pure mapping functions, no I/O, each documented with the *why* behind wire-shape decisions (e2b's binary state enum, envdVersion pinning, etc). This is the right shape for a compat-layer file — small, pure, isolated. Exemplary.

---

## apps/api/src/email/client.ts
health: clean

No structural findings. Config → send → typed result, single provider (Mailtrap), graceful skip-when-unconfigured is the explicit documented contract (not a silent fallback — it's surfaced via `emailEnabled()` for callers to check). No dead code, no TODOs.

---

# Dead / unused / debt summary

- No file in this batch appears dead or unreferenced.
- No TODO/FIXME/HACK markers found in any of the 9 files.
- One self-documented-but-real duplication: `apps/api/src/retention.clamp.test.ts:74-76` re-implements the create-handler's clamp formula instead of importing it — worth extracting `clampRetention()` into `config.ts` if it isn't already a standalone function.
- One boundary smell suggesting upstream API inconsistency: `packages/cli/src/commands/webhook.ts` defensively reads both snake_case and camelCase field names across 4 call sites (lines 25, 60, 62, 63) — points to inconsistent field casing in the webhooks API response, fixable at the source.
