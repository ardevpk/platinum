# Code Quality Review — Batch 25

Scope: 9 files, all ~150-165 lines. None flagged DEAD — all have live call sites (verified by grep):
`defaultSandbox.ts` → MCP tool layer, `observability.ts` → server.ts/reconciler.ts (+ own test file), `snapshotSig.ts` → hosts.ts/sandboxes.ts/server.ts, `scroll-spy-tabs.tsx` → right-pane.tsx, `scene-manager.ts` → journey-canvas.tsx, `openapi/generate.ts` → server.ts (+ own test file), `cli-auth/page.tsx` → linked from packages/cli login.ts and robots.ts.

No TODO/FIXME/HACK markers found in any of the 9 files.

---

## packages/mcp/src/defaultSandbox.ts
health: clean

Small, single-responsibility class (hint-then-scan reuse-or-create with single-flighted create). Comments carry real invariants (frozen no-retry contract, single-flight lock ordering) rather than restating code. No findings worth flagging — this is a model of the size/legibility bar the rest of the codebase should hit.

- [LEGIBILITY | 61-65 | `getIfUsable`'s catch collapses `NotFoundError` and "any other error" to the same `return undefined` | Harmless today (both fall back to a scan) but the comment ("any other error = fall back to a scan rather than trust the hint") promises a distinction the code doesn't make — either merge the two branches (`catch { return undefined; }`) to match what it does, or actually log/rethrow non-404s so a real outage isn't silently treated as "just rescan".]

---

## apps/api/src/observability.ts
health: clean

Textbook explicit-capture-site design (no console.error monkeypatching, no-op until DSN set, PII redaction defensive-in-depth). Nothing to flag.

---

## hosts/host-agent/cmd/host-agent/snapshot_orphan_sweep.go
health: clean

Fail-closed design is genuinely well-reasoned (empty CP response → delete nothing; intersect CP's answer against the candidate set it was asked about rather than trusting it outright). Two small functions, clear separation of "gather candidates" / "ask CP" / "delete confirmed".

- [LEGIBILITY | 145,150 | `snapshotDirNewestMtime` returns `time.Now()` on *both* the outer `os.Stat` failure and the inner per-child `Info()` failure, silently treating "directory vanished mid-scan" identically to "can't tell, so keep it fresh" | Fine given the stated fail-safe intent, but the double `return time.Now()` is a literal duplicate of the same one-line policy — pull it into `return time.Now(), true /* unreadable */` or a named `now := time.Now(); return now` helper isn't needed; simplest fix is just a comment cross-referencing the other early-return so a future editor doesn't "fix" only one of them.]

---

## apps/web/app/_landing/scroll-spy-tabs.tsx
health: ok

Custom scroll-derived active-tab tracker with a documented rationale for avoiding IntersectionObserver. Two scroll listeners (root + window) firing the same rAF-coalesced `pick()` — reasonable given the dual-mode (root-scrolls vs window-scrolls) design, not spaghetti, just inherent to supporting two scroll containers.

- [BOUNDARY | AGENTS.md vs file header | apps/web/AGENTS.md describes `right-pane.tsx` + `scroll-spy-tabs.tsx` as "`IntersectionObserver`-driven sticky tabs", but this file's own header explicitly says "Deliberately NOT IntersectionObserver-based" and explains why | Doc/code drift — update the AGENTS.md sentence to match the current (better-reasoned) scroll-position implementation so the next agent doesn't "fix" the file back toward IO based on stale docs.]
- [LEGIBILITY | 50,60-62,69,99 | `rootScrolls()` (a `> 4`px heuristic) is recomputed 4 separate times across `pick()` and `jump()` instead of being read once per call | Minor: hoist `const scrolls = rootScrolls();` once at the top of each function body — purely a legibility nit, not a correctness issue since the DOM doesn't change mid-call.]

---

## apps/api/src/snapshotSig.ts
health: ok

Ed25519 sign/verify with clear rotation story (kid = hash of pubkey, retired-key allowlist). Manual DER framing is the one wart, but it's forced by Node's crypto API not exposing raw-Ed25519 sign/verify directly, and it's honestly commented.

- [BOUNDARY | 69-71, 100-101 | Two hardcoded hex DER prefixes (`302e020100300506032b657004220420` for PKCS8-wrap-a-seed, `302a300506032b6570032100` for SPKI-wrap-a-pubkey) are magic byte blobs with no named constant, no test asserting they decode as documented, and no length assertion beyond the raw key itself | Extract to named constants (`ED25519_PKCS8_PREFIX`, `ED25519_SPKI_PREFIX`) with a one-line comment citing the ASN.1 structure, and add a round-trip unit test (`sign` → `verify` across a `loadPriv`/retired-pubkey pair) so a Node crypto version bump that changes DER expectations fails loudly instead of producing a key that silently doesn't verify.]
- [LEGIBILITY | 50-51 | `knownPubs: Map<string,KeyObject>` plus the three module-level `let activePriv/activePub/activeKid` are mutable global singleton state initialized by a separate `init()` call that every consumer must remember to invoke before `sign`/`verify`/`publicKeyJwk` (each throws its own ad-hoc "not initialised" error) | Not urgent, but three independent "did you call init()" guards (126, 149, and none in `verify` — `verify` returns `{ok:false}` instead of throwing when `knownPubs` is empty) is an inconsistent contract. Wrap the four fields in one `SigningState` object created by `init()` and returned, so every function takes it as a parameter (or a class) — makes "not initialized" a type-level impossibility instead of three copies of a runtime check.]

---

## apps/api/src/openapi/generate.ts
health: clean

Route-table-is-truth design (paths/methods/params 100% derived from `app.routes`, hand-authored SUMMARIES degrade gracefully instead of lying) is exactly the right shape for this problem — deletes a whole category of "docs drifted from routes" bugs by construction. Good example of a canonical "delete complexity" move already applied.

---

## apps/web/app/_landing/journey/scene-manager.ts
health: ok

A render-pipeline orchestrator (crossfade → bright-pass → blur H/V → present) — this is inherently sequential GPU work, so the `render()` method's five numbered stages are the correct shape, not spaghetti; the numbered comments already document the pipeline as a mini state machine.

- [LEGIBILITY | 93,96-97 | `update()` writes `this._pending = { a, b, mix }` and `render()` reads it back one frame later via a private field that exists solely to pass three numbers between two methods that are always called back-to-back by the caller | If `update()` and `render()` are always invoked together (check the call site in journey-canvas.tsx), collapse them into one `frame(p, mouse, t, dt)` method and drop `_pending` entirely — removes a stateful handoff whose only job is smuggling a return value across a method boundary. If they're genuinely called at different cadences (e.g. render on rAF, update on scroll), keep it but rename `_pending` → `_frame` and type it as a named interface instead of an inline object literal.]

---

## hosts/host-agent/internal/family/family_test.go
health: clean

Table-driven tests with load-bearing comments explaining *why* each case exists (the CPUModel-vs-family distinction in particular is exactly the kind of comment that prevents a future "helpful" refactor from silently breaking the migration-safety invariant). No findings.

---

## apps/web/app/cli-auth/page.tsx
health: ok

Single-file phase-machine (`Phase` union + one big conditional render) is the right size/shape for a 5-state login handshake page — not spaghetti, this is a legitimate small state machine already.

- [BOUNDARY | 24, 62 | `const [me, setMe] = useState<any>(null)` and `catch (e: any)` | The shape actually used (`me?.user?.email`, `me?.userId`, `me?.activeOrg?.name`, `me?.orgId` at line 68-69) is a real, small, known contract from `GET /v1/auth/me` — type it as an explicit `AuthMeResponse` interface (even a 4-field optional-heavy one) instead of `any`, so a future response-shape change is a compile error here instead of a silent `—` render. The `catch (e: any)` is idiomatic enough to leave.]
- [LEGIBILITY | 71-149 | One `return` with 5 mutually-exclusive `phase === X &&` blocks inline in JSX | At 151 lines this is still readable, but if another phase is ever added, extract each block into a small named function/component (`<NeedLogin/>`, `<ReadyToAuthorize params={params} phase={phase} onAuthorize={authorize}/>`, etc.) — purely a preemptive note, not a current problem.]
