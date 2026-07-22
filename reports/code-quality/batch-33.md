# Code quality review — batch 33

## infra/scripts/setup-vsock-rpc.sh
health: ok

- [LEGIBILITY | 66-73 | nftables "find the drop handle to insert before" logic is fragile grep/awk chaining on live rule dumps | Extract into a small named function `insert_before_default_drop()` with the grep/awk pipeline isolated and commented; consider instead always creating the jump chain FIRST at bootstrap time (in 01-bootstrap, referenced in the header comment) so this script never needs to reverse-engineer handle numbers at runtime — this is inherently brittle (parses freeform `nft -a list` text) but is contained to one 8-line block, not spreading.
- [MODULARITY | whole file | Three logically distinct concerns (cert issuance, firewall, CP registration) are inlined sequentially in one script with only comment markers ("1.", "2.", "3.") delimiting them | Not urgent given the file is ~100 lines and clearly commented, but if this grows again, split into `vsock-cert.sh` / `vsock-firewall.sh` sourced by a thin orchestrator, mirroring the existing modular convention hinted by "01-bootstrap".
- Genuinely clean: well-commented, idempotent, each step guarded, failure paths produce actionable WARN messages rather than silent no-ops. No dead code, no TODOs.

## apps/web/lib/remark-callouts.ts
health: clean

- No structural issues. Single-purpose transform, small pure helper functions (`calloutType`, `toText`, `attr`, `convert`), clear early-returns, catch-and-skip defensive boundary in the visitor. This is close to a model example of a small utility module.
- Minor (not flagged as finding): `calloutType`'s regex heuristics (`danger|broken` → error) are a soft coupling to doc authoring convention — acceptable given the file's own docstring explains the mapping.

## apps/web/app/_landing/install-code.tsz (install-code.tsx)
health: ok

- [BOUNDARY | 16 | `ICONS: Partial<Record<Tab, React.ReactNode>>` is partial while `tabs` array (line 37-41) enumerates exactly `cli/ts/py` — the partiality is dead optionality since every tab in `tabs` always has a matching icon | Type `ICONS` as `Record<Tab, React.ReactNode>` (non-partial) so a future added tab without an icon is a compile error instead of a silent missing-icon render; or derive `tabs` from `Object.keys(ICONS)` to keep the two lists structurally linked instead of hand-duplicated.
- [LEGIBILITY | 43-94 | tab-bar markup, active-state styling, and copy-button state are all inlined in the JSX with a mix of Tailwind classes + inline `style` objects | Not a big deal at this size (~90 lines), but if more tabs/behavior land, extract `<TabButton>` as its own small component to stop the `active === t.id ? … : …` ternaries multiplying inline.
- No dead code. Comment at top accurately documents the copy-vs-display-text split (a real, easy-to-miss invariant) — good practice, not a smell.

## hosts/host-agent/cmd/host-agent/observability_live_test.go
health: clean

- No structural findings. This is a manual, env-gated live smoke test, correctly hermetic-by-default (`t.Skip` unless `PT_LIVE_SENTRY=1`), single function, clear table-driven error shots. Appropriately isolated as its own file (not mixed into the regular test suite) given the live-egress caveat in its own docstring.
- Not dead: explicitly opt-in operational tooling, referenced by its own run instructions in the header comment.

## infra/ch/build-patched-ch.sh
health: ok

- [SPAGHETTI | 45-50, 82-88 | Runtime auto-detection (podman/docker/native) is a 3-way if/elif chain, and then re-branched again later (`if [ "$RUNTIME" = native ]; then … else … fi`) for the actual build invocation — the same tri-state variable is inspected twice, in two different places, with the "how to run cargo" logic duplicated in spirit | Collapse into one dispatch table: a `run_cargo()` function selected once (`case "$RUNTIME" in native) run_cargo() { ( cd "$WORK" && nice -n19 cargo … ) };; *) run_cargo() { "$RUNTIME" run … };; esac`), called once at the build step. Removes the risk of the two branch-sites drifting (e.g. someone adds a flag to only one).
- [LEGIBILITY | 73 | HARD gate greps for two alternate literal strings (`"FAA patch (Platinum)\|register the TAP RX"`) to verify a patch landed — a stringly-typed proxy for "did the patch apply" that will silently stop validating if the patch's comment wording ever changes | Have the patch itself embed one stable, greppable sentinel token (e.g. a fixed `// PLATINUM-RX-STALL-FIX` marker) reserved specifically for this check, decoupling the gate from prose that's free to change.
- Otherwise a well-documented, defensively-gated build script (idempotent patch reconciliation via `git apply --check`, hard-fail if the critical fix is missing, environment auto-detection with sane fallback ordering). Root-caused bug writeup in the header is excellent.

## apps/api/src/hostHealthGate.test.ts
health: ok

- [BOUNDARY | 14, 66, 70 | Tests assert on structural invariants by slicing raw source text with `SRC.indexOf(...)` / `SRC.slice(...)` and regexing SQL strings (`render(...)` on Drizzle fragments) rather than testing actual gate behavior against representative host/sandbox rows | This is a "grep the implementation" style of test — it proves certain substrings exist in the generated SQL or source file, not that the gate produces the right pass/refuse decision for concrete inputs (e.g. a host at 91% disk actually gets refused). Remedy: complement (not necessarily replace) with a behavioral test that runs the built query against a test DB/fixture rows and asserts the resulting refuse/pass boolean, so a refactor that keeps the same *behavior* but renames a column or restructures the SQL doesn't spuriously fail, and so a refactor that keeps the same *substrings* but breaks the actual logic doesn't spuriously pass. Text-substring assertions are a real regression-pinning tool (per the header comment, that's their deliberate purpose) but should not be the ONLY layer testing this safety-critical gate.
- [LEGIBILITY | 66,70 | `SRC.slice(SRC.indexOf('async function tryAllocateOnAnyHost'), SRC.indexOf('export async function schedule('))` — brittle string-boundary slicing of a sibling file to scope assertions | If `scheduler.ts` is reordered or the function is renamed, this silently mis-scopes (finds `-1`, slices from -1) rather than failing loudly. Add an explicit assertion that both `indexOf` calls returned ≥0 before slicing (a one-line `expect(...).toBeGreaterThan(-1)` before each slice, not just on `cand`/`onHost` post-hoc).
- Health rationale: the tests are clearly a deliberate "incident fence" (per the header comment) which somewhat justifies the source-grepping style as intentional regression-pinning; still boundary-smelly as a testing pattern.

## packages/cli/src/client.ts
health: clean

- No structural findings. Single cohesive responsibility (authed fetch wrapper), clean error surface via `ApiError`, sensible binary/raw/json branching, debug logging centralized. Good example of "thin, spec-aware" as its own docstring claims — not a wrapper-for-wrapper's-sake.
- Minor boundary note (not severity-worthy): `request()` return type is implicit `any` (interface declares `Promise<any>`) — acceptable for a CLI HTTP client whose callers immediately narrow per-command, but if stronger typing is ever wanted, a generic `request<T>(...)` would be the natural next step.

## packages/cli/src/commands/config.ts
health: clean

- No structural findings. `KEYS` lookup table cleanly replaces what would otherwise be an if/else chain for the `set` subcommand; each subcommand is small and single-purpose; `use` subcommand's validation (must be `'default'` or an existing profile) is a nice explicit invariant rather than a silent fallback.
- Minor duplication (not severity-worthy): `url` and `web` subcommands (15-34) are near-identical (same trim-trailing-slash + setProfileSettings + note pattern) and could collapse into one `defineCommand`-generating helper `mkUrlSetter(field, label)`, but at 2 call sites this is marginal — flagging only as an option, not a real problem.

## apps/api/src/rateLimit.ts
health: clean

- No structural findings. Token-bucket implementation is compact and correct-looking; the periodic-eviction `setInterval` is a pragmatic, well-justified choice given the documented scale (≤10k IPs, no Redis dependency wanted) and is explicitly called out with a multi-CP HA caveat rather than silently pretending single-CP-only.
- `clientIpFromHeaders`'s loopback-detection fallback chain is a real, well-motivated piece of logic (documented root cause: reverse-proxied peer IP always == 127.0.0.1) rather than an ad-hoc special-case — good example of "explicit contract" documentation style, not a smell.
- No TODO/FIXME markers; no dead exports detected (both `rateAllow` and `clientIpFromHeaders` are the module's public surface and clearly consumed elsewhere per the header comment referencing the spawn endpoint).

## Dead files / unused exports / debt markers across batch
- No file in this batch appears dead — all carry contextual doc comments tying them to a live caller (setup-vsock-rpc.sh → install.sh/host-install.sh; install-code.tsx → landing page per AGENTS.md; observability_live_test.go → explicit opt-in smoke tool; build-patched-ch.sh → CH fork pipeline; hostHealthGate.test.ts → scheduler.ts/reconciler.ts regression fence; client.ts/config.ts → CLI command tree; rateLimit.ts → spawn endpoint).
- No TODO/FIXME/HACK markers found in any of the 9 files.
- No unused exports identified from single-file inspection (would need cross-repo grep to confirm `rateAllow`/`clientIpFromHeaders`/`makeClient` call sites, but each is documented as wired to a specific caller).
