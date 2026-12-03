// The page a client meets, run for real: a local Chromium started as the guest's supervisor starts it
// (image.ts CHROMIUM_FLAGS, CHROMIUM_START_URL, the fingerprint's switches) behind the guest's CDP
// proxy (cdp-proxy.cjs, part 4). The first page is a committed about:blank, a browser whose last page
// closed gets one back, a client that opens its own in time is not fought, and a page stuck on its
// initial empty document (URL '') is replaced before a client goes on: Playwright's connectOverCDP
// waits on such a page forever.
// Skipped where no Chromium is found: set PT_TEST_CHROME, or have playwright's in its cache.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { CHROMIUM_FLAGS, CHROMIUM_START_URL, FINGERPRINT_FLAGS } from '../image';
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
const kills: (() => void)[] = [];
afterAll(() => { for (const k of kills) k(); });

type Client = { send: (method: string, params?: object, sessionId?: string) => Promise<any>; close: () => void };
async function cdp(url: string): Promise<Client> {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, (x) => r(x.result ?? x)); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, close: () => w.close() };
}

let port = 43000 + Math.floor(Math.random() * 2000);
/** A Chromium started as the supervisor starts it, and the guest's CDP proxy in front of it. */
async function guest() {
  const proxyPort = (port += 2), chromePort = proxyPort + 1;
  const profile = mkdtempSync(join(tmpdir(), 'pt-pages-test-'));
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];
  const env = { ...process.env, ...fingerprintEnv(fingerprintFor('pages', { country: 'US' }, version)) } as Record<string, string>;
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${chromePort}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  const c = Bun.spawn(['sh', '-c', `TZ="\${PT_BROWSER_TZ:-UTC}" exec '${chrome}' ${flags} ${CHROMIUM_START_URL} ${FINGERPRINT_FLAGS}`], { env, stdout: 'ignore', stderr: 'ignore' });
  const p = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...env, PT_PROXY_PORT: String(proxyPort), PT_CHROMIUM_PORT: String(chromePort), PT_PROXY_HOST: '127.0.0.1' }, stdout: 'ignore', stderr: 'inherit',
  });
  kills.push(() => { p.kill(9); c.kill(9); rmSync(profile, { recursive: true, force: true }); });
  let client: Client | null = null;
  for (let i = 0; i < 100 && !client; i++) { await Bun.sleep(100); client = await cdp(`ws://127.0.0.1:${proxyPort}/`).catch(() => null); }
  expect(client).not.toBeNull();
  return { client: client!, connect: () => cdp(`ws://127.0.0.1:${proxyPort}/`) };
}

const pages = async (c: Client) => (await c.send('Target.getTargets')).targetInfos.filter((t: any) => t.type === 'page');
/** The page's main frame as the page itself has committed it (a URL-'' target has committed nothing). */
async function frameUrl(c: Client, targetId: string) {
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  const tree = await c.send('Page.getFrameTree', {}, sessionId);
  await c.send('Target.detachFromTarget', { sessionId });
  return tree.frameTree.frame.url as string;
}
async function waitFor<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms: number): Promise<T> {
  const end = Date.now() + ms;
  let v = await read();
  while (!ok(v) && Date.now() < end) { await Bun.sleep(100); v = await read(); }
  return v;
}

test.skipIf(!chrome)('the first page a client meets is a committed about:blank, never the New Tab page or an empty document', async () => {
  const { client } = await guest();
  const first = await waitFor(() => pages(client), (p) => p.length > 0 && p[0].url !== '', 5000);
  expect(first.map((t: any) => t.url)).toEqual(['about:blank']);
  expect(await frameUrl(client, first[0].targetId)).toBe('about:blank');
  client.close();
}, 30_000);

test.skipIf(!chrome)('the last page closed comes back as about:blank after a second; a client that opens its own in time is not fought', async () => {
  const { client } = await guest();
  const [first] = await waitFor(() => pages(client), (p) => p.length > 0, 5000);
  await client.send('Target.closeTarget', { targetId: first.targetId });
  await Bun.sleep(300);
  expect(await pages(client)).toHaveLength(0);
  const back = await waitFor(() => pages(client), (p) => p.length > 0 && p[0].url === 'about:blank', 3000);
  expect(back.map((t: any) => t.url)).toEqual(['about:blank']);
  expect(await frameUrl(client, back[0].targetId)).toBe('about:blank');

  // Closing the last page and opening another within the second: only the client's page, not two.
  await client.send('Target.closeTarget', { targetId: back[0].targetId });
  await Bun.sleep(150);
  const { targetId: mine } = await client.send('Target.createTarget', { url: 'about:blank#mine' });
  await Bun.sleep(2000);
  expect((await pages(client)).map((t: any) => t.targetId)).toEqual([mine]);
  client.close();
}, 30_000);

test.skipIf(!chrome)('a page stuck on its empty document (URL \'\') is replaced by about:blank before a client goes on', async () => {
  const { client, connect } = await guest();
  const [first] = await waitFor(() => pages(client), (p) => p.length > 0, 5000);
  // The state seen on Dev: a tab whose first load was cancelled. A server that accepts and never
  // answers holds the load; stopping it leaves the tab on its initial empty document.
  const hole = net.createServer((s) => { s.on('error', () => {}); }).listen(0, '127.0.0.1');
  kills.push(() => hole.close());
  await new Promise((r) => hole.once('listening', r));
  const { targetId: stuck } = await client.send('Target.createTarget', { url: `http://127.0.0.1:${(hole.address() as net.AddressInfo).port}/` });
  await Bun.sleep(300);
  const { sessionId } = await client.send('Target.attachToTarget', { targetId: stuck, flatten: true });
  await client.send('Page.stopLoading', {}, sessionId);
  await client.send('Target.detachFromTarget', { sessionId });
  await client.send('Target.closeTarget', { targetId: first.targetId });
  const only = await waitFor(() => pages(client), (p) => p.length === 1 && p[0].url === '', 2000);
  expect(only.map((t: any) => [t.targetId, t.url])).toEqual([[stuck, '']]);
  client.close();

  // A client connecting once it has been stuck for longer than the proxy waits finds it replaced.
  await Bun.sleep(1800);
  const next = await connect();
  const now = await pages(next);
  expect(now.map((t: any) => t.url)).toEqual(['about:blank']);
  expect(now[0].targetId).not.toBe(stuck);
  expect(await frameUrl(next, now[0].targetId)).toBe('about:blank');
  next.close();
}, 30_000);
