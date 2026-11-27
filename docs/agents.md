---
icon: Bot
title: AI agents
description: Connect a tool-calling agent to Platinum with the MCP server, the agent skill, llms.txt, or the OpenAPI spec.
---

Connect a tool-calling agent to Platinum so it can run code in isolated [sandboxes](sandboxes.md). Use the MCP server, the agent skill, llms.txt, or OpenAPI. To drive Platinum from your own code, use the [SDK](sdk/typescript.md).

## Run the MCP server

The MCP server gives an agent sandbox tools: run code, read and write files, expose a port. It runs over stdio through the `pt` CLI and reads your API key from the OS keychain. No token goes into the agent's config file.

Install the CLI and sign in (see [CLI](cli.md)):

```bash
npm install -g @platinum-dev/cli
pt login
```

### Wire it into your agent

```bash
pt mcp init claude     # or: cursor | windsurf
```

The command adds the Platinum server entry. It leaves every other key alone and keeps a `.bak` file on the first edit. Restart the agent, then ask it to list Platinum tools.

| Agent | Config it writes |
|---|---|
| `claude` | `.mcp.json` in the current project. `--global` registers it user-wide through the `claude` CLI |
| `cursor` | `~/.cursor/mcp.json`. `--project` writes `./.cursor/mcp.json` |
| `windsurf` | `~/.codeium/windsurf/mcp_config.json` |

### Configure another client

For any other MCP client, run `pt mcp config` and paste the snippet into the client's config:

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

### Tools and permissions

Tools come in four groups. The server registers only the granted groups, so the model never sees the rest. A fresh setup grants `read,exec,write` (39 tools).

| Group | Default grant | Tools |
|---|---|---|
| **read** | yes | `sandbox_list`, `template_list`, `fs_read`, `fs_list`, `fs_search`, `fs_stat`, `secret_list`, `secret_get`, `sandbox_secrets_list`, `volume_list`, `volume_ls`, `volume_read`, `volume_history`, `browser_list`, `browser_get` |
| **exec** | yes | `run_command` (shell), `run_code` (python / node / bash / sh), and the browser page tools: `browser_navigate`, `browser_read_page`, `browser_screenshot`, `browser_click`, `browser_type`, `browser_press_key`, `browser_evaluate`, `browser_wait_for`, `browser_tab_list`, `browser_tab_new`, `browser_tab_switch`, `browser_tab_close`, `browser_pause`, `browser_resume` |
| **write** | yes | `fs_write`, `fs_mkdir`, `fs_delete`, `volume_write`, `volume_remove`, `volume_move`, `sandbox_volume_commit`, `sandbox_volume_pull` |
| **manage** | no | `sandbox_create`, `sandbox_delete`, `sandbox_expose`, `sandbox_unexpose`, `sandbox_revoke_exposure`, `sandbox_set_egress`, `secret_bind`, `secret_unbind`, `secret_delete`, `volume_create`, `volume_delete`, `volume_restore`, `volume_fork`, `browser_create`, `browser_delete` |

Set the grant on the `pt mcp start` line:

| Flag | Effect |
|---|---|
| `--permissions read,exec,write,manage` | Pick the groups. Env: `PT_MCP_PERMISSIONS` |
| `--readonly` | Register only the read tools |
| `--confine-sandbox <id>` | Lock every tool to one sandbox. Refuses other ids and drops create, delete, volume, and browser tools |

`sandbox_id` is optional on every file and exec tool. Without it, the server reuses or creates a small default sandbox. A read never creates one. Every result names the sandbox it ran on.

The default `pt-base` template is Debian with Python 3.12 and pip, and no Node or git. `run_code` runs Python, bash, and sh there. For Node, install it with `apt-get`, or pick a template with `template_list` and `sandbox_create`.

### Drive a browser

An agent can create a [browser](browsers.md) and drive it without CDP or Playwright code. Grant `manage` so it can create and delete one.

1. `browser_create` returns a browser id. The browser bills until it is paused or deleted. `idle_timeout_minutes` defaults to 15.
2. `browser_navigate` opens a URL and reports the final URL, the title, and the HTTP status.
3. `browser_read_page` returns the visible text, the links, or the HTML, in pages of up to 50 KB. `browser_screenshot` returns a JPEG of at most 1 MB.
4. `browser_click`, `browser_type`, and `browser_press_key` send real mouse and keyboard events. `browser_evaluate` runs JavaScript in the page.
5. `browser_pause` stops billing. `browser_delete` removes the browser and its profile.

The tools never show a CDP URL. The server mints and refreshes one as needed. A page tool wakes a paused browser.

## Install the agent skill

The agent skill is an SDK cheat sheet for the model. Copy `skills/platinum/SKILL.md` to the directory where your agent reads skills:

```bash
mkdir -p .claude/skills/platinum
cp <repo>/skills/platinum/SKILL.md .claude/skills/platinum/
```

## Use llms.txt and OpenAPI

| URL | Contents |
|---|---|
| `https://www.platinum.dev/llms.txt` | Docs index: every page with its URL and a one-line description |
| `https://www.platinum.dev/llms-full.txt` | The full docs in one file |
| `https://api.platinum.dev/openapi.json` | OpenAPI 3.1 spec: every path, body, and auth scheme. Browse it as the [API reference](/docs/api) |

## Identify automated HTTP clients

Automated clients MUST include an operator contact email in `User-Agent` on every request. The full policy is at `/automation.md`.

```http
User-Agent: ExampleBot/1.0 (contact: operator@example.com)
```

Never put credentials, tokens, or private account data in the header.

## See also

- [Webhooks](webhooks.md): `sandbox.created`, `sandbox.state_updated`, and `sandbox.deleted` drive your agent's state machine. A stop arrives as `sandbox.state_updated`.
- [Snapshots](snapshots.md): fork a sandbox in one call.
- [Run Claude Code](claude-code.md) or [Codex](codex.md) in a cloud sandbox: one coding agent per task.
- [Background agents](/blog/background-agents-infrastructure): agents in parallel, one sandbox each.
