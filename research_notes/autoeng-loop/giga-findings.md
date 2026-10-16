# giga eval findings

Real platform bugs found by the giga eval: check id, repro, evidence, and suspected cause.

## network: dev's global pt-base boots every microVM with eth0 DOWN (2026-10-16, dev)

- **Checks:** every network check on `--target dev`: `network.egress_https_and_dns`, `network.expose_public_reachable_and_unexpose`, and all `checks_deep_network.py` checks that touch the edge or egress.
- **Repro:** create from `pt-base` on dev, then exec `cat /sys/class/net/eth0/operstate; ip addr show eth0`. The answer is `down` with no address and 0 packets, on both dev hosts. A preview URL gets `502 upstream unreachable: Failed to connect`, and the guest cannot resolve example.com.
- **Evidence:**
  - Template `tpl_01KTRDPDN5ZDHTP81D2M2WQTPZ` (global `pt-base`) was created 2026-06-10. The guest's `/sbin/pt-init` is dated Jun 10 and parses only `dnah_ip=`, at lines 75-95.
  - The host writes `pt_ip= pt_gw= pt_mask=` (`hosts/host-agent/cmd/host-agent/main.go:5568`). The guest cmdline does carry `pt_ip=10.42.x.x`.
  - The baked invm-agent logged no `boot netconf applied`, so it predates `bootNetconf` (`hosts/invm-agent/cmd/invm-agent/netconf.go:480`).
- **Suspected cause:** this is the 2026-09-05 incident again, as described in `infra/test/guest-netconf-cmdline-names.test.sh`. The repo test checks the scripts, but nothing checks the template rootfs that dev actually serves.
- **Fix:** rebuild dev's global `pt-base` from the current `build-guest-rootfs.sh`.
- **Guard:** a startup check that a fresh pt-base guest has eth0 UP.

## network: DELETE /v1/sandboxes/:id/expose/:port never validates :port (2026-10-16, dev)

- **Check:** `network.port_param_validation`.
- **Repro and evidence:**
  - `DELETE /v1/sandboxes/$ID/expose/abc` returns `500 {"error":"invalid input syntax for type integer: \"NaN\"","code":"internal"}`.
  - `DELETE /v1/sandboxes/$ID/expose/99999` and `DELETE /v1/sandboxes/$ID/expose/-1` both return `200 {"ok":true,"port":99999|-1,...}`. Each also writes a `revoked_generations` key for that port into the sandbox's metadata.
- **Suspected cause:** `apps/api/src/api/sandboxes.ts:8227` is `parseInt(c.req.param('port'))` with no check. NaN reaches the `${port}::int` cast in the UPDATE.
- **Fix:** the same 1..65535 integer check that POST /expose (`exposeReqSchema`) and toolbox `/port/:port/in-use` use. Answer 400 `bad_request` before the UPDATE.

## volume: an oversize single write answers 502, not 413, to a client that sends its whole body (2026-10-16, dev)

- **Check:** `volume.deep.single_write_cap_413` (`verify/giga/checks_deep_volumes.py`).
- **Repro:** Python `urllib` `PUT /v1/volumes/$V/files/content?path=/x` with a 64 MiB + 1 byte body answers `502` (Cloudflare's page, no JSON), 2 runs of 2. The same request from curl answers `413 {"code":"payload_too_large","max_bytes":67108864}` in 0.18 s, with and without `Expect: 100-continue`. Exactly 64 MiB answers 201.
- **Suspected cause:** `apps/api/src/api/volumes.ts:548-550` answers 413 from the declared Content-Length without reading the body. The origin then closes the connection while the edge is still forwarding the body, and Cloudflare turns that into a 502. curl stops sending when it sees the early answer; urllib (and most SDK HTTP stacks) keep sending.
- **Effect:** the documented `payload_too_large` code (docs/volumes.md "Error codes") never reaches such clients, so they cannot learn to switch to the upload protocol.
- **Fix:** drain or discard the body up to a bound before answering. Or reject at the edge with a JSON 413.

## network: Daytona `GET /:id/ports/:port/preview-url` returns 500 for a non-numeric port (2026-10-16, dev)

- **Check:** `network.port_param_validation`.
- **Repro:** `GET /api/daytona/sandbox/$ID/ports/abc/preview-url` returns `500 {"statusCode":500,"message":"request failed (500)","code":"error"}`. `/sandbox/$ID/ports/abc/preview-url` gives the same answer.
- **Suspected cause:** `apps/api/src/compat/daytona/router.ts:346` does `parseInt(c.req.param('port'))` and passes NaN into `svc.exposePort`. Compare the toolbox `/port/:port/in-use` route, which refuses with `400 invalid_request` (`toolbox.ts:532`).
- **Fix:** validate 1..65535 the same way.

## network (minor, no check fails): a private port's WebSocket gets 101 before the token is checked (2026-10-16, dev)

- **Check:** `network.edge_websocket` (note: `ws_private_no_token_status=101`).
- **Repro:** open a WebSocket to a private preview URL with no `?t=`. The answer is `101 Switching Protocols`, then an immediate close frame `1011 "upstream error"`. No frame reaches the guest, so this is not a hole.
- **Why it matters:** a browser fires `onopen` and then `onclose(1011)`, which looks like a server crash, not "unauthorized". Plain HTTP on the same URL is a clean `404 token-required`.
- **Suspected cause:** `apps/api/src/sandboxProxy.ts:497-583` (`resolveSandboxWebSocketUpgrade`) upgrades the client before the host edge's `gatePreviewRequest` runs (`apps/edge/src/previewGate.ts`).
- **Fix:** have the CP verify a private port's token (or dial the edge) before `srv.upgrade`, and answer 404 when it fails.
