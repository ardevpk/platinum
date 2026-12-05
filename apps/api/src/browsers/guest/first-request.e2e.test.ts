// Every kind of new tab's first request and first document, run for real: a local Chromium with the
// guest's switches and fingerprint env, behind the CDP proxy (cdp-proxy.cjs part 2), for a Windows
// and a Linux persona. The first request must carry the persona's client hints, the same as the
// tab's next one (Chromium's own build sends Linux and no "Google Chrome" on a new tab's first
// request, before the override reaches it), a tab apart from its opener must not wait for the
// injector, and the first document must run with the init script and history.length 1. Skipped
// where no Chromium is found: set PT_TEST_CHROME, or have playwright's in its cache.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join } from 'node:path';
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
const stop: (() => void)[] = [];
afterAll(() => { for (const s of stop.reverse()) s(); });

type Client = { send: (method: string, params?: object, sessionId?: string) => Promise<any>; close: () => void };
async function cdp(url: string): Promise<Client> {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x.result ?? x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, close: () => w.close() };
}
const until = async <T>(f: () => Promise<T> | T, ms: number): Promise<T | null> => {
  for (const end = performance.now() + ms; performance.now() < end;) { const v = await f(); if (v) return v; await Bun.sleep(10); }
  return null;
};
// High-entropy hints the site asks for: the profile keeps them for the origin's later first requests.
const ACCEPT_CH = 'Sec-CH-UA-Platform-Version, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Model, Sec-CH-UA-WoW64';
const PAGE = `<!doctype html><body><script>window.__pt = { platform: navigator.platform, share: 'share' in navigator, hl: history.length };</script>`;
const KINDS = ['createTarget url', 'about:blank then navigate', 'createTarget url, new context', 'window.open', 'window.open noopener', 'target=_blank link'] as const;
const free = (port: number) => new Promise<boolean>((r) => {
  const s = createServer();
  s.once('error', () => r(false));
  s.listen(port, '127.0.0.1', () => s.close(() => r(true)));
});
/** A proxy port and Chromium's beside it, both free now: below the ephemeral range (32768+), and
 *  apart from the other browser tests' ports. */
async function ports() {
  for (let i = 0; i < 50; i++) {
    const p = 32000 + Math.floor(Math.random() * 350) * 2;
    if (await free(p) && await free(p + 1)) return p;
  }
  throw new Error('no free port pair');
}

