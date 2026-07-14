---
icon: Package
title: SDKs & CLI
description: TypeScript SDK, Python SDK, and the pt command line — install, initialize, the full method reference, typed errors, and CLI usage.
---

Platinum ships three clients over the same REST API: the TypeScript SDK (`@platinum-dev/sdk`), the Python SDK (`platinum-sdk`, with a full async mirror), and the `pt` CLI (`@platinum-dev/cli`). The two SDKs have full API parity.

## Install

```bash
npm install @platinum-dev/sdk        # or: bun add @platinum-dev/sdk
```

```bash
pip install platinum-sdk             # import name: platinum; Python ≥ 3.9
```

```bash
npm install -g @platinum-dev/cli     # installs the `pt` binary
```

> **Warning:** `pip install platinum` (without `-sdk`) installs an unrelated
> third-party package from PyPI. The distribution name is `platinum-sdk`.

## Initialize the client

```ts
import { Platinum } from "@platinum-dev/sdk";

const dn = new Platinum({
  url: "https://api.platinum.dev",   // `url` and `apiUrl` both accepted
  token: process.env.PT_TOKEN,       // throws `missing_token` if absent
});
```

```python
from platinum import Platinum

dn = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")

# or as a context manager — closes the HTTP client on exit
with Platinum(token="pt_live_…", api_url="https://api.platinum.dev") as dn:
    ...
```

Both constructors fall back to the `PT_TOKEN` and `PT_API_URL` env vars. Without a token, TS throws a `PlatinumError` with code `missing_token`; Python raises `ValueError`. The Python keyword is `api_url` — `url=` raises `TypeError`. Sandbox objects are not context managers, and nothing auto-deletes sandboxes; call `sbx.delete()` yourself.

> **Warning:** if the URL is omitted and `PT_API_URL` is unset, both SDKs
> silently fall back to `http://127.0.0.1:3000`. Set the URL explicitly outside dev.

## Run the core workflow

Create, execute, expose, delete:

```ts
const sbx = await dn.sandboxes.create({ template: "pt-base", ram_mb: 512 });
await sbx.waitRunning();                          // throws after 30 s or on a terminal state

const r = await sbx.exec(["python3", "-c", "print(2+2)"]);
console.log(r.stdout, r.exit_code);

const { url } = await sbx.expose(8000);           // private preview URL
await sbx.delete();
```

```python
sbx = dn.sandboxes.create(template="pt-base", ram_mb=512)
sbx.wait_running()                                # raises after 30 s or on a terminal state

r = sbx.exec(["python3", "-c", "print(2+2)"])
print(r.stdout, r.exit_code)

url = sbx.expose(8000)["url"]                     # private preview URL
sbx.delete()
```

To skip the poll loop, pass `waitForRunning: true` (Python: `wait_for_running=True`) to `create` — the server holds the request until `state=running`. Combine it with inline `expose: [{ port: 8000 }]` (max 8 ports) to get a reachable URL in one round-trip; without the wait, `sbx.exposed` stays empty and `exposedUrl(port)` returns `null`/`None`. A `ram_mb` above 32768 fails validation with `400` before any template lookup.

## Method reference

One row per operation. Collection methods hang off the client (`dn`); sandbox methods off the handle (`sbx`). Python mirrors TypeScript in snake_case, so only naming differences are spelled out.

### Sandboxes

