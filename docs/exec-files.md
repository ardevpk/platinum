---
title: Exec & Files
description: Run commands, the code interpreter, and the full file API.
---

Everything that talks *to* a running sandbox goes over the in-VM `invm-agent` on `AF_VSOCK :18047`. It's not on the L2 bridge — a compromised neighbour can't reach it.

> **What's in the guest?** The default rootfs is a minimal Alpine/busybox image —
> no `python3`, `node`, or `bash`. The `sh` examples below work everywhere; the
> python/node examples need a sandbox created from a template that ships them
> (e.g. a python template — see [templates.md](templates.md)).

## Direct exec

One-shot command. Returns when the process exits or the timeout fires.

```bash
POST /v1/sandboxes/:id/exec
Content-Type: application/json

{ "cmd": ["python3", "-c", "print(2+2)"], "timeout_ms": 30000 }
```

```jsonc
{
  "result": {
    "ok":        true,
    "stdout":    "4\n",
    "stderr":    "",
    "exit_code": 0
  }
}
```

On failure the envelope carries the error twice — inside `result` and at the top
level: `{ "result": { "ok": false, "exit_code": 127, "error": "…" }, "error": "…" }`.
A timed-out command returns `result.timed_out: true` with `exit_code: -1`.

Same in the SDK:

```ts
const { stdout, exit_code } = await sbx.exec(["python3","-c","print(2+2)"]);
// shorthand for `sh -c <script>`:
const { stdout } = await sbx.sh("ls -la /tmp && date");
```

```python
r = sbx.exec(["python3","-c","print(2+2)"])
print(r.stdout, r.exit_code)
```

`cmd` is an **argv array** (no shell). Use `sh -c "…"` if you need globbing / pipes.
`timeout_ms` accepts 100–300000 (default 30000). Env vars set at sandbox create
time (`envVars`) are injected in front of your argv automatically, so they're
visible to the command without sourcing anything.

## Code interpreter

`run-code` is a one-call interpreter — pass code, get stdout/stderr back. If
`lang` is omitted it falls back to the language the sandbox was created with,
then to python. `language` is accepted as an alias for `lang`.

```bash
POST /v1/sandboxes/:id/run-code
Content-Type: application/json

{
  "code":       "import pandas as pd; print(pd.DataFrame({'a':[1,2,3]}).describe())",
  "lang":       "python",        // "python" | "bash" | "node" | "sh"
  "timeout_ms": 30000
}
```

```jsonc
{
  "stdout":      "          a\ncount  3.00\nmean   2.00\nstd    1.00\nmin    1.00\n…\n",
  "stderr":      "",
  "exit_code":   0,
  "duration_ms": 161,
  "lang":        "python"
}
```

`code` is capped at 1 MiB. Sandbox `envVars` are injected here too. Heavier deps
need a custom template — see [templates.md](templates.md).

## Persistent shell sessions

> **Status: not implemented.** `POST /v1/sandboxes/:id/sessions` and friends do
> **not** exist yet — the control plane serves no session routes today. For
> stateful workflows (sticky cwd, env, shell history), either keep state in the
> filesystem between `exec` calls, or hold a live shell over the interactive
> terminal WebSocket (below):
>
> ```ts
> // cwd/env via the filesystem — each exec is a fresh process
> await sbx.sh("cd /workspace && export FOO=bar && env > /tmp/.session-env");
> await sbx.sh("cd /workspace && . /tmp/.session-env && make build");
> ```

## Files — read / write / delete

```bash
# write — body is the file content, query-string is the path (+ optional octal mode)
PUT /v1/sandboxes/:id/files?path=/workspace/app.py&mode=0755
Content-Type: application/octet-stream

print("hello")
```

```jsonc
{ "ok": true, "size": 14, "mode": "755" }
```

Parent directories are created automatically.

```bash
# read — body is the file content; the mode comes back in the `x-pt-mode` header
GET /v1/sandboxes/:id/files?path=/workspace/app.py
```

```bash
# delete a file
DELETE /v1/sandboxes/:id/files?path=/tmp/junk
# delete a non-empty directory (without recurse=true this 500s: "directory not empty")
DELETE /v1/sandboxes/:id/files?path=/tmp/junkdir&recurse=true
```

Body is **raw bytes** in both directions. For binary files (`.png`, `.tar`, …)
treat as `application/octet-stream` and pipe through.

```ts
await fetch(`${pt.apiUrl}/v1/sandboxes/${sbx.id}/files?path=/workspace/app.py`, {
  method: "PUT",
  headers: { authorization: `Bearer ${pt.token}` },
  body: "print('hello')",
});

const code = await fetch(`${pt.apiUrl}/v1/sandboxes/${sbx.id}/files?path=/workspace/app.py`, {
  headers: { authorization: `Bearer ${pt.token}` },
}).then(r => r.text());
```

