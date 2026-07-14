---
title: Quickstart
description: From API key to a sandbox running code.
---

Create a sandbox, run a command, run code, expose a port. Everything on this page works as written.

## 1. Get an API token

From the dashboard at **[platinum.dev/dashboard](https://platinum.dev/dashboard)** → **Account** → copy.

Tokens are **org-scoped**. Every API call must include `Authorization: Bearer <token>`.

```bash
export PT_API_URL=https://api.platinum.dev
export PT_TOKEN=pt_live_…
```

## 2. Create a sandbox, exec, delete

> **What's in the default guest?** `pt-base` is a minimal Alpine/busybox image —
> no `python3`, `node`, or `bash`. `sh` and coreutils work; python/node examples
> need a sandbox created from a template that ships them (see
> [templates.md](templates.md)). A missing interpreter fails as `exit_code: 127`
> with **empty stdout and stderr** — there is no error message.

```ts
import { Platinum } from "@platinum-dev/sdk";

const dn = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });

const sbx = await dn.sandboxes.create(
  { template: "pt-base", ram_mb: 512, auto_stop_minutes: 30 },
  { waitForRunning: true },   // server holds the POST until state=running
);

const { stdout } = await sbx.exec(["uname", "-a"]);
console.log(stdout);

await sbx.delete();
```

```python
import os
from platinum import Platinum

dn = Platinum(api_url="https://api.platinum.dev", token=os.environ["PT_TOKEN"])

sbx = dn.sandboxes.create(template="pt-base", ram_mb=512, wait_for_running=True)

print(sbx.exec(["uname", "-a"]).stdout)

sbx.delete()
```

```bash
# create — ?wait_for_state=running holds the response until the sandbox is up,
# so there is no poll loop
SBX=$(curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"template":"pt-base","ram_mb":512,"auto_stop_minutes":30}' \
  | jq -r .id)
echo "spawned $SBX"

# exec — run a command
curl -sS -X POST $PT_API_URL/v1/sandboxes/$SBX/exec \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"cmd":["uname","-a"]}' | jq -r .result.stdout

# clean up
curl -sS -X DELETE $PT_API_URL/v1/sandboxes/$SBX -H "Authorization: Bearer $PT_TOKEN"
```

The Python SDK's `create()` takes `cpu`, `ram_mb`, `disk_gb`, `metadata`, `env`,
`expose`, `wait_for_running`, `wait_timeout_ms` — no `auto_stop_minutes`. Set
auto-stop via the raw API body if you need it from Python.

### If create fails

- **404** `template not found` — check the name/id against `GET /v1/templates`.
- **409** `template not ready` — the template is still building; retry once it reaches `ready`. Also returned as `name_taken` when the sandbox `name` is already in use by an active sandbox in your org.
- **503** no capacity — every host is full. Retry with backoff.

## 3. Run code

The SDK has a one-call interpreter — pass code, get stdout / stderr / exit_code back.

```ts
const r = await sbx.runCode("import math; print(math.pi)", { lang: "python" });
// → { stdout: "3.141592653589793\n", stderr: "", exit_code: 0 }
```

```python
r = sbx.run_code("import math; print(math.pi)", lang="python")
print(r.stdout)  # → 3.141592653589793
```

```bash
# raw HTTP
curl -sS -X POST $PT_API_URL/v1/sandboxes/$SBX/run-code \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"code":"import math; print(math.pi)","lang":"python"}'
# → {"stdout":"3.141592653589793\n","stderr":"","exit_code":0,"duration_ms":159,"lang":"python"}
```

Supported `lang`: `python` (default), `node`, `bash`, `sh`. Both `bash` and `sh`
execute via `bash -c`, so even `lang: "sh"` needs bash in the guest.

This example requires a template that ships `python3` — on `pt-base` every one
of these languages exits `127` with empty output. Full interpreter details in
[exec-files.md](exec-files.md).

## 4. Expose a port to the internet

Two ways — pick based on whether you know the port at create time.

**(a) Inline at create (one round-trip).** Best for agent-style boots that *always* expose a known port. URL comes back in the spawn response.

```ts
const sbx = await dn.sandboxes.create(
  {
    template: "pt-base",
    expose:   [{ port: 8000, public: true }],     // public:false = tokenized URL
  },
  { waitForRunning: true },   // holds until state=running — NOT until something listens on the port
);
console.log(sbx.exposedUrl(8000));
// → https://8000-<id>.sbx.platinum.dev/
//   <id> is the sandbox id with the sbx_ prefix stripped, lowercased
```

**(b) After the fact.** Spawn first, exec a server, then expose. Two things to know:

- **Background processes do not survive `exec`.** The in-VM agent kills the
  exec's entire process group the moment the main command exits, so a plain
  `&` leaves nothing running. Detach with `setsid` and redirect all stdio.
- This example needs a template with `python3` (`pt-base` has none).

```ts
await sbx.exec(["sh", "-c",
  "cd /tmp && echo hi > index.html && setsid python3 -m http.server 8000 >/tmp/srv.log 2>&1 </dev/null &"]);
const { url, token } = await sbx.expose(8000);  // public defaults to false
console.log(url);
```

Non-public exposures are protected by an HMAC token: the returned `url` already
carries it as `?t=…`, and the response includes it separately as `token`.
Public exposures have no token. For long-lived processes, prefer a persistent
session over exec-with-`&` — see [exec-files.md](exec-files.md).

Preview URLs route through the API — they keep working when a sandbox migrates between hosts.

## Next

- **[Sandboxes](sandboxes.md)** — full lifecycle (auto-stop, archive, delete)
- **[Exec & files](exec-files.md)** — persistent shells, file ops, code interpreter
- **[Templates](templates.md)** — build custom images from a Dockerfile-style spec
- **[Agents](agents.md)** — drop into Claude Code, Cursor, Windsurf via MCP in one line