| Operation | TypeScript | Python | HTTP |
|---|---|---|---|
| Create (returns handle) | `dn.sandboxes.create(spec, { waitForRunning?, waitTimeoutMs? })` | `dn.sandboxes.create(**spec, wait_for_running=…)` | `POST /v1/sandboxes` |
| Get row | `dn.sandboxes.get(id)` | `dn.sandboxes.get(id)` | `GET /v1/sandboxes/:id` |
| Attach to existing (returns handle) | `dn.sandboxes.connect(id)` | `dn.sandboxes.connect(id)` | `GET /v1/sandboxes/:id` |
| List → `{ rows, total, has_more }` | `dn.sandboxes.list({ limit, offset, state })` | `dn.sandboxes.list(limit=, offset=, state=)` | `GET /v1/sandboxes` |
| Iterate all pages | `dn.sandboxes.iterate({ state, pageSize })` | `dn.sandboxes.iter(state=, page_size=)` | `GET /v1/sandboxes` |
| Rename (`null`/`None` clears; 409 if taken) | `dn.sandboxes.rename(id, name)` | `dn.sandboxes.rename(id, name)` | `PATCH /v1/sandboxes/:id` |
| Delete | `dn.sandboxes.delete(id)` / `sbx.delete()` | same | `DELETE /v1/sandboxes/:id` |

### Lifecycle & persistence

| Operation | TypeScript | Python | HTTP |
|---|---|---|---|
| Re-fetch full row | `sbx.refresh()` | `sbx.refresh()` | `GET /v1/sandboxes/:id` |
| Wait for `running` (30 s default) | `sbx.waitRunning()` | `sbx.wait_running(timeout=30.0)` | polls `GET` |
| Wait for any state | `sbx.waitState(state)` | `sbx.wait_state(target)` | polls `GET` |
| Pause / resume | `sbx.pause()` / `sbx.resume()` | same | `POST …/pause`, `…/resume` |
| Stop / start | `sbx.stop({ waitForStopped? })` / `sbx.start({ waitForRunning? })` | `sbx.stop(wait_for_stopped=)` / `sbx.start(wait_for_running=)` | `POST …/stop`, `…/start` |
| Fork into a new sandbox | `sbx.fork()` | `sbx.fork()` | `POST …/fork` |
| Snapshot | `sbx.snapshot({ scrub_env?, clear_tmp?, clear_ssh_keys? })` | `sbx.snapshot(name=, scrub_env=, …)` | `POST …/snapshot` |
| List / delete snapshots | `sbx.listSnapshots()` / `sbx.deleteSnapshot(id)` | `sbx.list_snapshots()` / `sbx.delete_snapshot(id)` | `GET …/snapshots`, `DELETE …/snapshots/:sid` |
| Restore from snapshot | `sbx.restore({ snapshotId? })` | `sbx.restore(snapshot_id=)` | `POST …/restore` |
| Clone from snapshot | `sbx.clone({ snapshotId? })` | `sbx.clone(snapshot_id=)` | `POST …/clone` |
| Archive / backup | `sbx.archive()` / `sbx.backup()` | same | `POST …/archive`, `…/backup` |
| Restore from backup | `sbx.restoreFromBackup()` | `sbx.restore_from_backup()` | `POST …/restore-from-backup` |
| Resize CPU/RAM/disk | `sbx.resize(spec)` | `sbx.resize(cpu=, ram_mb=, …)` | `POST …/resize` |
| Kill (alias for delete) | `sbx.kill()` | `sbx.kill()` | `DELETE /v1/sandboxes/:id` |

`fork()` returns `{ id, forked_from, snapshot_id, state, snapshot_size_bytes?, snapshot_took_ms? }`. `snapshot()` returns `size_bytes`/`took_ms` when the fast path completes; on the slow path (202) it returns `state: "in_progress"` instead. `waitRunning` throws immediately when the sandbox enters a terminal state.

### Exec

| Operation | TypeScript | Python | HTTP |
|---|---|---|---|
| Run command (string or argv) | `sbx.exec(cmd, { timeoutMs })` | `sbx.exec(cmd, timeout_ms=30_000)` | `POST …/exec` |
| Shell shorthand (`sh -c`) | `sbx.sh(script)` | `sbx.sh(script)` | `POST …/exec` |
| Language runner | `sbx.runCode(code, { lang, timeoutMs })` | `sbx.run_code(code, lang=)` | `POST …/run-code` |

All three return `ExecResult { stdout, stderr, exit_code, error?, duration_ms? }`. Chain `.check()` to raise on nonzero exit: `sbx.sh("make test").check()`.

