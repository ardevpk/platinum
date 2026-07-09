# @platinum-dev/mcp

Exposes Platinum's sandbox API as Model Context Protocol tools over stdio
(built on the official `@modelcontextprotocol/sdk`).
Drop into Claude Desktop / Cursor / Windsurf / any MCP-capable agent.

## Tools shipped (20)

`sandbox_create`, `sandbox_list`, `sandbox_get`, `sandbox_delete`,
`exec`, `run_code`, `fork`, `pause`, `resume`,
`file_read`, `file_write`, `file_list`, `file_find`, `file_grep`,
`session_create`, `session_exec`,
`git_clone`,
`template_list`, `template_from_image`,
`metrics`.

Honest notes on scope:

- **Sessions** are lightweight client-side shims: the working directory persists
  across `session_exec` calls (tracked by the server process and re-entered on
  every call), which covers the common `cd repo && ...` agent pattern. Env vars,
  shell functions, and background processes do **not** persist between calls,
  and sessions do not survive an MCP server restart.
- **`git_clone`** runs `git clone` via `exec` inside the guest — the sandbox
  image must have git installed. The default busybox rootfs does not; use a
  template built from an image that ships git.

## Install

```sh
cd packages/mcp && bun install
cp .mcp.config.example.json ~/.cursor/mcp.json    # or wherever your agent reads MCP config
# edit PT_TOKEN, PT_API_URL, and the absolute path inside
```

## Run manually for testing

```sh
PT_API_URL=https://api.platinum.dev PT_TOKEN=pt_live_... \
  bun packages/mcp/index.ts
```

Then pipe JSON-RPC lines on stdin:

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"sandbox_create","arguments":{"language":"bash"}}}
```

## Config snippet for Claude Desktop / Cursor

```json
{
  "mcpServers": {
    "platinum": {
      "command": "bun",
      "args": ["/path/to/platinum/packages/mcp/index.ts"],
      "env": {
        "PT_API_URL": "https://api.platinum.dev",
        "PT_TOKEN":   "your-token-here"
      }
    }
  }
}
```
