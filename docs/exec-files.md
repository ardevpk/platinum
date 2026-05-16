# Exec & files

Everything that talks *to* a running sandbox goes over the in-VM `invm-agent` on `AF_VSOCK :18047`. It's not on the L2 bridge — a compromised neighbour can't reach it. Roundtrip is **~4 ms P50**.

## Direct exec

One-shot command. Returns when the process exits or the timeout fires.

```bash
POST /v1/sandboxes/:id/exec
Content-Type: application/json

{ "cmd": ["python3", "-c", "print(2+2)"], "timeout_ms": 30000 }
```

```jsonc
{
  "ok": true,
  "result": {
    "ok": true,
    "stdout":    "4\n",
    "stderr":    "",
    "exit_code": 0
  }
}
```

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

## Code interpreter

`run-code` is a one-call interpreter — pass code, get stdout/stderr back. Inferred from `sandbox.language` or override with `lang`.

```bash
POST /v1/sandboxes/:id/run-code
Content-Type: application/json

{
  "code":       "import pandas as pd; print(pd.DataFrame({'a':[1,2,3]}).describe())",
  "lang":       "python",        // "python" (default) | "bash" | "node"
  "timeout_ms": 30000
}
```

```jsonc
{
  "ok":        true,
  "stdout":    "          a\ncount  3.00\nmean   2.00\nstd    1.00\nmin    1.00\n…\n",
  "stderr":    "",
  "exit_code": 0
}
```

Heavier deps need a custom template — see [templates.md](templates.md).

## Persistent shell sessions

For stateful workflows (sticky cwd, env, shell history). Daytona's "sessions" feature, ported.

```bash
# create — returns a session id
POST /v1/sandboxes/:id/sessions
Content-Type: application/json

{ "cwd": "/workspace" }
```

```bash
# run a command in that session — cwd, env, shell state persist between calls
POST /v1/sandboxes/:id/sessions/:sid/exec
Content-Type: application/json

{ "cmd": "cd src && ls", "timeout_ms": 5000 }
```

```bash
# read command history
GET /v1/sandboxes/:id/sessions/:sid/commands
```

A session is a long-running bash process inside the guest. State (cwd, exports, alias, shell vars) survives between `exec` calls.

## Files — read / write / delete

```bash
# write — body is the file content, query-string is the path
PUT /v1/sandboxes/:id/files?path=/workspace/app.py
Content-Type: application/octet-stream

print("hello")
```

```bash
# read — body is the file content
GET /v1/sandboxes/:id/files?path=/workspace/app.py
```

```bash
# delete
DELETE /v1/sandboxes/:id/files?path=/tmp/junk
```

Body is **raw bytes** in both directions. For binary files (`.png`, `.tar`, …) treat as `application/octet-stream` and pipe through.

```ts
await fetch(`${dn.apiUrl}/v1/sandboxes/${sbx.id}/files?path=/workspace/app.py`, {
  method: "PUT",
  headers: { authorization: `Bearer ${dn.token}` },
  body: "print('hello')",
});

const code = await fetch(`${dn.apiUrl}/v1/sandboxes/${sbx.id}/files?path=/workspace/app.py`, {
  headers: { authorization: `Bearer ${dn.token}` },
}).then(r => r.text());
```

## Files — stat / list / mkdir

```bash
GET    /v1/sandboxes/:id/files/stat?path=/workspace/app.py
GET    /v1/sandboxes/:id/files/list?path=/workspace
POST   /v1/sandboxes/:id/files/mkdir       Body: { "path": "/workspace/data", "recursive": true }
```

`stat` returns `{ size, mode, mtime, is_dir }`. `list` returns an array of the above per entry.

## Files — find / grep

```bash
GET /v1/sandboxes/:id/files/find?path=/workspace&pattern=*.py
GET /v1/sandboxes/:id/files/grep?path=/workspace&pattern=TODO
```

Both run inside the guest (busybox-compatible — `find`, `grep -r`). For large trees, prefer running ripgrep yourself via `exec` if the template has it.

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

Returns `{ files_changed, replacements }`.

## File-system watch (SSE)

E2B-parity. Streams change events as Server-Sent Events.

```bash
GET /v1/sandboxes/:id/files/watch?path=/workspace
```

```text
event: change
data: {"path":"/workspace/app.py","op":"write","ts":"2026-…"}

event: change
data: {"path":"/workspace/cache","op":"delete","ts":"2026-…"}
```

Polled inside the guest (~1 s tick). Heavy directories should narrow `path=`.

```ts
const es = new EventSource(`${dn.apiUrl}/v1/sandboxes/${sbx.id}/files/watch?path=/workspace`, {
  headers: { authorization: `Bearer ${dn.token}` },
});
es.addEventListener("change", e => console.log(JSON.parse(e.data)));
```

## Interactive terminal (WebSocket → PTY)

For browser-based shells.

```bash
GET /v1/sandboxes/:id/terminal?token=<bearer>
Upgrade: websocket
```

Bytes flow both ways. The dashboard's terminal tab is the same WS.

## Limits

- `/files/*` bodies are capped at **16 MiB** per RPC over vsock. For larger reads/writes use the [virtio-fs share](virtio-fs.md) — no cap, streamed directly through the host page cache.
- Exec timeout is **5 minutes** max (server-side cap).
- Output (`stdout` + `stderr`) is buffered up to **8 MiB** per call.

## See also

- **[virtio-fs share](virtio-fs.md)** — bulk-file transfer at `/v1/sandboxes/:id/share/*` (bypasses vsock)
- **[Networking](networking.md)** — preview URLs, egress, port revocation
- **[Git](git.md)** — in-sandbox git ops (clone, commit, push)
