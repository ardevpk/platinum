# Code Quality Review — batch-42

Scope: 9 files (secrets/egress validation, host-agent io-priority + boot-test invariants, three test suites, a bash e2e script, two web landing helpers).

Overall: this is an unusually clean batch — small, single-purpose files with load-bearing comments explaining *why*, not just *what*. No files near size thresholds, no god-functions, no `any`-laundering, no dead code, no TODO/FIXME/HACK markers found in any of the 9 files.

---

## apps/api/src/secrets.ts
health: clean

- [LEGIBILITY | 34-35 | `let cachedKey` module-level mutable singleton | not a real issue — standard lazy-init-once pattern for a process-lifetime key; flagging only because module-level mutable state is worth a second look in any review. No change needed; a class/closure wrapper would be pure ceremony here.]

No structural findings. Encrypt/decrypt is minimal, the wire format and GCM tag-splitting are commented precisely, `encryptJson`/`decryptJson` are the right amount of convenience (not over-abstracted). Fail-loud key loading with a generated sample is a good pattern.

## apps/api/src/api/egressCidr.ts
health: clean

- [LEGIBILITY | 39 | `ipInt` packing via bit shifts is dense but correctly commented (the `/32` `>>> 32` wrap gotcha is called out inline) | no remedy needed, comment carries the load.]

No structural findings. Single-responsibility validator/canonicalizer, the three attack/failure axes are documented up front, `normalizeEgressCidrs` is a thin, justified convenience over the schema (dedupe + parse, not a wrapper-for-wrapper's-sake).

## hosts/host-agent/cmd/host-agent/buildio_linux.go
health: clean

No structural findings. Tight platform-specific syscall shim; arch branching (`ioprioSetNr`) is the minimum needed, not a mini-dispatcher. `//go:build linux` tag confines it correctly — worth confirming (not verified in this batch) that a non-Linux build tag sibling exists so callers compile everywhere; if not, that's a MODULARITY item for a different file, not this one.

## apps/api/src/apps/apps.isolation.test.ts
health: ok

- [MODULARITY | 13-21 | `mountWithGate` hand-reimplements the flag-off-404 gate that server.ts actually mounts, per the file's own comment ("The exact mount gate server.ts uses") — the real gate and this copy can silently drift, and the test would keep passing against its own copy while production behavior diverges | Export the actual gate middleware (a small `appsGate(flagOn: boolean)` factory) from wherever server.ts builds it and import it here instead of re-typing the Hono `c.json(...,404)` literal a second time. Then this test proves the real object, not a lookalike.]

Otherwise good: flag-default and env round-trip tests are focused and fast, no DB — exactly what the file-header promises.

## apps/api/src/rateLimit.test.ts
health: clean

No structural findings. Injected clock avoids real-time flakiness, unique per-test keys avoid cross-test bucket leakage, each test asserts one invariant. Good template for other rate-limited-feature tests.

## hosts/host-agent/cmd/host-agent/boottest_test.go
health: clean

No structural findings. Three pure-invariant tests (CID range, canonical kernel path, retry count), each with a comment tying the assertion to the real failure mode it guards against (CID collision, IFNAMSIZ overflow, transient-contention false-quarantine). This is the right shape for "lock the invariant, leave the live-host path to prod verification."

## infra/drain-seamless-test.sh
health: ok

- [MODULARITY | 22, 31, 41-43, 49 | the same "poll every 1-2s up to N iterations for a DB-observed state, else fail" loop is hand-copied 4 times with slightly different bounds/messages (`stateof`, `hostof` polls) | Extract one `wait_until(){ local desc="$1" check="$2" tries="${3:-60}" sleep_s="${4:-1}"; for i in $(seq 1 "$tries"); do eval "$check" && return 0; sleep "$sleep_s"; done; echo "FAIL: $desc"; exit 1; }` and call it as `wait_until "sandbox running" '[ "$(stateof "$SBX")" = running ]' 60 1`. Collapses 4 near-duplicate loops into 1 helper + 4 one-liners, and centralizes the "poll or die" policy so a future timeout/backoff tweak is one edit, not four.]
- [LEGIBILITY | 15 | `cleanup()` inlines a delete + a hosts-state reset with `&&`-chained side effects and swallowed exit codes (`>/dev/null 2>&1`) — fine for a trap handler, but if `H -X DELETE` ever needs its own error surfaced this silently eats it | not urgent; note only if this script grows more cleanup responsibilities.]

Net: it's an e2e script, not library code, so some proceduralism is expected and acceptable — but the polling duplication is a real, cheap-to-fix repeat-yourself.

## apps/web/app/_landing/snippets.ts
health: clean

No structural findings. Pure data module, comments correctly point at the doc-of-record (`docs/cli.md`, `docs/declarative-builder.md`) so the "no invented output" constraint is traceable. `COPY` vs `SNIPPETS` split is justified by the inline comment (interactive `pt init` can't be pasted verbatim).

## apps/web/app/_landing/journey/env.ts
health: clean

No structural findings. Single well-named function, no client state, deterministic (explicitly avoids `Math.random` for SSR/hydration stability — called out in the comment). Canvas-gradient construction is inherently sequential/imperative; no decomposition would clarify it further at this size (~45 lines of drawing calls).

---

## Dead code / unused exports
None observed. All exports in this batch (`encrypt`/`decrypt`/`encryptJson`/`decryptJson`, `egressCidr`/`egressCidrList`/`normalizeEgressCidrs`/`BRIDGE_SUBNET`, `makeStudioEnv`, `SNIPPETS`/`COPY`) read as actively consumed per the header comments (secrets.ts feeds cloud_providers storage + apps.isolation.test.ts's decryptEnv round-trip; egressCidr feeds the egress-policy route; env.ts feeds the metal/platinum THREE scenes; snippets.ts feeds install-code.tsx per apps/web/AGENTS.md). No orphans found in this set.

## TODO/FIXME/HACK markers
None found in any of the 9 files.
