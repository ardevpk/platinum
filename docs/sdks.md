# SDKs

TypeScript, Python, and a compiled `pt` CLI. All three thin wrappers over the same REST API — anything not in an SDK can be hit with `fetch` / `requests` directly.

## TypeScript — `@platinum/sdk`

### Install

```bash
npm i @platinum/sdk
# or
bun add @platinum/sdk
```

### Initialize

```ts
import { Platinum } from "@platinum/sdk";

const dn = new Platinum({
  url:   process.env.PT_API_URL ?? "https://api.platinum.dev",
  token: process.env.PT_TOKEN!,
});
```

### Sandboxes

```ts
// Create
const sbx = await dn.sandboxes.create({
  template: "dnah-base",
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

// Networking
const { url } = await sbx.expose(8000);    // private by default

// Delete
await sbx.delete();
```

### One-RTT spawn + expose

For agent-style boot flows that *always* expose a port, fold the expose
into the create request — saves one transatlantic RTT (~50–200 ms) and
gets you a reachable URL in a single response.

```ts
const sbx = await dn.sandboxes.create(
  {
    template: "kortix-computer",
    cpu: 4, ram_mb: 8192, disk_gb: 4,
    env: { OPENAI_API_KEY: "sk-…" },
    expose: [{ port: 8000 }],            // ← inline expose
  },
  { waitForRunning: true },              // server holds until state=running
);

const url = sbx.exposedUrl(8000);        // direct accessor
// or: sbx.exposed[0].url
```

`expose` accepts up to 8 ports per spawn. Each entry: `{ port, public?, ttl_seconds? }` — same shape as `POST /v1/sandboxes/:id/expose`.

### Templates (declarative builder)

Two patterns. Both produce the same ext4 template under the hood.

**(a) Inline image — one call, build + boot.** The hashed spec dedupes across callers, so a re-run with identical steps is a cache hit (no rebuild).

```ts
import { Platinum, Template } from "@platinum/sdk";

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
  .build(dn, { name: "my-agent" });

const sbx = await dn.sandboxes.create({ template: tpl.id });
```

See **[templates.md](templates.md)** for the full builder surface.

### Errors

```ts
import { PlatinumError } from "@platinum/sdk";

try {
  await dn.sandboxes.create({ template: "doesnt-exist", ram_mb: 1024*1024 });
} catch (e) {
  if (e instanceof PlatinumError) {
    console.log(e.status, e.body);   // → 404 { error: "template not found" }
  }
}
```

### Anything not in the SDK

The SDK is a thin convenience layer. For endpoints not yet wrapped, use the underlying `dn.fetch(path, init)` or just `fetch`:

```ts
const r = await fetch(`${dn.apiUrl}/v1/sandboxes/${sbx.id}/run-code`, {
  method: "POST",
  headers: { authorization: `Bearer ${dn.token}`, "content-type": "application/json" },
  body: JSON.stringify({ code: "print(2+2)", lang: "python" }),
}).then(r => r.json());
```

## Python — `platinum`

### Install

```bash
pip install platinum
```

### Initialize

```python
import os
from platinum import Platinum

dn = Platinum(
    url   = os.environ.get("PT_API_URL", "https://api.platinum.dev"),
    token = os.environ["PT_TOKEN"],
)
```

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

print(sbx.sh("date && uname -a").stdout)

url = sbx.expose(port=8000)["url"]
print(url)

sbx.delete()
```

### One-RTT spawn + expose

```python
sbx = dn.sandboxes.create(
    template="kortix-computer",
    cpu=4, ram_mb=8192, disk_gb=4,
    env={"OPENAI_API_KEY": "sk-…"},
    expose=[{"port": 8000}],          # ← inline expose
    wait_for_running=True,            # one server-side wait
)
print(sbx.exposed_url(8000))          # ready, no extra round-trip
```

### List / get

```python
for s in dn.sandboxes.list():
    print(s["id"], s["state"])

s = dn.sandboxes.get("sbx_01K…")
```

### Context manager

```python
with dn.sandboxes.create(template="dnah-base") as sbx:
    sbx.wait_running()
    print(sbx.sh("uptime").stdout)
# sbx auto-deletes on __exit__
```

### E2B drop-in

```python
# point E2B SDK at us — no code change needed
import os
os.environ["E2B_API_URL"] = "https://api.platinum.dev"
os.environ["E2B_API_KEY"] = os.environ["PT_TOKEN"]

from e2b_code_interpreter import Sandbox
with Sandbox() as sbx:
    print(sbx.run_code("print(2+2)").results)
```

## `pt` CLI

A compiled Go binary — single-file, no runtime deps. Handy for ad-hoc operator tasks and CI hooks.

### Install

```bash
go install github.com/kortix-ai/platinum/packages/cli/cmd/pt@latest
# or pull a release binary from GitHub
```

### Configure

```bash
export PT_API_URL=https://api.platinum.dev
export PT_TOKEN=pt_live_…
```

Or `~/.pt/config.toml`:

```toml
api_url = "https://api.platinum.dev"
token   = "pt_live_…"
```

### Common commands

```bash
pt sandbox list                                              # list yours
pt sandbox create --template dnah-base --ram 256             # create
pt sandbox exec sbx_01K… -- python3 -c 'print(2+2)'          # run
pt sandbox sh sbx_01K… 'date && uname'                       # shell shorthand
pt sandbox files put sbx_01K… /workspace/app.py < app.py     # upload a file
pt sandbox files get sbx_01K… /workspace/output.csv > out    # download
pt sandbox expose sbx_01K… --port 8000 --public              # mint URL
pt sandbox fork sbx_01K…                                     # snapshot+clone
pt sandbox pause sbx_01K…   /   resume sbx_01K…              # lifecycle
pt sandbox delete sbx_01K…
pt sandbox terminal sbx_01K…                                 # interactive PTY
```

`pt --help` for the full command list. Output is JSON by default — pipe to `jq`.

## Drop-in for other ecosystems

| If you're using | Set | Then |
|---|---|---|
| E2B JS SDK | `E2B_API_URL`, `E2B_API_KEY` | use `@e2b/code-interpreter` unchanged |
| E2B Python SDK | same as above | use `e2b_code_interpreter` unchanged |
| Daytona SDK | (work in progress) | use ours directly for now |
| OpenAPI generator | — | `openapi-generator-cli generate -i https://api.platinum.dev/openapi.json -g <lang>` |

## See also

- **[Quickstart](quickstart.md)** — 60-second tour with all three SDKs
- **[Agents](agents.md)** — MCP server replaces hand-rolled SDK calls for LLM agents
