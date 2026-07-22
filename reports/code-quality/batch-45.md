# Code Quality Review — Batch 45

## apps/api/src/api/egressCidr.test.ts
health: **clean**

No findings. Table-driven parametrized tests over a `for` loop, one assertion per case, clear comment banner explaining the threat model (nft-arg injection, bridge-subnet, host-bits). This is what a good validator test file looks like — nothing to remedy.

## hosts/host-agent/internal/cas/disk.go
health: **clean**

No findings. Single function, single responsibility, the "why" (ancestor-walk to dodge ENOENT on a not-yet-materialized leaf) is explained inline instead of left implicit. Used once from `materialize.go:248`.

## apps/api/src/db/retry.ts
health: **clean**

No findings. Tight, well-commented retry helper; SQLSTATEs and backoff formula documented at the top instead of scattered as magic numbers. `alsoRetry` DI hook is a real extension point, not an unused escape hatch.

## infra/evidence.sh
health: **messy** (acceptable for a throwaway ops/evidence script, but worth flagging)

- [MODULARITY | 18-19 vs 31-32 | Duplication: the "create sandbox on H1 draining → wait_for_state loop → flip H1 back to ready" sequence is copy-pasted verbatim between T1 and T9 | Extract a `spawn_on_h1() { ...; echo "$SBX"; }` helper (or a `wait_state <id> <state> <timeout>` helper for the repeated `for i in $(seq 1 40); do [ "$(st "$SBX")" = ... ] && break; sleep 1; done` polling idiom, which also appears a 3rd time at line 35) so a future change to the spawn/poll contract touches one place, not three.
- [BOUNDARY | 41-43 | Pass/fail is decided by grepping journalctl for a magic substring (`'cycle err.*bigint|invalid input syntax.*bigint|cycle err.*maintenance'`) instead of a structured signal from the reconciler | If the reconciler ever changes its log wording this silently stops catching regressions; prefer a dedicated health/metrics endpoint or a structured JSON log line the test can `jq` instead of a fragile regex over free-text logs.
- [LEGIBILITY | 5-10 | Secrets (`ADMIN_TOKEN`, `DATABASE_URL`) pulled via `sudo grep` from `/etc/platinum.env` and an ambient `/tmp/h2key.txt`, with no existence check before use (`A` / `psql_` will just fail cryptically if either is empty) | Add the same `[ -n "$TOK" ] || { echo ...; exit 2; }` guard this repo already uses in `gc-correctness.sh:15` for consistency and a clearer failure mode.
- Not dead — one-off named/evidence-run script (per its own header comment), reasonably scoped for what it is; the loop-duplication is the only thing worth fixing if it's going to be reused as a template for future FMEA evidence scripts.

## infra/test/multihost-cas/gc-correctness.sh
health: **clean**

No findings. `set -euo pipefail`, explicit precondition check on `TOK`, single external call, and a Python heredoc that turns the JSON response into named pass/fail conditions instead of ad-hoc string grepping — a good contrast with `evidence.sh`'s log-grep approach above. This is the pattern `evidence.sh` line 41-43 should be moved toward.

## hosts/invm-agent/internal/shellpick/shellpick.go
health: **clean**

No findings. Package exists purely so the resolution logic can be unit-tested off-Linux — a legitimate, explicitly-justified extraction (see file header), not an abstraction-for-its-own-sake wrapper. Used from `main.go` and has a companion `shellpick_test.go`.

## infra/_purehost_spawn.sh
health: **ok, but likely DEAD / not-committable as-is**

- [BOUNDARY | 5 | `PK=$(grep '^PLATINUM_API_KEY=' /Users/vukasinkubet/dev/comp/apps/api/.env.local...)` hardcodes another engineer's personal absolute home-directory path (`/Users/vukasinkubet/...`) as a load-bearing dependency — this script cannot run on any machine except that one person's laptop | This is a strong signal the file is a personal scratch script that got committed by accident rather than a maintained repo tool; either delete it, or if it's meant to be reusable, parameterize the API-key source (env var / `--env-file` flag) so it isn't tied to one contributor's filesystem.
- [BOUNDARY | 7, 11 | Hardcoded SSH key path (`~/.ssh/platinum_prod_ed25519`) and a bare prod IP (`51.158.248.121`) used for direct host introspection outside any documented runbook | If this is a real recurring load-test tool it belongs next to (or reusing helpers from) the other `infra/test/*` scripts with the target host as a parameter, not embedded literals.
- **Suspected DEAD file**: last touched 2026-07-07, references a personal path under a different engineer's home directory that almost certainly doesn't exist in CI or on other laptops — it cannot have been run successfully by anyone but its author since. Recommend confirming with the author (`vukasinkubet`) whether this is still in active use; if not, delete or move under a personal scratch space outside the repo.

## apps/api/src/billingGuard.ts
health: **ok**

- [MODULARITY | 21-23 | `export class BillingEnforcementNotWiredError` is dead code — the comment says "Kept for import compatibility with older callers/tests. No longer thrown," but a repo-wide grep found **zero** references to it anywhere (not `billingGuard.test.ts`, not `server.ts`, not thrown, not imported) | Delete the class. If the concern was "some other package still imports it," that's exactly what a repo-wide grep before deletion resolves — nothing does. Keeping a documented-legacy exception type around only trains readers to distrust the "why" comments in this file.
- Everything else here is a good example of encoding a historical incident (the old hard-refuse-to-boot behavior) as a comment explaining *why the guard is now soft*, rather than leaving the reader to reverse-engineer intent from a diff.

## apps/web/app/_landing/scale-hud.tsx
health: **clean**

No findings. The quantize-before-setState comment (line 22-24) is the kind of perf rationale that's easy to silently regress; it's stated explicitly instead of left as tribal knowledge. Small, single-purpose, no dead exports.
