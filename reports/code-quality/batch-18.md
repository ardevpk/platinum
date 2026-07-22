# Code Quality Review — batch 18

## apps/api/src/api/stripeWebhook.test.ts
health: clean

No structural issues. Good mocking discipline (narrow `mock.module` surface, per-test reset), tests document real regression history (dedup-via-UNIQUE, no pre-INSERT layer) instead of just asserting shape. `stringifySql` (line 47) is a small reasonable test-only helper, not a smell.

- [LEGIBILITY | 15 | `state: any` loses all type-checking for the shared mock-state object | give it a real interface (`{ verifyThrows: Error | null; event: any; addCreditsCalls: AddCreditsCall[]; ... }`) so a typo in a field name fails at compile time instead of silently `undefined`]

## apps/api/src/openapi/registry.ts
health: clean

Pure hand-authored data (JSON-Schema literals), well-scoped and well-explained (comment block at top justifies why it doesn't reuse the zod validators). No control flow to tangle. Confirmed used by `openapi/generate.ts` and `scripts/emit-openapi.ts` — not dead.

- [LEGIBILITY | 18 | `type JSON = Record<string, unknown>` is a self-authored alias that doesn't constrain nested values (arrays/primitives inside still typecheck as `unknown` implicitly via casts) | not worth fixing given this is hand-authored schema data, but if this grows further, consider a minimal recursive `JSONSchema` type or importing one from a schema lib to catch typos like wrong `type:` enum values at compile time]

## apps/api/src/apps/rollout.ts
health: ok

Genuinely good composition idea (reuse the real sandbox/template routes instead of re-implementing scheduler/capacity/expose logic), and the file is explicit that this is an isolated, deletable module. Two real findings:

- [MISSED-SIMPLIFICATION | 56-107 and 124-160 | `buildTemplate` and `bootVm` each hand-roll the same "loopback → `res.json().catch(()=>({}))` → `if (res.status >= 400) throw/return error` → pull an untyped field off `j`" sequence | extract one `callRoute<T>(route, auth, method, path, body?) : Promise<{status: number; json: any}>` (or a `routeOrThrow` that throws a uniform `RouteError` with `.status`/`.body`) so both callers do `const tplId = (await callRoute(...)).id` — removes ~15 duplicated lines and gives one place to fix if the error-shape contract ever changes]
- [BOUNDARY | 31-41, 89, 145 | `loopback()` round-trips through `JSON.stringify`/`Request`/`Response`/`res.json()` and every caller re-widens the parsed body to `any` (`j.id`, `j.error`, `j.state`) — the HTTP-shaped detour buys route reuse but throws away the handlers' actual return types | if `templatesRoute`/`sandboxesRoute` handlers export a typed result (or the route module exports the underlying async function alongside the Hono route), call that directly for in-process callers and keep the Hono route only for the real HTTP surface — same zero-duplication goal without the stringly-typed JSON round-trip]

## hosts/invm-agent/cmd/invm-agent/netconf.go
health: clean

Small, single-purpose netlink/ioctl wrapper with unusually good inline "why" comments (MAC-collision bug, `ip`-binary absence). `nlBuilder` is a minimal, honest abstraction (no over-generalization). No findings.

## hosts/host-agent/internal/cas/upload.go
health: ok

- [SIZE | 105-275 | `ChunkAndUpload` is ~170 lines mixing producer (read+hash), fan-out orchestration (semaphore/waitgroup), and the per-chunk upload body (HEAD-check, compress, put-with-retry, cache-prime) all inline in one anonymous goroutine literal | extract the goroutine body into a named method, e.g. `func (o uploadJob) run(ctx, s3, opts) error` or a free function `uploadOneChunk(ctx, s3, bucket, key string, idx int, sha string, data []byte, opts UploadOptions) (uploaded bool, err error)`, called from a slimmer `for i := range chunkCount { ... go func(){ err := uploadOneChunk(...) }() }` loop — makes the per-chunk logic independently testable and shrinks the orchestrator to skim-in-one-screen size]
- [LEGIBILITY | 138 | `firstErr atomic.Value` used to carry an `error` requires an `.(error)` type assertion at the read site (247) | Go 1.19+ has `atomic.Pointer[error]` / or simpler here, a plain `sync.Once`-guarded `error` var + mutex (already have `sync` imported) would avoid the interface-in-atomic.Value dance for one write-once field]

## hosts/host-agent/cmd/host-agent/gc.go
health: ok

- [MODULARITY | 65-251 | `casGC` does three distinct things in one function: (1) fetch+union live manifest chunk-SHAs with a bounded worker pool, (2) fail-closed gate checks, (3) walk local disk and delete orphans — ~190 lines, hardest-to-scan piece of the file | split into `buildLiveChunkSet(ctx, manifests) (map[string]struct{}, error)` (encapsulates the worker pool + fail-closed logic, points 93-196) and `sweepLocalChunks(live map[string]struct{}, dryRun bool, cutoff time.Time) (stats, error)` (the `filepath.WalkDir`, points 199-242); `casGC` becomes a ~20-line orchestrator: lock → build live set → sweep → log. Mirrors the phase comments (`// 1)`, `// 2)`, `// 3)`) that already mark the natural seams]

Everything else (fail-closed gate, retry helper, progress logging) is proportionate to the stated safety invariant and well commented.

## apps/api/src/casGC.ts
health: ok

- [MISSED-SIMPLIFICATION | 148, 155, 158-159, 173, 179, 182, 187, 218 | eight near-identical early-return sites all repeat the `{ ...base, ...somePartial, reason: '...', ms: Date.now() - t0 }` shape | extract `const abort = (reason: string, extra: Partial<CasGcResult> = {}): CasGcResult => ({ ...base, ...extra, reason, ms: Date.now() - t0 })`, then each site becomes a one-line `return abort('...')` / `return abort('...', { liveManifests: manifests.length })` — removes the repeated `ms: Date.now() - t0` (a real footgun: any future edit that forgets it silently reports `ms: 0`) and the ~8x-duplicated object-spread]
- [SIZE | 141-276 | `runCasChunkGc` mixes four phases (live-manifest fetch, live-chunk-set union, bucket LIST+classify, bounded delete) in one 135-line function, same shape as the Go `casGC` above | split into `buildLiveChunkSet(cfg)`, `listOrphanChunks(cfg, live)`, `deleteOrphans(keys)`, with `runCasChunkGc` orchestrating + doing the fail-closed early returns — the `delWithRetry`/`worker` closures (228-249) are also good candidates to hoist out as a standalone `deleteWithBoundedConcurrency(keys, concurrency, del)` helper since the same "N-wide worker pool draining a mutable index" shape is a generic utility, not S3-CAS-specific logic]

Safety invariants (fail-closed, non-empty guard, safety window, bucket-scoped whitelist) are correctly load-bearing and well documented — this is a case where the *safety logic* is right and only the *function shape* needs decomposing.

## hosts/host-agent/internal/cas/warmer.go
health: clean

Cleanly separated: `Enqueue`/`Warmed`/`QueueDepth` (queue bookkeeping, mutex-guarded) vs `Run` (drain loop) vs `warmOne`/`fetchAndCache` (per-template / per-chunk work). Throttle-checked both between templates and mid-chunk-loop, which is a real, deliberate design choice, not an accidental special-case. No findings.

## Dead code / unused exports
None of the 8 files appear dead — confirmed live references:
- `apps/rollout.ts` → imported by `apps/api/src/api/apps.ts` and covered by `apps/isolation.test.ts`.
- `openapi/registry.ts` → imported by `openapi/generate.ts` and `scripts/emit-openapi.ts`.
- `casGC.ts` → imported by `leader.ts` and `server.ts`.
- Go files are wired into `cmd/host-agent`/`cmd/invm-agent` mains per their package comments.

## TODO/FIXME/HACK markers
None found via grep across all 8 files — the debt in this batch is all narrated in prose comments (e.g. rollout.ts's "EXPERIMENTAL", casGC.ts's "slow leak" framing) rather than left as TODO markers.
