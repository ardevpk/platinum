---
title: SDKs & CLI
description: The TypeScript and Python SDKs plus the pt command line — install, full API surface, and what each client does and doesn't wrap.
---

TypeScript SDK, Python SDK, and the `pt` CLI. All three are thin wrappers over the same REST API — anything not wrapped can be hit with `fetch` / `httpx` directly.

## Install

**TypeScript** — published as [`@platinum-dev/sdk`](https://www.npmjs.com/package/@platinum-dev/sdk):

```bash
npm install @platinum-dev/sdk     # or: bun add @platinum-dev/sdk
```

```ts
import { Platinum } from "@platinum-dev/sdk";
```

**Python** — published as [`platinum-sdk`](https://pypi.org/project/platinum-sdk/) (the *import* name is `platinum`; Python ≥ 3.9, pulls `httpx>=0.25`):

```bash
pip install platinum-sdk
```

> ⚠️ `pip install platinum` (without `-sdk`) installs an **unrelated third-party
> package** from PyPI. The distribution name is `platinum-sdk`.

Working inside the monorepo instead: `import "@platinum-dev/sdk"` resolves via bun
workspaces, and `pip install -e packages/sdk-py` gives an editable install.

**CLI** — TypeScript run with Bun; the compiled binary is named `pt`:

```bash
bun run packages/cli/src/index.ts --help
# or compile a single binary:
cd packages/cli && bun run build   # bun build --compile → dist/pt
```

## TypeScript SDK

### Initialize

```ts
import { Platinum } from "@platinum-dev/sdk";

const dn = new Platinum({
  url:   process.env.PT_API_URL,   // `url` and `apiUrl` both accepted
  token: process.env.PT_TOKEN!,
});
```

If `url`/`apiUrl` is omitted, the SDK falls back to `PT_API_URL`, then to `http://127.0.0.1:3000`. A copy-paste without the URL silently talks to localhost — set it explicitly outside dev.

### Sandboxes

```ts
// Create
const sbx = await dn.sandboxes.create({
  template: "pt-base",
  ram_mb: 256,
  env: { OPENAI_API_KEY: process.env.OPENAI_API_KEY },
  auto_stop_minutes: 30,
});

// Wait for state
await sbx.waitRunning();             // throws after 30 s

// Read
const fresh = await sbx.refresh();   // returns the full row

// Run
const r = await sbx.exec(["python3", "-c", "print(2+2)"]);
console.log(r.stdout, r.exit_code);

// Shell shorthand (wraps in `sh -c`)
const { stdout } = await sbx.sh("ls -la /tmp && date");

// Language runner — POST /v1/sandboxes/:id/run-code, wrapped
const out = await sbx.runCode("print(2+2)", { lang: "python" });
console.log(out.stdout, out.exit_code);

// Networking
const { url } = await sbx.expose(8000);    // private by default
await sbx.unexpose(8000);

// Delete
await sbx.delete();
```

To attach to a sandbox you didn't just create:

```ts
import { Sandbox } from "@platinum-dev/sdk";
const sbx = new Sandbox(dn, "sbx_01K…");
```

### List, rename, lifecycle

```ts
// Paginated list — { rows, total, has_more }
const { rows, total, has_more } = await dn.sandboxes.list({ limit: 50, offset: 0, state: "running" });

// Rename (null clears the label; 409 if the name is taken)
await dn.sandboxes.rename("sbx_01K…", "worker-3");
await sbx.rename("worker-3");

// Lifecycle on the handle
await sbx.pause();
await sbx.resume();
const twin = await sbx.fork();       // { id, parent_id, state }
const snap = await sbx.snapshot();   // { id, size_bytes, took_ms }
await sbx.archive();
await sbx.backup();

// Discovery
await dn.templates.list();
await dn.regions.list();
await dn.me();                       // { orgId, role, ... } for the current bearer
```

### Files

Two transfer paths on the sandbox handle:

```ts
// small reads/writes anywhere in the guest FS
await sbx.files.write("/workspace/app.py", source);
const bytes = await sbx.files.read("/workspace/out.csv");
await sbx.files.mkdir("/workspace/data");
await sbx.files.list("/workspace");
await sbx.files.stat("/workspace/app.py");
await sbx.files.delete("/workspace/tmp.bin");

// share — virtio-fs bulk transfer; works while the sandbox is paused.
// I/O calls default to a 5-minute timeout.
await sbx.share.put("inputs/data.parquet", buf);
const data = await sbx.share.get("outputs/result.parquet");
await sbx.share.info();   // { guest_mount, sandbox_id, fs_type }
await sbx.share.list();  await sbx.share.stat("inputs");
await sbx.share.mkdir("outputs");
await sbx.share.delete("inputs", { recursive: true });
```

Size limits, paths, and failure modes are documented in **[exec-files.md](exec-files.md)** — read it before moving large files.

### One-RTT spawn + expose

For boot flows that always expose a port, fold the expose into the create request — saves a round-trip and the not-yet-reachable window.

```ts
const sbx = await dn.sandboxes.create(
  {
    template: "pt-base",
    cpu: 4, ram_mb: 8192, disk_gb: 4,
    env: { OPENAI_API_KEY: "sk-…" },
    expose: [{ port: 8000 }],            // ← inline expose
  },
  { waitForRunning: true },              // server holds until state=running
);

const url = sbx.exposedUrl(8000);        // direct accessor
// or: sbx.exposed[0].url
```

The two options must be combined: the server fills `exposed` only when the sandbox reached `running` inside the same call. Without `waitForRunning`, `sbx.exposed` is empty and `exposedUrl()` returns `null` — expose the port afterwards with `sbx.expose(port)`.

`expose` accepts up to 8 ports per spawn. Each entry: `{ port, public?, ttl_seconds? }` — same shape as `POST /v1/sandboxes/:id/expose`.

### Templates (declarative builder)

Two patterns. Both produce the same ext4 template under the hood.

**(a) Inline image — one call, build + boot.** The hashed spec dedupes across callers, so a re-run with identical steps is a cache hit (no rebuild).

```ts
import { Platinum, Template } from "@platinum-dev/sdk";

const image = Template.fromPythonImage("3.12-slim")
  .pipInstall(["fastapi", "uvicorn"])
  .workdir("/app");

const sbx = await dn.sandboxes.create(
  { image, env: { PORT: "8080" } },
  { waitForRunning: true, waitTimeoutMs: 600_000 },   // first build can take minutes
);
// sbx is running — no waitRunning() needed.
```

**(b) Standalone build, reuse later.** Useful when you want to share a named template across many sandboxes.

```ts
const tpl = await Template
  .fromPythonImage("3.13-slim")
  .pipInstall(["pandas", "fastapi"])
  .copy("app.py", "/app/app.py")
  .entrypoint("uvicorn app:app --host 0.0.0.0 --port 8000")
  .readyCmd("curl -fsS http://127.0.0.1:8000/health")
  .build({ url: dn.apiUrl, token: dn.token }, { name: "my-agent" });

const sbx = await dn.sandboxes.create({ template: tpl.id });
```

Note the first argument to `build()`: it expects `{ url, token }`, but the `Platinum` client exposes `apiUrl`, not `url`. Passing `dn` directly makes `build()` fetch `undefined/v1/templates/from-spec` and throw — hand it the object shown above.

See **[templates.md](templates.md)** for the full builder surface.

### Errors

HTTP failures throw `PlatinumError` with the response status and parsed body:

```ts
import { PlatinumError } from "@platinum-dev/sdk";

try {
  await dn.sandboxes.create({ template: "doesnt-exist" });
} catch (e) {
  if (e instanceof PlatinumError) {
    console.log(e.status, e.body);
    // → 404 { error: "template not found", template: "doesnt-exist", code: "not_found" }
  }
}
```

Body validation runs first: an out-of-range field (e.g. `ram_mb` above 32768) returns `400` with `code: "bad_request"` and zod `issues`, before any template lookup.

Not every `PlatinumError` carries an HTTP status. Guest-exec errors, terminal sandbox states, and `waitRunning` timeouts throw with `status = 0` — in both SDKs. Code that only matches `e.status === 4xx` misses them.

### Anything not in the SDK

The escape hatch is `dn.request(method, path, body?, opts?)` — it adds the base URL, bearer auth, JSON encoding, and the timeout:

```ts
const regions = await dn.request("GET", "/v1/regions");
```

Or drop to raw `fetch` — `dn.apiUrl` and `dn.token` are public:

```ts
const r = await fetch(`${dn.apiUrl}/v1/regions`, {
  headers: { authorization: `Bearer ${dn.token}` },
}).then(r => r.json());
```

## Python SDK

The Python SDK mirrors the TS surface: `sandboxes.create/get/list/delete/rename`, `templates.list`, `health`, and on the sandbox handle: `exec`, `sh`, `run_code`, `pause`, `resume`, `fork`, `expose`, `wait_running`, `refresh`, `exposed_url`, `files.*`, `share.*`, `delete`. A full async mirror ships as `AsyncPlatinum` (`from platinum import AsyncPlatinum`).

### Initialize

```python
from platinum import Platinum

dn = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")
```

The keyword is `api_url` — `url=` raises `TypeError`. Both arguments have env fallbacks: `token` falls back to `PT_TOKEN` (missing both raises `ValueError`), `api_url` falls back to `PT_API_URL`, then `http://127.0.0.1:3000`.

The `Platinum` client itself is a context manager — `with Platinum(...) as dn:` closes the HTTP client on exit. Sandbox objects are not context managers, and nothing auto-deletes sandboxes; call `sbx.delete()` yourself.

### Sandboxes

```python
sbx = dn.sandboxes.create(
    template="pt-base",
    cpu=1,
    ram_mb=256,
)
sbx.wait_running()

r = sbx.exec(["python3", "-c", "print(2+2)"])
print(r.stdout, r.exit_code)

# .check() raises PlatinumError on nonzero exit — chain it like check_output
sbx.sh("make test").check()

url = sbx.expose(port=8000)["url"]
print(url)

s = dn.sandboxes.get(sbx.id)   # full row as a dict

sbx.delete()
```

### One-RTT spawn + expose

```python
sbx = dn.sandboxes.create(
    template="pt-base",
    cpu=4, ram_mb=8192, disk_gb=4,
    env={"OPENAI_API_KEY": "sk-…"},
    expose=[{"port": 8000}],          # ← inline expose
    wait_for_running=True,            # required for `exposed` to be filled
)
print(sbx.exposed_url(8000))          # ready, no extra round-trip
```

As in TS, `expose=` and `wait_for_running=True` must be combined — without the wait, `sbx.exposed` is empty and `exposed_url()` returns `None`.

## `pt` CLI

A TypeScript CLI run with Bun (compiled to a single binary named `pt` via `bun build --compile`). Handy for ad-hoc operator tasks and CI hooks.

### Configure

Environment variables only — there is no config file:

```bash
export PT_API_URL=https://api.platinum.dev   # default: http://127.0.0.1:3000
export PT_TOKEN=pt_live_…                    # required; pt exits 2 without it
```

### Commands

The complete command set:

```bash
pt health
pt sandbox create [--template T] [--cpu N] [--ram M] [--disk G] [--no-wait]
pt sandbox get <id>
pt sandbox exec <id> -- <cmd> <args...>
pt sandbox sh <id> "<script>"
pt sandbox expose <id> <port>
pt sandbox delete <id>        # alias: rm
pt template list
```

That's all of it — there is no `sandbox list`, no file transfer, no pause/fork/terminal. Unknown subcommands print help and exit 2. `expose` takes a positional port and mints a private URL; there is no `--public` flag.

Output varies by command: `get` and `health` print JSON (pipe those to `jq`); `create` prints status lines to stderr and the bare sandbox id to stdout; `template list` prints tab-separated rows. `exec` and `sh` stream the guest's stdout/stderr and exit with the guest's exit code.

```bash
pt sandbox create --template pt-base --ram 256          # stdout: the new id
pt sandbox exec sbx_01K… -- python3 -c 'print(2+2)'
pt sandbox get sbx_01K… | jq .state
```

## Other languages

Generate a client from the OpenAPI spec:

```bash
openapi-generator-cli generate -i https://api.platinum.dev/openapi.json -g <lang>
```

## See also

- **[Quickstart](quickstart.md)** — end-to-end first sandbox
- **[Exec & files](exec-files.md)** — exec/files/share behavior, limits, and failure modes
- **[Templates](templates.md)** — full declarative builder surface
- **[Agents](agents.md)** — MCP server replaces hand-rolled SDK calls for LLM agents
