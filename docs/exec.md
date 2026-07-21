---
icon: SquareTerminal
title: Processes & code execution
description: Run one-shot commands and code snippets inside a sandbox.
---

Run one-shot commands and code snippets inside a sandbox: `exec` for commands, `run-code` for snippets.

## Run a command

`POST /v1/sandboxes/:id/exec` runs one process and returns when it exits or `timeout_ms` fires (default 30s, max 300s).

```ts
const { stdout, exit_code } = await sbx.exec(["python3", "-c", "print(2+2)"]);
const r = await sbx.sh("ls -la /tmp && date");
```

```python
r = sbx.exec(["python3", "-c", "print(2+2)"])
r = sbx.sh("ls -la /tmp && date")
r.check()
```

```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/exec" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"cmd": ["python3", "-c", "print(2+2)"], "timeout_ms": 30000}'
pt sandbox exec $ID 'python3 -c "print(2+2)"'
```

```jsonc
{ "result": { "ok": true, "stdout": "4\n", "exit_code": 0 } }
```

Env vars set at sandbox create ([`envVars`](sandboxes.md)) apply to every call. There is no per-call `cwd` or `env`, and no state carries between calls — for a working directory, use a shell string: `"cd /workspace && make"`.

A process you send to the background with `&` is killed when the call returns. To leave a server running past it, detach the process with `setsid`:

```bash
setsid myserver >/tmp/server.log 2>&1 </dev/null &
```

For an interactive session that stays alive, use the [terminal](terminal.md) instead.

## Run code

`POST /v1/sandboxes/:id/run-code` runs a code snippet in one call.

```ts
const r = await sbx.runCode("print(2+2)", { lang: "python" });
```

```python
r = sbx.run_code("print(2+2)", lang="python")
```

```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/run-code" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"code": "print(2+2)", "lang": "python"}'
```

The response is flat: `{ stdout, stderr, exit_code, duration_ms, lang }`.

`lang` is `python` (default), `node`, `bash`, or `sh`; each runs with the matching interpreter, which must be installed in the sandbox.

Output is text only (`stdout`/`stderr`). For plots, images, or other files, write them to disk and fetch them with the [filesystem API](filesystem.md). A missing interpreter exits `127` with empty output rather than erroring, so check `exit_code`.

Combined `stdout` + `stderr` over 16 MiB fails the call: redirect large output to a file and [download it](filesystem.md).

## See also

- **[Filesystem](filesystem.md)** — read, write, and search files; watch for changes
- **[Terminal](terminal.md)** — interactive PTY over WebSocket
- **[Python SDK](sdk/python.md)** — async client `AsyncPlatinum` mirrors these methods 1:1
- **[API reference](/docs/api)** — full request/response schemas
</content>
</invoke>
