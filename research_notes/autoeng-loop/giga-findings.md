# giga eval: real platform bugs found by checks

One entry per bug: the check that fails because of it, a repro, the evidence, and the suspected cause.
A failing check stays in the catalog until the bug is fixed.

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
## SEVERITY-1 (isolation)

None found so far. Cross-org coverage on Dev, with org B `org_01M52EZV1P7EFJAG572JERRBPQ`
("giga-iso-b") against org A:
- every per-sandbox route (`isolation.sandbox_routes_cross_org`): 55 requests, 0 allowed,
  plus a real terminal WebSocket, closed 1008 with no output;
- secrets, webhooks, API keys, workers, templates, volumes, audit, and billing `?org_id=`
  (`isolation.account_resources_cross_org`): 38 requests, 0 allowed.
  - For volumes, org B was given `volV1` in Dev's `limits.org_overrides` (2026-10-16), so
    the org check refuses B's 7 volume calls, not the feature gate.
  - Audit rows are attributed by actor. B's own refused attempts on A's ids land in B's
    log, which is correct; A's actions never do.
- the reverse direction (`isolation.org_b_resources_invisible_to_a`).

Caveat: on Dev both orgs belong to the same user. A route that wrongly authorizes by
user instead of org would not show up here. Closing that gap needs a second user.

## Files, processes, PTY, exec (checks_deep_files.py, checks_deep_process.py), dev 2026-10-16

### F1. SIGINT and SIGHUP are ignored in every guest process: ^C in a PTY does nothing
- **Check:** `process.deep.ctrl_c_and_sigint_interrupt`
- **Repro:** start `POST /processes {"cmd":["python3","-c","import time;time.sleep(300)"],"pty":true}`, then send stdin `"\u0003"`. The process keeps running and raises no KeyboardInterrupt. `POST /processes/{h}/signal {"signal":"INT"}` is ignored too.
- **Evidence:**
  - `grep SigIgn /proc/self/status` shows `0000000000000003` in exec, in managed processes, in PTYs, and in invm-agent itself. PID 1 shows `0`.
  - `stty -a` shows `intr = ^C` and the process holds the controlling tty (TPGID = its PGID), so the line discipline is fine; the signal is ignored.
- **Suspected cause:**
  - `infra/scripts/template-from-docker.sh:891` and `:964` start the agent with `nohup /usr/local/bin/invm-agent … &` from pt-init (`/bin/sh`). nohup ignores HUP, and an async list ignores INT.
  - Ignored dispositions survive `exec`, so the agent hands them to every child.
- **Fix:** have the agent reset SIGINT and SIGHUP before it starts children. For example, call `signal.Notify` for both at start, because caught signals reset to the default on exec.

### F2. Wrong-type paths and `DELETE /` answer 500 "internal"
- **Check:** `files.deep.misuse_is_4xx_not_500`
- **Repro and evidence:**
  - `POST /files/mkdir?path=<file>/sub` returns `500 {"error":"mkdir …: not a directory","code":"internal"}`.
  - `PUT /files?path=<dir>` returns `500 "open …: is a directory"`.
  - `PUT /files?path=<file>/child` returns 500.
  - `DELETE /files?path=/&recurse=true` returns `500 {"error":"refusing","code":"internal"}`. The refusal itself is correct; only the status is wrong.
- **Suspected cause:**
  - `apps/api/src/api/sandboxes.ts:5636`: mkdir maps every guest error to 500.
  - The `putSandboxFile` catch at `sandboxes.ts:2554` does not map ENOTDIR or EISDIR.
  - `apps/api/src/api/guestFileErrors.ts:18` falls through to 500 for the root refusal.

### F3. `files/replace` reports ok:true when sed failed and nothing changed
- **Check:** `files.deep.replace_never_silently_noops`
- **Repro:** `POST /files/replace {"path":"/root/rp","find":"old","replace":"u/r#l|x!y@z%"}` returns `200 {"ok":true,"stdout":"sed: -e expression #1, char 13: unknown option to `s'"}`. The file is unchanged.
- **Suspected cause:**
  - `sandboxes.ts:5478`: when the text contains all six delimiters, the delimiter falls back to `|`, which is in the text.
  - `ok` is the transport's ok, not sed's exit status (xargs exits 123).

