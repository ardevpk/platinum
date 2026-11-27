---
icon: ArrowRightLeft
title: Migrate from Modal
description: Map Modal sandbox calls to Platinum, port Modal Image builds to templates, and see what behaves differently.
---

Port code that uses Modal Sandboxes, from Modal's Python or JavaScript SDK, to Platinum. This page maps each Modal call to its Platinum equivalent and lists what behaves differently.

## Install the SDK

Install the Platinum SDK in place of the `modal` package.

```ts
npm install @platinum-dev/sdk
```

```python
pip install "platinum-sdk>=0.7"
```

```bash
npm install -g @platinum-dev/cli
```

```curl
# Nothing to install. Send requests to $PT_API_URL with your API key.
```

## Authenticate

Modal reads `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET`. Platinum reads one API key from `PT_TOKEN`. Create a key in the [dashboard](https://www.platinum.dev/dashboard#apikeys) or with `pt login`. See [API keys](api-keys.md).

```bash
export PT_TOKEN=pt_live_…
export PT_API_URL=https://api.platinum.dev
```

With `PT_TOKEN` set, `new Platinum()` and `Platinum()` need no arguments. `new Platinum()` replaces `new ModalClient()`. Platinum has no App, so drop `modal.App.lookup()`. A sandbox belongs to the organization of your API key.

## Map Modal calls to Platinum

In the table, `create` is `client.sandboxes.create`, `sbx` is a sandbox handle, and `p` is a managed process.

| Modal | Platinum TypeScript | Platinum Python |
|---|---|---|
| [`modal.App.lookup(name, create_if_missing=True)`](https://modal.com/docs/guide/sandboxes) | No App. `new Platinum()` | No App. `Platinum()` |
| [`Sandbox.create(app=app, image=...)` / `modal.sandboxes.create(app, image)`](https://modal.com/docs/sdk/py/latest/Sandbox) | [`create({ template: "my-agent" }, { waitForRunning: true })`](sandboxes.md#create), or `{ image: builder }` | `create(template="my-agent", wait_for_running=True)`, or `image=builder` |
| [`cpu=1.0, memory=2048`](https://modal.com/docs/guide/sandbox-resources) | `create({ cpu: 2, ram_mb: 2048 })` | `create(cpu=2, ram_mb=2048)` |
| [`env={...}` or `Secret.from_dict({...})`](https://modal.com/docs/sdk/py/latest/Sandbox) | `create({ env: { KEY: "value" } })` | `create(env={"KEY": "value"})` |
| [`region=`](https://modal.com/docs/sdk/py/latest/Sandbox) | [`create({ region: "eu-west" })`](regions.md#select-a-region-at-create) | `create(region="eu-west")` |
| [`Sandbox.from_id(id)` / `modal.sandboxes.fromId(id)`](https://modal.com/docs/guide/sandboxes) | [`client.sandboxes.connect(id)`](sandboxes.md#get) | `client.sandboxes.connect(id)` |
| [`Sandbox.from_name(app, name)`](https://modal.com/docs/guide/sandboxes) | No lookup by name. See [Differences](#differences). | No lookup by name |
| [`Sandbox.list(app_id=...)`](https://modal.com/docs/sdk/py/latest/Sandbox) | [`client.sandboxes.list({ state: "running" })`](sandboxes.md#list) | `client.sandboxes.list(state="running")` |
| [`sb.exec("python", "-c", code)`, then `p.stdout.read()`, `p.returncode`](https://modal.com/docs/guide/sandbox-spawn) | [`r = await sbx.exec(["python3", "-c", code])`](exec.md#run-a-command), then `r.stdout`, `r.exit_code` | `r = sbx.exec(["python3", "-c", code])`, then `r.stdout`, `r.exit_code` |
| [`sb.exec(..., workdir=, env=, timeout=)`](https://modal.com/docs/sdk/py/latest/Sandbox) | [`sbx.process.start({ cmd, cwd, env, timeoutMs })`](processes.md) | `sbx.process.start(cmd, cwd=..., env=..., timeout_ms=...)` |
| [`for line in p.stdout`](https://modal.com/docs/guide/sandbox-spawn) | `for await (const ev of p.stream())` | `for ev in p.stream():` |
| [`p.stdin.write(data)`, `p.stdin.write_eof()`](https://modal.com/docs/guide/sandbox-spawn) | `p.stdin(data)`, `p.closeStdin()` | `p.stdin(data)`, `p.close_stdin()` |
| [`write_text(data, path)` · `read_text(path)` · `read_bytes(path)`](https://modal.com/docs/guide/sandbox-files) | [`sbx.files.write(path, data)` · `sbx.files.read(path)`](filesystem.md#read-and-write) | `sbx.files.write(path, data)` · `sbx.files.read(path)` |
| [`copy_from_local` · `copy_to_local`](https://modal.com/docs/guide/sandbox-files) | `files.write` and `files.read` with local bytes, or `pt sandbox cp` | Same |
| [`list_files` · `make_directory` · `remove` · `stat`](https://modal.com/docs/sdk/py/latest/Sandbox) | [`files.list` · `files.mkdir` · `files.delete` · `files.stat`](filesystem.md) | Same |
| [`filesystem.watch(path)`](https://modal.com/docs/sdk/js/latest/Sandbox) | [`sbx.files.watch(path)`](filesystem.md#watch-for-changes) | `sbx.files.watch(path)` |
| [`encrypted_ports=[8000]`, `sb.tunnels()[8000].url`](https://modal.com/docs/guide/sandbox-networking) | [`create({ expose: [{ port: 8000 }] })`](networking.md#expose-ports-at-create), then `sbx.exposedUrl(8000)`. Later: `(await sbx.expose(8000)).url` | `create(expose=[{"port": 8000}])`, then `sbx.exposed_url(8000)`. Later: `sbx.expose(8000)["url"]` |
| [`unencrypted_ports=[port]`](https://modal.com/docs/guide/sandbox-networking) | [`sbx.expose(port, { protocol: "tcp" })`](networking.md#expose-a-raw-tcp-port) | `sbx.expose(port, protocol="tcp")` |
| [`block_network=True`](https://modal.com/docs/guide/sandbox-networking) | [`create({ allowInternetAccess: false })`](networking.md#block-internet-access) | `create(allow_internet_access=False)` |
| [`outbound_domain_allowlist` · `outbound_cidr_allowlist`](https://modal.com/docs/guide/sandbox-networking) | [`create({ network: { allowOut, denyOut } })`](networking.md#allow-only-some-destinations) | `create(network={"allow_out": ..., "deny_out": ...})` |
| [`timeout=`](https://modal.com/docs/guide/sandboxes) | No equivalent. See [Differences](#differences). | No equivalent |
| [`idle_timeout=`](https://modal.com/docs/guide/sandboxes) | [`create({ auto_stop_minutes: 15 })`](sandboxes.md#retention) | `create(auto_stop_minutes=15)` |
| [`sb.terminate()`](https://modal.com/docs/sdk/py/latest/Sandbox) | [`sbx.delete()`](sandboxes.md#delete) | `sbx.delete()` |
| [`sb.snapshot_filesystem()`, then `Sandbox.create(image=snapshot)`](https://modal.com/docs/guide/sandbox-snapshots) | [`sbx.snapshot()`, then `sbx.clone({ snapshotId })`](snapshots.md#clone-or-fork-a-sandbox) | `sbx.snapshot()`, then `sbx.clone(snapshot_id=...)` |
| [Memory snapshots](https://modal.com/docs/guide/sandbox-snapshots) | No new sandbox from memory. [`sbx.stop()` and `sbx.start()`](sandboxes.md#stop-and-start) keep memory for the same sandbox. | Same |
| [`Volume.from_name(name, create_if_missing=True)`](https://modal.com/docs/guide/volumes) | [`client.volumes.open(name)`](volumes.md#create-or-open-a-volume) | `client.volumes.open(name)` |
| [`volumes={"/data": vol}`](https://modal.com/docs/guide/volumes) | [`create({ volumes: { "/data": vol } })`](volumes.md#mount-volumes-when-you-create-a-sandbox) | `create(volumes={"/data": vol})` |
| [`vol.with_mount_options(sub_path=..., read_only=True)`](https://modal.com/docs/guide/volumes) | `vol.subdir(path)`, `vol.readOnly()` | `vol.subdir(path)`, `vol.read_only()` |
| [`sync /data`](https://modal.com/docs/guide/volumes) · [`sb.reload_volumes()`](https://modal.com/docs/sdk/py/latest/Sandbox) | [`sbx.volumes.get("/data").commit()` · `.pull()`](volumes.md#commit-and-pull) | Same |
| [`secrets=[modal.Secret.from_name(name)]`](https://modal.com/docs/guide/secrets) | [`create({ secrets: ["name"] })`](secrets.md) for an HTTP header credential. Else use `env`. | `create(secrets=["name"])` |
| [`set_tags(tags)`](https://modal.com/docs/guide/sandboxes) | `create({ metadata })`, at create only | `create(metadata={...})` |
| [`gpu="A100"`](https://modal.com/docs/guide/gpu) | Platinum has no GPU sandboxes. | Same |
| [`modal.Image` builders](https://modal.com/docs/sdk/py/latest/Image) | [`Template`](#templates) | `Template` |

## Create a sandbox, run a command, and delete it

Modal uses `App.lookup()`, `Sandbox.create()`, `sb.exec()`, and `sb.terminate()`.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum(); // reads PT_TOKEN and PT_API_URL
const sbx = await client.sandboxes.create({ template: "pt-base" }, { waitForRunning: true });
const r = await sbx.exec(["python3", "-c", "print(2+2)"]);
console.log(r.exit_code, r.stdout);
await sbx.delete();
```

```python
from platinum import Platinum

client = Platinum()  # reads PT_TOKEN and PT_API_URL
sbx = client.sandboxes.create(template="pt-base", wait_for_running=True)
r = sbx.exec(["python3", "-c", "print(2+2)"])
print(r.exit_code, r.stdout)
sbx.delete()
```

```bash
SBX=$(pt sandbox create -t pt-base -q)
pt sandbox exec $SBX 'python3 -c "print(2+2)"'
pt sandbox rm $SBX
```

```curl
SBX=$(curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base"}' | jq -r .id)
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/exec" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"cmd":["python3","-c","print(2+2)"]}' | jq -r .result.stdout
curl -sS -X DELETE "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN"
```

`exec` takes one argv array, or one string that runs with `sh -c`. It returns when the command exits, so you need no `wait()`.

## Stream a long command

Modal reads `p.stdout` line by line, then calls `p.wait()`. On Platinum, start a managed process.

```ts
const p = await sbx.process.start({
  cmd: "for i in 1 2 3; do echo step $i; sleep 10; done",
  cwd: "/tmp",
  env: { LOG_LEVEL: "info" },
});
for await (const ev of p.stream()) {
  if (ev.type === "stdout") process.stdout.write(ev.text);
}
const done = await p.wait();
console.log(done.exit_code);
```

```python
p = sbx.process.start("for i in 1 2 3; do echo step $i; sleep 10; done",
                      cwd="/tmp", env={"LOG_LEVEL": "info"})
for ev in p.stream():
    if ev.type == "stdout":
        print(ev.data, end="")
done = p.wait(timeout_ms=600_000)
print(done.exit_code)
```

```bash
# No dedicated CLI command for managed processes. Use the API passthrough.
H=$(pt api POST /v1/sandboxes/$SBX/processes \
  -d '{"cmd":"for i in 1 2 3; do echo step $i; sleep 10; done","cwd":"/tmp","env":{"LOG_LEVEL":"info"}}' | jq -r .handle)
pt api /v1/sandboxes/$SBX/processes/$H --query "wait_ms=55000" | jq .exit_code
pt api /v1/sandboxes/$SBX/processes/$H/logs | jq -r .stdout
```

```curl
H=$(curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/processes" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"cmd":"for i in 1 2 3; do echo step $i; sleep 10; done","cwd":"/tmp","env":{"LOG_LEVEL":"info"}}' \
  | jq -r .handle)
curl -sS "$PT_API_URL/v1/sandboxes/$SBX/processes/$H?wait_ms=55000" \
  -H "Authorization: Bearer $PT_TOKEN" | jq .exit_code
curl -sS "$PT_API_URL/v1/sandboxes/$SBX/processes/$H/logs" \
  -H "Authorization: Bearer $PT_TOKEN" | jq -r .stdout
```

A managed process has no deadline unless you set `timeoutMs` (`timeout_ms` in Python). It keeps the last 256 KiB of each stream, so read its output while it runs. In Python, `wait()` gives up after 5 minutes by default and leaves the process running.

## Templates

A Modal `Image` is a chain of build steps in code. A Platinum template is an image plus default CPU, RAM, and disk. Platinum has no Dockerfile build. For `Image.from_dockerfile()`, build the image, push it to a registry, and build a template from it.

### Build from an image

Use this when your Modal code calls `Image.from_registry(tag)`. Pin the tag: the build rejects floating tags such as `latest`.

```ts
import { Platinum, Template } from "@platinum-dev/sdk";

const client = new Platinum();
const tpl = await Template.fromImage("ubuntu:24.04")
  .build(client, { name: "my-agent", default_cpu: 2, default_ram_mb: 1024 });
```

```python
from platinum import Platinum, Template

client = Platinum()
tpl = Template.from_image("ubuntu:24.04").build(
    client, "my-agent", default_cpu=2, default_ram_mb=1024)
```

```bash
pt template build my-agent --image ubuntu:24.04 --cpu 2 --ram 1024 --wait
```

```curl
curl -X POST "$PT_API_URL/v1/templates/from-image" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"my-agent","image":"ubuntu:24.04","default_cpu":2,"default_ram_mb":1024}'
```

The image's own `CMD` or `ENTRYPOINT` runs at boot. See [Build from an image](templates.md#build-from-an-image).

### Translate the Image chain into steps

Write each Modal `Image` method as a [declarative builder](declarative-builder.md) step.

| Modal | Platinum step (TypeScript / Python) |
|---|---|
| [`Image.from_registry(tag)` / `modal.images.fromRegistry(tag)`](https://modal.com/docs/guide/existing-images) | `Template.fromImage(ref)` / `Template.from_image(ref)` |
| [`Image.debian_slim(python_version="3.13")`](https://modal.com/docs/sdk/py/latest/Image) | `Template.fromPythonImage("3.13-slim")` / `Template.from_python_image("3.13-slim")` |
| [`.pip_install(...)`, `.uv_pip_install(...)`](https://modal.com/docs/guide/images) | `.pipInstall([...])` / `.pip_install([...])` |
| [`.apt_install(...)`](https://modal.com/docs/guide/images) | `.aptInstall([...])` / `.apt_install([...])` |
| [`.run_commands(cmd, ...)`](https://modal.com/docs/guide/images) | `.runCmd(cmd)` / `.run_cmd(cmd)`, one call per command |
| [`.env({"KEY": "value"})`](https://modal.com/docs/guide/images) | `.env("KEY", "value")`, one call per variable |
| [`.workdir(path)`](https://modal.com/docs/sdk/py/latest/Image) | `.workdir(path)`. Later steps run there. Commands in the sandbox still start in `/`. |
| [`.add_local_file(local, remote, copy=True)`](https://modal.com/docs/sdk/py/latest/Image) | `.copy(local, remote)`, up to 256 KiB per file |
| [`.add_local_dir(...)`](https://modal.com/docs/guide/images) | No step. Write the files after create, or keep them on a [volume](volumes.md). |
| [`.entrypoint([...])`, `.cmd([...])`](https://modal.com/docs/sdk/py/latest/Image) | `.entrypoint(cmd)`, one command string |
| [`.run_function(fn)`](https://modal.com/docs/guide/images) | No step. Run a script with `.runCmd()` / `.run_cmd()`. |
| [`.dockerfile_commands(...)`, `Image.from_dockerfile(path)`](https://modal.com/docs/sdk/py/latest/Image) | No Dockerfile parser. Push the image to a registry and [build from it](#build-from-an-image). |
| [`runtime="vm"` to run `dockerd`](https://modal.com/docs/guide/sandboxes) | `.containerRuntime()` / `.container_runtime()` |
| [`Image.from_name(name)`](https://modal.com/docs/sdk/py/latest/Image) | `template: "name"` at create |
| [`image.build(app)`](https://modal.com/docs/sdk/py/latest/Image) | `.build(client, { name })` / `.build(client, name)` |

This Modal image:

```python
image = (
    modal.Image.debian_slim(python_version="3.13")
    .apt_install("git", "curl")
    .uv_pip_install("pandas", "requests")
    .env({"LOG_LEVEL": "info"})
    .workdir("/app")
)
```

becomes this step chain:

```ts
import { Platinum, Template } from "@platinum-dev/sdk";

const client = new Platinum();
const tpl = await Template.fromPythonImage("3.13-slim")
  .aptInstall(["git", "curl"])
  .pipInstall(["pandas", "requests"])
  .env("LOG_LEVEL", "info")
  .workdir("/app")
  .build(client, { name: "my-agent", default_cpu: 2, default_ram_mb: 1024 });
if (tpl.state === "failed") throw new Error(tpl.build_logs);
```

```python
from platinum import Platinum, Template

client = Platinum()
tpl = (Template.from_python_image("3.13-slim")
       .apt_install(["git", "curl"])
       .pip_install(["pandas", "requests"])
       .env("LOG_LEVEL", "info")
       .workdir("/app")
       .build(client, "my-agent", default_cpu=2, default_ram_mb=1024))
if tpl["state"] == "failed":
    raise RuntimeError(tpl["build_logs"])
```

A failed build does not throw. Check `state` before you use the template. Once it is `ready`, create sandboxes with `template: "my-agent"`. The REST and CLI forms of a step chain are in the [declarative builder](declarative-builder.md) reference.

### Build inline at create

Modal builds an `Image` when `Sandbox.create()` first uses it. To keep that pattern, pass the step chain as `image` at create: `client.sandboxes.create({ image })`. An identical spec reuses the cached build. An inline build must finish within 240 s, so build a named template for a large image. See [Build inline at sandbox create](declarative-builder.md#build-inline-at-sandbox-create).

## Differences

> **Warning:** a Platinum sandbox has no lifetime deadline, so it does not end when Modal's `timeout` would. Modal's `timeout` defaults to 5 minutes, up to 24 hours. A stopped sandbox still bills disk. Delete sandboxes you no longer need, or set `auto_stop_minutes` and `auto_delete_days` at create. See [Retention](sandboxes.md#retention).

| Area | Modal | Platinum |
|---|---|---|
| Idle | `idle_timeout` terminates the sandbox. | `auto_stop_minutes` stops it and keeps memory where it can. A [preview URL](networking.md#use-preview-urls) request or `start()` brings it back. |
| Apps | Each sandbox belongs to an App. | No App. Group sandboxes with [`parent_id`](sandboxes.md#parent-and-child-sandboxes) at create. |
| Entrypoint | `Sandbox.create("cmd", ...)` runs a command and finishes when it exits. | Create takes no command. For one job, start a [managed process](processes.md) and `wait()` for it. |
| Names | `Sandbox.from_name()` finds a sandbox. | `name` is a label. The SDKs and API take an id. The `pt` CLI accepts a name. |
| Tags | `set_tags()` works at any time and filters `list()`. | `metadata` (up to 16 KiB) is set at create. `list` has no metadata filter. |
| Readiness | `wait_until_ready()` waits for your app. | `running` means booted. Poll your app's health check with `exec`. |
| Commands | `exec` has no deadline and takes `workdir`, `env`, and `secrets`. | `exec` times out after 30 s by default, about 85 s at most, and takes none of those. Use a managed process. |
| CPU | `cpu` counts physical cores, 2 vCPUs each, and can be fractional. | `cpu` counts whole vCPUs: Modal `cpu=1.0` is `cpu: 2`. |
| Files | `write_text(data, path)` puts the data first. Reads go up to 5 GB. | `files.write(path, data)` puts the path first. A write is at most 100 MiB. A read is at most 256 MiB. See [Limits](filesystem.md#limits). |
| Public URL | Anyone with a tunnel URL reaches the port. | `expose()` adds a token that expires after 1 day. `public: true` drops it. |
| Snapshots | Filesystem snapshots expire after 30 days by default. Memory snapshots restore into a new sandbox. | Disk only, kept until you delete them. Clones cold-boot with an empty `/tmp`. Only stop and start keep memory. See [Compare what survives what](snapshots.md#compare-what-survives-what). |
| Directory snapshots | `snapshot_directory()` copies one directory. | Keep the directory on a [volume](volumes.md). |
| Secrets | A Secret becomes environment variables. | A [secret](secrets.md#know-what-a-secret-can-carry) never enters the sandbox. It is written into HTTP headers for exact hosts. Use `env` for values code must read. |
| Volumes | Changes commit in the background. | Each mount is a private copy. It commits about every 5 s, on `sync`, and at stop. `pull()` brings in other commits. Snapshots and forks skip volumes. |
| Templates | `from_registry()` takes registry credentials. | Tags must be pinned. No build field carries registry credentials. |
| Billing | Per physical core and per GiB, per second. | Per vCPU and per GiB, per second while running. A stopped sandbox bills disk and snapshots. See [Billing](billing.md). |

## Next steps

- [Sandboxes](sandboxes.md): lifecycle, retention, stop and start
- [Managed processes](processes.md): servers, builds, and long-running work
- [Volumes](volumes.md), [Secrets](secrets.md), and [Networking](networking.md)
- [Templates](templates.md) and the [declarative builder](declarative-builder.md)
