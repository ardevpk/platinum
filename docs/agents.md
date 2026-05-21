# Agents

AegentCloud ships first-class hooks for AI agents — MCP server, agent skill, `llms.txt`, OpenAPI 3.1. Drop in one line; the model gets a sandbox.

## MCP server (Claude Code, Cursor, Windsurf, …)

The MCP server is a stdio JSON-RPC process that exposes 20 sandbox tools to any MCP-capable client.

### Add to Claude Code

```bash
# ~/.mcp.config.json or .mcp.config.json in your project root
{
  "mcpServers": {
    "aegent-cloud": {
      "command": "bun",
      "args":    ["run", "<repo>/packages/mcp/index.ts"],
      "env":     {
        "AEC_API_URL": "https://api.mikroos.com",
        "AEC_TOKEN":   "dnah_live_…"
      }
    }
  }
}
```

After Claude Code picks it up, the agent can call `sandbox_create`, `sandbox_exec`, `sandbox_files_write`, `sandbox_run_code`, etc. directly.

### Tools exposed

```
sandbox_create        sandbox_list          sandbox_get          sandbox_delete
sandbox_exec          sandbox_run_code      sandbox_terminal     sandbox_metrics
sandbox_files_write   sandbox_files_read    sandbox_files_list   sandbox_files_grep
sandbox_files_find    sandbox_files_replace sandbox_files_mkdir  sandbox_files_delete
sandbox_expose        sandbox_pause         sandbox_resume       sandbox_fork
```

Each tool's JSON schema is in `packages/mcp/index.ts` and reflected in the MCP `tools/list` response.

### Verify it works

```bash
# from outside Claude, just to smoke-test
AEC_API_URL=https://api.mikroos.com AEC_TOKEN=dnah_live_… \
  bun run packages/mcp/index.ts <<EOF
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{}}}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"sandbox_list","arguments":{"limit":1}}}
EOF
```

## Agent skill (npx skills add)

Skills are short, model-facing instructions that tell an agent how to use a tool. AegentCloud ships one at `skills/aec/SKILL.md`.

```bash
# from your project root
npx skills add aegent-cloud/aec
```

Drops `SKILL.md` into wherever your agent reads from (typically `.claude/skills/` or `skills/`). The agent now knows when to use sandboxes, how to format the calls, and what to expect back.

The skill covers: when to spawn, when to fork instead of re-create, expose-URL semantics, fork+exec+delete patterns, error handling.

## `llms.txt` — single-file API summary

```bash
GET https://api.mikroos.com/llms.txt
```

LLM-tuned API reference — every endpoint, body shape, one-line description, parameter notes. ~6 KB plaintext. Inspired by Anthropic + Daytona's `llms.txt` convention.

Drop the URL into your agent's system prompt or use Anthropic's `<resource>` tag for one-shot grounding.

## OpenAPI 3.1 spec

```bash
GET https://api.mikroos.com/openapi.json
```

Full schema — 51 paths, request/response bodies, auth scheme. Use with `openapi-generator-cli` to mint clients in any language:

```bash
openapi-generator-cli generate \
  -i https://api.mikroos.com/openapi.json \
  -g rust \
  -o ./rust-client
```

## E2B drop-in

For agents already wired against the E2B SDK (`@e2b/code-interpreter`, `e2b_code_interpreter`):

```bash
export E2B_API_URL=https://api.mikroos.com
export E2B_API_KEY=$AEC_TOKEN
```

```python
from e2b_code_interpreter import Sandbox

with Sandbox() as sbx:
    print(sbx.run_code("import sys; print(sys.version)").results)
```

We accept E2B's body shapes:
- `POST /v1/sandboxes` accepts `{templateID, metadata, envVars, timeoutMs}` alongside our native shape
- `/pause`, `/resume`, `/files/watch`, `/files` (raw body) are spelled the same

## Common agent recipes

**Fork-on-uncertain-action** —
```ts
async function tryAction(parent, action) {
  const fork = await parent.fork();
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

**Long-running agent with state** — set `auto_stop_minutes: 30` + `auto_archive_days: 7`. Agent's user comes back later, hits a preview URL → auto-resume unarchives the sandbox transparently. State preserved, $0 cost between sessions.

**Per-user sandboxes with billing** —
```ts
const sbx = await dn.sandboxes.create({
  template: "py3-data",
  metadata: { user_id: user.id, plan: user.plan },
  auto_stop_minutes: user.plan === "free" ? 10 : 60,
});
```

Then `GET /v1/billing/usage` for the org roll-up — units, micros, USD by event type. Filter client-side on `metadata.user_id` to break it down per user.

## See also

- **[Webhooks](webhooks.md)** — listen for `sandbox.created` / `sandbox.stopped` events to drive your agent's state machine
- **[Persistence](persistence.md)** — fork is the killer agent primitive
