---
icon: SquareTerminal
title: Exec & Files
description: Run commands, run code, and use the file API inside a sandbox.
---

Everything that talks to a running sandbox goes through an in-VM agent on a host-private channel. The agent is not on the network bridge, so a compromised neighbour can't reach it. The default rootfs is a minimal busybox image — see the guest note in the [quickstart](quickstart.md) for which interpreters ship.

## Run a command

One-shot command. Returns when the process exits or the timeout fires.

```ts
const { stdout, exit_code } = await sbx.exec(["python3", "-c", "print(2+2)"]);
const r = await sbx.sh("ls -la /tmp && date"); // sugar for exec(["sh","-c",…])
```

```python
r = sbx.exec(["python3", "-c", "print(2+2)"])
r = sbx.sh("ls -la /tmp && date")
```

```bash
curl -X POST "$API/v1/sandboxes/$ID/exec" -H "authorization: Bearer $TOKEN" \
  -H "content-type: application/json" -d '{"cmd": ["python3", "-c", "print(2+2)"], "timeout_ms": 30000}'
```

```jsonc
{ "result": { "ok": true, "stdout": "4\n", "stderr": "", "exit_code": 0 } }
```

`cmd` is either an argv array (direct exec, no shell) or a plain string, which is auto-wrapped in `sh -c`. `timeout_ms` accepts 100–300000 ms (default 30000). Env vars from sandbox create (`envVars`) are injected automatically.

On failure the envelope carries the error twice — in `result.error` and at the top level. A timeout returns `result.timed_out: true` with `exit_code: -1`. If the host agent isn't responding, exec returns 504.