### F4. `GET /files/stat` of an empty file has no `size`
- **Check:** `files.deep.stat_empty_file_has_size`
- **Repro:** PUT a 0-byte file, then `GET /files/stat` returns `{"ok":true,"exit_code":0,"mode":420,"mtime":…}`. There is no `size`, so SDKs read `undefined`/`None`. `list` does report `size: 0`.
- **Suspected cause:** `hosts/invm-agent/cmd/invm-agent/main.go:131` declares `Size int64 json:"size,omitempty"`, and `sandboxes.ts:5402` passes it through unchanged.

### F5. exec and processes run with HOME=/ while root's home is /root
- **Check:** `exec.deep.home_is_users_home`
- **Repro:** `POST /exec {"cmd":"echo $HOME"}` prints `/`. Root's home is `/root` in both `getent passwd root` and toolbox `user-home-dir`.
- **Impact:** `~`, `git config --global`, `pip --user` and npm's cache land in `/`.
- **Suspected cause:**
  - pt-init (`infra/scripts/template-from-docker.sh`, env section before `:891`) never exports HOME.
  - So everything inherits the kernel's `HOME=/` for init.

### F6. `/terminal` upgrades before it validates: a plain GET is a 500, an unknown sandbox gets a 101
- **Check:** `pty.terminal_refusals_are_http`
- **Repro:**
  - `GET /v1/sandboxes/{id}/terminal` without `Upgrade: websocket` returns `500 text/plain "upgrade failed"`. The route promises 426.
  - A WebSocket upgrade on `sbx_000…` returns `101`, then the server closes with `(1011, 'no sandbox')`. It should be a 404.
- **Suspected cause:**
  - `apps/api/src/server.ts:3446` intercepts `/terminal` before `app.fetch()` and upgrades first.
  - The Hono route's 404/409/426 checks (`sandboxes.ts:4588-4601`) are never reached.
  - From the code, not verified: `open()` closes `1008 'forbidden'` for another org's id and `1011 'no sandbox'` for a missing one, so a caller can tell the two apart.

### F7. Toolbox `process/execute` without a command runs an empty shell (200) instead of 400
- **Check:** `toolbox.process.execute_requires_command`
- **Repro:**
  - `POST /toolbox/{id}/process/execute {"cwd":"/tmp"}` returns `200 {"exitCode":2,"result":"sh: 1: Syntax error: end of file unexpected"}`.
  - The same call with `{"command":""}` returns `200 exitCode 0`.
  - Both surfaces behave the same.
- **Suspected cause:** `apps/api/src/compat/daytona/toolbox.ts:121`: `b.command ?? ''` is never validated.

## Account surface

### A1. Mutations on an unknown or foreign id answer 200 `{ok:true}` and write audit rows

- **Check:** `errors.account_routes_machine_codes`.
- **Repro:** with any owner key, send each of:
  - `DELETE /v1/auth/api-keys/key_01GIGA…`
  - `PATCH /v1/auth/orgs/members/user_01GIGA…` with `{"role":"member"}`
  - `DELETE /v1/auth/orgs/invites/inv_01GIGA…`
- **Evidence:** all three return 200, where 404 is expected. Org B's `DELETE` of org A's
  key id also answers 200; the key keeps working, so isolation holds, but the response lies.
- **Suspected cause:** the handlers never check the affected row count, and they write the
  audit row unconditionally:
  - `apps/api/src/api/auth.ts:1161-1174` (api-keys delete: `apikey.revoked`)
  - `auth.ts:635-678` (member PATCH: `org.member_role_updated`)
  - `auth.ts:850-866` (invite delete: `org.invite_revoked`)
- **Impact:**
  - A client cannot tell a typo'd id from success.
  - An org's audit log can claim it revoked another org's key id, or re-roled a user who
    is not a member.

