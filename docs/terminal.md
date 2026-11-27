---
icon: Terminal
title: Terminal & SSH
description: Open an interactive shell in a sandbox from the dashboard, the CLI, or a WebSocket client, and add SSH keys.
---

The terminal is an interactive shell inside a sandbox. Open it from the dashboard, the `pt` CLI, or any WebSocket client. For commands run from code, use [exec](exec.md).

## Open the web terminal

In the [dashboard](https://www.platinum.dev/dashboard#sandboxes), open a `running` sandbox and pick the **Terminal** tab.

## Open an interactive shell

The endpoint is a raw byte pipe to a shell in the sandbox:

```
GET wss://api.platinum.dev/v1/sandboxes/:id/terminal
Upgrade: websocket
```

- The sandbox must be `running`.
- Authenticate with `Authorization: Bearer $PT_TOKEN`. Browsers cannot set that header on a WebSocket, so pass `?token=$PT_TOKEN` instead. Only this endpoint accepts it.
- The SDKs have no terminal wrapper. Use any WebSocket client.

```ts
// no SDK wrapper — connect any WebSocket client, for example "ws"
import WebSocket from "ws";

const ws = new WebSocket(
  `wss://api.platinum.dev/v1/sandboxes/${id}/terminal`,
  { headers: { Authorization: `Bearer ${process.env.PT_TOKEN}` } },
);
ws.on("open", () => {
  process.stdin.setRawMode(true);
  process.stdin.on("data", (b) => ws.send(b));
});
ws.on("message", (data) => process.stdout.write(data as Buffer));
ws.on("close", () => process.exit(0));
```

```python
# no SDK wrapper — connect any WebSocket client, for example "websockets"
import asyncio, os, sys, websockets

async def shell(sandbox_id: str):
    url = f"wss://api.platinum.dev/v1/sandboxes/{sandbox_id}/terminal"
    hdrs = {"Authorization": f"Bearer {os.environ['PT_TOKEN']}"}
    async with websockets.connect(url, additional_headers=hdrs) as ws:
        await ws.send("uptime\n")
        async for chunk in ws:
            out = chunk if isinstance(chunk, bytes) else chunk.encode()
            sys.stdout.buffer.write(out)
            sys.stdout.buffer.flush()

asyncio.run(shell("sbx_..."))
```

```bash
pt sandbox ssh sbx_123           # alias: pt sandbox shell
echo "uptime" | pt sandbox ssh sbx_123   # pipe stdin to run a script
```

```curl
# curl cannot upgrade to WebSocket. Use a raw byte client, such as the TS or Python sample above, or pt sandbox ssh.
# wscat connects, but it sends each line without a newline, so the shell never runs it.
```

Output is the raw shell stream, ready for an xterm. When the socket closes, the shell dies. When the shell exits, the socket closes.

The terminal opens at 80×24 and cannot resize. For a PTY that resizes, survives a reconnect, and reports an exit code, start a [managed process](processes.md) with `pty: true`.

Keystrokes and output count as [auto-stop](sandboxes.md#retention) activity. An idle terminal does not keep the sandbox alive.

## Inject SSH keys

Pass OpenSSH public keys at create, or replace the set on a `running` sandbox. Keys land in `/root/.ssh/authorized_keys`. Each call **replaces** the whole set, so send the full list every time.

```ts
const sbx = await client.sandboxes.create(
  { template: "my-sshd-template", ssh_keys: ["ssh-ed25519 AAAA… you@laptop"] },
  { waitForRunning: true },
);
await sbx.addSshKeys(["ssh-ed25519 AAAA… you@laptop", "ssh-ed25519 AAAA… ci"]);
```

```python
sbx = client.sandboxes.create(
    template="my-sshd-template",
    ssh_keys=["ssh-ed25519 AAAA… you@laptop"],
    wait_for_running=True,
)
sbx.add_ssh_keys(["ssh-ed25519 AAAA… you@laptop", "ssh-ed25519 AAAA… ci"])
```

```bash
pt api POST /v1/sandboxes/$ID/ssh-keys \
  -d '{"keys": ["ssh-ed25519 AAAA… you@laptop"]}'
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/ssh-keys" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"keys": ["ssh-ed25519 AAAA… you@laptop"]}'
```

The default template runs no SSH server, and there is no SSH gateway. To use these keys, your [template](templates.md) must install and start `openssh-server`, and you expose port 22 as a [raw TCP port](networking.md#expose-a-raw-tcp-port).

> **Warning:** before you publish a [template](templates.md) from a sandbox with injected keys, snapshot it with `clear_ssh_keys: true`. See [Snapshots](snapshots.md).

## Refusals

The API refuses before the upgrade, with an HTTP status and a JSON `code`:

| Status | `code` | Meaning |
|---|---|---|
| `401` | | No or invalid credential. |
| `403` | | A host credential, a key without `sandboxes:write`, or a key scoped to another sandbox. |
| `404` | `sandbox_not_found` | No such sandbox in your org. |
| `409` | `sandbox_not_running` | The sandbox is not `running`. `state` says what it is. |
| `426` | `upgrade_required` | A plain HTTP request without `Upgrade: websocket`. |

## Close codes

| Code | Meaning |
|---|---|
| `1000` | The shell exited. |
| `1011` | The guest could not be reached, or an upstream error. The reason string says which. |
| `1012` | The API is restarting. Reconnect at once. |

## See also

- **[Exec](exec.md)**: run commands from code
- **[Managed processes](processes.md)**: a resizable PTY that outlives the connection
- **[Filesystem](filesystem.md)**: move files without scp
- **[Networking](networking.md)**: ports, preview URLs, and egress
