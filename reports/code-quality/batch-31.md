# Code Quality Review — Batch 31

All 9 files are small (104–109 lines). No file exceeds size thresholds; no function approaches 150 lines. This batch reads as a healthy slice of the codebase — most files are clean/ok. One real correctness/quality defect found in `cleanup-orphans.sh`.

---

## apps/api/src/backends.ts
health: clean

- [MODULARITY | 102 | `BACKENDS` registry is an empty `Partial<Record<...>>` with nothing dispatching through it yet | Not a defect — comments explicitly document this as an intentional pre-wiring seam (types-only, no dispatch). Flag only as a debt marker: when the second backend lands, add a lint/test that fails if `BACKENDS` stays empty forever, so the seam doesn't silently rot into permanent dead scaffolding.]
- [LEGIBILITY | 104-109 | `NotSupportedError` is exported but has zero call sites today (no code throws it yet, since `BACKENDS` is empty) | Same rationale as above — acceptable as forward-declared contract, but worth a `// TODO: first real usage lands with backend #2` marker so it's not mistaken for orphaned dead code by a future cleanup pass.]

No TODO/FIXME/HACK markers. Well-documented seam file; genuinely clean.

---

## apps/api/src/apps/schema.ts
health: clean

- [BOUNDARY | 22 | `AppSource` union's `git` variant carries both `token_enc` (legacy inline encrypted PAT) and `connection_id` (reusable connection) simultaneously optional — two ways to express "how do we auth this clone" with no type-level exclusivity | Minor: could tighten to a nested discriminated union (`{ auth: { kind: 'token'; token_enc } | { kind: 'connection'; connection_id } }`) so "both set" / "neither set" becomes unrepresentable instead of a runtime convention ("connection_id preferred"). Low priority since comment already documents intent and it's additive/removable by design.

No TODO/FIXME/HACK markers. Comments make the removability contract (drop tables + dir = feature gone) explicit — good code-judo already baked in by the original author.

---

## hosts/invm-agent/internal/shellpick/shellpick_test.go
health: clean

- No structural findings. Good table-of-scenarios test coverage (PATH hit, PATH miss→fallback, abs-path fallback, last-resort, directory-skip, non-executable-skip, ordering regression) with tight, well-named helpers (`writeExe`, `setPATH`). This is close to a model test file for this kind of resolver.

No TODO/FIXME/HACK markers. No dead code.

---

## infra/scripts/cleanup-orphans.sh
health: messy

- [STRUCTURAL-REGRESSION | 46-61 | The per-host orphan-rootfs deletion loop uses a **quoted** heredoc (`<<'BASH'`) so no local variable substitution occurs, yet the remote script body reads `APPLY="${APPLY:-0}"` expecting an *environment* variable that is never exported or passed over `ssh` (no `ssh "$H" "APPLY=$APPLY sudo bash -s"` and no `-o SendEnv`). Contrast with the S3-cleanup block at line 73 which uses an **unquoted** heredoc (`<<BASH`) and correctly bakes `APPLY="$APPLY"` in via local expansion before sending. Net effect: running `cleanup-orphans.sh --apply` will **always dry-run the rootfs.ext4 deletion** (part 1) while actually deleting S3 objects (part 2) — the two halves of one script silently disagree on whether `--apply` took effect. | Fix: either (a) switch the ssh invocation to `ssh "$H" "APPLY=$APPLY sudo bash -s"` (matches remote-read style used inside), or (b) switch the heredoc to unquoted like the S3 block and bake in `APPLY=$APPLY` as literal text before sending, matching the pattern already proven correct in the same file 12 lines later. Either way, add a smoke assertion (e.g. print `APPLY=<value>` as the first line of remote output) so a regression here is loud, not silent.]
- [LEGIBILITY | 39 | Both host- and S3-cleanup phases write shared scratch state to global `/tmp/pt-live-templates.txt` (not scoped per-run) | Low severity given this is a single-operator, non-concurrent script, but two operators running it simultaneously would clobber each other's live-template snapshot mid-run. A `mktemp` per invocation would remove the shared-state assumption entirely.]

No TODO/FIXME markers. Otherwise well-commented (explains *why* the reconciler doesn't already do this).

---

## apps/api/src/regions.test.ts
health: clean

- No structural findings. Tests double as an executable spec of the region/datacenter invariants (orphan-DC guard, ghost-DC regression guard, installer-default cross-check via reading `server.ts` source). Good judo: instead of a second source of truth for "valid installer defaults," it re-derives the list from the sibling module's text (line 100-105) rather than duplicating a hardcoded list.

No TODO/FIXME/HACK markers.

---

## infra/scripts/template-cuda.sh
health: ok

- [LEGIBILITY | 29 | `DRIVER_PKG` is parsed as a `--driver-pkg` flag (line 35) but the Dockerfile heredoc only ever uses `${DRIVER_PKG}` for the same package three times (52-54) — consistent, no bug, but there's no validation that a custom `--driver-pkg` still matches the hardcoded `-6.8.0-117-generic` kernel suffix baked into line 52 | If this script is meant to be reusable across kernel versions, the kernel version suffix should be a parameter alongside `--driver-pkg` rather than string-literal `6.8.0-117-generic`; today changing `--driver-pkg` without also patching this literal produces a broken image with no error until boot. Low priority — script is clearly a one-off/rare-use template builder, not a hot path.

No TODO/FIXME/HACK markers. Good next-steps footer keeps the manual DB registration step from being forgotten.

---

## apps/api/src/scopes.ts
health: clean

- No structural findings. `normalizeScopes` / `pathToResource` / `requiredScope` / `scopeAllows` / `terminalScopeAllowed` form a tight, well-separated pure-function policy module — this is exactly the "policy object / dispatcher" shape the review brief asks spaghetti to be pushed toward, already done. `SCOPE_RESOURCES` as single source of truth feeding both route-gating and UI copy (label/blurb) avoids the duplicated-constant smell.

No TODO/FIXME/HACK markers. No dead exports — every export (`ScopeAction`, `SCOPE_RESOURCES`, `ResourceKey`, `SCOPE_PRESETS`, `normalizeScopes`, `pathToResource`, `requiredScope`, `terminalScopeAllowed`, `scopeAllows`) is plausibly consumed by `server.ts` / the create-key UI per the file's own comments (not independently verified by grep in this batch).

---

## apps/api/src/db/client.ts
health: ok

- [BOUNDARY | 46, 96-97 | Three `as any` casts: `connection: {...} as any` (line 46) and `(sql as any).parameters` / `(sql as any).queue` (96-97) to reach into `postgres-js` internals not exposed in its public types | The `connection` cast is low-risk (widening a literal object to satisfy an overly narrow upstream type). The `(sql as any).parameters`/`.queue` reach into undocumented internal fields for the saturation-alarm heuristic — if postgres-js renames/removes these in a future version this fails silently (`?? 0` swallows it) rather than erroring. Prefer isolating both casts behind one small typed helper (`getPoolStats(sql): {active: number, queued: number}`) with a comment pinning the postgres-js version these fields were verified against, so a library bump has one place to re-verify instead of two scattered `as any` reads.]
- [LEGIBILITY | 6 | `DEFAULT_URL` embeds a real-looking dev credential string `devpass_change_me` directly in source | Intentional guard-rail (line 7-9 actively refuses to boot on it in production) — not a leak, just worth a one-line note that this is deliberately a canary value, not a stray secret, to pre-empt a future secret-scanner false-positive ticket.

No TODO/FIXME/HACK markers (comments reference a past 2026-06-18 incident by date but the fix is already landed, not an open TODO). Good defense-in-depth: the "never let PgBouncer see a startup-param GUC" invariant is enforced twice (this file's structure + `db-client-guards.test.ts` per comment) — solid.

---

## infra/02-verify.sh
health: clean

- No structural findings. Straightforward, well-organized sequential checklist script; `ok`/`warn`/`err` + `LENIENT`/`ROLE` mode switches are a reasonable, minimal state model for a verification script of this size — no need for a heavier dispatcher at 104 lines.

No TODO/FIXME/HACK markers.

---

## Dead files / unused exports
None of the 9 files look dead. `backends.ts`'s `BACKENDS` registry and `NotSupportedError` are unused *today* but explicitly documented as forward-declared scaffolding, not orphaned code — worth a follow-up debt marker (noted above) rather than deletion.
