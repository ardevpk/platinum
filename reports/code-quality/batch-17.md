# Code Quality Review — Batch 17

Scope: hosts/host-agent/cmd/host-agent/guestkmod.go, hosts/host-agent/cmd/host-agent/buildio.go,
infra/scripts/host-install.sh, infra/01-bootstrap.sh, apps/api/src/api/admin.invites.test.ts,
apps/api/src/audit.ts, apps/api/src/auth.ts

---

## hosts/host-agent/cmd/host-agent/guestkmod.go (363 lines)

health: ok

- [MODULARITY | 262-268, 287-291 | Duplication: the "find a complete on-host modules tree for guestKver" loop (`for _, cand := range []string{"/usr/lib/modules/"+guestKver, "/lib/modules/"+guestKver} { if hasAllReq(...) {...} }`) is written out twice — once before the apt install attempt, once after | Extract `findCompleteOnHost(guestKver string) (string, bool)` returning the first matching candidate path; call it once before apt and once after. Deletes ~8 duplicated lines and the risk of the two copies drifting (e.g. one gets `/usr/lib` first and the other doesn't).]
- [LEGIBILITY | 280-285 | An anonymous IIFE (`_ = func() error { ... }()`) is used inline just to swallow an error from the no-`-extra` apt retry — reads oddly for a one-shot call | Replace with a small named helper `aptInstall(pkgs ...string) ([]byte, error)` used for both the primary and retry `apt-get install` calls; drops the closure indirection.]
- [LEGIBILITY | 217-303 | `ensureGuestModules` is a single ~85-line function juggling 3 fallback sources (bundle / on-host / apt) with an inline `stageFrom` closure | Not urgent given the heavy narrative comments carry real incident context, but the 3 sources read cleanly as a priority-ordered list; a `[]func(guestKver, canonical) (bool, error)` slice of "source" strategies iterated in order would let the priority order be asserted/tested independently of the staging mechanics. Optional — current form is still readable end-to-end.]

No dead code, no unused exports, no TODO/FIXME markers. The file is unusually well-documented for a "brick-class" runtime guard; the doc comments materially help readability rather than papering over unclear invariants.

---

## hosts/host-agent/cmd/host-agent/buildio.go (337 lines)

health: ok

- [MISSED-SIMPLIFICATION | 138, 151-157, 174, 176-177, 191, 193-194 | Three independent counting-semaphore gates (`buildGate`/`acquireBuildSlot`/`releaseBuildSlot`, `archiveGate`/`acquireArchiveSlot`/`releaseArchiveSlot`, `heavyOpsGate`/`acquireHeavyOp`/`releaseHeavyOp`) are hand-copied as a bare `chan struct{}` plus a pair of one-line acquire/release functions each | Introduce one `type gate chan struct{}` with `func newGate(n int) gate`, `func (g gate) acquire()`, `func (g gate) release()`, and (for buildGate specifically) a `func (g gate) acquireWaitingOn(cond func() bool, timeout time.Duration)` variant. Collapses 3 near-identical channel+2-function trios into one 10-line type, and any future gate (there's commentary suggesting more may come) is a one-liner `var fooGate = newGate(n)` instead of copy-pasting another pair of functions.]
- [LEGIBILITY | 69-120 | Build-pause-during-boot state (`buildPGMu`, `buildPGs` map, register/unregister/watcher) is free functions + package globals rather than a small type | Minor — wrapping `buildPGs` + its mutex in a `type buildPauseTracker struct{...}` with methods would make the "freeze while booting" concept independently testable, but the current form is small and correctly guarded; not worth churn on its own.

No dead code, no unused exports, no TODO/FIXME markers. The extensive comments document real, previously-live incidents (RC-4, 2026-07-08, 2026-07-21) and are load-bearing context, not clutter.

---

## infra/scripts/host-install.sh (350 lines)

health: ok

- [BOUNDARY | 33-51 | Script assumes `set -euo pipefail` throughout but several apt/network steps pipe through `| tail -3` (line 68) which can mask a real `apt-get install` failure (pipefail catches it, but the truncated log makes root-causing a failed run harder in CI/ops) | Not a structural issue — flagging only because a failed apt run here bricks host bring-up; consider `2>&1 | tee -a /var/log/pt-install.log | tail -3` so the truncation doesn't lose diagnostic lines needed to debug the failure that `set -e` will already have aborted on.]
- [LEGIBILITY | 176-182, 236-246 | vsock-rpc setup is correctly delegated to a shared `setup-vsock-rpc.sh` (called out explicitly in the comment as avoiding drift) — this is a **good** code-judo move already applied, credit it | n/a — no remedy needed, cite as a positive example other scripts in this batch (01-bootstrap.sh) don't follow.]

No dead code. Script is clearly live (called from provider provisioning scripts per its own header). No TODO/FIXME.

---

## infra/01-bootstrap.sh (347 lines)

health: ok

- [SPAGHETTI | 154-224 | Disk-provisioning logic is a large if/else with a nested if/else (native pt-data volume vs. loop-image fallback), each branch independently doing mkfs/fstab/mount/grow with duplicated `mountpoint -q` and `grep -q ... /etc/fstab` idioms | This is inherent to genuinely two different disk topologies (documented in the comment as (A)/(B)) — an ambitious remedy would extract a `provision_data_volume()` shell function per branch so the top-level flow reads as "try native, else loop-fallback, then grow" instead of one 70-line inline block, but the domain complexity (RAID1 stock installs vs. free-partition native path) is real, not accidental. Medium priority refactor, not urgent.]
- [LEGIBILITY | 12, 228, 245, 272-275, 310 | Step counter drifts: header says `1/10` and steps count up through `9/10`, but then jumps to `10/11` (line 272) and `11/11` (line 310) — the total silently changed from 10 to 11 mid-script | Fix the counter to `1/11 .. 11/11` throughout (Postgres step and Bun step were evidently added after the original 10-step count was set). Purely cosmetic but it's the kind of drift that erodes trust in "did I miss a step" during an incident.]
- [DUPLICATION vs host-install.sh | 38-49 vs host-install.sh:65-68 | Both scripts independently apt-install overlapping package sets (podman, zstd, e2fsprogs, build-essential, jq, bridge-utils, iproute2, qemu-utils/qemu-tools, nftables) with separately-maintained comments explaining the SAME zstd/vsock landmine | Two operator-facing bootstrap scripts maintaining the same "why zstd/podman are load-bearing" knowledge independently risks the comments (and package lists) silently diverging. Code-judo: factor a shared `infra/scripts/lib/base-packages.sh` (or a single apt list file) sourced by both, so the vsock/zstd rationale lives in exactly one place and both scripts install from the same source of truth.]

No dead code; PIN_SCRIPT / setup-data-raid0.sh dependencies are correctly probed with `[ -x ... ]` / `[ -f ... ]` guards rather than assumed present. No TODO/FIXME.

---

## apps/api/src/api/admin.invites.test.ts (337 lines)

health: clean

- [BOUNDARY | 27-33, 157-166 | The DB stub is a hand-rolled FIFO of `selectQueue`/`executeQueue` arrays that tests must populate in the EXACT order the handler under test issues its queries (heavily comment-annotated, e.g. lines 152-156) — this couples every test tightly to the current query ORDER inside the route handler, not just its outcome | Acceptable for a focused unit-test file at this size, and the comments do a good job compensating, but it's worth noting as the reason these tests will need editing on any handler reordering (even a behavior-preserving one). If this pattern spreads to more route test files, worth promoting to a shared `mockDb()` helper with named per-call-site stubs (e.g. keyed by table+method) instead of positional queues, so query reordering doesn't break unrelated assertions.]

No dead code, no unused exports, no TODO/FIXME. Genuinely a clean, well-targeted test file — good invariant coverage (dedup, cap, membership conflict, idempotent revoke) with clear comments on *why* each case matters.

---

## apps/api/src/audit.ts (329 lines)

health: ok

- [MISSED-SIMPLIFICATION | 200-214 vs 231-251 | `ctxActor(c)` exists specifically to derive `{actorUserId, actorType, source, ip, apiKeyId, impersonatedBy}` from a Hono context — but `audit(c, action, opts)` (the far more commonly used entry point) does NOT call it; it re-derives the same 5 fields itself inline (`auth.orgId`, `actorTypeOf(auth)`, `sourceOf(auth, headers)`, `clientIpFromHeaders(headers)`, `auth.impersonatedBy`) | Have `audit()` call `ctxActor(c)` and destructure its result instead of recomputing each field by hand. Deletes the duplicate derivation and guarantees the two entry points can never drift on how actor/source/ip are computed (e.g. if `sourceOf`'s pt-mcp-before-cli ordering ever needs a third case, today it'd need updating in two places... it's the same function today, but the calling convention invites a future audit()-only tweak).]
- [LEGIBILITY | 89-120 | `flushAudit()`'s per-row retry-after-batch-failure loop is dense but each branch is well-commented and the transient/permanent distinction (`isTransient`) is a genuinely necessary piece of complexity, not accidental — no remedy needed, calling it out as correctly-scoped complexity.]

No dead code. `_test` export (line 324-328) is explicitly test-only and documented as such — not a stray export, intentional test seam. No TODO/FIXME markers.

---

## apps/api/src/auth.ts (327 lines)

health: ok

- [MISSED-SIMPLIFICATION | 75-88 vs 195-232 | Two independently-implemented TTL-throttle-with-eviction caches live in this one file: `lastTouched`/`shouldTouch` (API-key `lastUsedAt` touch throttle, 60s TTL + 30min idle-evict sweep) and `adminTokenAuditTouch`/`logAdminTokenUse` (admin-token audit throttle, 60s TTL + periodic sweep + an extra 256-entry hard cap with its own O(n) eviction-of-one scan) | Extract one small `TTLThrottle` helper — e.g. `function makeThrottle(ttlMs: number, opts?: {evictMs?: number; maxSize?: number}): { shouldFire(key: string): boolean }` — used by both call sites. Collapses ~45 lines of copy-pasted Map+setInterval+eviction bookkeeping into one ~20-line utility used twice, and any future "throttle by key" need (there's likely to be one — these two exist because two different call sites needed the same primitive) becomes a one-liner instead of a third bespoke Map.]
- [LEGIBILITY | 115-179 | `authenticate(token)` correctly separates its 3 credential shapes (bootstrap `htok_`, static `ADMIN_TOKEN`, `pt_live_` API key) with early returns, but the `pt_live_` branch (lines 129-177, ~48 lines) does prefix-parsing + key lookup + hash compare + expiry + org-role lookup + host-key derivation all inline | Could extract `resolveApiKeyAuth(token): Promise<AuthCtx | null>` as a named function so `authenticate()` reads as a flat 3-way dispatch (bootstrap / admin / api-key) with each branch's mechanics one level down — purely a readability win, not urgent at 327 total lines.]

No dead code. `getAdminOrgId()`'s admin-org auto-create-on-demand (lines 51-59) is intentional bootstrap behavior, documented. No TODO/FIXME markers, though the `ADMIN_TOKEN` production-default guard (lines 36-39) and the comment threading through `hostId`/`scopes` fail-open behavior (lines 104-106, 163-165) are worth a security-review pass separately (out of scope for this quality review, noted for completeness).