### A2. `/v1/capacity` says a host fits a shape that the scheduler refuses

- **Check:** `account.capacity_predicts_placement`.
- **Repro (Dev, 2026-10-16 13:58Z):**
  - `GET /v1/capacity` returns `ramMb.maxOneHost` 6967 (and 5943 earlier).
  - At the same moment, `POST /v1/sandboxes` for 1c/1024MB returns 503 `unavailable`,
    with both hosts excluded for `ram_allocation_limit` (`ram_allocated_mb` 26112 >
    `ram_limit_mb` 25644 / 25542).
- **Suspected cause:**
  - `apps/api/src/server.ts:2213-2244` computes `free`/`maxOneHost` from `ram_total_mb`.
  - The scheduler admits against `ram_total_mb * ramAllocRatio()` (`scheduler.ts:251`).
  - `free` also sums every host, not only `state='ready'` ones.
- **Impact:** agents and the dashboard that size work from `/v1/capacity` are told it fits,
  then get 503s.

### A3. The terminal WebSocket: see F6, with its cross-org case verified live

- **Seen in:** `isolation.sandbox_routes_cross_org`, as a note.
- **What was measured on Dev:** org B's real WebSocket to org A's sandbox gets 101, then
  close 1008, with no data frames.
- **Positive control:** A's own socket sees the echoed command.
- **Conclusion:** no cross-org crossing. A plain GET is still F6's 500.

### A4. Dev guests have no DNS, and the edge cannot reach exposed ports

- **Seen in:** `secrets.binding_injects_on_egress` skips; the network area owns the failing checks.
- **Repro (2026-10-16 14:05Z):** in a fresh pt-base sandbox on Dev:
  - `urllib.urlopen('https://httpbin.org/headers')` fails with `Temporary failure in name resolution`;
  - `hostname -I` is empty;
  - every exposed port answers 502 `upstream unreachable: Failed to connect` through the
    edge, even with `python3 -m http.server`.
- **Impact:** secret injection on egress cannot be exercised on Dev until guest networking
  works. The check skips with its reason instead of blaming secrets.

### A5. Observations (not failing checks)

- **Avatars are readable across orgs.** `GET /v1/auth/users/{userId}/avatar` serves any
  user's avatar to any authenticated key (`auth.ts:322-345`, no org check). Low risk,
  because user ids are ULIDs.
- **Dev has 15 failed `app-*` templates with `org_id NULL`, visible to every org.**
  - They come from admin-token app e2e runs on 2026-07-10.
  - One exposes a private repo URL: `git:https://github.com/kortix-ai/platinum-apps-e2e-private`.
  - Org-null templates are global by design (`templates.ts:215`). An admin-token app
    deploy should not mint them.

## Compatibility APIs and real clients (checks_deep_compat.py), dev 2026-10-16

SDKs under test (pinned, installed in `/opt/giga-sdk` on the bench CP): `@daytona/sdk@0.199.0` and
`e2b@2.35.0` (TS, the verify/compat/run.sh pins); `daytona==0.224.1` and `e2b==2.56.0` (pip, latest);
our `platinum-sdk==0.5.0`, `@platinum-dev/sdk@0.9.0`, `@platinum-dev/cli@0.6.0`.
Setup on 2026-10-16: `flags.compat_daytona_enabled` and `flags.compat_e2b_enabled` were **false** on Dev
and on the bench (every compat route 404); both were set true through the admin config API. Prod has
both on.

### C1. E2B create is a 500 on every lane, and the sandbox it made keeps running
- **Checks:** `compat.e2b_rest`, `compat.e2b_py_sdk`, `compat.e2b_envd_domain`.
- **Repro:** `POST /api/e2b/sandboxes {"templateID":"pt-base"}` answers
  `500 {"code":500,"message":"refusing to mint an envd access token with the default compat secret; set PT_COMPAT_TOKEN_SECRET"}`.
  The sandbox exists, though: `GET /api/e2b/sandboxes?metadata=giga_run%3D<run>` lists it `running`.
  One Dev run left 10 such sandboxes; `compat.e2b_rest` now finds and names them (and the runner deletes them).
