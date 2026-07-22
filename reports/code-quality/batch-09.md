# Code Quality Review — Batch 09

Files reviewed:
- `apps/api/src/api/admin.ts` (1098 lines)
- `packages/sdk-ts/src/index.ts` (997 lines)
- `hosts/invm-agent/cmd/invm-agent/main.go` (963 lines)

No TODO/FIXME/HACK/XXX markers found in any of the three files.

---

## `apps/api/src/api/admin.ts`

health: **messy** — no bugs found, every handler is individually well-commented and correct-looking, but the file is a 1098-line god-route with heavy copy-paste and mixed abstraction levels (thin CRUD next to a full P&L engine).

- **MISSED-SIMPLIFICATION | line 68-69, 83-84, 98-99, 109-110, 965-966** | `limit`/`offset`/`q` parsing (`Math.min(Math.max(parseInt(...),1),500)` etc.) is copy-pasted verbatim across `/sandboxes.json`, `/templates.json`, `/audit.json`, `/commands.json`, `/invites` (5 call sites, byte-identical logic). | Extract `parsePage(c, {maxLimit=500, defaultLimit=50})` → `{limit, offset, q}` once; every list route calls it.
- **MISSED-SIMPLIFICATION | line 64-80, 82-95, 97-106, 108-120, 959-995** | The whole "build filters → SELECT rows → SELECT count(*) → camelize → `{rows,total,offset,limit,has_more}`" shape is repeated 5 times with only the table/columns/filter predicate varying. | Extract one generic `paginatedRaw(table, filters, {limit,offset})` helper (or a small query builder) that both the rows and count queries share, returning the envelope directly. Collapses ~90 lines of duplication to ~15.
- **SPAGHETTI | line 543-548, 578-581, 611-616** | The "parse JSON body, catch, then check `typeof body?.enabled !== 'boolean'`" block is duplicated 3× (`/orgs/:id/gpu-enabled`, `/orgs/:id/internal`, `/config/:key` has its own variant) with only the field name/type changing. | Extract `parseJsonBody(c, zodSchema)` (the file already imports `zod` for `/invites` — reuse it everywhere instead of ad-hoc `typeof` checks) so every mutation route is one line.
- **MODULARITY | line 143-281** | `/profitability.json` is a ~140-line handler containing an entire finance domain: pricing model, cost model, internal-vs-external usage split, per-org breakdown, time-bucketed revenue series — all inline in the route file, un-unit-testable without booting Hono. | Extract to `apps/api/src/finance.ts` (`computeProfitability(hours): Promise<ProfitabilityReport>`); the route becomes `c.json(await computeProfitability(hours))`.
- **MODULARITY | line 287-430, esp. 396-409** | `/capacity.json` mixes 5 parallel SQL queries, aggregation math, and a hand-rolled recommendation engine (`action`/`reason` if/else-if chain on thresholds) inline in the handler. | Extract `recommendCapacityAction({ram_pct, noCapLast5Min, noCapLastHour, busiestRamPct, hostsAllAbove85}): {action, reason}` as a pure function — unit-testable independent of the DB, and the handler shrinks to fetch+call+respond.
- **DUPLICATION | line 803-855** | `/hosts/:id/events`, `/sandboxes/:id/events`, `/events` run the same `SELECT id, ts, host_id, sandbox_id, kind, severity, message, context FROM host_events WHERE ... ORDER BY ts DESC LIMIT ...` with only the predicate differing. | One `queryHostEvents({hostId?, sandboxId?, kind?, severity?, sinceHours, limit})` used by all three routes.
- **SPAGHETTI | line 870, 961, 1002, 1051, 1074 vs. server.ts:853-857** | `/invites`, `/invites/:id/resend`, `DELETE /invites/:id`, `/orgs/search` each do their own inline `if (auth?.role !== 'admin') return 403`, but `server.ts:853-857` already enforces `role === 'admin'` on **all** of `/internal/*` (which includes every route in this file) before the request ever reaches here. The other ~16 routes in this file have no such check. | Either delete the 4 redundant checks (dead code — the middleware already guarantees it) or, if defense-in-depth is genuinely wanted, apply it once via `.use()` on this sub-router instead of 4 hand-copied inline guards that make it look like only these 4 routes are admin-gated.
- **BOUNDARY | line 36-1098 pervasive** | Every `db.execute(sql\`...\`)` result is cast `as any[]`, and `camelize`/`camelizeAll` type as `any` — this silently defeats TypeScript across the entire admin surface (no compile-time guarantee the SQL columns match what the frontend consumes). | At minimum give each hot query a row interface (`SandboxRow`, `TemplateRow`, …) and have `camelizeAll<T>()` be generic instead of `any`.
- **MODULARITY | line 742-797** | `/templates/:id/chunkify` does `await import('../db/schema')`, `await import('drizzle-orm')`, `await import('../hostCommandPolicy')` mid-handler, while every other route in the file imports these statically at the top (schema/`eq`/`sql` are already top-level imports). No comment explains the divergence. | Switch to static imports for consistency (or, if there's a genuine circular-import reason, say so in a comment — as written it reads like leftover code).
- **SIZE | whole file, 1098 lines / 24 routes** | Top structural fix: split into `admin/dashboards.ts` (hosts/sandboxes/templates/audit/commands/billing/capacity/overview/topology), `admin/finance.ts` (profitability), `admin/orgs.ts` (orgs.json + gpu-enabled + internal + search), `admin/config.ts`, `admin/events.ts`, `admin/invites.ts`, mounted together in `server.ts` the same way `providersRoute` already is. No behavior change, just file boundaries matching the domain seams that are already visible from the `// ── section ──` comments in the file itself.

No dead exports or dead file — `adminRoute` is mounted in `server.ts:1196` and every route is presumably reachable from the React admin panel per the file's own header comment.

---

## `packages/sdk-ts/src/index.ts`

health: **ok** — well-documented public API surface, no correctness smells found; the main issue is repeated timeout/abort plumbing and one block of dead (commented-out) code.

- **MISSED-SIMPLIFICATION | line 314-364 (`request`), 771-793 (`files.read`), 923-981 (`_watchFiles`)** | The same "own an `AbortController`, start a timer, track `timedOut`/`abortedByCaller` flags, forward/attach the caller's signal, clear everything in `finally`" ~20-line block is hand-written 3 times with tiny variations. | Extract a shared `withDeadline<T>(timeoutMs, callerSignal, fn: (signal) => Promise<T>): Promise<T>` that returns `{result}` or throws typed `PlatinumTimeoutError`/`PlatinumConnectionError` consistently; `request`, `files.read`, and `_watchFiles` all become thin callers. Also removes the risk (already once fixed per the comments) of one of the 3 copies getting the clear-timer-before-body-read bug reintroduced.
- **DEAD CODE | line 880-913** | An entire `share` (virtio-fs) API surface — `info/list/stat/get/put/mkdir/delete` — is left commented out with a note "DISABLED 2026-07-15 ... kept below (commented) so re-enabling is a straight revert." | Delete it. Git history is the revert mechanism; commented-out code in a shipped SDK file is dead weight that will bit-rot silently (e.g. `ShareInfo`/`ShareListResult` types it references aren't even shown as still existing) and confuses readers about the current API surface.
- **BOUNDARY (minor) | line 304-312** | `request()` has a special early-return branch solely for `rawResponse && signal` that bypasses the shared timeout/AbortController logic entirely, creating two different code paths through the same method based on one flag combination. | Once `withDeadline` (above) exists, this special case can fold into the general path (pass `callerSignal` through and skip building an internal timer when the caller says "I own the deadline"), removing the bifurcation.
- **MODULARITY (minor) | whole file, 997 lines** | `index.ts` holds all types + `Platinum` client + `Sandbox` class (450+ lines) in one file. Not unhealthy at this size, but a natural split (`types.ts`, `sandbox.ts`, `client.ts`, `index.ts` as barrel) would keep it from growing past readable size as more resource types (volumes/webhooks) get their own handle classes like `Sandbox` did.

No unused exports found — `Platinum`, `Sandbox`, `ExecResult`, `Template`, and the `Schemas`/`ApiPaths`/`ApiOperations` re-exports are all part of the intended public surface per the module's own doc comment.

---

## `hosts/invm-agent/cmd/invm-agent/main.go`

health: **clean** — dense but purposeful; every non-obvious line is commented with the incident/reason that shaped it (MAC collision, PATH-empty bug, vsock race, etc.). No spaghetti control flow — `handle()`'s op dispatch is a plain switch, which is the right shape here.

- **MODULARITY | whole file, 963 lines, single `package main` file with ~15 top-level handlers** | Concerns are cleanly separated in prose (vsock server/dispatch, kernel modules, PTY, exec, snapshot prep, net reconfigure, wire framing, file ops, disk stats, runtime health probe, temp cleanup) but all live in one file. | Pure file-split judo (no logic change): `exec.go` (doExec/PTY), `netconf.go` (doReconfigureNet/binPath/ifaceRe — pairs with existing `netconf_*.go` presumably already split out), `files.go` (handleReadFile/handleWriteFile/doStatFile/doListDir/doDeletePath/doMkdir/doFreeTempSpace), `snapshot.go` (doPrepSnapshot), `health.go` (probeRuntimeReady/doDiskStats), `wire.go` (readJSON/writeJSON), leaving `main.go` as just `main()`+`loadKernelModules()`+`handle()` dispatch. Lower severity than the two TS files since Go idiomatically tolerates larger single-package files and nothing here is actually tangled.
- **LEGIBILITY (very minor) | line 588-594** | `doReconfigureNet`'s fallback `ip(8)` loop calls `binPath(s[0])` once per step even though `s[0]` is always `"ip"` — resolves the same binary path up to 4× per call. | Hoist `ipBin := binPath("ip")` once before the loop. Negligible cost (a few `os.Stat` calls in a rare fallback path already gated behind netlink failure) — noted only because it's a one-line fix, not because it matters functionally.

No dead code, no unused exports (this is `package main`, nothing is exported outside it), nothing suspect as unreferenced.
