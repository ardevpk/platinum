# TESTED.md — verification ledger

What's actually verified, by whom, how. Check here before testing; don't trust untested claims.

## Rules (read before testing)

1. **Check the list first.** Grep for the area. Row fresh (code untouched since its date) → cite it, don't re-run.
2. **Run it before you write it.** Code review, typecheck, "should work" — not a test, never a row.
3. **Rows must be repeatable.** Auto → exact command. Manual → steps + what you saw.
4. **Failures are rows too**: `FAIL` + symptom + ref.
5. **Re-verify → update the row**, don't duplicate. Changed the code → mark its rows `STALE` until re-run.
6. **By**: humans use their name (`kubet`); AI agents use `<owner>-clanker` (`kubet-clanker`).

## Methods

`unit` (bun/go test, no infra) · `e2e-prod` (real prod flow, clean up after, ≤8 concurrent) · `e2e-local` · `manual` (real UI/CLI on a real backend) · `build` (compiles only — not "works") · `load` (report p50/p95 + error rate)

## Suites

| Suite | Command |
|---|---|
| API unit | `cd apps/api && bun test` — DB-gated tests skip locally, run on CP for full |
| host-agent | `cd hosts/host-agent && go test ./...` + `GOOS=linux GOARCH=amd64 go build ./...` (`cmd/` is linux-only) |
| SDK e2e | `cd packages/sdk-ts && PT_API_URL=https://api.platinum.dev PT_TOKEN=… bun test` — creates 1 real sandbox |
| prod e2e | `verify/*.sh` — read the script header first |
| web-next | none — `manual` rows only |

## Ledger

| Date | Area | What | Method | How | Result | By |
|---|---|---|---|---|---|---|
| 2026-06-12 | api | full unit suite: routes, scheduler, billing, reconciler, rate-limit, templates, UI guards | unit | `cd apps/api && bun test` | PASS 119/124 (5 skip = DB-gated) | kubet-clanker |
| 2026-06-12 | host-agent | CAS codec/manifest/integration + CPU-family detection | unit | `cd hosts/host-agent && go test ./...` | PASS | kubet-clanker |
| 2026-06-12 | host-agent | linux cross-compile incl. `cmd/` | build | `GOOS=linux GOARCH=amd64 go build ./...` | PASS (darwin `cmd/` fails on `Stat_t.Atim` — expected) | kubet-clanker |
| 2026-06-12 | sdk-ts | create → running → exec → expose (HTTP via preview URL) → delete, against prod | e2e-prod | `PT_API_URL=https://api.platinum.dev PT_TOKEN=<admin> bun test` | PASS 2/2, 4.8s | kubet-clanker |