> **Warning:** Each exec is a fresh process — no sticky cwd, env, or shell history — and the whole process group is killed when the foreground command exits, so jobs backgrounded with `&` die too. Detach with `setsid` to keep a daemon running. For stateful workflows, keep state in the filesystem or hold a live shell over the [terminal WebSocket](#interactive-terminal).

## Run code

`run-code` is a one-call interpreter. If `lang` is omitted it falls back to the sandbox's create-time language, then python. `language` is an accepted alias.

```ts
const r = await sbx.runCode("print(2+2)", { lang: "python" });
```

```python
r = sbx.run_code("print(2+2)", lang="python")
```

```bash
curl -X POST "$API/v1/sandboxes/$ID/run-code" -H "authorization: Bearer $TOKEN" \
  -H "content-type: application/json" -d '{"code": "print(2+2)", "lang": "python"}'
```

The response is flat: `{ stdout, stderr, exit_code, duration_ms, lang }`. `lang` is one of `python | bash | node | sh`. `code` is capped at 1 MiB, and sandbox `envVars` are injected here too. If the guest transport fails, the call returns 502 with `exit_code: -1` and `error: "exec failed"`.

## Read and write files

```ts
await sbx.files.write("/workspace/app.py", "print('hello')");
const buf = await sbx.files.read("/workspace/app.py"); // Uint8Array
```

```python
sbx.files.write("/workspace/app.py", b"print('hello')")
data = sbx.files.read("/workspace/app.py")  # bytes
```

```bash
curl -X PUT "$API/v1/sandboxes/$ID/files?path=/workspace/app.py&mode=0755" -H "authorization: Bearer $TOKEN" --data-binary @app.py
curl "$API/v1/sandboxes/$ID/files?path=/workspace/app.py" -H "authorization: Bearer $TOKEN" -o app.py
```

Bodies are raw bytes in both directions. Parent directories are created automatically. A write returns `{ ok, size, mode }`; a read returns the content with the file mode in the `x-pt-mode` header. The octal `&mode=` on PUT is HTTP-only — neither SDK sets a file mode on write.

## Delete files

```ts
await sbx.files.delete("/tmp/junk");
await sbx.files.delete("/tmp/junkdir", { recurse: true });
```

```python
sbx.files.delete("/tmp/junk")
sbx.files.delete("/tmp/junkdir", recurse=True)
```

```bash
curl -X DELETE "$API/v1/sandboxes/$ID/files?path=/tmp/junkdir&recurse=true" -H "authorization: Bearer $TOKEN"
```

Deleting a non-empty directory without `recurse=true` fails with a 500 `"directory not empty"`.

## Stat and list

```ts
const st = await sbx.files.stat("/workspace/app.py"); // { size, mode, mtime, is_dir? }
const entries = await sbx.files.list("/workspace");
const there = await sbx.files.exists("/workspace/app.py");
```

```python
st = sbx.files.stat("/workspace/app.py")
entries = sbx.files.list("/workspace")
there = sbx.files.exists("/workspace/app.py")
```

```bash
curl "$API/v1/sandboxes/$ID/files/stat?path=/workspace/app.py" -H "authorization: Bearer $TOKEN"
curl "$API/v1/sandboxes/$ID/files/list?path=/workspace" -H "authorization: Bearer $TOKEN"
```

`stat` returns `{ ok, size, mode, mtime }`. `mode` is the decimal permission bits only (493 = `0755`), not the full st_mode. `mtime` is unix milliseconds. `is_dir` appears only when true. `list` returns `{ ok, entries: [{ name, size, mode, is_dir }] }` — list entries carry no mtime.

## Create directories

```ts
await sbx.files.mkdir("/workspace/data");
```

```python
sbx.files.mkdir("/workspace/data")
```

```bash
curl -X POST "$API/v1/sandboxes/$ID/files/mkdir?path=/workspace/data&mode=0755" -H "authorization: Bearer $TOKEN"
```

`mkdir` takes `path` (and optional octal `mode`, HTTP-only) as query parameters, not a JSON body. It is always recursive (`mkdir -p`).

## Search files

```ts
const files = await sbx.files.find("/workspace", "*.py");
const hits  = await sbx.files.grep("/workspace", "TODO");
```

```python
files = sbx.files.find("/workspace", "*.py")
hits = sbx.files.grep("/workspace", "TODO")
```

```bash
curl "$API/v1/sandboxes/$ID/files/find?path=/workspace&pattern=*.py&max=500" -H "authorization: Bearer $TOKEN"
curl "$API/v1/sandboxes/$ID/files/grep?path=/workspace&pattern=TODO&max=500" -H "authorization: Bearer $TOKEN"
```

`find` returns matching paths (filename glob, whatever `find -name` accepts); `grep` returns `file:line:content` lines. `max` caps results (default 500, max 5000). Both run inside the guest with busybox tools and time out in-guest at 15 s (`find`) / 30 s (`grep`). For large trees, run ripgrep yourself via `exec` if the template ships it.

## Find and replace

```ts
await sbx.files.replace("/workspace", "TODO", "DONE", { glob: "*.py" });
```

```python
sbx.files.replace("/workspace", "TODO", "DONE", glob="*.py")
```

```bash
curl -X POST "$API/v1/sandboxes/$ID/files/replace" -H "authorization: Bearer $TOKEN" \
  -H "content-type: application/json" -d '{"path": "/workspace", "find": "TODO", "replace": "DONE", "glob": "*.py"}'
```

Returns `{ ok, stdout, stderr }` — no per-file change count. `find` is an ERE regex handed to `sed -E`, so `TODO.` also matches `TODOX` — escape metacharacters for literal matches. `glob` defaults to `*`. The in-guest timeout is 60 s.

## Watch for changes

Streams file-change events under a path (default `/workspace`) as Server-Sent Events.

```ts
for await (const ev of sbx.files.watch("/workspace", { maxSeconds: 300 })) {
  if (ev.event === "change") console.log(ev.data.path);
}
```

```python
for ev in sbx.files.watch("/workspace", max_seconds=300):
    if ev["event"] == "change":
        print(ev["data"]["path"])
```

```bash
curl -N "$API/v1/sandboxes/$ID/files/watch?path=/workspace&interval_ms=1000&max_seconds=300" \
  -H "authorization: Bearer $TOKEN"
```

`ready` fires once when the baseline is set — only changes after it are reported. A `heartbeat` follows every poll tick. `change` payloads are `{ ts, type, path }` with `ts` in unix seconds and `type` one of `file | dir | link | other`. `interval_ms` accepts 500–10000 (default 1000); the stream ends after `max_seconds` (5–3600, default 300) — reconnect to keep watching.

> **Warning:** Watching polls `find -newer` inside the guest. Deletions are not detected, and mtime granularity is one second, so a change landing in the same second as a poll tick can be missed — treat the stream as best-effort. The browser `EventSource` API can't send an `Authorization` header, and `/files/watch` does not accept `?token=` (header auth only, unlike `/terminal`) — consume the stream server-side.

## Interactive terminal

A raw WebSocket to a PTY in the guest — for browser-based shells. There is no SDK wrapper; connect a WebSocket client directly.

```bash
GET /v1/sandboxes/:id/terminal?token=<bearer>
Upgrade: websocket
```

Bytes flow both ways. `?token=` exists because browsers can't set headers on a WebSocket. The dashboard's terminal tab uses the same endpoint.

## Limits

| Limit | Value |
|---|---|
| File writes (`PUT /files`) | 16 MiB practical per request |
| File reads (`GET /files`) | 256 MiB per request, streamed |
| RPC replies (exec output, stat, list, find, grep) | 16 MiB per call |
| exec / run-code `timeout_ms` | 100–300000 ms, default 30000 |
| exec / run-code rate | 50 requests/s per sandbox, burst 100 — then 429 |

The API accepts writes up to 128 MiB (413 above), but the host-side proxy truncates the transfer at 16 MiB — a 16–128 MiB upload passes validation, then breaks mid-transport. For bigger files use the [virtio-fs share](virtio-fs.md). Exec output beyond the 16 MiB reply cap fails the call — redirect big output to a file and download it instead.

## See also

- **[virtio-fs share](virtio-fs.md)** — bulk-file transfer at `/v1/sandboxes/:id/share/*`
- **[Networking](networking.md)** — preview URLs, egress, port revocation
