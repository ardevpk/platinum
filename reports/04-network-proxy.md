# Report 04 — Network & Proxy Layer

Scope: `sandboxProxy.ts` (exposed-port + WS forwarding), `invmAgent.ts` (vsock RPC), host-side `network.go`/`egress.go`.

---

## TL;DR — top 5 surgical fixes

| # | Change | File:line | Effort |
|---|---|---|---|
| 1 | Atomic nftables ruleset swap on egress update | `egress.go:34-90` | one `nft -f -` script |
| 2 | Per-sandbox concurrent-stream cap | `sandboxProxy.ts:341` | Map counter |
| 3 | WS backpressure → close client on `send()===false` | `sandboxProxy.ts:310-331` | check return |
| 4 | Chunk-parsing deadline (10 s) on upstream chunked HTTP | `sandboxProxy.ts:399-522` | per-frame timer |
| 5 | Route-cache invalidation on host move | `sandboxProxy.ts:73` + `invmAgent.ts:56` | export hook |

---

## Failure-mode inventory (17)

1. **WS pre-open buffer cap** — `SANDBOX_PROXY_PENDING_BUFFER_BYTES=4 MB` fills in <100 ms by a fast client → 1009 close. No per-client rate, no telemetry.
2. **Chunked HTTP head-of-line block** — manual chunk parser (`feedBody`) has no per-frame deadline; a half-sent chunk header stalls until TCP RTO (~75 s).
3. **vsock RPC timeout under host load** — `dialGuestVsock` sets 2 s on CONNECT only; subsequent framed-JSON exchange has no deadline beyond `timeoutMs` arg. Kernel buffer pressure → silent drops.
4. **Tap teardown swallows errors** — `network.go:92` ignores `ip link del` failures; orphaned tap + nftables chain left behind.
5. **No CP→edge TLS** — Caddy terminates HTTPS; CP↔host-edge is HTTP. Trust on `EDGE_HINT_SECRET` HMAC; no cert pinning.
6. **IPv6-only host registration** — `Bun.connect` from CP fails if dual-stack misconfigured; no fallback path.
7. **WS frame size unbounded** — Bun has no `maxFramePayload` exposed; a single 1 GB frame OOMs CP.
8. **No WS ping/pong** — closed-tab clients linger ~900 s (TCP_KEEPALIVE) holding upstream WS.
9. **1000+ exposed-port streams from one sandbox** — every request opens a new `Bun.connect`; at ~800 sockets the host fd limit bites.
10. **vsock CID collision on CH crash** — pool in host-agent memory; mid-cleanup death = stale CID; collision risk if pool ever extends per-host.
11. **Egress policy update non-atomic** — `nft flush` then loop `nft add rule`; tiny window of default-accept.
12. **Per-org proxy bandwidth uncapped** — exposed-port reflector DDoS path.
13. **Sandbox bind to privileged port** — silently fails; no port-conflict surface to user.
14. **WS backpressure not propagated** — `upstream.send()` return value ignored; outbound queue grows in CP memory.
15. **Kernel `tcp_rmem`/`tcp_wmem` default** — `infra/03-network.sh` doesn't tune; 10k flows exhaust silently.
16. **vsock RPC concurrent-read race** — guarded by intentional `concurrent read` reject; fragile if refactored.
17. **Route-cache staleness during host move** — `routeCache` 1 s TTL; move within TTL → 502s; `invalidateVsockProxyURL` not wired here.

---

## Top 8 admin-UI gaps

1. **Active proxy connections per sandbox/org** — flag sandboxes >threshold concurrent streams.
2. **vsock RPC latency + error rate** — p50/p99 per op (exec/ping/stat); timeout rate.
3. **WS upgrade failure rate** — count per minute; correlate to host load.
4. **Exposed-port traffic leaderboard** — bytes/s out per sandbox; abuse detector.
5. **Tap / chain orphan check** — host-side audit: nftables chains without matching VM.
6. **Egress policy change audit** — old → new policy, latency to apply, failed rule.
7. **Host-edge proxy error codes** — 502/504/507 counts per host.
8. **Bun runtime memory** — pending-buffer watermark per WS tunnel; gigantic-frame counter.

---

## Top 5 surgical fixes — details

### Fix 1 — Atomic egress ruleset
**File:** `hosts/host-agent/cmd/host-agent/egress.go:34-90`
Build the entire ruleset as a single `nft -f -` script and pipe it in. Replaces flush+loop. nftables applies the script atomically; no default-accept window.

### Fix 2 — Per-sandbox concurrent-stream cap
**File:** `apps/api/src/sandboxProxy.ts:341`
```ts
const MAX = parseInt(process.env.PT_MAX_STREAMS_PER_SANDBOX ?? '100');
const inflight = new Map<string, number>();
const n = (inflight.get(sbxId) ?? 0) + 1;
if (n > MAX) return notFound('sandbox-stream-limit', 429);
inflight.set(sbxId, n);
try { /* existing logic */ } finally { /* dec or delete */ }
```
Bounds blast radius from one noisy sandbox.

### Fix 3 — Backpressure → close
**File:** `apps/api/src/sandboxProxy.ts:310-331`
Bun's `WebSocket.send()` returns `false` under backpressure. Check it; on `false`, `ws.close(1011, 'upstream-backpressure')`. Tells the client to slow down instead of OOM'ing CP.

### Fix 4 — Chunk-parse deadline
**File:** `apps/api/src/sandboxProxy.ts:399-522`
Track `chunkParseDeadline` per request; reset on payload progress; trip-close + 504 if no progress for 10 s. Catches stuck upstream framing without waiting for TCP RTO.

### Fix 5 — Route-cache invalidation
**File:** `apps/api/src/invmAgent.ts:56` + `sandboxProxy.ts:73`
Export `invalidateRouteCacheForSandbox(sandboxId)`; call from the migration finalize path and the host-loss failover path. Zero stale-route 502s on move.

---

## E2E verification plan

1. Edit egress policy on a running sandbox while sending traffic — confirm zero packets leak through during update (fix 1).
2. From one sandbox, open 200 concurrent streams to the same exposed port — confirm 429 at 101 (fix 2).
3. Force WS backpressure (slow consumer) — confirm CP closes the client instead of growing memory (fix 3).
4. Send malformed chunk header to upstream — confirm 504 in 10 s instead of 75 s (fix 4).
5. Migrate a sandbox; immediately make a request — confirm route lands on new host with zero 502 (fix 5).
