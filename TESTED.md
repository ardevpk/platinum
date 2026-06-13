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
| 2026-06-12 | seed-baker | stateful capture full client flow: from-build+capture, 6 concurrent forks (mem identity per host, env replace, multi-host), cold/off-shape fallback, stop→start, derive capture_env, 3-strike no-junk, cascade delete | e2e-prod | `PT_API=https://api.platinum.dev PT_KEY=<org> bun verify/stateful-client-e2e.ts` | PASS 23/23 | kubet-clanker |
| 2026-06-12 | restore | session env lands in guest pre-`running`; runtimeReady never true without session branch | e2e-prod | `bun verify/false-ready-check.ts` (needs local comp) | PASS — 0 false-ready samples | kubet-clanker |
| 2026-06-12 | restore | warm fork regression after host roll (env-write via vsock) | e2e-prod | comp `_seed_e2e.ts` s3 sample | PASS — 872ms usable, ensure healed, branch correct | kubet-clanker |
| 2026-06-12 | seed-baker | parallel host bakes + 4-builder cap: derive→first-forkable window | e2e-prod | CP journal timestamps during seed e2e | PASS — 22s first host, 33s 2-host coverage | kubet-clanker |
| 2026-06-12 | status | provisioning SLI excludes builder org; fake outage history purged | manual | deploy + `curl /status.json`, last-6-days check | PASS — 06-07..06-12 read 100% | kubet-clanker |
| 2026-06-12 | scheduler | snapshot-locality preference routes forks to baked hosts | e2e-prod | fork landed on snapshot-holding host during bake-propagation window | PASS — 1051ms usable at +45s of project life | kubet-clanker |
| 2026-06-12 | restore | merged-fleet smoke (comp main merged, seeds dropped): generic stateful fork, honest ready gate | e2e-prod | comp `_falseready_check.ts` fresh project | PASS — active 650ms, ready 5.0s (dev tunnel clone), 0 false-ready | kubet-clanker |
| 2026-06-12 | web-next | prod build after gating files icon to running-only | build | `cd apps/web-next && bun run build` | PASS — all routes compile | kubet-clanker |
| 2026-06-12 | web-next | sandboxes screen: STOPPED rows show only resume+delete (no files/ports/shell/snapshot/pause/fork); files icon on RUNNING opens share browser | manual | `platinum.dev/dashboard#sandboxes` with ≥1 running + ≥1 stopped box, eyeball action icons per state | PENDING — verify after deploy | kubet |
| 2026-06-12 | restore | repo-intent readiness gate (2nd false-ready variant): pool-fork health never ready before claim+repo+branch | e2e-prod | comp `_falseready_check.ts` ×2 back-to-back | PASS — 0 false-ready both, honest ready ~5.1s | kubet-clanker |
| 2026-06-13 | seed-baker | use-driven dynamic-gen resolution (last_used_at): comp's gen always baked, no created_at divergence; reaper bounded + warm-set-excluded; divergence canary | e2e-prod | direct platinum spawn ×2 of comp's gen | PASS — spawn1 cold+bump+canary, spawn2 via=restore; tsc+124 tests | kubet-clanker |
| 2026-06-13 | web | server-store↔connection-store import cycle (TDZ '_resetClient') broken via registration pattern | e2e-local | fresh authed renders, 0 ReferenceErrors, route 200 | PASS | kubet-clanker |
| 2026-06-13 | sandbox-agent | scaffold delta-fetch: baked /opt/kortix/scaffold.git (root SHA == seeded project root) → local-clone + delta-fetch instead of full clone | e2e-prod | comp session, guest dnah-app.log | PASS — "repo materialized via scaffold delta-fetch" 2.53s vs 9.06s full clone (dev tunnel); SHA determinism verified 5c89b10c | kubet-clanker |
| 2026-06-13 | host-agent | snapshot-safety gate: ×3 stop→start cycles, data marker survives, disk-only degrade INSTANT on a CH that can't confirm prefault (not a 240s stall); journal shows safe cycle full-snap→ondemand→disk-only→coldboot | e2e-local | branch fix/snapshot-safety-gate, dco12slim-fixed on split-box | PASS 3/3 | fable-clanker |
| 2026-06-13 | host-agent | restart-survival: agent restart UNDER an ondemand-restored VM → stop (gate reads on-disk marker) → start → running, data intact, nproc=2. Exposed+fixed 3 latent bugs: entryFromDisk cpu/ram=0, /register metadata wipe (cpu_used_pct NULL → reserveCapacity 503s ~5s after EVERY agent restart), /start capacity-503 stranded 'starting' | e2e-local | same | PASS | fable-clanker |
| 2026-06-13 | api | snap-refs {cleared:true}: injected stale refs → POST as host → columns NULL + snap_version bumped; freshness expr (uploaded_at>=stopped_at) independently rejects hour-old refs. Feature matrix 35/3 (3 = pre-existing template artifacts), api unit 124/124 | e2e-local + unit | verify/feature-matrix-e2e.sh FULL=1 | PASS | fable-clanker |
