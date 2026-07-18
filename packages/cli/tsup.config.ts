import { defineConfig } from 'tsup';

// Bundle the whole CLI into one ESM file for fast startup (no node_modules
// resolution at boot). The native keychain is kept external + optional so the
// package installs even where prebuilt binaries aren't available (file fallback).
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
  external: ['@napi-rs/keyring'],
  // tsup externalizes package.json `dependencies` by default (they're resolved
  // from node_modules at runtime). The MCP server is inlined instead: its
  // `exports` points at raw .ts source (with .js-extension imports only a
  // bundler resolves), and it isn't published to npm — so plain `node
  // dist/pt.js mcp start` can only work if it's bundled in. The SDK rides along
  // so the single file (and the bun --compile bin) is self-contained.
  noExternal: ['@platinum-dev/mcp', '@platinum-dev/sdk'],
  loader: { '.json': 'json' },
});
