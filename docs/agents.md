---
icon: Bot
title: AI agents
description: MCP server, agent skill, llms.txt, OpenAPI — wire Platinum into any agent.
---

Each sandbox is an isolated microVM — a safe place to run agent-generated code. Point a tool-calling agent at the MCP server below, or drive Platinum directly from the [SDK](sdk/typescript.md).

## Run the MCP server

`pt mcp` runs a stdio MCP server that hands any MCP client — Claude Code, Cursor, Windsurf — task-shaped tools to create sandboxes and run code inside them. It needs the [`pt` CLI](cli.md) and a logged-in account: the server reads your key from the OS keychain at launch, so no token is ever written into an agent config.

Wire it into Claude Code (project `.mcp.json`), Cursor, or Windsurf, then restart the agent:

```bash
pt mcp init claude     # or: cursor · windsurf
```

For a client `init` doesn't cover, print the snippet with `pt mcp config` and paste it in:

```json
{
  "mcpServers": {
    "platinum": {
      "type": "stdio",
      "command": "pt",
      "args": ["mcp", "start"]
    }
  }
}
```

### Pick a tool

Eleven tools in four groups. Scope them with `pt mcp start --readonly` (the `read` group only) or `--permissions read,exec` (any subset; also `PT_MCP_PERMISSIONS`) — ungranted tools are never exposed to the model.

| Group | Tools | Does |
|---|---|---|
| `read` | `fs_read` `fs_list` `fs_search` `sandbox_list` `template_list` | Inspect files, sandboxes, and templates |
| `exec` | `run_command` `run_code` | Run a shell command or a code snippet |
| `write` | `fs_write` | Write a file |
| `manage` | `sandbox_create` `sandbox_delete` `sandbox_expose` | Create or delete a sandbox, or expose a port as a public URL |

Omit `sandbox_id` and a tool reuses or creates one default sandbox, rediscovered each call by its `mcp_default` tag; pin every tool to one box with `pt mcp start --sandbox <id>` (never auto-creates). `sandbox_create` uses the busybox-only `pt-base` template — build a runtime [template](templates.md) for `run_code`. See [Exec](exec.md) and [Filesystem](filesystem.md).

### Try it

Ask the agent in plain English:

- "Create a sandbox and run `uname -a` in it."
- "Write a Python script that prints the date, then run it."
- "Expose port 8000 on my sandbox and give me the public URL."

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

## Fork on uncertain actions

`fork()` returns an id, not a live handle. Connect and wait for it before you exec:

```ts
import { Platinum, Sandbox } from "@platinum-dev/sdk";

async function tryAction(pt: Platinum, parent: Sandbox, action: string[]) {
  const { id } = await parent.fork();
  const fork = await client.sandboxes.connect(id);
  await fork.waitRunning();
  const r = await fork.exec(action);
  if (r.exit_code === 0) return { keep: fork, result: r };
  await fork.delete();
  return { keep: parent, result: r };
}
```
```python
from platinum import Platinum, Sandbox

def try_action(pt: Platinum, parent: Sandbox, action: list[str]):
    res = parent.fork()
    fork = client.sandboxes.connect(res["id"])
    fork.wait_running()
    r = fork.exec(action)
    if r.exit_code == 0:
        return fork, r
    fork.delete()
    return parent, r
```

## Give each user a sandbox

Tag with `metadata`, cap idle time per plan:

```ts
const sbx = await client.sandboxes.create({
  template: "py3-data",
  metadata: { user_id: user.id, plan: user.plan },
  auto_stop_minutes: user.plan === "free" ? 10 : 60,
});
```
```python
sbx = client.sandboxes.create(
    template="py3-data",
    metadata={"user_id": user.id, "plan": user.plan},
    auto_stop_minutes=10 if user.plan == "free" else 60,
)
```

`GET /v1/billing/usage?group=sandbox` breaks usage down per sandbox. Join on `metadata` for attribution. See [Billing](billing.md).

## Send SDK-style create bodies

`POST /v1/sandboxes` accepts SDK-style spellings:

| Field | Behavior |
|---|---|
| `templateID` | Maps to `template` |
| `env` | Merges into `envVars` |
| `metadata` | Passes through (16 KiB cap) |
| Unknown fields (e.g. `timeoutMs`) | Silently stripped |
| `type` | Defaults to `"persistent"`, i.e. `auto_stop_minutes: 0` — set explicitly for an idle timeout |

## See also

- [Webhooks](webhooks.md) — `sandbox.created` / `sandbox.state_updated` / `sandbox.deleted` drive your agent's state machine (stops arrive as `sandbox.state_updated` — no `sandbox.stopped` event)
- [Snapshots](snapshots.md) — fork is the agent primitive: snapshot + clone in one call
- [Templates](templates.md) — build runtime-capable images for `run_code`
