# TESTED.md — verification ledger

Single source of truth for **what has actually been verified, by whom, and how** — so nobody re-tests in circles and nobody trusts an untested claim.

## Agent prompt (clanker: read this before any testing)

1. **Check the list first.** Before testing anything, grep this file for the area. If a row exists and the code it covers is untouched since its date (`git log --since=<date> -- <paths>`), do NOT re-run it — cite the row and move on.
2. **Run it before you write it.** A row goes in only after you executed the test and saw the result with your own eyes. Reading code, a clean typecheck, or "the logic is correct" is NOT a verification and never becomes a row.
3. **Every row must be repeatable.** `auto` rows: the exact command, copy-pasteable. `manual` rows: what you did and what you observed (page, action, expected vs seen). If someone else can't repeat it from the row, it's slop — don't add it.
4. **State the methodology code** (table below). No code fits → you didn't really test it.
5. **Failures are rows too.** Result `FAIL` + one-line symptom + issue/commit ref. A recorded failure saves more time than a recorded pass.
6. **Re-verifying the same thing → update the existing row** (date, result, by). Don't stack duplicates.
7. **If you change code in an area, its rows are stale** — re-run them or mark the row `STALE` in Result. Don't leave a green row lying about code that changed under it.
8. New testers: add rows under your own name. `clanker` = AI agent, anything else = a human.

## Methodology codes

| Code | Means | Counts as verified when |
|---|---|---|
| `unit` | isolated tests, no infra (`bun test`, `go test`) | suite exits 0, you report pass/skip/fail counts |
| `e2e-prod` | real API calls against prod, real sandboxes (cleaned up after; ≤8 concurrent) | the actual user-visible flow completed, not just a 200 |
| `e2e-local` | full flow against a locally running stack | same, on local CP/DB |
| `manual` | human drove the real UI/CLI against a real backend | you saw the behavior in the browser/terminal, no mocks |
| `build` | cross-compile / bundle check only | proves it compiles, NOT that it works — say so in the row |
| `load` | concurrency/burst/chaos against prod or staging | numbers reported (p50/p95, error rate) |

**Not a methodology (auto-reject):** "reviewed the code", "typecheck passes", "should work", testing your own mock, extrapolating from a similar feature.

## Auto test suites (run these before claiming an area is green)

| Suite | Command | Notes |
|---|---|---|
| API unit | `cd apps/api && bun test` | DB-gated tests skip locally; run on CP for the real thing |
| host-agent | `cd hosts/host-agent && go test ./...` | `cmd/` is linux-only — on macOS also run `GOOS=linux GOARCH=amd64 go build ./...` |
| SDK e2e | `cd packages/sdk-ts && PT_API_URL=https://api.platinum.dev PT_TOKEN=… bun test` | hits prod, creates+deletes 1 real sandbox |
| prod e2e scripts | `verify/*.sh` (e.g. `verify/e2e-30.sh`, `verify/feature-matrix-e2e.sh`) | per-feature deep e2e; read the script header before running |
| web-next | — none — | **manual only**; every dashboard/landing change needs a `manual` row |

## Ledger

| Date | Area | What was verified | Method | How (command / steps) | Result | By |
|---|---|---|---|---|---|---|
| 2026-06-12 | api | full unit suite: routes, scheduler, billing, reconciler, rate-limit, templates, UI guards | unit | `cd apps/api && bun test` | PASS 119/124 (5 skip = DB-gated, 0 fail) | clanker |
| 2026-06-12 | host-agent | CAS codec/manifest/integration + CPU-family detection | unit | `cd hosts/host-agent && go test ./...` | PASS (internal/cas, internal/family) | clanker |
| 2026-06-12 | host-agent | linux cross-compile of all packages incl. `cmd/` | build | `GOOS=linux GOARCH=amd64 go build ./...` | PASS (note: darwin build of `cmd/` fails on `Stat_t.Atim` — expected, linux-only code) | clanker |
| 2026-06-12 | sdk-ts | health + full lifecycle: create → running → exec → expose (HTTP through preview URL) → delete, against prod | e2e-prod | `cd packages/sdk-ts && PT_API_URL=https://api.platinum.dev PT_TOKEN=<admin> bun test` | PASS 2/2 in 4.8s | clanker |
