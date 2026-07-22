# Code Quality Review — batch-12

Reviewed:
- hosts/host-agent/cmd/host-agent/pause.go (727 lines)
- apps/api/src/sandboxProxy.ts (720 lines)
- apps/api/src/invmAgent.ts (713 lines)
- apps/api/src/compat/e2b/filesystem_pb.ts (704 lines)

---

## hosts/host-agent/cmd/host-agent/pause.go

health: **ok** — dense but the comments are load-bearing (this is genuinely gnarly VM-lifecycle logic with real production incidents behind every gate); the actual structural sin is one real duplication and one oversized dispatcher function.

- **[MISSED-SIMPLIFICATION | pause.go:345-354]** `pauseAndSave` defines a local closure `chRemote` that is a byte-for-byte reimplementation of the already-exported `chRemoteCtx` (lines 126-135) — same signature shape (timeout, args...), same context-with-timeout + CombinedOutput + DeadlineExceeded-to-"(VMM wedged)" logic, just closing over `v.apiSock` instead of taking it as a parameter.
  Remedy: delete the local closure; call `chRemoteCtx(v.apiSock, timeout, args...)` at each of its 3 call sites (356, 367, 371). Deletes ~10 lines and removes a "two implementations of the same thing" trap for the next person who fixes a bug in one and not the other.

- **[MODULARITY | pause.go:438-688]** `loadAndResume` is a 250-line function doing two structurally unrelated things gated by one `if meta.DiskOnly` branch at the top (464-499): a ~35-line cold-boot-the-kept-rootfs path, and a ~150-line UFFD-ondemand-restore path (TAP recreate → socket cleanup → config rewrite → CH spawn → api.sock poll → ch-remote resume → guest-ready wait → keepalive/hotplug). These share almost nothing (not even the `step()` breadcrumb helper, which the disk-only branch never calls).
  Remedy: split into `resumeDiskOnly(sandboxID, jailDir, meta) (string, error)` and `resumeFromSnapshot(sandboxID, jailDir, snapDir, meta) (string, error)`, with `loadAndResume` reduced to reading stop-meta + the log rotation + a 2-way dispatch. Each half becomes independently testable/readable instead of one function whose middle 200 lines only apply to one of two mutually-exclusive modes.

- Genuinely clean: `stopDiskOnly`, `guestWedged`, `waitForUFFDPrefault`, `chRemoteCtx` are each single-purpose, well-bounded, and the extensive incident-context comments are earning their keep (this is exactly the kind of code where "why" comments prevent a repeat of a multi-week production incident).

- No dead code, no unused exports. No TODO/FIXME markers — the "PT_STOP_SNAP_S3=0 to opt out" and "GAPS.md" references are intentional operational escape hatches, not debt markers.

---

## apps/api/src/sandboxProxy.ts

health: **messy** — the routing/hint logic is clean; the raw-HTTP-over-TCP client bolted onto the bottom is where the size and duplication live.

