---
icon: ArrowRightLeft
title: Migrate from E2B
description: Map E2B SDK calls to Platinum, port E2B templates, and see what behaves differently.
---

Port code that uses `e2b` or `@e2b/code-interpreter` to Platinum. This page maps each E2B call to its Platinum equivalent and lists what behaves differently.

## Install the SDK

Install the Platinum SDK in place of the E2B packages.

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

E2B reads `E2B_API_KEY`. Platinum reads `PT_TOKEN`. Create a key in the [dashboard](https://www.platinum.dev/dashboard#apikeys) or with `pt login`. See [API keys](api-keys.md).

```bash
export PT_TOKEN=pt_live_…
export PT_API_URL=https://api.platinum.dev
```

With `PT_TOKEN` set, `new Platinum()` and `Platinum()` need no arguments. To pass the key in code, use `token` where E2B uses `apiKey` or `api_key`.

## Map E2B calls to Platinum

E2B creates a sandbox with a static `Sandbox.create()`. Platinum creates it through a client. In the table, `sbx` is the handle that `create` or `connect` returns.

| E2B | Platinum TypeScript | Platinum Python |
|---|---|---|
| [`Sandbox.create("my-tpl")`](https://docs.e2b.dev/template/quickstart) | [`client.sandboxes.create({ template: "my-tpl" }, { waitForRunning: true })`](sandboxes.md#create) | `client.sandboxes.create(template="my-tpl", wait_for_running=True)` |
| [`Sandbox.connect(id)`](https://docs.e2b.dev/sandbox/connect) | [`client.sandboxes.connect(id)`](sandboxes.md#get) | `client.sandboxes.connect(id)` |
| [`getInfo()` / `get_info()`](https://docs.e2b.dev/sandbox) | `client.sandboxes.get(id)` | `client.sandboxes.get(id)` |
| [`Sandbox.list()`](https://docs.e2b.dev/sandbox/list) | [`client.sandboxes.list({ state: "running" })`](sandboxes.md#list) | `client.sandboxes.list(state="running")` |
| [`commands.run(cmd)`](https://docs.e2b.dev/commands) | [`sbx.exec(cmd)`](exec.md#run-a-command) | `sbx.exec(cmd)` |
| [`commands.run(cmd, { background: true })`](https://docs.e2b.dev/commands/background), `wait()`, `kill()` | [`sbx.process.start({ cmd })`](processes.md), `p.wait()`, `p.kill()` | `sbx.process.start(cmd)`, `p.wait()`, `p.kill()` |
| [`runCode(code)` / `run_code(code)`](https://docs.e2b.dev/code-interpreting/analyze-data-with-ai) | [`sbx.runCode(code, { lang: "python" })`](exec.md#run-code) | `sbx.run_code(code, lang="python")` |
| [`files.read(path)` / `files.write(path, data)`](https://docs.e2b.dev/filesystem/read-write) | [`sbx.files.read(path)`](filesystem.md#read-and-write) (returns `Uint8Array`) / `sbx.files.write(path, data)` | `sbx.files.read(path)` (returns `bytes`) / `sbx.files.write(path, data)` |
| [`list` · `makeDir` · `remove` · `exists` · `getInfo`](https://docs.e2b.dev/sdk-reference/js-sdk/v2.63.0/sandbox-filesystem) | [`files.list` · `files.mkdir` · `files.delete` · `files.exists` · `files.stat`](filesystem.md#list-stat-mkdir) | Same names |
| [`watchDir(path, onEvent)`](https://docs.e2b.dev/sdk-reference/js-sdk/v2.63.0/sandbox-filesystem) | [`sbx.files.watch(path)`](filesystem.md#watch-for-changes) (async iterator) | `sbx.files.watch(path)` (generator) |
| [`getHost(port)` / `get_host(port)`](https://docs.e2b.dev/network/public-url) | [`(await sbx.expose(port)).url`](networking.md#expose-a-port-after-create) | `sbx.expose(port)["url"]` |
| [`timeoutMs` / `timeout` at create](https://docs.e2b.dev/sandbox) | [`client.sandboxes.create({ auto_stop_minutes: 15 })`](sandboxes.md#retention) | `client.sandboxes.create(auto_stop_minutes=15)` |
| [`setTimeout()` / `set_timeout()`](https://docs.e2b.dev/sandbox) | No equivalent. See [Differences](#differences). | No equivalent |
| [`pause()`](https://docs.e2b.dev/sandbox/persistence) | [`sbx.pause()`](sandboxes.md#stop-and-start) | `sbx.pause()` |
| [`Sandbox.connect(id)` on a paused sandbox](https://docs.e2b.dev/sandbox/persistence) | `sbx.start({ waitForRunning: true })` or `sbx.resume()` | `sbx.start(wait_for_running=True)` or `sbx.resume()` |
| [`kill()`](https://docs.e2b.dev/sandbox) | [`sbx.delete()`](sandboxes.md#delete) (alias `sbx.kill()`) | `sbx.delete()` (alias `sbx.kill()`) |
| [`Template().fromImage(ref)`](https://docs.e2b.dev/template/base-image), [`Template.build()`](https://docs.e2b.dev/template/quickstart) | [`Template.fromImage(ref).build(client, { name })`](#templates) | `Template.from_image(ref).build(client, name)` |
| [`envs` · `metadata` at create](https://docs.e2b.dev/sandbox/environment-variables) | [`client.sandboxes.create({ env, metadata })`](sandboxes.md#create) | `client.sandboxes.create(env={...}, metadata={...})` |
| [`allowInternetAccess: false`](https://docs.e2b.dev/network/internet-access) | [`client.sandboxes.create({ allowInternetAccess: false })`](networking.md#block-internet-access) | `client.sandboxes.create(allow_internet_access=False)` |
| [`network: { allowOut, denyOut }`](https://docs.e2b.dev/network/internet-access) | [`client.sandboxes.create({ network: { allowOut, denyOut } })`](networking.md#allow-only-some-destinations) | `client.sandboxes.create(network={"allow_out": ..., "deny_out": ...})` |

## Create a sandbox, run a command, and delete it

E2B uses `Sandbox.create()`, `sandbox.commands.run()`, and `sandbox.kill()`.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum(); // reads PT_TOKEN and PT_API_URL
const sbx = await client.sandboxes.create({ template: "pt-base" }, { waitForRunning: true });
const r = await sbx.exec("echo hello");
console.log(r.exit_code, r.stdout);
await sbx.delete();
```

```python
from platinum import Platinum

client = Platinum()  # reads PT_TOKEN and PT_API_URL
sbx = client.sandboxes.create(template="pt-base", wait_for_running=True)
r = sbx.exec("echo hello")
print(r.exit_code, r.stdout)
sbx.delete()
```

```bash
SBX=$(pt sandbox create -t pt-base -q)
pt sandbox exec $SBX 'echo hello'
pt sandbox rm $SBX
```

```curl
SBX=$(curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base"}' | jq -r .id)
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/exec" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"cmd":"echo hello"}' | jq -r .result.stdout
curl -sS -X DELETE "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN"
```

A string command runs with `sh -c`. An argv array runs without a shell.

## Stream a long process

E2B uses `sandbox.commands.run(cmd, { background: true, onStdout })`. On Platinum, start a managed process.

```ts
const p = await sbx.process.start({ cmd: "echo hello; sleep 10; echo world" });
for await (const ev of p.stream()) {
  if (ev.type === "stdout") process.stdout.write(ev.text);
  if (ev.type === "exit") break;
}
```

```python
p = sbx.process.start("echo hello; sleep 10; echo world")
for ev in p.stream():
    if ev.type == "stdout":
        print(ev.data, end="")
    if ev.type == "exit":
        break
```

```bash
# No dedicated CLI command for managed processes. Use the API passthrough.
H=$(pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd":"echo hello; sleep 10; echo world"}' | jq -r .handle)
pt api /v1/sandboxes/$SBX/processes/$H/logs | jq -r .stdout
```

```curl
H=$(curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/processes" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"cmd":"echo hello; sleep 10; echo world"}' | jq -r .handle)
curl -sS "$PT_API_URL/v1/sandboxes/$SBX/processes/$H/logs" \
  -H "Authorization: Bearer $PT_TOKEN" | jq -r .stdout
```

The process keeps running after `start` returns. A `logs` read returns the output so far.

## Templates

A Platinum template is an image plus default CPU, RAM, and disk. Platinum has no Dockerfile build. Use a prebuilt image from a registry, or translate the Dockerfile into builder steps.

### Build from an image

Use this when your `e2b.Dockerfile` already builds an image in a registry. Pin the tag: the build rejects floating tags such as `latest`.

```ts
import { Platinum, Template } from "@platinum-dev/sdk";

const client = new Platinum();
const tpl = await Template.fromImage("ghcr.io/acme/agent:1.4.0")
  .build(client, { name: "my-agent", default_cpu: 2, default_ram_mb: 1024 });
```

```python
from platinum import Platinum, Template

client = Platinum()
tpl = Template.from_image("ghcr.io/acme/agent:1.4.0").build(
    client, "my-agent", default_cpu=2, default_ram_mb=1024)
```

```bash
pt template build my-agent --image ghcr.io/acme/agent:1.4.0 --cpu 2 --ram 1024 --wait
```

```curl
curl -X POST "$PT_API_URL/v1/templates/from-image" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"my-agent","image":"ghcr.io/acme/agent:1.4.0","default_cpu":2,"default_ram_mb":1024}'
```

The image's own `CMD` or `ENTRYPOINT` runs at boot. See [Build from an image](templates.md#build-from-an-image).

### Translate the Dockerfile into steps

Use this when you have no registry. Write each instruction as a [declarative builder](declarative-builder.md) step.

| `e2b.Dockerfile` or E2B template | Platinum step (TypeScript / Python) |
|---|---|
| `FROM <image>` | `Template.fromImage(ref)` / `Template.from_image(ref)` |
| `RUN <cmd>` | `.runCmd(cmd)` / `.run_cmd(cmd)` |
| `ENV KEY=value` | `.env(key, value)` |
| `WORKDIR <path>` | `.workdir(path)`. Later steps run there. Commands in the sandbox still start in `/`. |
| `USER <user>` | `.user(user)` |
| `COPY <src> <dst>` | `.copy(src, dst)`, up to 256 KiB per file |
| `CMD`, `ENTRYPOINT`, or [`setStartCmd()`](https://docs.e2b.dev/template/start-ready-command) | `.entrypoint(cmd)` |
| [`setReadyCmd()`](https://docs.e2b.dev/template/start-ready-command) | `.readyCmd(cmd)` / `.ready_cmd(cmd)`. It does not gate boot. |
| [`cpuCount`, `memoryMB`](https://docs.e2b.dev/template/quickstart) | `default_cpu`, `default_ram_mb` in `build()` |
| `ADD`, `ARG` | No step. Fetch files with `.runCmd()` and write values inline. |

This `e2b.Dockerfile`:

```dockerfile
FROM python:3.13-slim
RUN pip install pandas requests
ENV LOG_LEVEL=info
WORKDIR /app
```

becomes this step chain:

```ts
import { Platinum, Template } from "@platinum-dev/sdk";

const client = new Platinum();
const tpl = await Template.fromImage("python:3.13-slim")
  .pipInstall(["pandas", "requests"])
  .env("LOG_LEVEL", "info")
  .workdir("/app")
  .build(client, { name: "my-agent", default_cpu: 2, default_ram_mb: 1024 });
if (tpl.state === "failed") throw new Error(tpl.build_logs);
```

```python
from platinum import Platinum, Template

client = Platinum()
tpl = (Template.from_image("python:3.13-slim")
       .pip_install(["pandas", "requests"])
       .env("LOG_LEVEL", "info")
       .workdir("/app")
       .build(client, "my-agent", default_cpu=2, default_ram_mb=1024))
if tpl["state"] == "failed":
    raise RuntimeError(tpl["build_logs"])
```

A failed build does not throw. Check `state` before you use the template. Once it is `ready`, create sandboxes with `template: "my-agent"`. The REST and CLI forms of a step chain are in the [declarative builder](declarative-builder.md) reference.

## Differences

> **Warning:** a Platinum sandbox has no lifetime deadline, and `setTimeout()` has no equivalent. A stopped sandbox still bills disk. Delete sandboxes you no longer need, or set `auto_stop_minutes` and `auto_delete_days` at create. See [Retention](sandboxes.md#retention).

| Area | E2B | Platinum |
|---|---|---|
| Reconnect | `Sandbox.connect()` resumes a paused sandbox. | `connect()` returns a handle only. Call `start()` or `resume()`, or send a request to a [preview URL](networking.md#use-preview-urls). |
| Pause | `pause()` saves files and memory. | `pause()` is an alias of `stop()`. It keeps memory where it can. The start response's `restore` says `memory` or `disk_only`. See [What a stop saved](sandboxes.md#what-a-stop-saved). |
| Command output | `onStdout` and `onStderr` stream output. | `exec` returns all output at exit. It times out after 30 s by default and waits about 85 s at most. A [managed process](processes.md) streams output and keeps the last 256 KiB of each stream. |
| Per-command options | `commands.run()` takes `envs`. | `exec` has no `cwd` or `env`. Use `cd /app && make`, or a managed process. |
| Default user | `user` | `root` |
| Code interpreter | `runCode()` keeps variables and returns rich results such as charts. | `runCode()` keeps no state. It returns `stdout`, `stderr`, and `exit_code`. Languages: `python`, `node`, `bash`, `sh`, if the template has them. |
| Files | `files.read()` returns text, bytes, a `Blob`, or a stream. `files.write([...])` writes many files. `files.rename()` renames. | `files.read()` returns bytes. Write one file per call. Rename with `mv` through `exec`. |
| Watch | `watchDir()` calls a callback. | `files.watch()` is best-effort, skips deletions, and ends after `maxSeconds`. |
| Signed file URLs | `uploadUrl()` and `downloadUrl()` | None. Use `files.write`, `files.read`, or `pt sandbox cp`. See [Limits](filesystem.md#limits). |
| Public URL | By default, anyone with the URL reaches the port. | `expose()` adds a token that expires after 1 day. Pass `public: true` to drop it. |
| Metadata | `Sandbox.list()` filters by metadata. | Up to 16 KiB, returned on reads. `list` has no metadata filter. |

## Next steps

- [Sandboxes](sandboxes.md): lifecycle, retention, stop and start
- [Managed processes](processes.md): servers, builds, and long-running work
- [Templates](templates.md) and the [declarative builder](declarative-builder.md)
- [TypeScript SDK](sdk/typescript.md), [Python SDK](sdk/python.md), and [CLI](cli.md)
