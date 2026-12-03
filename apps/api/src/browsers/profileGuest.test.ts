// The guest's profile script (profileGuest.ts) run as the guest runs it, `node -e`, against a
// stand-in DevTools endpoint: a load started before Chromium answers waits for it; a capture asks once.
import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PROFILE_GUEST_SCRIPT } from './profileGuest';

const hasNode = Bun.spawnSync(['node', '--version']).exitCode === 0;
const port = 23000 + Math.floor(Math.random() * 2000);   // below the ephemeral range

/** A DevTools endpoint that answers Storage.setCookies; it starts listening after `delayMs`. */
function devtools(delayMs: number) {
  const got: string[] = [];
  let srv: ReturnType<typeof Bun.serve> | null = null;
  const timer = setTimeout(() => {
    srv = Bun.serve({
      port, hostname: '127.0.0.1',
      fetch(req, server) {
        const u = new URL(req.url);
        if (u.pathname === '/json/version') return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/x` });
        if (server.upgrade(req, { data: undefined })) return undefined;
        return new Response('no', { status: 404 });
      },
      websocket: {
        message(ws, data) {
          const m = JSON.parse(String(data));
          got.push(m.method);
          ws.send(JSON.stringify({ id: m.id, result: {} }));
        },
      },
    });
  }, delayMs);
  return { got, stop: () => { clearTimeout(timer); srv?.stop(true); } };
}

const run = async (mode: string, arg: string) => {
  const p = Bun.spawn(['node', '-e', PROFILE_GUEST_SCRIPT, mode, arg], { env: { ...process.env, PT_PROFILE_CDP_PORT: String(port) }, stdout: 'pipe' });
  const out = await new Response(p.stdout).text();
  return { code: await p.exited, out: out.trim() };
};

test.skipIf(!hasNode)('a load started before Chromium answers waits for it, then loads the cookies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgs-'));
  const state = join(dir, 'state.json');
  writeFileSync(state, JSON.stringify({ cookies: [{ name: 'sid', value: 'v', domain: 'example.com', path: '/' }], origins: [] }));
  const d = devtools(600);
  try {
    const t0 = Date.now();
    const r = await run('load', state);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ ok: true, cookies: 1, origins: 0 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(500);
    expect(d.got).toContain('Storage.setCookies');
  } finally { d.stop(); }
}, 20_000);

test.skipIf(!hasNode)('a capture finds no Chromium and says so at once', async () => {
  const t0 = Date.now();
  const r = await run('capture', '/nonexistent');
  expect(r.code).toBe(1);
  expect(JSON.parse(r.out)).toEqual({ ok: false, error: 'Chromium is not answering on its DevTools endpoint' });
  expect(Date.now() - t0).toBeLessThan(3_000);
});
