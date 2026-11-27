---
icon: Braces
title: Python SDK
description: The typed Python client for the Platinum API, in sync and async form.
---

`platinum-sdk` is the typed Python client for the Platinum API. Use it in server-side Python. The [TypeScript SDK](typescript.md) has the same surface, except browser saved profiles.

## Install

```bash
pip install platinum-sdk
```

Requires Python 3.9 or later. The one dependency is `httpx`. The package is fully typed (PEP 561).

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

`timeout` bounds each request. The default is 60 seconds. Close the client with `client.close()`.

## Async

`AsyncPlatinum` has the same methods and arguments as `Platinum`, awaited. Everything below applies to both.

```python
from platinum import AsyncPlatinum

async with AsyncPlatinum() as client:
    sbx = await client.sandboxes.create(template="pt-base", wait_for_running=True)
    print((await sbx.exec(["uname", "-a"])).stdout)

    async for row in client.sandboxes.iter(state="running"):
        print(row["id"])

    await sbx.delete()
```

Close a standalone async client with `await client.aclose()`. The async client builds templates with `await client.templates.build(tpl, name)`. The sync client uses `tpl.build(client, name)`.

## Sandboxes

`create` returns a `Sandbox` handle. Pass `template` (a prebuilt name or id) or `image` (a `Template` builder), not both.

```python
sbx = client.sandboxes.create(
    template="pt-base",
    cpu=2, ram_mb=2048,
    env={"STAGE": "prod"},
    wait_for_running=True,
)
```

