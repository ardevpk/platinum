# dnah MCP server

Exposes DaytoNah's sandbox API as Model Context Protocol tools.
Drop into Claude Desktop / Cursor / Windsurf / any MCP-capable agent.

## Tools shipped (18)

`sandbox_create`, `sandbox_list`, `sandbox_get`, `sandbox_delete`,
`exec`, `run_code`, `fork`, `pause`, `resume`,
`file_read`, `file_write`, `file_list`, `file_find`, `file_grep`,
`session_create`, `session_exec`,
`git_clone`,
`template_list`, `template_from_image`,
`metrics`.

## Install

```sh
cp .mcp.config.example.json ~/.cursor/mcp.json    # or wherever your agent reads MCP config
# edit DNAH_TOKEN and DNAH_API_URL inside
```

Or via the CLI: `dnah mcp` runs this server.

## Run manually for testing

```sh
DNAH_API_URL=http://51.159.202.231:3000 DNAH_TOKEN=dev_admin_token_change_me \
  bun mcp-server/index.ts
```

Then pipe JSON-RPC lines on stdin:

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{}}}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"sandbox_create","arguments":{"language":"bash"}}}
```

## Config snippet for Claude Desktop / Cursor

```json
{
  "mcpServers": {
    "dnah": {
      "command": "bun",
      "args": ["/path/to/daytonah/mcp-server/index.ts"],
      "env": {
        "DNAH_API_URL": "http://51.159.202.231:3000",
        "DNAH_TOKEN":   "your-token-here"
      }
    }
  }
}
```
