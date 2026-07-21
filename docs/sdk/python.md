---
icon: Braces
title: Python SDK
description: The typed Python client for Platinum sandboxes, sync and async.
---

`platinum-sdk` is the typed Python client for Platinum, in matching sync and async flavors.

## Install

```bash
pip install platinum-sdk
```

Python 3.9+, fully typed (PEP 561), one dependency (`httpx`). Use it server-side.

## Quickstart

```python
from platinum import Platinum

client = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")

sbx = client.sandboxes.create(
    template="pt-base",
    expose=[{"port": 8000, "public": True}],
    wait_for_running=True,
)
print(sbx.exposed_url(8000))

print(sbx.exec(["python3", "-c", "print(2 + 2)"]).check().stdout)
sbx.sh("echo $HOME && ls /")

sbx.delete()
```

## Client

`timeout` bounds each request, 60 seconds by default.

## Async

`AsyncPlatinum` mirrors `Platinum` one to one over `httpx.AsyncClient`: the same methods and arguments, awaited. Everything below applies to both clients.

```python
from platinum import AsyncPlatinum

async with AsyncPlatinum() as client:
    sbx = await client.sandboxes.create(template="pt-base", wait_for_running=True)
    print((await sbx.exec(["uname", "-a"])).stdout)

    async for row in client.sandboxes.iter(state="running"):
        print(row["id"])

    await sbx.delete()
```

Close a standalone client with `await client.aclose()`. Building a template from the async client is `await client.templates.build(tpl, name)` (the sync client uses `tpl.build(client, name)`).

## Sandboxes

`create` returns a `Sandbox` handle. Pass either `template` (a prebuilt name or id) or `image` (a `Template` builder), never both.

```python
sbx = client.sandboxes.create(
    template="pt-base",
    cpu=2, ram_mb=2048,
    env={"STAGE": "prod"},
    wait_for_running=True,
)
```

Lifecycle timers, `ssh_keys`, `volume_ids`, `gpus`, and `metadata` are accepted too. A first inline build can outlast the default wait, so raise `wait_timeout_ms` for it. See [regions](../regions.md), [volumes](../volumes.md), and [networking](../networking.md).

Each `expose` entry is `{"port": int, "public": bool}`, and the URLs come back on the create response via `sbx.exposed_url(port)`.

**Find and list:**

| Method | Returns |
|---|---|
| `sandboxes.get(id)` | raw row (`dict`) |
| `sandboxes.connect(id)` | hydrated `Sandbox` handle (404 raises `NotFoundError`) |
| `sandboxes.list(limit=50, offset=0, state=None)` | `{rows, total, has_more}` |
| `sandboxes.iter(state=None, page_size=100)` | generator over every page |
| `sandboxes.rename(id, name)` | set or clear the label (`None` clears; 409 if taken) |
| `sandboxes.delete(id)` | delete (also `sbx.delete()`) |

### Lifecycle

The `Sandbox` handle carries `id`, `name`, and `exposed` (ports exposed at create). See [sandboxes](../sandboxes.md).

| Method | Notes |
|---|---|
| `refresh()` | re-fetch the row (includes `state`) |
| `wait_running(timeout=30, interval=0.25)` | poll until running; raises on a terminal state |
| `wait_state(target, timeout=30, interval=0.25)` | poll until any target state |
| `stop(wait_for_stopped=False)` | stop the VM, keep identity and disk |
| `start(wait_for_running=False)` | start a stopped or archived sandbox |
| `pause()` / `resume()` | suspend and resume the running VM |
| `resize(cpu=, ram_mb=, disk_gb=)` | stopped sandboxes only; `disk_gb` can only grow |
| `rename(name)` | set or clear the label |
| `delete()` / `kill()` | `kill` is an alias |

### Run commands

Output is returned when the command exits. See [exec](../exec.md).

```python
sbx.exec(["ls", "-la", "/"])           # argv, direct execve
sbx.exec("echo hi && ls")              # string, wrapped in sh -c
sbx.sh("for i in 1 2 3; do echo $i; done")
sbx.run_code("print(sum(range(10)))")  # lang defaults to the sandbox language
```

| Method | Notes |
|---|---|
| `exec(cmd, timeout_ms=30_000)` | argv list or string, returns `ExecResult` |
| `sh(script, timeout_ms=30_000)` | sugar for `exec(["sh", "-c", script])` |
| `run_code(code, lang=None, timeout_ms=30_000)` | `lang`: `python`, `bash`, `node`, or `sh`; defaults to the create-time `language` |

### Files

`sbx.files` reads and writes anywhere in the guest filesystem. See [filesystem](../filesystem.md).

```python
sbx.files.write("/workspace/app.py", "print('hi')")
data = sbx.files.read("/workspace/app.py")   # bytes

for ev in sbx.files.watch("/workspace", max_seconds=60):
    if ev["event"] == "change":
        print(ev["data"]["type"], ev["data"]["path"])
```