`create` also accepts lifecycle timers, `ssh_keys`, `metadata`, and `volumes`. A first inline image build can take longer than the default wait, so raise `wait_timeout_ms` for it. See [regions](../regions.md), [networking](../networking.md), and [volumes](#volumes).

Each `expose` entry is `{"port": int, "public": bool}`. Read a URL with `sbx.exposed_url(port)`.

| Method | Returns |
|---|---|
| `sandboxes.get(id)` | The raw row (`dict`) |
| `sandboxes.connect(id)` | A `Sandbox` handle. `NotFoundError` on a 404 |
| `sandboxes.list(limit=50, offset=0, state=None)` | `{rows, total, has_more}` |
| `sandboxes.iter(state=None, page_size=100)` | A generator over every page |
| `sandboxes.rename(id, name)` | Set or clear the name. `None` clears. 409 if taken |
| `sandboxes.delete(id)` | Delete. `sbx.delete()` works too |

### Lifecycle

The `Sandbox` handle carries `id`, `name`, and `exposed` (ports exposed at create). See [sandboxes](../sandboxes.md).

| Method | Notes |
|---|---|
| `refresh()` | Re-fetch the row, including `state` |
| `wait_running(timeout=30, interval=0.25)` | Poll until running. Raises on a terminal state |
| `wait_state(target, timeout=30, interval=0.25)` | Poll until any target state |
| `stop(wait_for_stopped=False)` | Stop. Identity and disk persist |
| `start(wait_for_running=False)` | Start a stopped or archived sandbox |
| `pause()` / `resume()` | Suspend and resume |
| `resize(cpu=, ram_mb=, disk_gb=)` | Resize a stopped sandbox, or grow `disk_gb` alone on a running one. Disk only grows |
| `rename(name)` | Set or clear the name |
| `delete()` / `kill()` | Delete. `kill` is an alias |
| `metrics()` | Allocated resources and live CPU, memory, and disk. Live values are `None` until the first sample |
| `usage(since_ms=None)` | Cumulative billed usage |
| `events(limit=None, before=None)` | `{"events", "next_cursor"}`, newest first. Each event has `id`, `time`, `type`, `severity`, `message`, `detail`. Pass `next_cursor` as `before` for older events |

### Run commands

The call returns when the command exits. See [exec](../exec.md).

```python
sbx.exec(["ls", "-la", "/"])           # argv, direct execve
sbx.exec("echo hi && ls")              # string, wrapped in sh -c
sbx.sh("for i in 1 2 3; do echo $i; done")
sbx.run_code("print(sum(range(10)))")  # lang defaults to the sandbox language
```

| Method | Notes |
|---|---|
| `exec(cmd, timeout_ms=30_000)` | An argv list or a string. Returns `ExecResult`. `.check()` raises on a nonzero exit |
| `sh(script, timeout_ms=30_000)` | Shorthand for `exec(["sh", "-c", script])` |
| `run_code(code, lang=None, timeout_ms=30_000)` | `lang` is `python`, `bash`, `node`, or `sh`. Defaults to the create-time `language` |

### Run something that outlives the call

Use `sbx.process` for a server, build, watcher, or REPL that keeps running after the call returns.

```python
p = sbx.process.start(["python3", "-u", "-m", "http.server", "8080"], cwd="/tmp")

for ev in p.stream():
    if ev.type in ("stdout", "stderr"):
        print(ev.data, end="")
    if ev.type == "stdout" and "serving" in ev.data.lower():
        break                                    # the server is up

p.signal("SIGTERM")
```

`start()` returns a `Process`. Use it to stream or read output, send input, wait, stop the program, or resize a PTY. `sbx.process.get(handle)` reconnects later. `sbx.process.list()` lists the sandbox's processes. See [managed processes](../processes.md).

### Files

`sbx.files` reads and writes anywhere in the sandbox filesystem. See [filesystem](../filesystem.md).

```python
sbx.files.write("/workspace/app.py", "print('hi')")
data = sbx.files.read("/workspace/app.py")   # bytes

for ev in sbx.files.watch("/workspace", max_seconds=60):
    if ev["event"] == "change":
        print(ev["data"]["type"], ev["data"]["path"])
```

| Method | Notes |
|---|---|
| `read(path)` / `write(path, body)` | `read` returns `bytes`. `body` is `str` or `bytes` |
| `delete(path, recurse=False)` | Remove a file or tree |
| `list(path)` / `stat(path)` / `mkdir(path)` | Entries, metadata, or create a directory |
| `exists(path)` | Returns `False` instead of raising |
| `find(path, pattern, max=None)` | Filename glob. Returns matched paths |
| `grep(path, pattern, max=None)` | Content search. Returns `file:line:content` lines |
| `replace(path, find, replace, glob="*")` | In-place `sed -E` across files |
| `watch(path, max_seconds=300)` | A generator of change events. Ends after `max_seconds` |

### Networking

See [networking](../networking.md).

```python
r = sbx.expose(8000)             # private, HMAC-token URL
print(r["url"])
sbx.expose(8000, public=True)    # public URL, no token
```

| Method | Notes |
|---|---|
| `expose(port, public=None, ttl_seconds=None)` | Returns `{url, …}`. `public=True` drops the token |
| `unexpose(port)` | Remove the exposure and every token minted for it |
| `exposed_url(port)` | URL of an exposed port, else `None` |
| `revoke_expose_token(token, reason=None)` | Revoke one token. The port stays up |
| `set_egress_policy(mode, cidrs)` | `mode="allow"` blocks the listed CIDRs. `mode="deny"` allows only them |
| `add_ssh_keys(keys)` | Replace the full `/root/.ssh/authorized_keys` set |

### Snapshots and forking

See [snapshots](../snapshots.md).

| Method | Notes |
|---|---|
| `snapshot(scrub_env=, clear_tmp=, clear_ssh_keys=)` | Point-in-time disk snapshot. The sandbox must be running |
| `list_snapshots()` / `delete_snapshot(id)` | Snapshots of this sandbox |
| `restore(snapshot_id=None)` | Roll this sandbox back. Latest when omitted |
| `clone(snapshot_id=None)` | Boot a new sandbox from a snapshot. The source keeps running |
| `fork()` | Snapshot and clone in one call |
| `archive()` / `backup()` / `restore_from_backup()` | Cold storage |

## Volumes

`client.volumes` manages persistent, versioned disks. Mount them at create with `volumes=`, or on a running sandbox with `sbx.volumes`. `vol.files` works without a sandbox. See [volumes](../volumes.md).

```python
vol = client.volumes.open("data")                      # get or create
vol.files.write("/config.json", '{"debug": true}')

sbx = client.sandboxes.create(
    template="pt-base",
    volumes={"/data": vol, "/models": client.volumes.get("models").read_only()},
    wait_for_running=True,
)
sbx.exec("echo done > /data/result.txt")
r = sbx.volumes.get("/data").commit()                  # durable on return
print(r["commit_id"], r["overwritten"])
```

| `client.volumes` | |
|---|---|
| `open(name)` / `create(name)` | Get or create. `create` raises `VolumeExistsError` when the name is taken |
| `get(name_or_id)` | A `Volume` handle |
| `list(limit=None, before=None, include_temporary=False)` | Iterate every volume, or `.page()` for `volumes` and `next_cursor` |
| `rename(old_name, new_name)` / `delete(name_or_id, missing_ok=False)` | Rename, or delete. Delete is refused while mounted |
| `temp()` | A temporary volume, deleted by `close()` or on leaving `with` |
| `limits()` | Your organization's volume limits and usage |

| `Volume` | |
|---|---|
| `files.list(path="/", recursive=False, at=None, limit=None)` / `files.stat(path, at=None)` | Entries or metadata, at head or a commit or tag |
| `files.read(path, at=None, offset=None, length=None)` / `files.read_text(path, at=None)` | Bytes (optionally a range), or text |
| `files.write(path, data, overwrite=True, mode=None)` | Write one file as one commit |
| `files.upload(overwrite=False)` | `with ... as up:`, then `up.dir(src, dst)`, `up.file(src, dst)`, `up.mkdir(dst)`. The result is on `up.result`. Data the volume already holds is not sent |
| `files.copy(src, dst, recursive=False, overwrite=False)` / `files.move(src, dst, overwrite=False)` / `files.remove(path, recursive=False)` | Change files, one commit each |
| `history(limit=None, before=None)` / `get_commit(ref)` | `{"commits", "next_cursor"}`, newest first. One commit by id, tag, or `head` |
| `tag(name, commit=None)` / `untag(name)` / `tags()` | Pin a commit by name |
| `restore(ref)` / `fork(name, at=None)` | Make a version current again, or start a new volume from one |
| `subdir(path)` / `read_only()` / `optional()` | Mount specs for `volumes=` and `attach`. See [Optional mounts](../volumes.md#optional-mounts) |
| `mounts()` / `refresh()` / `rename(name)` / `delete()` | Live mounts, re-read, rename, delete |
| `health(probe=True)` | Why the volume is stuck: `status`, `reason`, `reasons` |

| `sbx.volumes` | |
|---|---|
| `attach(path, volume)` / `detach(path, commit=True)` / `list()` | Mount on a running sandbox, unmount (commits first), list mounts |
| `get(path).commit()` | Commit now, durable on return. `ReadOnlyMountError` on a read-only mount |
| `get(path).pull()` | Commit, then switch to the latest version. `VolumeBusyError` with `.holders` while files are open |
| `get(path).info()` | Mount state and uncommitted bytes |

## Browsers

`client.browsers` manages headless Chromium browsers with persistent profiles. `create` and `resume` wait until CDP is ready, up to 260 seconds. See [browsers](../browsers.md).

```python
from playwright.sync_api import sync_playwright

browser = client.browsers.create(name="checkout-bot", idempotency_key="checkout-bot-1")
with sync_playwright() as p:
    pw = p.chromium.connect_over_cdp(browser["cdp_url"])
```

| `client.browsers` | |
|---|---|
| `create(name=, idle_timeout_minutes=, region=, idempotency_key=, profile_id=)` | Create a browser, signed in from a saved profile when `profile_id` is given. Returns it with `cdp_url` and `cdp_url_expires_at` |
| `list(limit=, offset=)` / `get(browser_id)` | One page `{rows, total, has_more}`, or one browser. Neither returns a CDP URL |
| `pause(browser_id)` / `resume(browser_id)` | Pause, which closes every CDP connection. Resume returns a fresh `cdp_url` |
| `cdp_url(browser_id, ttl_seconds=, rotate=)` | Mint `{cdp_url, expires_at}`. `rotate` invalidates every earlier URL |
| `delete(browser_id)` | Delete the browser and its profile permanently |
| `save_profile(browser_id, profile_id)` | Overwrite a saved profile with this browser's cookies and localStorage |
| `profiles.create(name)` / `profiles.list(limit=, offset=)` / `profiles.get(profile_id)` / `profiles.delete(profile_id)` | Manage [saved profiles](../browsers.md#saved-profiles). Reads return counts and origins, never values |
| `profiles.upload(profile_id, state)` / `profiles.download(profile_id)` | Replace or read the state as Playwright `storageState` JSON |

## Templates

`Template` builds a custom image. Use it inline in `create(image=...)`, or build a named template. See [templates](../templates.md).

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

Start from `from_image()`, or a shortcut for Python, Node, Bun, Ubuntu, Debian, or Alpine. Chain steps for packages, files, env, workdir, user, and entrypoint. See the [declarative builder](../declarative-builder.md).

`build()` waits until the build finishes. Pass `wait_ms=0` to return at once and poll later.

## Spend a secret without holding it

`client.secrets` stores an organization credential. The egress proxy writes it into requests to the hosts you allow, and the sandbox never holds the value. See [Secrets](../secrets.md) for examples and how to choose the allowed hosts.

| `client.secrets` | |
|---|---|
| `create(name, value, *, allow, headers, description=None, on_echo=None)` | Store a credential. Returns metadata. For [placeholder mode](../secrets.md#use-placeholder-mode), send `"mode": "placeholder"` with `client.request("POST", "/v1/secrets", json=…)` |
| `list(limit?, cursor?)` | `{items, total, cursor}` |
| `get(id)` | Metadata and the secret's live bindings |
| `update(id, description?, allow?, headers?, on_echo?)` | Edit metadata or routing |
| `rotate(id, value)` | New value, same bindings. Bound sandboxes are not recreated |
| `delete(id)` | Revoke every binding and erase the value |
| `bind(sandbox_id, secret, alias=…)` | Let one sandbox spend it |
| `unbind(binding_id)` | Revoke one binding |

| On a sandbox | |
|---|---|
| `sandboxes.create(…, secrets=[...])` | Attach up to 16 at create. Entries are `"name"` or `{"secret": …, "alias": …, "header": …}`. `alias` names a placeholder-mode secret's variable |
| `sbx.secrets.list()` | What the sandbox carries, and whether each is `armed`, `arming`, or `unavailable` |
| `sbx.secrets.set([...])` | Replace the attached set. Sending the same set again does nothing |
| `sbx.secrets.detach(alias)` | Drop one by its alias |

## Other client methods

| Method | |
|---|---|
| `client.webhooks` | `create` / `list` / `update` / `delete` / `test` / `deliveries` / `retry_delivery`. See [webhooks](../webhooks.md) |
| `client.templates` | `list` / `get` / `delete`. The async client adds `build`. See [templates](../templates.md) |
| `client.regions.list()` | Regions your organization can use |
| `client.me()` | Identity and role of the current API key |
| `client.health.check()` | API health, `{status, ts}` |
| `client.request(method, path, ...)` | Call any endpoint, with typed errors and timeouts |
| `client.close()` | Close the HTTP client |

API keys, audit, and billing have no typed wrapper. Call `client.request()` with routes from the [API reference](/docs/api). The [terminal](../terminal.md) is a raw WebSocket.

## Errors

Every SDK exception subclasses `PlatinumError`. It carries `.status`, `.body`, and `.code` (the API's error code, also in `str(err)`).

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

Branch on `.code` for conflict detail, for example `sandbox_not_running`.

The SDK retries a `429` or `503`, and a `502` or `504` on a GET or DELETE, up to 3 times. It backs off and honors `Retry-After`. `Platinum(retries=0)` turns retries off. A `RateLimitError` means the retries ran out.

| Error | Raised when |
|---|---|
| `ValidationError` | The request is invalid |
| `AuthenticationError` | The API key is missing, invalid, or revoked |
| `ForbiddenError` | The API key lacks the scope for that call |
| `NotFoundError` | The sandbox or template does not exist |
| `ConflictError` | The resource is in the wrong state for the call |
| `RateLimitError` | Too many requests. Back off with `.retry_after_seconds` |
| `ServerError` | The API failed |
| `PlatinumTimeoutError` | A client deadline or a wait helper expired |
| `PlatinumConnectionError` | The connection failed. The original error is on `__cause__` |

Volume calls raise subclasses keyed on `.code`: `VolumeNotFoundError` (a `NotFoundError`), `VolumeExistsError`, `VolumeBusyError` (with `.holders` and `.mounts`), `ReadOnlyMountError` (all `ConflictError`), `QuotaExceededError` (a `ForbiddenError`, with `.limit` and `.max`), and `CommitFailedError` (a `ServerError`, always safe to retry). See [volume errors](../volumes.md#errors).

## Use with agent frameworks

Optional extras run other frameworks' agent tools in Platinum sandboxes:

| Framework | Install | Guide |
|---|---|---|
| OpenAI Agents SDK | `pip install 'platinum-sdk[openai-agents]'` | [OpenAI Agents SDK](openai-agents.md) |
| LangChain Deep Agents | `pip install 'platinum-sdk[deepagents]'` | [LangChain Deep Agents](deepagents.md) |
| Pydantic AI | `pip install 'platinum-sdk[pydantic-ai]' pydantic-ai-harness` | [Pydantic AI](pydantic-ai.md) |
| Google ADK | `pip install 'platinum-sdk[adk]'` | [Google ADK](adk.md) |
