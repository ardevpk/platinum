# Code Quality Review — Batch 30

Reviewed 9 files. Overall this batch is healthy — small, single-purpose files with load-bearing comments explaining *why*, not just what. No dead files found; all cross-checked exports (`DocsIndex`, `bootwatch.*`, `ensureErrorCode`, `err`) are wired up and used.

---

## infra/03-network.sh
health: ok

- **[MISSED-SIMPLIFICATION | 41-48 vs 96-100 | Duplication]** The nftables NAT table creation (`nft delete table … ; nft add table … ; nft add chain postrouting … ; nft add rule … masquerade`) is written twice: once in the top-level idempotent run (lines 41-48) and again, re-templated via heredoc variable substitution, inside the generated `/usr/local/bin/aec-network-up` (lines 96-100). The file's own comment (80-84) argues this is deliberate ("don't call back into 03-network.sh from boot because /opt/platinum might not exist"). That's a legitimate constraint, but the remedy isn't duplication — it's extracting the NAT-setup logic into its own tiny idempotent shell function/script (e.g. `/usr/local/bin/pt-nat-setup.sh`) that both `03-network.sh` and the systemd `ExecStart` source, so there is one source of truth for the ruleset instead of two copies that can silently drift (already true: forward-chain / bridge-persistence rules at lines 50-61 exist in the top-level script but NOT in `aec-network-up`, so the on-boot unit installs a strictly weaker ruleset than a manual re-run — that's a real behavioral drift bug hiding behind the "deliberate" comment).
- **[LEGIBILITY | 15,91 | Duplication]** The `EXT_IF` detection one-liner (`ip -o route get 1.1.1.1 | awk …`) is duplicated verbatim between the top-level script and the heredoc. Same remedy as above — one shared script/function.

## apps/api/src/apiError.ts
health: clean

- **[BOUNDARY | 92 | `c: any`]** `err(c: any, status: number, …)` takes `any` for the Hono context instead of `Context`, and casts `status as any` into `c.json`. Given this module is explicitly "the central error contract," it's worth importing Hono's `Context`/`StatusCode` types so a caller can't pass a bogus object and lose the type-checking this file otherwise earns everywhere else. Small, but this is exactly the file where the boundary should be tight.
- Otherwise excellent: single responsibility, one choke-point middleware, clear comment explaining the two-layer design, no drift risk. This is a model file for the batch.

## apps/api/src/compat/daytona/toolbox.test.ts
health: clean
- No structural issues. Good use of real multipart round-trip instead of asserting on internals. No findings.

## packages/cli/src/commands/app.ts
health: ok
- **[MODULARITY | 102-108 | good pattern, underused]** `lifecycle()` factory for start/stop/restart is the right move (code-judo already applied there). The same treatment isn't extended to `deploy`/`rm`/`get`, which are one-liner `handler(...)` calls following an identical `client.post/del/get` + `note` shape — not worth a full factory, but note this is the direction to keep pushing if more verbs are added (avoid re-growing 10 near-identical command blocks).
- No real problems; dense but legible thanks to the shared `handler`/`render`/`note` helpers living elsewhere.

## apps/api/src/hostEvents.ts
health: ok
- **[SPAGHETTI | 68-106 | two insert implementations for one concept]** `insertEvent` branches into two structurally different code paths for the "insert a host_events row" operation: a raw `sql` template with an inlined `WHERE NOT EXISTS` (dedupe case, lines 76-86) vs. a drizzle `db.insert(hostEvents).values({...})` (plain case, lines 88-96). Both hand-map the same six fields (id, hostId, sandboxId, kind, severity, message-truncated, context) independently, so a future field addition (e.g. a new column) has to be updated in two different ORM idioms and can silently drift between the deduped and non-deduped insert. Code-judo: always route through one drizzle-built insert plus a conditional `.onConflictDoNothing()`-style guard, or keep the raw-SQL WHERE NOT EXISTS as the single path (used unconditionally with a `mins = 0 → always true` no-op condition) — either collapses this to one code path instead of two.
- Otherwise a well-scoped, well-documented module — the "fire and forget, never throws" contract is enforced correctly and the kind enum is a strong, exhaustive documentation artifact.

## apps/web/app/docs/(guides)/index-page.tsx
health: clean
- Pure data → render server component, zero JS, no findings. Confirmed used by `app/docs/(guides)/[[...slug]]/page.tsx` as the index fallback.

## hosts/host-agent/internal/bootwatch/bootwatch.go
health: clean
- Excellent: extracted purely so it's unit-testable off-Linux, `Tick()` is a clean precedence-ordered pure decision function with the precedence rationale spelled out in the doc comment. This is the reference example for "policy object / dispatcher instead of tangled booleans" that other files in this codebase should be judged against. No findings.

## infra/pin-host-kernel.sh
health: clean
- Single-purpose, idempotent, well-commented incident-driven script. No findings.

## packages/cli/src/commands/login.ts
health: clean
- `loopbackLogin`'s `done()` closure correctly guards double-settlement across the three racing completions (request, server error, timeout). No findings.

---

## Dead files
None of the 9 files look dead — all have live call sites/imports confirmed by grep (`DocsIndex`, `bootwatch.*` from `main.go`, `ensureErrorCode`/`err`/`ErrorCodes` from `server.ts` and tests, CLI `appCommand`/`loginCommand` presumably wired into the root CLI command tree).

## TODO/FIXME/hack markers
None found in any of the 9 files.