- **Evidence:** `PT_COMPAT_TOKEN_SECRET` is in none of `apps/api/.env.{dev,staging,prod}` and not in the
  bench's `/etc/platinum/control-plane.env`. Prod has the E2B flag on. Every prod E2B create should
  fail the same way, but no check ran there to prove it.
- **Suspected cause:** `compat/e2b/controlPlane.ts:65-70` creates the sandbox, *then* builds the
  response. `toE2bCreateResponse` calls `mintEnvdAccessToken` (`compat/e2b/accessToken.ts:41-44`),
  which throws under the default secret. `connect` (`controlPlane.ts:108-111`) mints too.
- **Fix:**
  - Set `PT_COMPAT_TOKEN_SECRET` per lane.
  - Mint, or check that minting is possible, before the create, and answer a typed 503 when it is not.

### C2. The current Python Daytona SDK cannot create or get a sandbox: `kvm` is missing
- **Check:** `compat.daytona_py_sdk`.
- **Repro:**
  1. `pip install daytona` (0.224.1).
  2. Run `Daytona().create(CreateSandboxFromSnapshotParams(snapshot="pt-base"))` against `<api>/api/daytona`.
  3. It raises `DaytonaError: 1 validation error for Sandbox kvm Input should be a valid boolean [input_value=None]`.
- **Evidence:** `daytona_api_client.models.sandbox.Sandbox.from_dict(GET /api/daytona/sandbox/{id})` fails on `kvm` alone.
  With a shim that defaults `kvm=False`, the rest of the Python flow passes 27/29 rows. The two
  failures are sessions (C6) and a list call in the test itself, since fixed.
  The TS SDK 0.199 does not require the field.
- **Suspected cause:** the Daytona sandbox mapper in `compat/daytona/adapters.ts:~204-224` has no `kvm`.
- **Fix:** emit `kvm: false`. Pin the Python SDK in CI next to the TS pin.

### C3. A compat input that fails native validation is a 500, not a 400
- **Check:** `compat.daytona_rest_sandbox`.
- **Repro:** `GET /api/daytona/sandbox/{id}/ports/0/preview-url` (or port 70000) answers
  `500 {"statusCode":500,"message":"request failed (500)","code":"error"}`.
  Native `POST /v1/sandboxes/{id}/expose {"port":0}` answers a 400 `bad_request`.
- **Suspected cause:** `compat/core/dispatch.ts:29`. The internal `dispatcher` Hono app has no
  `onError`, so a validator throw becomes Hono's default 500 text. The top level gets its 400s from
  `server.ts:360 app.onError`. `unwrap()` (`sandboxService.ts:68-72`) then reports `request failed (500)`.
  This hits every compat call that relays to a native route that validates by throwing.
- **Fix:** give `dispatcher` the same `onError` mapping as `app`.

### C4. Daytona's documented preview header `x-daytona-preview-token` is refused
- **Check:** `compat.daytona_preview_token`.
- **Repro:** take `url` and `token` from `GET /api/daytona/sandbox/{id}/ports/3000/preview-url`, then request the bare url:
  - with no header: 404;
  - with `x-daytona-preview-token: <token>`: 404, the same as no token;
  - with `x-pt-preview-token: <token>`: passes the gate (502 on Dev, because of A4).
- **Impact:** a migrated client that sends Daytona's documented header never gets past the gate.
  The url works only because it embeds `?t=`.
- **Suspected cause:** `apps/edge/src/previewToken.ts` `extractPreviewToken` dropped the header on
  purpose. `previewToken.test.ts:3-6` says "nothing sends it to platinum", which is false for Daytona SDK users.
- **Fix:** accept `x-daytona-preview-token` as an alias of `x-pt-preview-token`.

