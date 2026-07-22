# Code Quality Review — batch-05

## apps/api/src/server.ts (1750 lines)

health: messy — not because any single block is wrong, but the file has become the dumping ground for every cross-cutting concern (installer generation, edge routing, a hand-rolled WS protocol, middleware wiring, process lifecycle). Individually most blocks are well-commented and correct; structurally it's five files wearing a trenchcoat.

### Findings

- **[SIZE | 1–1750 | whole file | Split "entry" from "content"]**
  server.ts mixes (a) route/middleware wiring — the actual "entry" concern — with (b) large, self-contained feature payloads that don't need to live here: the host-installer bundle generator (149–651), the Bun.serve edge-routing fetch handler (1358–1489), and the vsock-PTY WebSocket bridge (1490–1651). Those three blocks alone are ~950 of the 1750 lines. Remedy: extract to `src/routes/installBundle.ts` (the `/install/source.tar.gz` + `/install.sh` handlers + `cpPublicIp()` + `SOURCE_VERSION`/`VERSION_FILE_PATH`), `src/edgeRouter.ts` (the e2b-host / sandbox-preview-host / terminal-WS dispatch currently inlined in `Bun.serve({fetch})`), and `src/ptyBridge.ts` (the WS `open/message/close` handlers). server.ts would then shrink to route registration + boot sequence + graceful shutdown — legible in one screen-scroll pass.

- **[SIZE | 327–643 | `/install.sh` handler is a ~315-line function that is 90% a bash heredoc] Move the script to a template]**
  The handler builds a full bash installer as JS template-literal string concatenation (with nested `${...}` bash-escaping already error-prone: `\$`, `\\`). This is not "server logic," it's a shell script vendored as a JS string. Remedy: move the script body to a real file (`infra/install.sh.tmpl`) with `{{PLACEHOLDER}}` tokens, read+substitute at request time (`Bun.file(...).text()` + `.replace()`). Editors get bash syntax highlighting/linting on it, and the diff noise of `\\\$` escaping disappears from server.ts entirely.

- **[SPAGHETTI | 1358–1489 | `Bun.serve({ fetch })` is a 130-line nested-if dispatcher for e2b-host / sandbox-preview-host / terminal-WS / fallthrough-to-Hono] Convert to an ordered list of route matchers]**
  Four unrelated concerns are threaded through one function via early-returns and re-nested `if` blocks (e2b envd / e2b api / e2b service-port rewrite / native sandbox preview / terminal WS / Hono fallthrough), each with its own WS-upgrade branch duplicating the same `srv.upgrade(req, {data: r.data as any})` pattern twice (1420–1425 and 1450–1455 are near-identical). Remedy: a small `const edgeMatchers: EdgeMatcher[] = [envdMatcher, e2bApiMatcher, e2bServiceMatcher, sandboxPreviewMatcher, terminalMatcher]` array, each returning `null | Response | {upgrade:...}`, iterated once; extract the duplicated upgrade-response handling into one `resolveUpgrade(req, srv, resolver)` helper used by both the e2b-service and native-preview branches.

- **[SPAGHETTI | 1533–1598 | Hand-rolled HTTP/1.1 upgrade-response parser + length-prefixed frame stripper implemented inline inside the WS `open` socket-data callback, mutating an untyped `ws.data as any` bag as a state machine] Extract to a typed class]**
  This is a real protocol implementation — strip HTTP headers up to `\r\n\r\n`, validate `101`, then peel one `[u32 BE len][json]` ack frame before going full passthrough — built as sequential mutations of `st.headerBuf` / `st.upgradedSeen` / `st.ackBuf` / `st.ackStripped` on an `any`-typed object, un-unit-testable in place. Remedy: a `class VsockPtyFrameParser { feed(data: Uint8Array): Uint8Array[] }` (or a tiny explicit state enum: `AWAITING_UPGRADE → STRIPPING_ACK → PASSTHROUGH`) that owns its own typed fields and is unit-testable without a live socket; `open()` just does `parser.feed(data).forEach(chunk => wsRef.send(chunk))`.

- **[BOUNDARY | throughout | `Variables = { auth: AuthCtx }` declared on `Hono<{Variables}>` (line 54) but nearly every handler signature casts `(c: any, next: any)` anyway] Use the typed context Hono already gives you]**
  The typed generic is set up once and then defeated at every call site — `app.use('*', async (c: any, next: any) => …)` appears 10+ times, and `c.get('auth') as AuthCtx | undefined` re-asserts a type the generic already provides. Same pattern on `ws.data as any` (a dozen occurrences in the WS block). Remedy: type middleware as `(c: Context<{Variables}>, next: Next) => …` (Hono exports both) so `c.get('auth')` is inferred without a cast, and give the WS `data` bag a real discriminated-union type (`{kind:'sandbox-proxy', ...} | {kind:'terminal', sandboxId, ...}`) instead of `any` — the two shapes are already distinguished by `.kind`/presence checks at runtime, so the type just needs to be written down.

- **[MODULARITY | 889–933 | The `cfgBool(K.X_ENABLED) ? next() : 404` feature-flag gate is copy-pasted 10 times (volumes ×2, apps ×2, e2b ×2, daytona ×3, sandbox/toolbox aliases ×3)] Extract a `featureGate(key)` middleware factory]**
  Every gated namespace repeats the identical 1-line ternary middleware. Remedy: `const featureGate = (key: FlagKey) => (c: Context, next: Next) => cfgBool(key) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404);` then each call site becomes `app.use('/v1/volumes/*', featureGate(K.VOLUMES_ENABLED));` — deletes ~9 duplicated ternaries and gives one place to change the 404 shape.

- **[LEGIBILITY | 1063–1158 | `/metrics` handler builds 5 separate label-array accumulators (`hostLines`, `allocLines`, `loadLines`, `hbLines`) by hand, then a big `lines` array assembled by manual splice/concat] Small win, not urgent]**
  A tiny `metric(name, help, type, rows: {labels, value}[])` formatter would collapse the ~50 lines of repeated `# HELP` / `# TYPE` / templated-line pushes into 4 declarative calls. Low severity — this endpoint is small and self-contained, just noisier than it needs to be.

### Not flagged (clean)
- Global error/notFound/onError handling (85–147), the auth/spend/scope middleware chain (726–872), and the graceful-shutdown sequence (1685–1731) are each tight, well-reasoned, and appropriately commented with the *why* (esp. the drain-order comments) — good code, just mis-filed in an oversized host file.

### Dead code / unused exports
- Nothing in this file itself looks unreferenced — it's the composition root, so everything is reachable by construction. No TODO/FIXME/HACK markers found (`grep` came back empty).
- Worth a follow-up check (out of scope for this file): `/aec-cover.png` (1256) is called out in-comment as a "legacy alias… kept while any external link/cached OG card still references the old name" — candidate for deletion once confirmed no external references remain.