- **[MISSED-SIMPLIFICATION | sandboxProxy.ts:443-705]** `proxySandboxRequest` is one 260-line function fusing three unrelated concerns: (a) route resolution + activity-touch + forwarded-header construction (443-493, ~50 lines), (b) a hand-rolled HTTP/1.1 response parser with a full chunked-transfer-encoding state machine (516-634, ~120 lines), and (c) `Bun.connect` socket lifecycle/error handling (636-704). (b) in particular is generic HTTP client machinery with zero sandbox-routing knowledge — it doesn't reference `route`, `Host`, or any proxy-specific concept.
  Remedy: extract (b)+(c) into a standalone helper, e.g. `rawHttpForward(hostname, port, reqBytes, reqBodyBytes): Promise<Response>` (or a small class `Http11ResponseDecoder` exposing `feed(chunk)` / `onHeaders` / `onBody` / `onDone`), living in its own module (`sandboxProxy/rawHttpClient.ts`). `proxySandboxRequest` then shrinks to ~60 lines: resolve route → build headers → call the helper. This also makes the chunked-decode state machine unit-testable in isolation, which it currently cannot be (it's closed over 10 mutable locals inside a `Promise` executor).

- **[MISSED-SIMPLIFICATION | sandboxProxy.ts:304-364 vs 443-493]** `resolveSandboxWebSocketUpgrade` and `proxySandboxRequest` duplicate the same 5-step sequence: parse app-vs-sandbox host → `notFound` on no match → look up route → `notFound` on no route/no publicIp → `touchActivity` → build forwarded headers (host/x-forwarded-*/hint) with near-identical logic (line 329-346 mirrors 465-493 almost clause-for-clause, just Headers-object vs plain-object).
  Remedy: extract `resolveRoute(hostHeader): Promise<{route: RouteRow} | {response: Response}>` (covers steps 1-4, used by both) and a `buildForwardHeaders(route, appHost, incomingHost, req, url): Record<string,string>` (covers step 6, since WS needs a plain object and HTTP needs a `Headers` — both can be built from the same record). Removes ~40 duplicated lines and means route-resolution behavior can only drift in one place instead of two.

- **[BOUNDARY | sandboxProxy.ts:382, 651]** Two `as any` casts smuggle Bun-specific options (`headers` on `WebSocket` ctor, and — separately — `sock` typed `any` at line 650 specifically because `Bun.connect`'s return shape is ambiguous sync-Socket-vs-Promise per the comment at 636-649) past the type system. The `sock: any` one is explained and deliberate (documented runtime-shape hedge); the WebSocket-headers one is an unexplained cast. Low severity, but worth a one-line comment or a proper `bun`-augmented type instead of a silent `as any` at 382.

- Genuinely clean: the routing/hint layer (`matchSandboxHost`, `matchAppHost`, `lookupRoute`, `lookupAppRoute`, `buildRouteHint`, `touchActivity`) is well-scoped, well-commented, and each function does exactly one thing.

- No dead code. No unused exports. No TODO/FIXME/HACK markers.

---

## apps/api/src/invmAgent.ts

health: **messy** — correct and carefully incident-hardened, but the local/proxy transport duality is hand-duplicated at every call site instead of being a single seam.

- **[MISSED-SIMPLIFICATION | invmAgent.ts:126-713, pervasive]** Every RPC-shaped operation (`execInvm`→`rpcJSON`, `pingInvm`→`rpcJSON`, `statFile`/`listDir`/`deletePath`/`mkdir`/`freeTempSpaceInvm`→`rpcJSON`, `readFile`, `readFileRange`, `writeFile`) is implemented twice: a "local vsock socket" body and a "via HTTPS proxy" body, selected by an `if (viaProxy(sandboxId))` branch inlined at each call site (219, 290, 373, and inside `rpcJSON` itself at 705). This is the textbook shape for a **Transport interface**: `type Transport = { rpc<T>(body, timeoutMs): Promise<T>; rpcStream(body, timeoutMs): Promise<{ack, data}> }`, with `localTransport` and `proxyTransport` implementations chosen ONCE per sandbox (`transportFor(sandboxId)`), not re-branched in every exported function.
  Remedy: introduce the `Transport` seam; `readFile`/`readFileRange`/`writeFile`/`rpcJSON` become transport-agnostic and the local-vs-proxy framing difference (unix-socket streaming session vs one-shot HTTP POST) lives in exactly two places instead of leaking into every public function's control flow.

- **[MISSED-SIMPLIFICATION | invmAgent.ts:238-275 vs 321-366]** `readFileViaProxy` and `readFileRangeViaProxy` are ~90% identical: same fetch call shape, same "raw.length < 4" / DataView length-prefix / JSON.parse ack decode (261-266 vs 341-346 are near copy-paste), same `MAX_BUFFERED_FILE_BYTES` guard, same old-agent-no-`returned`-field fallback logic duplicated a THIRD time against the non-proxy `readFileRange` (296-309).
  Remedy: extract `decodeStreamedAck<T>(raw: Uint8Array): { ack: T; bodyStart: number }` for the length-prefixed-JSON-then-bytes decode (used by both proxy variants), and give `readFile` a `{offset:0, length: Infinity}`-shaped call into the same code path `readFileRange` uses, rather than maintaining a fully separate whole-file function. Net effect: 4 functions (~230 lines) collapse to roughly 2 (~110 lines).

- **[BOUNDARY | invmAgent.ts:70, 119 area]** `shareRequest({ body?: any })` (line 70) accepts an untyped payload "passes straight to fetch (Uint8Array/ReadableStream/etc.)" — the real contract (BodyInit) is knowable and should be the declared type instead of `any`, which currently lets any accidental value through silently until it fails inside `fetch`.

- Genuinely clean: `pingInvm`'s tri-state classification (161-188), `probeHostProxy`'s same-box detection (640-702), and the vsock CONNECT-handshake session machinery (429-537) are excellent — precise, well-justified by cited incidents, and appropriately paranoid (FAA-bias comments are a good pattern, not noise).

- No dead code. No unused exports (`VSOCK_PROXY_TOKEN_EXPORT`/`VSOCK_PROXY_PORT_EXPORT` at 547-548 look redundant against the private `VSOCK_PROXY_TOKEN`/`PROXY_PORT` consts but are exported for external callers — verify at review time whether any importer actually uses them; if not, delete). No TODO/FIXME markers.

---

## apps/api/src/compat/e2b/filesystem_pb.ts

health: **clean** (generated).

This is `@generated by protoc-gen-es v2.6.2` output (header at line 1, `/* eslint-disable */`) — pure schema/type descriptors mechanically produced from `filesystem/filesystem.proto`. No hand-written logic, no branching, no duplication to judo. It is referenced by `apps/api/src/compat/e2b/envd.ts`, so it is live, not dead code.

The only actionable note: this file should never be hand-edited — any future finding here belongs in the `.proto` source + regeneration step, not a diff to this file. No TODO/FIXME markers (as expected for generated code).

---

## Summary table

| File | Health | Top severity |
|---|---|---|
| pause.go | ok | MISSED-SIMPLIFICATION (dup chRemote closure) |
| sandboxProxy.ts | messy | MISSED-SIMPLIFICATION (raw-HTTP parser embedded + route-resolution duplication) |
| invmAgent.ts | messy | MISSED-SIMPLIFICATION (local/proxy transport duality hand-duplicated everywhere) |
| filesystem_pb.ts | clean | — (generated, do not hand-edit) |
