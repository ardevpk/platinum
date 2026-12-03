// solve_captchas for real: a local Chromium with the guest's switches and CDP proxy, a page with
// Cloudflare's Turnstile test sitekey that always asks for a click, and a client that only
// navigates and reads the token input through the DOM (it never clicks and never enables Runtime).
// With the solver file beside the proxy the widget gets its click and a token; without it, none.
// Needs Chromium (PT_TEST_CHROME, or playwright's in its cache) and challenges.cloudflare.com;
// skipped without PT_CAPTCHA_E2E=1, like the other tests that reach Cloudflare.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS } from '../image';
import { fingerprintEnv, fingerprintFor } from '../fingerprint';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  const cache = join(homedir(), '.cache/ms-playwright');
  if (!existsSync(cache)) return null;
  for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
    const p = join(cache, d, 'chrome-linux64/chrome');
    if (existsSync(p)) return p;
  }
  return null;
}
const chrome = findChrome();
const run = !!chrome && process.env.PT_CAPTCHA_E2E === '1';
const procs: { kill: (s?: number) => void }[] = [];
const dirs: string[] = [];
afterAll(() => { for (const p of procs) p.kill(9); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

// Cloudflare's documented test sitekey that always shows the interactive checkbox.
const INTERACTIVE = '3x00000000000000000000FF';
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: () => new Response(`<!doctype html><html><head><script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script></head>
<body style="margin:40px"><form><div class="cf-turnstile" data-sitekey="${INTERACTIVE}"></div></form></body></html>`, { headers: { 'content-type': 'text/html' } }),
});
afterAll(() => site.stop(true));

async function cdp(url: string) {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, (x) => r(x.result ?? x)); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, close: () => w.close() };
}

/** Starts Chromium and the proxy (with the solver file or without), opens the page, and waits up to `ms` for a token. */
async function tokenAfter(withSolver: boolean, ms: number): Promise<number> {
  const port = 43000 + Math.floor(Math.random() * 2000);
  const profile = mkdtempSync(join(tmpdir(), 'pt-solver-test-')); dirs.push(profile);
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];
  const env = { ...process.env, ...fingerprintEnv(fingerprintFor('solver-e2e', { country: 'US' }, version)) } as Record<string, string>;
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port + 1}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  const c1 = Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS}`], { env, stdout: 'ignore', stderr: 'ignore' });
  const c2 = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(port + 1), PT_PROXY_HOST: '127.0.0.1',
      PT_CAPTCHA_SOLVER_FILE: withSolver ? join(import.meta.dir, 'captcha-solver.cjs') : join(profile, 'none.cjs') },
    stdout: 'ignore', stderr: 'inherit',
  });
  procs.push(c1, c2);
  try {
    let c: Awaited<ReturnType<typeof cdp>> | null = null;
    for (let i = 0; i < 100 && !c; i++) { try { c = await cdp(`ws://127.0.0.1:${port}/`); } catch { await Bun.sleep(100); } }
    const { targetId } = await c!.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await c!.send('Target.attachToTarget', { targetId, flatten: true });
    await c!.send('Page.navigate', { url: `http://127.0.0.1:${site.port}/` }, sessionId);
    for (const end = Date.now() + ms; Date.now() < end;) {
      await Bun.sleep(1000);
      const { root } = await c!.send('DOM.getDocument', { depth: 0 }, sessionId);
      const q = await c!.send('DOM.querySelector', { nodeId: root?.nodeId, selector: 'input[name="cf-turnstile-response"]' }, sessionId);
      if (!q?.nodeId) continue;
      const a: string[] = (await c!.send('DOM.getAttributes', { nodeId: q.nodeId }, sessionId)).attributes ?? [];
      const v = a[a.indexOf('value') + 1];
      if (a.includes('value') && v) { c!.close(); return v.length; }
    }
    c!.close();
    return 0;
  } finally { c1.kill(9); c2.kill(9); }
}

test.skipIf(!run)('with solve_captchas the browser clicks an interactive Turnstile itself, and the page gets its token', async () => {
  expect(await tokenAfter(true, 30_000)).toBeGreaterThan(0);
}, 60_000);

test.skipIf(!run)('without the solver file, nothing clicks: the same widget has no token', async () => {
  expect(await tokenAfter(false, 15_000)).toBe(0);
}, 40_000);