for (const persona of ['windows', 'linux'] as const) {
  test.skipIf(!chrome)(`a ${persona} persona: every new tab's first request has the persona's client hints and its first document the init script`, async () => {
    const version = /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];
    const fp = fingerprintFor('first-request', { platform: persona }, version);
    const env = { ...process.env, ...fingerprintEnv(fp) } as Record<string, string>;
    let c: Client | null = null;
    // A port taken between the check and the listen ends that proxy at once: another pair, then.
    for (let tries = 0; tries < 3 && !c; tries++) {
      const proxyPort = await ports(), chromePort = proxyPort + 1;
      const profile = mkdtempSync(join(tmpdir(), 'pt-first-request-'));
      const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${chromePort}`
        : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
      const c1 = Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags} ${CHROMIUM_START_URL} ${FINGERPRINT_FLAGS}`], { env, stdout: 'ignore', stderr: 'ignore' });
      const c2 = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
        env: { ...env, PT_PROXY_PORT: String(proxyPort), PT_CHROMIUM_PORT: String(chromePort), PT_PROXY_HOST: '127.0.0.1' }, stdout: 'ignore', stderr: 'ignore',
      });
      stop.push(() => { c1.kill(9); c2.kill(9); rmSync(profile, { recursive: true, force: true }); });
      for (let i = 0; i < 100 && !c && c2.exitCode === null; i++) { await Bun.sleep(100); c = await cdp(`ws://127.0.0.1:${proxyPort}/`).catch(() => null); }
    }
    const seen = new Map<string, { t: number; h: Record<string, string> }>();
    const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => {
      const u = new URL(req.url), h: Record<string, string> = {};
      req.headers.forEach((v, k) => { h[k] = v; });
      if (!seen.has(u.search)) seen.set(u.search, { t: performance.now(), h });
      return new Response(PAGE, { headers: { 'content-type': 'text/html', 'accept-ch': ACCEPT_CH } });
    } });
    stop.push(() => site.stop(true));
    const origin = `http://127.0.0.1:${site.port}`;
    expect(c).not.toBeNull();
    stop.push(() => c!.close());
    const read = (sessionId: string) => until(async () => (await c!.send('Runtime.evaluate', { expression: 'window.__pt', returnByValue: true }, sessionId)).result?.value, 5000);

    // The opener, on the site (whose Accept-CH the profile keeps).
    const { targetId: opener } = await c!.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: os } = await c!.send('Target.attachToTarget', { targetId: opener, flatten: true });
    await c!.send('Page.navigate', { url: `${origin}/?opener` }, os);
    expect(await read(os)).not.toBeNull();

    const hints = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).filter(([k]) => k.startsWith('sec-ch-ua')).sort());
    const got: Record<string, unknown> = {}, want: Record<string, unknown> = {};
    for (const kind of KINDS) {
      const tag = `?${kind.replace(/\W+/g, '-')}`, url = `${origin}/${tag}`;
      const before = new Set((await c!.send('Target.getTargets')).targetInfos.map((t: any) => t.targetId));
      const t0 = performance.now();
      let targetId = '', ctx = '';
      if (kind.startsWith('createTarget')) {
        if (kind.endsWith('new context')) ctx = (await c!.send('Target.createBrowserContext', {})).browserContextId;
        targetId = (await c!.send('Target.createTarget', { url, ...(ctx ? { browserContextId: ctx } : {}) })).targetId;
      } else if (kind === 'about:blank then navigate') {
        targetId = (await c!.send('Target.createTarget', { url: 'about:blank' })).targetId;
      } else {
        const open = kind === 'window.open' ? `window.open(${JSON.stringify(url)})`
          : kind === 'window.open noopener' ? `window.open(${JSON.stringify(url)}, '_blank', 'noopener')`
          : `(() => { const a = document.createElement('a'); a.href = ${JSON.stringify(url)}; a.target = '_blank'; document.body.append(a); a.click(); })()`;
        await c!.send('Runtime.evaluate', { expression: `${open}; 1`, userGesture: true }, os);
        targetId = (await until(async () => (await c!.send('Target.getTargets')).targetInfos.find((t: any) => t.type === 'page' && !before.has(t.targetId))?.targetId, 3000)) ?? '';
      }
      const { sessionId } = await c!.send('Target.attachToTarget', { targetId, flatten: true });
      if (kind === 'about:blank then navigate') await c!.send('Page.navigate', { url }, sessionId);
      const first = await until(() => seen.get(tag), 5000);
      const doc = await read(sessionId);
      // The tab's next request has the override: its hints are the persona's as Chromium writes them.
      await c!.send('Page.navigate', { url: `${url}-next` }, sessionId);
      const next = await until(() => seen.get(`${tag}-next`), 5000);
      const firstHints = hints(first?.h ?? {}), nextHints = hints(next?.h ?? {});
      got[kind] = {
        hints: firstHints, low: ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform'].every((k) => k in firstHints),
        doc: doc && { platform: doc.platform, share: doc.share, hl: kind === 'about:blank then navigate' ? 1 : doc.hl },
        fast: kind.includes('noopener') || kind.includes('link') ? first != null && first.t - t0 < 500 : true,
      };
      // A new context keeps no Accept-CH yet: its first request has the low-entropy hints only.
      want[kind] = {
        hints: Object.fromEntries(Object.entries(nextHints).filter(([k]) => k in firstHints)), low: true,
        doc: { platform: fp.navigatorPlatform, share: persona === 'windows', hl: 1 }, fast: true,
      };
      expect(nextHints['sec-ch-ua-platform']).toBe(`"${fp.uaMetadata.platform}"`);
      expect(nextHints['sec-ch-ua']).toContain('"Google Chrome"');
      await c!.send('Target.closeTarget', { targetId });
      if (ctx) await c!.send('Target.disposeBrowserContext', { browserContextId: ctx });
    }
    expect(got).toEqual(want);
  }, 60_000);
}
