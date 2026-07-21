import { defineConfig } from 'tsup';

// Bundle the whole CLI into one ESM file for fast startup (no node_modules
// resolution at boot). Credentials live in a 0600 file (see auth.ts) — there is
// no native dependency, so the single bundle runs anywhere node 18+ does.
// The shebang on src/main.ts is preserved by tsup, which also chmod +x's output.
export default defineConfig({
  entry: { pt: 'src/main.ts' },
  format: ['esm'],
  target: 'node18',
  platform: 'node',
  bundle: true,
  clean: true,
  minify: false,
  splitting: false,
  // tsup externalizes package.json `dependencies` by default (they're resolved
  // from node_modules at runtime). The MCP server is inlined instead: its
  // `exports` points at raw .ts source (with .js-extension imports only a
  // bundler resolves), and it isn't published to npm — so plain `node
  // dist/pt.js mcp start` can only work if it's bundled in. The SDK rides along
  // so the single file (and the bun --compile bin) is self-contained.
  noExternal: ['@platinum-dev/mcp', '@platinum-dev/sdk'],
  loader: { '.json': 'json' },
});
