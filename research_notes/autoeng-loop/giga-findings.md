# giga eval: real platform bugs found by checks

One entry per bug: the check that fails because of it, a repro, the evidence, and the suspected cause.
A failing check stays in the catalog until the bug is fixed.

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