## Files — stat / list / mkdir

```bash
GET    /v1/sandboxes/:id/files/stat?path=/workspace/app.py
GET    /v1/sandboxes/:id/files/list?path=/workspace
POST   /v1/sandboxes/:id/files/mkdir?path=/workspace/data&mode=0755
```

`stat` returns:

```jsonc
{ "ok": true, "exit_code": 0, "size": 14, "mode": 493, "mtime": 1783177726761 }
```

`mode` is the **decimal** st_mode bits (493 = `0755`), `mtime` is **unix
milliseconds**, and `is_dir` appears only when true (directories). `list`
returns `{ ok, entries: [{ name, size, mode, is_dir }] }` — note list entries
carry no mtime.

`mkdir` takes `path` (and optional octal `mode`) as **query parameters** — not a
JSON body — and is always recursive (`mkdir -p`).

## Files — find / grep

```bash
GET /v1/sandboxes/:id/files/find?path=/workspace&pattern=*.py&max=500
GET /v1/sandboxes/:id/files/grep?path=/workspace&pattern=TODO&max=500
```

`find` returns `{ ok, matches: ["/path", …] }` (filename glob, whatever
`find -name` accepts). `grep` returns `{ ok, lines: ["file:line:content", …] }`.
`max` caps the results (default 500, max 5000). Both run inside the guest
(busybox-compatible — `find`, `grep -r`). For large trees, prefer running
ripgrep yourself via `exec` if the template has it.

## Files — find-and-replace

```bash
POST /v1/sandboxes/:id/files/replace
Content-Type: application/json

{
  "path":    "/workspace",
  "find":    "TODO",
  "replace": "DONE",
  "glob":    "*.py"
}
```

Returns `{ ok, stdout, stderr }` — there is no per-file change count. `find` is
an **ERE regex** handed to `sed -E` (so `TODO.` also matches `TODOX`); escape
metacharacters for literal matches. `glob` (default `*`) restricts which files
are touched.

## File-system watch (SSE)

Streams change events as Server-Sent Events.

```bash
GET /v1/sandboxes/:id/files/watch?path=/workspace&interval_ms=1000&max_seconds=300
```

```text
event: ready
data: ok

event: change
data: {"ts":1783177794,"type":"file","path":"/workspace/app.py"}

event: heartbeat
data: ok
```

- `ready` fires once when the watch baseline is set — only changes after it are
  reported. A `heartbeat` follows every poll tick.
- `change` payloads are `{ ts, type, path }` — `ts` is unix **seconds**, `type`
  is `file` | `dir` | `link` | `other`.
- Polling is `find -newer` inside the guest (`interval_ms` 500–10000, default
  1000). **Deletions are not detected**, and mtime granularity is one second, so
  a change landing in the same second as a poll tick can be missed — treat the
  stream as best-effort, not exact.
- The stream ends after `max_seconds` (5–3600, default **300**) — reconnect to
  keep watching.
- The browser `EventSource` API can't send an `Authorization` header — consume
  the stream server-side, or with any HTTP client that can:

```bash
curl -N "$API/v1/sandboxes/$ID/files/watch?path=/workspace" \
  -H "authorization: Bearer $TOKEN"
```

## Interactive terminal (WebSocket → PTY)

For browser-based shells.

```bash
GET /v1/sandboxes/:id/terminal?token=<bearer>
Upgrade: websocket
```

Bytes flow both ways. `?token=` exists because browsers can't set headers on a
WebSocket. The dashboard's terminal tab is the same WS.

## Limits

- **Writes** (`PUT /files`) are reliable up to **16 MiB per request**. Beyond
  that, deployments that route CP→host over the vsock HTTP proxy time out (502)
  — for anything bigger use the [virtio-fs share](virtio-fs.md), which streams
  through the host page cache.
- **Reads** (`GET /files`) stream and are capped at **256 MiB** per request.
- JSON RPC replies (exec output, stat, list, find, grep) are capped at **16 MiB**
  per call — `stdout` + `stderr` beyond that fails the call, so redirect big
  output to a file and download it instead.
- Exec `timeout_ms` is **100 ms – 5 minutes** (default 30 s), enforced
  server-side.

## See also

- **[virtio-fs share](virtio-fs.md)** — bulk-file transfer at `/v1/sandboxes/:id/share/*` (bypasses vsock)
- **[Networking](networking.md)** — preview URLs, egress, port revocation
- **[Git](git.md)** — running git inside the sandbox