| Method | Notes |
|---|---|
| `read(path)` / `write(path, body)` | `read` returns `bytes`; `body` is `str` or `bytes` |
| `delete(path, recurse=False)` | |
| `list(path)` / `stat(path)` / `mkdir(path)` | |
| `exists(path)` | returns `False` instead of raising |
| `find(path, pattern, max=None)` | filename glob, returns matched paths |
| `grep(path, pattern, max=None)` | content search, returns `file:line:content` lines |
| `replace(path, find, replace, glob="*")` | in-place `sed -E` across files |
| `watch(path, max_seconds=300)` | generator of change events (ends server-side after `max_seconds`) |

### Networking

Expose a port through the edge proxy. See [networking](../networking.md).

```python
r = sbx.expose(8000)             # private, HMAC-token URL
print(r["url"])
sbx.expose(8000, public=True)    # public URL, no token
```

| Method | Notes |
|---|---|
| `expose(port, public=None, ttl_seconds=None)` | returns `{url, …}`; `public=True` drops the token |
| `unexpose(port)` | tear the port down |
| `exposed_url(port)` | URL of an already-exposed port, else `None` |
| `revoke_expose_token(token, reason=None)` | kill one leaked token; the port stays up |
| `set_egress_policy(mode, cidrs)` | `mode='allow'`: block the listed CIDRs. `mode='deny'`: allow only the listed CIDRs |
| `add_ssh_keys(keys)` | replace `/root/.ssh/authorized_keys` |

**Metrics:** `sbx.metrics()` returns allocated resources plus live cpu/mem/disk (live values are `None` until the first sample). `sbx.usage(since_ms=None)` returns cumulative billed usage.

### Snapshots and forking

Disk snapshots and clones. See [snapshots](../snapshots.md).

| Method | Notes |
|---|---|
| `snapshot(scrub_env=, clear_tmp=, clear_ssh_keys=)` | point-in-time disk snapshot |
| `list_snapshots()` / `delete_snapshot(id)` | snapshots of this sandbox |
| `restore(snapshot_id=None)` | roll this sandbox back (latest when omitted) |
| `clone(snapshot_id=None)` | boot a new sandbox from a snapshot; the source keeps running |
| `fork()` | snapshot and clone in one call |
| `archive()` / `backup()` / `restore_from_backup()` | cold storage |

## Templates

`Template` builds a custom image, either inline into `create(image=...)` or as a named, reusable template. See [templates](../templates.md) and the [declarative builder](../declarative-builder.md).

```python
from platinum import Platinum, Template

client = Platinum()
image = (Template.from_python_image("3.12-slim")
                 .pip_install(["fastapi", "uvicorn"])
                 .workdir("/app"))

# Boot straight from the spec (cache-hit on repeat)
sbx = client.sandboxes.create(image=image, wait_for_running=True, wait_timeout_ms=600_000)

# Or build a reusable named template
result = image.build(client, name="my-agent")
```

Start from `from_image()`, or a shortcut for Python, Node, Bun, Ubuntu, Debian, and Alpine. From there, chain steps to set environment variables, the working directory, and the user, install packages with pip, npm, or apt, copy in local files, and set the entrypoint. Full guide: [declarative builder](../declarative-builder.md).

`build()` waits until the build finishes. Pass `wait_ms=0` to skip the wait and check on it later.

## Other client methods

| Method | |
|---|---|
| `client.volumes` | `create` / `list` / `get` / `delete` / `attach` / `detach` (see [volumes](../volumes.md)) |
| `client.webhooks` | `create` / `list` / `update` / `delete` / `test` / `deliveries` / `retry_delivery` (see [webhooks](../webhooks.md)) |
| `client.regions.list()` | Regions that can place a sandbox now |
| `client.me()` | Identity and role of the current token |
| `client.health.check()` | API health |
| `client.request(method, path, ...)` | Low-level escape hatch for any endpoint, with typed errors and timeouts |
| `client.close()` | Close the HTTP client |

## Errors

Every SDK exception subclasses `PlatinumError`, which carries `.status`, `.body`, and `.code` (the API's machine-readable code, also folded into `str(err)`).

| Error | Raised when |
|---|---|
| `ValidationError` | The request was rejected as invalid |
| `AuthenticationError` | The key is missing, invalid, or revoked |
| `ForbiddenError` | The key lacks the scope for that call |
| `NotFoundError` | The sandbox, template, or volume does not exist |
| `ConflictError` | The resource is in the wrong state for the call |
| `RateLimitError` | Too many requests, back off with `.retry_after_seconds` |
| `ServerError` | The API failed |
| `PlatinumTimeoutError` | A client deadline or a wait helper expired |
| `PlatinumConnectionError` | The connection failed, with the original error on `__cause__` |

The SDK does not retry, so handle `RateLimitError` yourself.

```python
import time
from platinum import ConflictError, NotFoundError, RateLimitError

try:
    sbx.exec("true")
except NotFoundError:
    ...                                   # gone
except ConflictError:
    sbx.start(wait_for_running=True)      # wrong state, e.g. stopped
except RateLimitError as e:
    time.sleep(e.retry_after_seconds or 1)
```

Branch on `.code` for conflicts (for example `sandbox_not_running`). For endpoints without a typed wrapper (API keys, audit, billing), call `client.request()` against the [API reference](/docs/api). The interactive [terminal](../terminal.md) is a WebSocket; connect to it directly. Same surface in [TypeScript](typescript.md).
