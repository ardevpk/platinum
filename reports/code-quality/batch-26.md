# Code Quality Review — Batch 26

## hosts/host-agent/cmd/host-agent/gc_build.go
health: clean

- No structural findings. Small, single-purpose functions (`reapBuildScratch`, `prunePodmanImages`, `checkBuildDiskHeadroom`), each doing one thing, all best-effort/non-fatal by design, extensively commented with the incident that motivated them. This is close to a model file for this codebase's "explain the why" convention.
- [LEGIBILITY | 99-118 | `prunePodmanImages` re-derives the sudo-prefix pattern (`if os.Geteuid() != 0 { prefix sudo }`) that likely recurs elsewhere in host-agent | if this pattern appears 3+ times across the package, extract a tiny `sudoCmd(ctx, name, args...) *exec.Cmd` helper in a shared file — not urgent here, just flagging for cross-file dedup if the other files in this package repeat it.

## apps/api/src/api/stripeWebhook.ts
health: ok

- [MODULARITY | 102-105, 116-119, 131-134 | Three near-identical `INSERT INTO audit_events (...) VALUES (...)` SQL blocks copy-pasted with only the action/resource/metadata/status varying | Extract a `logAuditEvent(db, { orgId, action, resourceType, resourceId, metadata, actorType, status })` helper (in `../audit` or inline) that builds the `ae_${ulid()}` id and issues the insert with `.catch(() => {})`. Collapses 3 near-duplicate 4-line SQL literals into 3 one-line calls and gives future audit-event call sites (elsewhere in the API) a canonical home instead of re-copying the raw SQL template again.
- [LEGIBILITY | 28-33 | `isPermanent` mixes a Postgres-error-code set check with a string `.includes()` heuristic on the message ("amountMicros must be > 0") | minor — if more app-level "permanent" errors accumulate, prefer throwing a typed `PermanentWebhookError` from `addCredits`/callers instead of string-sniffing the message; not urgent at today's size (one message).
- Otherwise this file is a good example of documented, deliberate idempotency design (ledger UNIQUE, no pre-insert, permanent-vs-transient split) — the switch statement is flat and each case is short; no nesting problem.

## apps/web/app/_landing/journey/scene3-molecular.ts
health: ok

- No structural findings — this is a self-contained `JourneyScene` implementation (build/update/resize/dispose lifecycle), consistent with the sibling scene files in the same directory per the class-per-scene pattern implied by `types.ts`. Shader strings are inline but that's idiomatic Three.js and each is small (~15 lines).
- [LEGIBILITY | 26-36 | triple-nested loop building `corners`/`faces` uses raw magic numbers (`-1..1`, `0.5`, `0.78`) with only inline reasoning in comments | not worth extracting given this is a one-off geometry generator used by exactly one scene; flagging only because if a 4th/5th molecular-lattice scene appears, this corner/face/bond-generation block is the one to lift into a shared `lattice.ts` helper (`buildBCCLattice(a): {corners, faces, bonds}`) rather than copy-pasting it again.

## hosts/host-agent/cmd/host-agent/network.go
health: messy

- [MISSED-SIMPLIFICATION | 82-122 | `setupTAP` (83-99) and `setupTAPDetached` (110-122) are ~90% duplicated: both do `ip link del` then build a `cmds [][]string` of `tuntap add` + `up`, differing only in whether a `master bridgeName` step is appended | Collapse into one function: `setupTAPImpl(tapName, mac string, attach bool) error` that builds the base two commands and conditionally appends the `master` step, or simpler: keep `setupTAP` as `setupTAPDetached(...)` + `attachTAPBridge(...)` composed — i.e. delete `setupTAP`'s own command list entirely and reimplement it as `if err := setupTAPDetached(t, m); err != nil { return err }; return attachTAPBridge(t)`. That deletes the whole duplicated command block instead of maintaining two copies that can drift (e.g. if a `mac`-setting step is added to one and not the other).
- Everything else is tight: `allocIP`/`releaseIP` are a clean bounded ring-buffer allocator with clear invariants, `teardownTAP` correctly orders "remove jump before delete chain" with a one-line comment explaining why. The one duplication above is the only real issue.

## apps/api/src/auth/schema.ts
health: clean

- No structural findings. Pure Drizzle table declarations, one clear responsibility per table, useful comments explaining non-obvious decisions (bytea customType, avatar split out of bauth_user to avoid cookie overflow, `bauth_` prefix migration strategy). This is exactly what a schema file should look like.
- Note (not a defect): the file's own header says the legacy `users`/`orgs`/`user_sessions`/`org_*` tables are kept only for `api_keys.user_id` FK compat "until we cut over the API-key plugin (next phase)" — that's a known, tracked debt boundary rather than an undocumented one; nothing to flag beyond what the comment already says.

## apps/web/app/docs-og/[[...slug]]/route.tsx
health: clean

- No structural findings. Single GET handler, one small `clamp` helper, straightforward JSX-as-image-tree with inline styles (standard for `next/og` `ImageResponse`, which requires inline styles — not a smell here). `generateStaticParams` correctly delegates to `source.generateParams()`.

## hosts/host-agent/internal/cas/manifest_test.go
health: clean

- No structural findings. Focused, one-assertion-per-concern table/unit tests (round-trip, validation rejections, chunk sizing, key shaping). `makeSha` test helper is appropriately small and local.

## apps/api/src/runtimes.ts
health: clean

- No structural findings — this is a well-designed extensibility seam: a single `RUNTIMES` registry keyed by declared capabilities (`RuntimeCapabilities`, `ResourceModel`) rather than scattered `if (runtime === 'microvm')` checks, with the "planned but not wired into scheduler" boundary explicitly called out in comments (line 136: `hostSupportsRuntime` is "NOT yet wired into schedule()"). This is exactly the kind of policy-object structure the review is meant to reward.
- Worth tracking (not a code smell, an explicit TODO surfaced by the file's own comments): `hostSupportsRuntime` (137-141) is defined but, per its own comment, not yet called from the scheduler — i.e. today ANY runtime key could theoretically be placed anywhere since the seam isn't wired in. Not flagging as a finding since the file is honest about this being deliberate incremental scaffolding, but a grep for callers of `hostSupportsRuntime` would confirm it's still inert (possible dead code until wired).

## hosts/host-agent/internal/bootwatch/bootwatch_test.go
health: clean

- No structural findings. Excellent table-driven test for `Tick` covering the state-machine's invariants (untracked > alive > everReady precedence) with named cases documenting WHY each precedence exists; separate scenario tests (`TestTick_HealthyBootNeverReaped`, `TestTick_PausedAfterReadyNeverReaped`) simulate real sequences instead of just enumerating static inputs. This is a strong regression-guard test file for what looks like a state-machine-driven module (`Tick`) — a good sign the production `bootwatch` code was already judo'd into a pure function over booleans rather than scattered flags.

---

## Dead files / unused exports
None of the 9 files reviewed appear dead. All are either wired into their respective mains (gc_build.go per its own comment "wired into the hourly GC loop in main.go"), route handlers (docs-og), schema definitions imported by Drizzle, or test files paired 1:1 with production code (`manifest_test.go` → `cas` package, `bootwatch_test.go` → `bootwatch` package).

## TODO/FIXME/HACK markers
None found as literal TODO/FIXME/HACK/XXX comments in any of the 9 files. The closest thing is the documented-but-not-yet-wired seam in `runtimes.ts` (`hostSupportsRuntime` not called from `schedule()` yet) and the schema.ts note about legacy tables pending API-key plugin cutover — both are explicitly narrated as deliberate staged work, not silent debt.
