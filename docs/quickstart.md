# Quickstart

You'll have a sandbox running code in under 60 seconds.

## 1. Get an API token

From the dashboard at **[platinum.dev/dashboard](https://platinum.dev/dashboard)** → **Account** → copy. Or mint via admin CLI (operator-only).

Tokens are **org-scoped**. Every API call must include `Authorization: Bearer <token>`.

```bash
export PT_API_URL=https://api.platinum.dev
export PT_TOKEN=pt_live_…
```

## 2. Spawn a sandbox, exec, delete

### curl

```bash
# create — claims a warm pool VM in ~14 ms
SBX=$(curl -sS -X POST $PT_API_URL/v1/sandboxes \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"template":"dnah-base","ram_mb":256,"auto_stop_minutes":30}' \
  | jq -r .id)
echo "spawned $SBX"

# wait for state=running (usually instant for warm; up to 100 ms cold)
until [ "$(curl -sS $PT_API_URL/v1/sandboxes/$SBX -H "Authorization: Bearer $PT_TOKEN" | jq -r .state)" = "running" ]; do sleep 0.1; done

# exec — framed JSON over the in-VM vsock agent, ~4 ms roundtrip
curl -sS -X POST $PT_API_URL/v1/sandboxes/$SBX/exec \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"cmd":["uname","-a"]}' | jq -r .result.stdout

# clean up
curl -sS -X DELETE $PT_API_URL/v1/sandboxes/$SBX -H "Authorization: Bearer $PT_TOKEN"
```

### TypeScript

```ts
import { Platinum } from "@platinum/sdk";

const dn = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });

const sbx = await dn.sandboxes.create({
  template: "dnah-base",
  ram_mb: 256,
  auto_stop_minutes: 30,
});
await sbx.waitRunning();

const { stdout } = await sbx.exec(["uname", "-a"]);
console.log(stdout);

await sbx.delete();
```

### Python

```python
from platinum import Platinum

dn = Platinum(url="https://api.platinum.dev", token=os.environ["PT_TOKEN"])

sbx = dn.sandboxes.create(template="dnah-base", ram_mb=256, auto_stop_minutes=30)
sbx.wait_running()

print(sbx.exec(["uname", "-a"]).stdout)

sbx.delete()
```

## 3. Run code without writing a wrapper

`run-code` is a one-call interpreter — pass code, get stdout / stderr / exit_code back.

```ts
const r = await fetch(`${dn.apiUrl}/v1/sandboxes/${sbx.id}/run-code`, {
  method: "POST",
  headers: { authorization: `Bearer ${dn.token}`, "content-type": "application/json" },
  body: JSON.stringify({ code: "import math; print(math.pi)", lang: "python" }),
}).then(r => r.json());
// → { stdout: "3.141592653589793\n", stderr: "", exit_code: 0, duration_ms: 42, lang: "python" }
```

Supported `lang`: `python` (default), `bash`, `node`.

## 4. Expose a port to the internet

Two ways — pick based on whether you know the port at create time.

**(a) Inline at create (one round-trip).** Best for agent-style boots that *always* expose a known port. URL comes back in the spawn response.

```ts
const sbx = await dn.sandboxes.create(
  {
    template: "pt-base",
    expose:   [{ port: 8000, public: true }],     // public:false = HMAC-token URL
  },
  { waitForRunning: true },                       // server holds until reachable
);
console.log(sbx.exposedUrl(8000));   // → https://8000-<sbxid>.sbx.platinum.dev/
```

**(b) After the fact.** Spawn first, exec a server, then expose.

```ts
await sbx.exec(["sh","-c","cd /tmp && echo hi > index.html && python3 -m http.server 8000 >/tmp/srv.log 2>&1 &"]);
const { url } = await sbx.expose(8000);  // public defaults to false (HMAC-token URL)
console.log(url);
```

Preview URLs route through the API — they keep working when a sandbox migrates between hosts.

## 5. E2B drop-in

Already using the E2B SDK? Point it at us — no code change needed.

```bash
export E2B_API_URL=https://api.platinum.dev
export E2B_API_KEY=$PT_TOKEN
```

```python
from e2b_code_interpreter import Sandbox

sbx = Sandbox()        # talks to our API, our microVMs run the code
sbx.run_code("print(2+2)")
```

We accept E2B's `templateID` / `metadata` / `envVars` body shape on `POST /v1/sandboxes` and expose `/pause`, `/resume`, `/files/watch`, etc.

## Next

- **[Sandboxes](sandboxes.md)** — full lifecycle (auto-stop, archive, delete)
- **[Exec & files](exec-files.md)** — persistent shells, file ops, code interpreter
- **[Templates](templates.md)** — build custom images from a Dockerfile-style spec
- **[Agents](agents.md)** — drop into Claude Code, Cursor, Windsurf via MCP in one line