### C5. Platform bookkeeping leaks into Daytona `labels` and E2B `metadata`
- **Check:** `compat.metadata_roundtrip`.
- **Repro:** create with `labels={"giga_run":…,"team":"giga"}`. Both of these come back with extra keys:
  - `GET /api/daytona/sandbox/{id}` `labels`;
  - `GET /api/e2b/sandboxes/{id}` `metadata`.
- **Evidence:**
  - The extra keys are `agent`, `res`, `network`, `exposures` and `code-toolbox-language`, depending on the sandbox's history.
  - E2B `metadata` values are objects (for example `res: {cpuPct,…}`). Both SDKs type `metadata` as `Dict[str, str]`.
- **Suspected cause:** the label mapper takes all of `sandboxes.metadata` (`compat/daytona/adapters.ts:194-201`). E2B's `toE2bSandbox` (`compat/e2b/map.ts:45+`) passes it through as is.
- **Fix:** strip platform-reserved keys in both mappers.

### C6. Dev's template cannot run what the Daytona SDK does next (environment, not code)
- **Checks:** `compat.daytona_ts_sdk`, `compat.daytona_rest_sessions`.
- **Evidence:**
  - Every `/process/session*` call answers a typed 501: "this sandbox's in-VM agent predates managed processes … rebuild the template". Dev's pt-base has a stale invm-agent.
  - `codeRun` javascript fails with "node is not installed in this sandbox's template".
- **Fix:** rebuild Dev's pt-base. The checks stay red until then.

### C9. The current Python E2B SDK creates through `POST /api/e2b/v2/sandboxes`, which is a 501
- **Check:** `compat.e2b_py_sdk`.
- **Repro:** `pip install e2b` (2.56.0), then `Sandbox.create(template="pt-base")` with `E2B_API_URL=<api>/api/e2b`.
  It raises `SandboxException: 501: e2b-compat: POST /api/e2b/v2/sandboxes not implemented yet`.
- **Comparison:** `e2b@2.35.0` (TS, the run.sh pin) posts to `/sandboxes` and gets C1's 500 instead.
- **Suspected cause:** `compat/e2b/controlPlane.ts:96-97` routes only `GET /v2/sandboxes`. The v2 create falls through to the catch-all 501.
- **Fix:** route `POST /v2/sandboxes` to the create handler (after C1), and pin the Python SDK in CI.

### C7. The E2B envd half has no domain anywhere
- **Check:** `compat.e2b_envd_domain`.
- **Evidence:** `PT_E2B_DOMAIN` is unset on the Dev and prod CPs. The create response's `domain` is
  empty, and `api.e2b.platinum.dev` does not resolve.
- **Impact:** even after C1, the real SDK can only create, list, pause and kill. Every
  `sandbox.commands` and `sandbox.files` call needs `49983-<id>.<domain>`.

### C8. Smaller contract gaps (failing rows or notes)
- **Daytona `getMetrics()` throws in `@daytona/sdk` 0.199.** It first calls `GET <base>/config` to
  find `analyticsApiUrl`. Platinum 404s `/api/daytona/config`, so the SDK never reaches its fallback
  `/sandbox/{id}/telemetry/metrics`, which Platinum does serve.
  Fix: serve `GET /api/daytona/config` without `analyticsApiUrl`.
- **Native and compat ids are one-way.** Compat ids are the lowercase ULID. Compat resolves both
  forms. Native `/v1/sandboxes/<compat id>` answers 404, so an id copied from a Daytona or E2B
  response does not work with `pt` or the SDKs.
- **Start from archived was a 404 once.** It returned `404 sandbox_not_found` (the native code) for
  a sandbox that read `archived`, in 1 of 4 runs (dev run `20261016T140135-5266ee`,
  `compat.daytona_rest_fork_archive`). It did not reproduce in 3 direct tries. Cause unknown.
- **The upload cap is not documented on the compat surface.** One upload is capped at 16,773,120
  bytes by the host proxy. Over the cap is a typed 413 and the file is untouched (checked). The
  Daytona SDK does not split, so a larger `uploadFile` fails.
- **Archiving an `archiving` sandbox** answers 409 with `code: "error"`, not a specific code.
