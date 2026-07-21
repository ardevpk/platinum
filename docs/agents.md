---
icon: Bot
title: AI agents
description: MCP server, agent skill, llms.txt, OpenAPI — wire Platinum into any agent.
---

Each sandbox is an isolated microVM — a safe place to run agent-generated code. Point a tool-calling agent at the MCP server below, or drive Platinum directly from the [SDK](sdk/typescript.md).

## Run the MCP server

The MCP server turns each sandbox into task-shaped tools any tool-calling agent can use: run code, read and write files, expose a port. It runs over stdio through the `pt` CLI, which reads your key from the OS keychain, so no token is ever written into an agent config file.

Install the CLI and sign in (more in [CLI](cli.md)):

```bash
npm install -g @platinum-dev/cli
pt login
```

### Wire it into your agent

One command points an agent at Platinum:

```bash
pt mcp init claude     # or: cursor | windsurf
```

It writes the Platinum server entry, leaves every other key in the file untouched, and keeps a `.bak` on first edit. Restart the agent, then ask it to list Platinum tools.

| Agent | Config it writes |
|---|---|
| `claude` | `.mcp.json` in the current project (`--global` registers user-wide via the `claude` CLI) |
| `cursor` | `~/.cursor/mcp.json` (`--project` writes `./.cursor/mcp.json`) |
| `windsurf` | `~/.codeium/windsurf/mcp_config.json` |

### Configure another client

For any other MCP client, `pt mcp config` prints the same snippet to paste in:

```json
{
  "mcpServers": {
    "platinum": {
      "type": "stdio",
      "command": "pt",
      "args": [
        "mcp",
        "start",
        "--permissions",
        "read,exec,write"
      ]
    }
  }
}
```

The agent launches `pt mcp start` from this entry, which picks up your keychain key at run time.

### Permissions

Tools register in four groups: **read**, **exec**, **write**, and **manage**. A fresh setup grants `read,exec,write` (11 tools), so an agent can read, run, and write files but cannot create, delete, or publish infrastructure. `manage` is opt-in. A tool outside the granted set is never registered, so the model never sees it.

Tune the grant on the `pt mcp start` line:

- `--permissions read,exec,write,manage` picks the groups (env: `PT_MCP_PERMISSIONS`).
- `--readonly` registers only the read tools.
- `--confine-sandbox <id>` locks every tool to one sandbox: a foreign id is refused, and create and delete are dropped.

### Tools

`sandbox_id` is optional on every file and exec tool. Omit it and the server reuses or creates a small default sandbox, so a one-off command needs no setup; a read never spawns one. Every result names the sandbox it ran on.

- **read**: list sandboxes and templates; read, list, search, and stat files.
- **exec**: `run_command` (shell) and `run_code` (python / node / bash / sh).
- **write**: write files, make directories, delete paths.
- **manage**: create and delete sandboxes, expose ports, set egress policy.

The default `pt-base` image is busybox (no Python, Node, or git); use `template_list` and `sandbox_create` to pick a richer image for `run_code`. See [Sandboxes](sandboxes.md), [Exec](exec.md), [Filesystem](filesystem.md), and [Networking](networking.md) for what each tool does.

## Install the agent skill

Copy `skills/platinum/SKILL.md` — an SDK cheat sheet for the model — wherever your agent reads skills:

```bash
mkdir -p .claude/skills/platinum
cp <repo>/skills/platinum/SKILL.md .claude/skills/platinum/
```

## Use llms.txt and OpenAPI

| URL | Contents |
|---|---|
| `https://platinum.dev/llms.txt` | Docs index — every page with URL + one-line description |
| `https://platinum.dev/llms-full.txt` | Full docs corpus in one file |
| `https://api.platinum.dev/openapi.json` | OpenAPI 3.1 spec — every path, request/response body, auth scheme. Browsable as the [API reference](/docs/api) |

## See also

- [Webhooks](webhooks.md) — `sandbox.created` / `sandbox.state_updated` / `sandbox.deleted` drive your agent's state machine (stops arrive as `sandbox.state_updated` — no `sandbox.stopped` event)
- [Snapshots](snapshots.md) — fork is the agent primitive: snapshot + clone in one call
- [Templates](templates.md) — build runtime-capable images for `run_code`
