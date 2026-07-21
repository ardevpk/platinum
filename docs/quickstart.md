---
icon: Rocket
title: Quickstart
description: From API token to a sandbox running code and serving a port.
---

Platinum runs untrusted and AI-generated code in hardware-isolated sandboxes. Each sandbox is its own micro-VM. You get command exec, a code interpreter, a filesystem API, exposed ports, custom [templates](templates.md), and attachable [volumes](volumes.md). Built for AI agents.

Three ways in: [TypeScript](sdk/typescript.md) and [Python](sdk/python.md) SDKs, the [REST API](/docs/api), and the [`pt` CLI](cli.md).

## Generate an API token

Grab one from **[the dashboard](https://platinum.dev/dashboard#apikeys)** → **API Keys**, or run `pt login`.

```bash
export PT_API_URL=https://api.platinum.dev
export PT_TOKEN=pt_live_…
```

## Install an SDK

```ts
npm install @platinum-dev/sdk
```
```python
pip install platinum-sdk
```
```bash
npm install -g @platinum-dev/cli
```

## Create a sandbox and run a command

Create from a template, wait for `running`, then exec a command.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });

const sbx = await client.sandboxes.create(
  { template: "pt-base", ram_mb: 512, auto_stop_minutes: 30 },
  { waitForRunning: true },
);
console.log((await sbx.exec(["uname", "-a"])).stdout);
```

```python
import os
from platinum import Platinum

client = Platinum(api_url=os.environ["PT_API_URL"], token=os.environ["PT_TOKEN"])

sbx = client.sandboxes.create(template="pt-base", ram_mb=512,
                              auto_stop_minutes=30, wait_for_running=True)
print(sbx.exec(["uname", "-a"]).stdout)
```

```bash
SBX=$(curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","ram_mb":512,"auto_stop_minutes":30}' | jq -r .id)

curl -sS -X POST $PT_API_URL/v1/sandboxes/$SBX/exec \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"cmd":["uname","-a"]}' | jq -r .result.stdout
```

## Run code

`run-code` is a one-call interpreter: pass code, get stdout, stderr, and exit code back.

```ts
const r = await sbx.runCode("import math; print(math.pi)", { lang: "python" });
```

```python
r = sbx.run_code("import math; print(math.pi)", lang="python")
print(r.stdout)
```

```bash
curl -sS -X POST $PT_API_URL/v1/sandboxes/$SBX/run-code \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"code":"import math; print(math.pi)","lang":"python"}'
```

## Clean up

Delete the sandbox when you're done.

```ts
await sbx.delete();
```

```python
sbx.delete()
```

```bash
curl -sS -X DELETE $PT_API_URL/v1/sandboxes/$SBX \
  -H "Authorization: Bearer $PT_TOKEN"
```

## Next

- **[Sandboxes](sandboxes.md)** — full lifecycle (auto-stop, archive, delete)
- **[Exec](exec.md)** & **[Filesystem](filesystem.md)** — exec details, code interpreter, file ops
- **[Templates](templates.md)** — build custom images, or define one inline with the [declarative builder](declarative-builder.md)
- **[Snapshots](snapshots.md)** — point-in-time capture, fork, restore
- **[CLI](cli.md)** — `pt sandbox create`, `pt sandbox exec …`