### Files

Guest-filesystem access on `sbx.files` (Python names identical):

| Operation | TypeScript | HTTP |
|---|---|---|
| Read / write | `files.read(path)` / `files.write(path, body)` | `GET`/`PUT …/files` |
| Delete | `files.delete(path, { recurse })` | `DELETE …/files` |
| Exists / stat | `files.exists(path)` / `files.stat(path)` | `GET …/files/stat` |
| List directory | `files.list(path)` | `GET …/files/list` |
| Make directory | `files.mkdir(path)` | `POST …/files/mkdir` |
| Find by glob | `files.find(path, pattern)` | `GET …/files/find` |
| Content search | `files.grep(path, pattern)` | `GET …/files/grep` |
| Search & replace | `files.replace(path, find, replace)` | `POST …/files/replace` |
| Watch for changes (SSE iterator: `ready`\|`change`\|`heartbeat`) | `files.watch(path)` | `GET …/files/watch` |

### Share

Bulk transfer over virtio-fs on `sbx.share` — works while the sandbox is paused. I/O calls default to a 5-minute timeout.

| Operation | TypeScript | HTTP |
|---|---|---|
| Mount info (includes `max_put_bytes`) | `share.info()` | `GET …/share/info` |
| List / stat | `share.list(path)` / `share.stat(path)` | `GET …/share/list`, `…/share/stat` |
| Download / upload | `share.get(path)` / `share.put(path, body)` | `GET …/share/get`, `POST …/share/put` |
| Make directory | `share.mkdir(path)` | `POST …/share/mkdir` |
| Delete | `share.delete(path, { recursive })` | `DELETE …/share/delete` |

Size limits, path rules, and failure modes for both surfaces live in [exec-files.md](exec-files.md).

### Networking & metrics

| Operation | TypeScript | Python | HTTP |
|---|---|---|---|
| Expose a port | `sbx.expose(port, { public?, ttlSeconds? })` | `sbx.expose(port, public=, ttl_seconds=)` | `POST …/expose` |
| Unexpose | `sbx.unexpose(port)` | `sbx.unexpose(port)` | `DELETE …/expose/:port` |
| Revoke a leaked preview token | `sbx.revokeExposeToken(token, reason?)` | `sbx.revoke_expose_token(token)` | `POST …/expose/revoke` |
| Set egress policy | `sbx.setEgressPolicy({ mode, cidrs })` | `sbx.set_egress_policy(mode, cidrs)` | `POST …/egress-policy` |
| Add SSH keys | `sbx.addSshKeys(keys)` | `sbx.add_ssh_keys(keys)` | `POST …/ssh-keys` |
| Exposed URL for a port (local accessor) | `sbx.exposedUrl(port)` | `sbx.exposed_url(port)` | — |
| Live metrics | `sbx.metrics()` | `sbx.metrics()` | `GET …/metrics` |
| Usage since timestamp | `sbx.usage({ sinceMs })` | `sbx.usage(since_ms=)` | `GET …/usage` |

### Templates & builder

| Operation | TypeScript | Python | HTTP |
|---|---|---|---|
| List / get / delete templates | `dn.templates.list()` / `.get(id)` / `.delete(id)` | same | `GET`/`GET`/`DELETE /v1/templates(/:id)` |
| Builder factories | `Template.fromImage`, `fromPythonImage`, `fromNodeImage`, `fromBunImage`, `fromUbuntuImage`, `fromDebianImage`, `fromAlpineImage` | `Template.from_image`, `from_python_image`, … | — |
| Builder steps | `.env .workdir .user .runCmd .pipInstall .npmInstall .aptInstall .copy .entrypoint .readyCmd` | snake_case | — |
| Build a named template | `tpl.build(dn, { name, version?, size_mb?, wait_ms? })` | `tpl.build(dn, name, version=…)` | `POST /v1/templates/from-spec` + polls |

