# SDKs

TypeScript, Python, and a compiled `aec` CLI. All three thin wrappers over the same REST API — anything not in an SDK can be hit with `fetch` / `requests` directly.

## TypeScript — `@aegent-cloud/sdk`

### Install

```bash
npm i @aegent-cloud/sdk
# or
bun add @aegent-cloud/sdk
```

### Initialize

```ts
import { AegentCloud } from "@aegent-cloud/sdk";

const dn = new AegentCloud({
  url:   process.env.AEC_API_URL ?? "https://api.mikroos.com",
  token: process.env.AEC_TOKEN!,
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

### Templates (declarative builder)

```ts
import { Template } from "@aegent-cloud/sdk";

const tpl = await Template
  .fromPythonImage("3.13-slim")
  .pipInstall(["pandas", "fastapi"])
  .copy("app.py", "/app/app.py")
  .entrypoint("uvicorn app:app --host 0.0.0.0 --port 8000")
  .readyCmd("curl -fsS http://127.0.0.1:8000/health")
  .build(dn, { name: "my-agent" });
```

See **[templates.md](templates.md)** for the full builder surface.

### Errors

```ts
import { AegentCloudError } from "@aegent-cloud/sdk";

try {
  await dn.sandboxes.create({ template: "doesnt-exist", ram_mb: 1024*1024 });
} catch (e) {
  if (e instanceof AegentCloudError) {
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

## Python — `aegent-cloud`

### Install

```bash
pip install aegent-cloud
```

### Initialize

```python
import os
from aegent_cloud import AegentCloud

dn = AegentCloud(
    url   = os.environ.get("AEC_API_URL", "https://api.mikroos.com"),
    token = os.environ["AEC_TOKEN"],
)
```

### Sandboxes

```python
sbx = dn.sandboxes.create(
    template="dnah-base",
    cpu=1,
    ram_mb=256,
    auto_stop_minutes=30,
)
sbx.wait_running()

r = sbx.exec(["python3", "-c", "print(2+2)"])
print(r.stdout, r.exit_code)

print(sbx.sh("date && uname -a").stdout)

url = sbx.expose(port=8000)["url"]
print(url)

sbx.delete()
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
os.environ["E2B_API_URL"] = "https://api.mikroos.com"
os.environ["E2B_API_KEY"] = os.environ["AEC_TOKEN"]

from e2b_code_interpreter import Sandbox
with Sandbox() as sbx:
    print(sbx.run_code("print(2+2)").results)
```

## `aec` CLI

A compiled Go binary — single-file, no runtime deps. Handy for ad-hoc operator tasks and CI hooks.

### Install

```bash
go install github.com/kubet/aegent-cloud/packages/cli/cmd/aec@latest
# or pull a release binary from GitHub
```

### Configure

```bash
export AEC_API_URL=https://api.mikroos.com
export AEC_TOKEN=dnah_live_…
```

Or `~/.aec/config.toml`:

```toml
api_url = "https://api.mikroos.com"
token   = "dnah_live_…"
```

### Common commands

```bash
aec sandbox list                                              # list yours
aec sandbox create --template dnah-base --ram 256             # create
aec sandbox exec sbx_01K… -- python3 -c 'print(2+2)'          # run
aec sandbox sh sbx_01K… 'date && uname'                       # shell shorthand
aec sandbox files put sbx_01K… /workspace/app.py < app.py     # upload a file
aec sandbox files get sbx_01K… /workspace/output.csv > out    # download
aec sandbox expose sbx_01K… --port 8000 --public              # mint URL
aec sandbox fork sbx_01K…                                     # snapshot+clone
aec sandbox pause sbx_01K…   /   resume sbx_01K…              # lifecycle
aec sandbox delete sbx_01K…
aec sandbox terminal sbx_01K…                                 # interactive PTY
```

`aec --help` for the full command list. Output is JSON by default — pipe to `jq`.

## Drop-in for other ecosystems

| If you're using | Set | Then |
|---|---|---|
| E2B JS SDK | `E2B_API_URL`, `E2B_API_KEY` | use `@e2b/code-interpreter` unchanged |
| E2B Python SDK | same as above | use `e2b_code_interpreter` unchanged |
| Daytona SDK | (work in progress) | use ours directly for now |
| OpenAPI generator | — | `openapi-generator-cli generate -i https://api.mikroos.com/openapi.json -g <lang>` |

## See also

- **[Quickstart](quickstart.md)** — 60-second tour with all three SDKs
- **[Agents](agents.md)** — MCP server replaces hand-rolled SDK calls for LLM agents
