# Code quality review — batch 01

## hosts/host-agent/cmd/host-agent/main.go (4003 lines)

health: **messy** — solid low-level engineering (every fix is well-commented and the boot/network/GPU/CAS logic is genuinely subtle), but the file-level organization has not kept pace with its growth. One function (`handle`) is ~40% of the file's line count.

### Findings

- **STRUCTURAL-REGRESSION | line 1504-2804 | `handle()` is a ~1300-line God-function** — a single `switch c.Op` with 28 cases, each inlining its own anonymous payload struct, `json.Unmarshal`, business logic, and result/stateUpdate construction. This is the file's dominant size and complexity driver (it alone is longer than most Go packages). It also means every command type shares one set of local variables (`result`, `errMsg`, `stateUpdate`) mutated by whichever `case` ran, which is an implicit hand-rolled state machine.
  Remedy: turn this into a real dispatch table. Define `type cmdHandler func(ctx context.Context, sandboxID string, payload json.RawMessage) (result any, stateUpdate map[string]any, err error)` and a `var handlers = map[string]cmdHandler{...}`. Move each case body into its own top-level function in the file that already owns the underlying logic (e.g. `sandbox.create`/`sandbox.restore`/`sandbox.clone` → `commands_sandbox.go`, the four `template.build_from_*` → `commands_template.go`, `volume.*` → already has `volume.go`). `handle()` then shrinks to: look up handler, unmarshal into handler-declared payload, call it, translate the 3-tuple into the ack/complete POST body. This deletes the shared-mutable-state hazard and makes each op independently testable without exercising the whole switch.

- **MISSED-SIMPLIFICATION | line 2446-2582 | Four template-build cases are ~35-line copy-paste blocks** (`template.build_from_spec`, `template.build_from_context`, `template.build_from_git`, `template.build_from_image`). Each differs only in which `buildTemplateFrom*()` is called; the unmarshal shape, the `gateBuildOnBootTest` call, the `result` map assembly, and the `maybeChunkUpload` merge are byte-for-byte identical across all four.
  Remedy: extract `finishTemplateBuild(ctx, templateID, rootfsPath string, buildLogs any, buildErr error) (result any, errMsg string)` that does gate-on-boot-test + chunk-upload + result-map assembly once; each case becomes `res, err := buildTemplateFromX(...); result, errMsg = finishTemplateBuild(ctx, p.TemplateID, p.RootfsPath, res, err)`. Cuts ~140 lines to ~40.

- **MISSED-SIMPLIFICATION | lines 294-336 (skipVirtiofs), 316-342 (bootRetrying), 287-409 (pendingEnvVars) | Three hand-rolled "per-sandbox transient value" stores**, each a `sync.Mutex` + `map[string]T` + get/set/consume trio reimplemented from scratch (`skipVirtiofsForSandbox` bool-map with `consumeSkipVirtiofs`; `bootRetrying` bool-map with `setBootRetrying`/`isBootRetrying`; `pendingEnvVars` map-map with `peekPendingEnv`/`clearPendingEnv`). Same shape, three copies, three sets of docs re-explaining "guarded by its own mutex."
  Remedy: one generic `type sandboxScratch[T any] struct { mu sync.Mutex; m map[string]T }` with `Set/Get/Consume/Clear` methods; instantiate three package vars from it. Removes ~3 duplicated locking boilerplate blocks in favor of one audited implementation.

- **BOUNDARY / LAYER-LEAK | lines 3305-3333 | `str`, `asStringSlice`, `shellArgs`, `jsonStr`, `ulidShort` are defined in main.go but used exclusively by `templates.go`** (verified via grep — zero call sites in main.go itself). This is feature-logic-shaped utility code (Dockerfile-step rendering) living in the entrypoint file instead of next to its only caller.
  Remedy: move all five functions into `templates.go` (or a new `templates_util.go`). Also rename `ulidShort` — it returns `UnixNano() % 1e9`, not a ULID; the misleading name will bite the next reader who assumes lexical sortability/uniqueness guarantees a real ULID gives.

- **MODULARITY | lines 692-801 | Five near-identical "ticker + guarded goroutine" background loops inlined in `main()`** (`sweepOrphanCH` @60s, `ensureNetKeepalives` @30s, `sweepOrphanTaps` @5m, template-evict sweep @1h, vsock-sock chmod @30s), each written out as `go func() { defer guard("x"); t := time.NewTicker(D); for range t.C { fn() } }()`.
  Remedy: `func every(name string, d time.Duration, fn func())` that wraps the ticker+guard boilerplate once; `main()` becomes five one-line `go every("sweepOrphanTaps", 5*time.Minute, sweepOrphanTaps)` calls. Shrinks `main()` by ~40 lines and makes the cadence table scannable at a glance instead of interleaved with setup prose.

- **DUPLICATION | lines 1406-1411, 3261-3266, 3518-3523 | IP-release parse-and-return pattern copy-pasted 3×**: `var hi, lo int; fmt.Sscanf(v.ip, "10.42.%d.%d", &hi, &lo); releaseIP((hi<<8)|lo)` appears verbatim in `reapStaleVM`, `releaseDeadVM`, and `teardownVM`.
  Remedy: add `releaseIPString(ip string)` next to `releaseIP` in network.go; replace all three call sites.

- **DUPLICATION | lines 1663-1668, 2099-2104, 2335-2340 | Post-boot "hot-plug the virtio-fs share if wanted" block copy-pasted 3×** in `sandbox.create`, `sandbox.restore_from_backup`, and `sandbox.resize_boot` — identical `vmsMu.Lock(); v, ok := vms[id]; vmsMu.Unlock(); if ok && v != nil && v.wantShare { go attachShareHotplug(...) }`.
  Remedy: extract `maybeHotplugShare(sandboxID string)` (reads the vmEntry itself) and call it from all three sites.

- **SIZE | function `runSelfTestAndMarkReady` (line 853-983, ~130 lines)** — a flat sequence of 10 numbered checks. Not spaghetti (each is independent and well-commented), but a table (`[]struct{name string; check func() error}`) iterated with uniform logging would make it trivial to add/remove checks and would separate the "what to check" list from the "how to report" plumbing. Low priority relative to the findings above.

### Dead code / unused exports
None found — `entryFromDisk`, `str`/`asStringSlice`/etc. are all reachable; no orphaned functions spotted in this file.

### TODO/FIXME/hack markers
None literally tagged `TODO`/`FIXME`/`HACK`, but several comments document known-imperfect stopgaps that read as debt markers:
- line 3119-3120: `chmod 666` on the vsock socket described as "minimum-viable fix for the security migration" (intended follow-up: scope to a platinum group + chmod 660).
- line 2405 area / warm_chunks comment: manual operator cleanup is called out as "the safety valve" pending real LRU eviction by `snap_refs_uploaded_at` age.

### One-line assessment
Clean building blocks (network.go, cgroup.go, gpu.go, bootwatch package) are referenced but not reviewed here; within main.go itself, the low-level VM lifecycle code is careful and well-reasoned — the debt is almost entirely in `handle()`'s dispatch shape and a handful of copy-pasted glue blocks, both very mechanically fixable without touching behavior.