```ts
import { Template } from "@platinum-dev/sdk";

const tpl = await Template.fromPythonImage("3.13-slim")
  .pipInstall(["pandas", "fastapi"])
  .build(dn, { name: "my-agent" });

const sbx = await dn.sandboxes.create({ template: tpl.id });
```

```python
from platinum import Template

tpl = Template.from_python_image("3.13-slim") \
    .pip_install(["pandas", "fastapi"]) \
    .build(dn, "my-agent")

sbx = dn.sandboxes.create(template=tpl["id"])
```

`copy()` inlines files up to 256 KiB. You can also skip the named build entirely: pass the builder as `image:` on `create` and the hashed spec dedupes across callers — identical steps are a cache hit. Full builder surface in [templates.md](templates.md).

### Webhooks

| Operation | TypeScript | Python | HTTP |
|---|---|---|---|
| Create / list | `dn.webhooks.create(spec)` / `.list()` | same | `POST`/`GET /v1/webhooks` |
| Update / delete | `.update(id, patch)` / `.delete(id)` | same | `PATCH`/`DELETE /v1/webhooks/:id` |
| Send test event | `.test(id)` | `.test(id)` | `POST /v1/webhooks/:id/test` |
| List deliveries | `.deliveries(id)` | `.deliveries(id)` | `GET /v1/webhooks/:id/deliveries` |
| Retry a delivery | `.retryDelivery(id, deliveryId)` | `.retry_delivery(id, delivery_id)` | `POST /v1/webhooks/:id/deliveries/:did/retry` |

### Volumes

Feature-gated: every route 404s when volumes are disabled on the deployment.

| Operation | TypeScript | Python | HTTP |
|---|---|---|---|
| Create / list | `dn.volumes.create(spec)` / `.list()` | same | `POST`/`GET /v1/volumes` |
| Get / delete | `.get(id)` / `.delete(id)` | same | `GET`/`DELETE /v1/volumes/:id` |
| Attach / detach | `.attach(id, sandboxId)` / `.detach(id)` | same | `POST /v1/volumes/:id/attach`, `…/detach` |

### Regions, health, identity

| Operation | TypeScript | Python | HTTP |
|---|---|---|---|
| List regions | `dn.regions.list()` | same | `GET /v1/regions` |
| API health | `dn.health.check()` | same | `GET /health` |
| Current bearer identity | `dn.me()` | `dn.me()` | `GET /v1/me` |

## Use async Python

`AsyncPlatinum` mirrors the sync client method-for-method, including files, share, and the builder:

```python
import asyncio
from platinum import AsyncPlatinum, Template

async def main():
    async with AsyncPlatinum(token="pt_live_…", api_url="https://api.platinum.dev") as dn:
        sbx = await dn.sandboxes.create(template="pt-base", wait_for_running=True)
        r = await sbx.exec(["python3", "-c", "print(2+2)"])
        print(r.stdout)
        await sbx.delete()

asyncio.run(main())
```

The one shape difference: async template builds go through the client — `tpl = await dn.templates.build(template, "my-agent")`.

## Handle errors

Both SDKs raise the same typed hierarchy; every class subclasses `PlatinumError`, which carries `status`, `body`, and `code`:

| Class | Status | Notes |
|---|---|---|
| `ValidationError` | 400 / 422 | body includes zod `issues` |
| `AuthenticationError` | 401 | |
| `ForbiddenError` | 403 | |
| `NotFoundError` | 404 | |
| `ConflictError` | 409 | e.g. duplicate sandbox name |
| `RateLimitError` | 429 | `retryAfterSeconds` / `retry_after_seconds` when the server sent it |
| `ServerError` | 5xx | |
| `PlatinumTimeoutError` | 0 | client-side timeout, including `waitRunning` |
| `PlatinumConnectionError` | 0 | transport failure |

