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

Python 3.9+, fully typed (PEP 561), one dependency (`httpx`). Use it server-side; never ship an API key into browser or app code.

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

`Platinum` is also a context manager (`with Platinum() as client: ...`) that closes the HTTP client on exit.

## Client

| Argument | Env fallback | Default |
|---|---|---|
| `token` | `PT_TOKEN` | required (raises `ValueError` when absent) |
| `api_url` | `PT_API_URL` | `http://127.0.0.1:3000` |
| `timeout` | | `60.0` seconds per request |
| `transport` | | inject an `httpx` transport (e.g. `httpx.MockTransport` in tests) |

Set `api_url` explicitly outside local dev; the default targets `127.0.0.1:3000`. The client makes one attempt per call and does not retry, so a 429 or a failed create is raised, not swallowed. Back off with `RateLimitError.retry_after_seconds`.

| Method | Returns |
|---|---|
| `client.me()` | identity and role of the token |
| `client.regions.list()` | regions that can place a sandbox now ([regions](../regions.md)) |
| `client.health.check()` | API health |
| `client.request(method, path, *, json=, query=, content=, raw=, timeout=)` | escape hatch for unwrapped endpoints; parsed JSON, or `bytes` with `raw=True` |
| `client.close()` | close the HTTP client |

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

Keyword arguments: `template` or `image`, `type`, `region`, `name`, `cpu`, `ram_mb`, `disk_gb`, `gpus`, `env`, `env_vars`, `volume_ids`, `ssh_keys`, `language`, `auto_stop_minutes`, `auto_archive_days`, `auto_delete_days`, `metadata`, `expose`, `wait_for_running`, `wait_timeout_ms`. Defaults match the [TypeScript reference](typescript.md#create-options).

`wait_for_running=True` holds the request open until the sandbox is running (no client polling). Passing `wait_timeout_ms` implies the wait; raise it for first-time inline image builds, which take longer.

Each `expose` entry is `{"port": int, "public": bool, "ttl_seconds": int?}` (up to 8). The URLs fold into the create response, reachable via `sbx.exposed_url(port)`.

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

`ExecResult` has `stdout` and `stderr` (always `str`), `exit_code`, and `error`; `run_code` also fills `duration_ms` and `lang`. `.check()` raises when `exit_code` is nonzero.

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

Base factories: `from_image(ref)`, `from_python_image`, `from_node_image`, `from_bun_image`, `from_ubuntu_image`, `from_debian_image`, `from_alpine_image`. Chain steps: `env(key, value)`, `workdir(path)`, `user(user)`, `run_cmd(cmd)`, `pip_install(pkgs)`, `npm_install(pkgs)`, `apt_install(pkgs)`, `copy(src, dst, mode=None)` (inline, up to 256 KiB), `entrypoint(cmd)`, `ready_cmd(cmd)`.

`build(client, name, version="1.0.0", wait_ms=300_000)` polls until the build finishes. `wait_ms=0` returns immediately; an expired wait raises `PlatinumTimeoutError` while the build continues server-side. Manage built templates with `client.templates.list()`, `get(id)`, and `delete(id)`.

## Webhooks and volumes

**Webhooks** ([webhooks](../webhooks.md)): `client.webhooks.create(url, secret=None, events=None)`, `list`, `update(id, enabled=, url=, events=)`, `delete`, `test(id)`, `deliveries(id, status=, limit=, offset=)`, `retry_delivery(id, delivery_id)`.

**Volumes** ([volumes](../volumes.md)): `client.volumes.create(size_gb=, mount_path=, sandbox_id=)`, `list(include_deleted=False)`, `get`, `delete`, `attach(id, sandbox_id, mount_path=)`, `detach(id)`.

## Errors

Every SDK exception subclasses `PlatinumError`, which carries `.status`, `.body`, and `.code` (the API's machine-readable code, also folded into `str(err)`). Catch the subclasses you care about: `ValidationError`, `AuthenticationError`, `ForbiddenError`, `NotFoundError`, `ConflictError`, `RateLimitError`, `ServerError`, `PlatinumTimeoutError`, `PlatinumConnectionError`.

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
