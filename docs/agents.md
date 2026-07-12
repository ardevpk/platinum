---
title: AI Agents
description: MCP server, agent skill, llms.txt, OpenAPI — wire Platinum into any agent.
---

Platinum ships hooks for AI agents: an MCP server, an agent skill, `llms.txt`, and an OpenAPI 3.1 spec.

## MCP server (Claude Code, Cursor, Windsurf, …)

The MCP server is a stdio JSON-RPC process that exposes 20 sandbox tools to any MCP-capable client.

### Add to Claude Code

Put this in `.mcp.json` at your project root (or register it user-wide with `claude mcp add --scope user`):

```json
{
  "mcpServers": {
    "platinum": {
      "command": "bun",
      "args":    ["run", "<repo>/packages/mcp/index.ts"],
      "env":     {
        "PT_API_URL": "https://api.platinum.dev",
        "PT_TOKEN":   "pt_live_…"
      }
    }
  }
}
```

`PT_TOKEN` is required — the server refuses to start without it (exit code 2). Mint one in the dashboard → Account → API keys.

On startup the server prints its success signal to stderr:

```
[aec-mcp] ready · API=https://api.platinum.dev · tools=20
```

It identifies itself as `serverInfo.name: "aec"` in the `initialize` response.

### Tools exposed

```
sandbox_create   sandbox_list   sandbox_get   sandbox_delete
exec             run_code       fork          pause          resume
file_read        file_write     file_list     file_find      file_grep
session_create   session_exec   git_clone
template_list    template_from_image          metrics
```

Each tool's JSON schema is in `packages/mcp/index.ts` and reflected in the MCP `tools/list` response — run the smoke test below to see the live catalog. Tool names have no `sandbox_` prefix except the four lifecycle tools; calling a name that isn't in the list returns JSON-RPC error `-32601 unknown tool`. Exec and file semantics (limits, encodings, error shapes) are documented in [Exec & Files](exec-files.md).

> **Status: broken tools.** `session_create`, `session_exec`, and `git_clone` still appear in the catalog, but their backing HTTP endpoints were removed — every call returns a 404. To clone a repo, use `exec` with `git` directly (`["git", "clone", "<url>", "/path"]`) on a template that has git installed. There is no persistent-session alternative; each `exec` starts fresh.

**`run_code` needs a runtime.** `sandbox_create` defaults to the `pt-base` template, whose rootfs is busybox-only — no Python or Node. Create the sandbox from a runtime-capable template first (e.g. `template_from_image` with `python:3.13-slim`, or your org's Python template), or `run_code` fails out of the box.

### Verify it works

```bash
# from outside the agent, just to smoke-test
PT_API_URL=https://api.platinum.dev PT_TOKEN=pt_live_… \
  bun run packages/mcp/index.ts <<EOF
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{}}}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"sandbox_list","arguments":{"limit":1}}}
EOF
```

Look for the `[aec-mcp] ready · … · tools=20` banner on stderr and a `tools/list` response containing all 20 tools.

## Agent skill

Skills are short, model-facing instructions that tell an agent how to use a tool. Platinum ships one at `skills/platinum/SKILL.md` (skill name: `platinum`). Copy it into wherever your agent reads skills from — typically `.claude/skills/platinum/SKILL.md`:

```bash
mkdir -p .claude/skills/platinum
cp <repo>/skills/platinum/SKILL.md .claude/skills/platinum/
```

The skill covers: quickstart, when to fork instead of re-create, templates, MCP config, and auto-resume behavior.

## `llms.txt` — single-file API summary

```bash
GET https://www.platinum.dev/llms.txt
```

A curated plaintext summary of the core endpoints — body shapes, one-line descriptions, parameter notes. ~7 KB. It is a summary, not the full surface; the [OpenAPI spec](#openapi-31-spec) is authoritative.

Drop its contents into your agent's system prompt for one-shot grounding.

## OpenAPI 3.1 spec

```bash
GET https://api.platinum.dev/openapi.json
```

Full schema — every path, request/response bodies, auth scheme. Use with `openapi-generator-cli` to mint clients in any language:

```bash
openapi-generator-cli generate \
  -i https://api.platinum.dev/openapi.json \
  -g rust \
  -o ./rust-client
```

## Create-body compatibility aliases

`POST /v1/sandboxes` accepts common SDK-style field spellings alongside the native shape: `templateID` is mapped to `template`, and `metadata` / `envVars` are accepted as-is. `timeoutMs` is **not** a field — it is silently stripped, and the sandbox is created with `auto_stop_minutes: 0` (never stops). Set `auto_stop_minutes` explicitly if you need an idle timeout.

## Common agent recipes

**Fork-on-uncertain-action** — `fork()` returns a plain `{ id, parent_id, state }` result, not a live handle. Rehydrate a `Sandbox` from the id and wait for it to run before exec:

```ts
import { Platinum, Sandbox } from "@platinum-dev/sdk";

async function tryAction(dn: Platinum, parent: Sandbox, action: string[]) {
  const { id } = await parent.fork();
  const fork = new Sandbox(dn, id);
  await fork.waitRunning();
  try {
    const r = await fork.exec(action);
    if (r.exit_code === 0) return { keep: fork, result: r };
    await fork.delete();
    return { keep: parent, result: r };
  } catch (e) {
    await fork.delete().catch(() => {});
    throw e;
  }
}
```

**Long-running agent with state** — set `auto_stop_minutes: 30` + `auto_archive_days: 7`. When the agent's user comes back and hits a preview URL, the edge proxy auto-resumes the sandbox from `stopped` or `archived`, waiting up to 30 s for it to boot. Cost between sessions: stopped sandboxes bill disk storage (GiB-hours) until they archive when storage billing is enabled; archived sandboxes accrue nothing.

**Per-user sandboxes with billing** —
```ts
const sbx = await dn.sandboxes.create({
  template: "py3-data",
  metadata: { user_id: user.id, plan: user.plan },
  auto_stop_minutes: user.plan === "free" ? 10 : 60,
});
```

`GET /v1/billing/usage` returns the org roll-up: `{since, by_event, total_micros, total_usd}` — no per-sandbox detail. For per-user attribution, use `?group=sandbox` for a per-sandbox breakdown and join it with each sandbox's `metadata` from `GET /v1/sandboxes`. `?series=hour|day` gives a time series; `?org_id` is admin-only.

## See also

- **[Webhooks](webhooks.md)** — listen for `sandbox.created` / `sandbox.state_updated` / `sandbox.deleted` events to drive your agent's state machine (a stop shows up as `sandbox.state_updated`; there is no `sandbox.stopped` event)
- **[Exec & Files](exec-files.md)** — ground truth for exec and file-transfer behavior
- **[Persistence](persistence.md)** — fork is the killer agent primitive