```ts
import { NotFoundError, RateLimitError } from "@platinum-dev/sdk";

try {
  await dn.sandboxes.create({ template: "doesnt-exist" });
} catch (e) {
  if (e instanceof NotFoundError) console.log(e.status, e.body);
  if (e instanceof RateLimitError) console.log(e.retryAfterSeconds);
}
```

```python
from platinum import NotFoundError, RateLimitError

try:
    dn.sandboxes.create(template="doesnt-exist")
except NotFoundError as e:
    print(e.status, e.body)
except RateLimitError as e:
    print(e.retry_after_seconds)
```

Neither SDK retries anything automatically — not even 429. Retry policy is yours; `RateLimitError` gives you the server's hint.

Errors without an HTTP status — guest-exec `.check()` failures, terminal-state aborts, timeouts — carry `status = 0`. Code that only matches `e.status >= 400` misses them.

## Use the `pt` CLI

### Authenticate and configure

```bash
pt login                    # browser loopback flow; or: pt login --token pt_live_…
pt whoami
pt config set api_url https://api.platinum.dev
```

Config lives in `~/.config/platinum/config.toml` with named profiles (`--profile`). The token is stored in the OS keychain, falling back to a 0600 credentials file. `PLATINUM_API_KEY` always wins over the store (CI never touches disk); `PT_TOKEN` is honoured as a legacy env. URL precedence: `PLATINUM_API_URL`, then `PT_API_URL`, then the profile; default `https://api.platinum.dev`. Unauthenticated commands print `not authenticated … run \`pt login\`` and exit 1.

### Commands

```bash
pt login|logout|configure|whoami
pt config url|web|set|get|list
pt sandbox list|get|create|exec|wait|expose|open|cp|snapshot|snapshots|fork|clone|resize|metrics|stop|start|pause|resume|rm
pt sandbox fs ls|read|write|rm|mkdir|stat
pt template list|get|build|rm
pt volume list|get|create|rm
pt app list|get|create|deploy|deployments|rollback|logs|open|start|stop|restart|rm
pt key list|create|rm|scopes
pt webhook list|create|test|rm
pt api <method> <path>          # authenticated raw passthrough
pt open                         # dashboard in the browser
pt completion bash|zsh|fish
```

Global flags: `--profile`, `--api-url`, `-o/--output table|json|yaml`, `-q/--quiet`, `--no-input`, `--debug`. Volume and app commands print a friendly "feature isn't enabled" message when the deployment 404s them.

Behavior worth knowing:

```bash
pt sandbox create --template pt-base --ram 512        # waits for running by default (--no-wait, --timeout)
pt sandbox create --template pt-base --quiet          # bare id on stdout, for scripting
pt sandbox exec sbx_01K… 'python3 -c "print(2+2)"'    # one quoted command, wrapped in sh -c; exits with the guest exit code
pt sandbox cp ./data.csv sbx_01K…:/workspace/data.csv
pt sandbox expose sbx_01K… 8000                       # private URL only; no --public flag
pt template list -o json | jq '.[].id'
```

Anything the CLI doesn't wrap goes through the passthrough:

```bash
pt api GET /v1/audit
```

## Call unwrapped endpoints

Both SDKs expose the raw request primitive with base URL, bearer auth, JSON encoding, typed errors, and the timeout applied:

```ts
const events = await dn.request("GET", "/v1/audit");
```

```python
events = dn.request("GET", "/v1/audit")
```

The audit log is the one surface with no dedicated SDK or CLI wrapper — `request()` and `pt api` are the supported paths.

For other languages, generate a client from the OpenAPI spec:

```bash
openapi-generator-cli generate -i https://api.platinum.dev/openapi.json -g <lang>
```

## See also

- **[Quickstart](quickstart.md)** — end-to-end first sandbox
- **[Exec & files](exec-files.md)** — exec/files/share limits and failure modes
- **[Templates](templates.md)** — full declarative builder surface
- **[Agents](agents.md)** — the MCP server for LLM agents
- **[Webhooks](webhooks.md)** — event delivery and signature verification
