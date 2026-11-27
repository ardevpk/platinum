---
icon: SquareTerminal
title: Processes & code execution
description: Run one-shot commands and code snippets inside a sandbox with exec and run-code.
---

Run one-shot commands with `exec` and code snippets with `run-code`. For work that must outlive the request, use a [managed process](processes.md). For an interactive shell, use the [terminal](terminal.md).

## Run a command

`POST /v1/sandboxes/:id/exec` runs one process and returns when it exits or `timeout_ms` fires. An argv array runs with `execve`. A string runs with `sh -c`. `sh()` is shorthand for the string form, and `check()` throws on a non-zero exit code.

```ts
const r = await sbx.exec(["python3", "-c", "print(2+2)"], { timeoutMs: 30_000 });
r.check();
const out = await sbx.sh("ls -la /tmp && date");
```

```python
r = sbx.exec(["python3", "-c", "print(2+2)"], timeout_ms=30_000)
r.check()
out = sbx.sh("ls -la /tmp && date")
```

```bash
pt sandbox exec $ID 'python3 -c "print(2+2)"'
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/exec" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"cmd": ["python3", "-c", "print(2+2)"], "timeout_ms": 30000}'
```

The REST response wraps the result: `{ "result": { "ok": true, "stdout": "4\n", "exit_code": 0 } }`.

The default timeout is 30 s. One call can wait about 85 s at most: a larger `timeout_ms` (the field accepts up to 300000) is lowered to what the request can still deliver. The response then carries the applied `timeout_ms` and `timeout_ms_clamped: true`.

### No state between calls

Each call starts a new process. There is no per-call `cwd` or `env`. The `env` set at [sandbox create](sandboxes.md) applies to every call. For a working directory, use a shell string: `"cd /workspace && make"`.

### Background processes

A job started with `cmd &` ends with the call. To keep a server, build, or watcher running, start a [managed process](processes.md). It outlives the call, keeps its output, and stops by handle.

To detach a job inside one `exec` instead, give it its own session and redirect all three streams:

```bash
pt sandbox exec $ID 'setsid nohup python3 -m http.server 8000 >/dev/null 2>&1 &'
```

The call drops anything the job writes to inherited pipes after it returns. To keep the output, write it to a file: `setsid nohup cmd > /tmp/cmd.log 2>&1 < /dev/null &`.

## Run code

`POST /v1/sandboxes/:id/run-code` runs a snippet in a fresh interpreter. `lang` is `python` (default), `node`, `bash`, or `sh`. Nothing persists between calls. For variables that persist, see [Build a Python code interpreter](code-interpreter.md).

```ts
const r = await sbx.runCode("print(2+2)", { lang: "python" });
```

```python
r = sbx.run_code("print(2+2)", lang="python")
```

```bash
pt sandbox run-code $ID 'print(2+2)' --lang python
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/run-code" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"code": "print(2+2)", "lang": "python"}'
```

The response is flat: `{ stdout, stderr, exit_code, duration_ms, lang }`. Output is text only. Write plots, images, and other files to disk, then fetch them with the [filesystem API](filesystem.md).

The interpreter must be installed in the sandbox. `pt-base` has Python, but not Node. A missing one exits `127` with the reason in `stderr`, but the call succeeds, so check `exit_code`.

## Limits

| Limit | Value |
|---|---|
| Default timeout | 30 s |
| Longest wait | About 85 s per call. A larger `timeout_ms` is clamped. |
| Output | 16 MiB of `stdout` + `stderr`, for `exec` and `run-code`. Past it the call fails with `413 output_too_large` and the limit in `max_bytes`. The command already ran, so a retry runs it again. Redirect large output to a file and [download it](filesystem.md). |

## See also

- **[Managed processes](processes.md)**: a process that outlives the call
- **[Filesystem](filesystem.md)**: read, write, and search files
- **[Terminal](terminal.md)**: an interactive shell over WebSocket
- **[API reference](/docs/api)**: request and response schemas
