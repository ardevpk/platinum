// The warm web cache's seed (guest/web-cache-seed.cjs) against a stand-in for Chromium's DevTools and a
// stand-in site: every request is paused before it is sent; a stylesheet, script, font or image goes on
// to Chromium's network stack (and so its cache) untouched; a page is fetched by the seed itself and
// handed to Chromium uncacheable, without its cookies or validators, a redirect as it came; anything
// else is refused. It reads the browser's user agent without "Headless", walks the list once per pass
// within its time budget, and ends with Browser.close.
//
// Run: cd apps/api && bun test src/browsers/guest/web-cache-seed.test.ts
import { expect, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { CHROME_FULL_VERSION, fingerprintFor } from '../fingerprint';

const SEED = join(import.meta.dir, 'web-cache-seed.cjs');
const hasNode = Bun.spawnSync(['node', '--version']).exitCode === 0;
const PAGE = '<!doctype html><title>a page</title><script src=/app.js></script>';
/** The pinned Chromium's own user agent, headless (its /json/version), as the warm-up reports it. */
const HEADLESS_UA = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/${CHROME_FULL_VERSION.split('.')[0]}.0.0.0 Safari/537.36`;

/** A site: /a answers a page with a cookie, validators and a gzip body; /r redirects to /a. */
function site() {
  const asked: { path: string; ua: string | null; cookie: string | null }[] = [];
  const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) {
    const u = new URL(req.url);
    asked.push({ path: u.pathname, ua: req.headers.get('user-agent'), cookie: req.headers.get('cookie') });
    if (u.pathname === '/r') return new Response(null, { status: 302, headers: { Location: '/a', 'Set-Cookie': 'r=1' } });
    return new Response(gzipSync(PAGE), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip',
      'Cache-Control': 'public, max-age=600', ETag: '"abc"', 'Last-Modified': 'Tue, 08 Dec 2026 10:00:00 GMT', 'Set-Cookie': 'sid=secret' } });
  } });
  return { srv, asked };
}

/** A stand-in DevTools endpoint: each navigation pauses the page's request, a script's, an XHR's and a
 *  beacon's, then fires the load event. Records what the seed sends. */
function devtools(fetchEnableError = false) {
  const seen = { navigated: [] as string[], ua: '', patterns: [] as any[], fulfilled: [] as any[], continued: [] as any[], failed: [] as any[], closed: false };
  const srv = Bun.serve({ port: 0, hostname: '127.0.0.1',
    fetch(req, s) {
      if (new URL(req.url).pathname === '/json/version') {
        return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${s.port}/devtools/browser/x`,
          'User-Agent': HEADLESS_UA });
      }
      return s.upgrade(req) ? undefined : new Response('', { status: 400 });
    },
    websocket: { message(ws, raw) { answer(ws, raw); } },
  });
  function answer(ws: { send(m: string): unknown; close(): void }, raw: string | Buffer): void {
    const m = JSON.parse(String(raw));
    const ok = (result: unknown = {}) => { ws.send(JSON.stringify({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) })); };
    const ev = (method: string, params: unknown) => { ws.send(JSON.stringify({ method, params, sessionId: 's1' })); };
    switch (m.method) {
      case 'Target.createTarget': ok({ targetId: 't1' }); return;
      case 'Target.attachToTarget': ok({ sessionId: 's1' }); return;
      case 'Network.setUserAgentOverride': seen.ua = m.params.userAgent; ok(); return;
      case 'Fetch.enable':
        seen.patterns = m.params.patterns;
        if (fetchEnableError) ws.send(JSON.stringify({ id: m.id, error: { code: -32602, message: 'Unknown resource type' }, sessionId: m.sessionId }));
        else ok();
        return;
      case 'Fetch.fulfillRequest': seen.fulfilled.push(m.params); ok(); return;
      case 'Fetch.continueRequest': seen.continued.push(m.params); ok(); return;
      case 'Fetch.failRequest': seen.failed.push(m.params); ok(); return;
      case 'Browser.close': seen.closed = true; ws.close(); return;
      case 'Page.navigate': {
        ok({ frameId: 'f1' });
        if (m.params.url === 'about:blank') return;
        seen.navigated.push(m.params.url);
        const n = seen.navigated.length;
        const paused = (requestId: string, resourceType: string, url: string, method = 'GET') =>
          ev('Fetch.requestPaused', { requestId, resourceType, request: { url, method, headers: {} } });
        paused(`doc${n}`, 'Document', m.params.url);
        paused(`js${n}`, 'Script', new URL('/app.js', m.params.url).href);
        paused(`xhr${n}`, 'XHR', new URL('/api/x', m.params.url).href);
        paused(`ping${n}`, 'Ping', new URL('/beacon', m.params.url).href, 'POST');
        ev('Network.requestWillBeSent', { requestId: `doc${n}` });
        setTimeout(() => ev('Page.loadEventFired', {}), 50);
        return;
      }
      default: ok();
    }
  }
  return { srv, seen };
}

test.skipIf(!hasNode)('pages never reach Chromium\'s network stack, static assets do untouched, and nothing else goes out', async () => {
  const a = site(), d = devtools();
  try {
    const base = `http://127.0.0.1:${a.srv.port}`;
    const p = Bun.spawn(['node', SEED, String(d.srv.port), '60', '2', `${base}/a`, `${base}/r`], { stdout: 'pipe', stderr: 'pipe' });
    expect(await p.exited).toBe(0);
    const out = JSON.parse((await new Response(p.stdout).text()).trim());
    // Two passes over the list, in order.
    expect(d.seen.navigated).toEqual([`${base}/a`, `${base}/r`, `${base}/a`, `${base}/r`]);
    expect(out).toMatchObject({ visited: 4, loaded: 4, pages: 4, assets: 4, refused: 8 });
    // Every request, paused before it is sent.
    expect(d.seen.patterns).toEqual([{ urlPattern: '*', requestStage: 'Request' }]);
    // A desktop Chrome's user agent, not the headless one, on the pages too; no cookie sent. It is the one a
    // browser of the default platform (linux) carries, byte for byte: Wikipedia's assets vary on User-Agent, and
    // Chromium's cache answers such an entry only to a request with the user agent it was stored with.
    const ua = fingerprintFor('any', { platform: 'linux' }).userAgent;
    expect(ua).toBe(HEADLESS_UA.replace('HeadlessChrome', 'Chrome'));
    expect(d.seen.ua).toBe(ua);
    // (Only the walk's own paths: a machine's port probe may ask the stand-in site for / too.)
    const walk = a.asked.filter((x) => x.path === '/a' || x.path === '/r');
    expect(walk.map((x) => x.path)).toEqual(['/a', '/r', '/a', '/r']);
    expect(walk.filter((x) => x.ua !== ua || x.cookie !== null)).toEqual([]);
    // Each page handed over uncacheable: its body decoded, no cookie, no validator, no encoding.
    expect(d.seen.fulfilled).toHaveLength(4);
    for (const f of d.seen.fulfilled) {
      const h = Object.fromEntries(f.responseHeaders.map((x: any) => [x.name.toLowerCase(), x.value]));
      expect(h['cache-control']).toBe('no-store');
      for (const k of ['set-cookie', 'etag', 'last-modified', 'content-encoding', 'content-length', 'expires', 'age']) expect(h[k]).toBeUndefined();
      if (f.responseCode === 302) {
        expect(h.location).toBe('/a');
        expect(Buffer.from(f.body, 'base64').length).toBe(0);
      } else {
        expect(f.responseCode).toBe(200);
        expect(h['content-type']).toBe('text/html; charset=utf-8');
        expect(Buffer.from(f.body, 'base64').toString()).toBe(PAGE);
      }
    }
    expect(d.seen.fulfilled.map((f) => f.responseCode).sort()).toEqual([200, 200, 302, 302]);
    // The script goes on untouched (into Chromium's cache); the XHR and the beacon are refused.
    expect(d.seen.continued).toEqual(['js1', 'js2', 'js3', 'js4'].map((requestId) => ({ requestId })));
    expect(d.seen.failed.map((x) => x.requestId).sort()).toEqual(['ping1', 'ping2', 'ping3', 'ping4', 'xhr1', 'xhr2', 'xhr3', 'xhr4']);
    expect(new Set(d.seen.failed.map((x) => x.errorReason))).toEqual(new Set(['BlockedByClient']));
    // Chromium is closed, so it writes its cache index.
    expect(d.seen.closed).toBe(true);
  } finally { a.srv.stop(true); d.srv.stop(true); }
}, 30_000);

test.skipIf(!hasNode)('no interception, no walk: a Chromium that refuses Fetch.enable is closed with nothing visited', async () => {
  const d = devtools(true);
  try {
    const p = Bun.spawn(['node', SEED, String(d.srv.port), '60', '2', 'http://127.0.0.1:9/a'], { stdout: 'pipe', stderr: 'pipe' });
    expect(await p.exited).toBe(1);
    expect((await new Response(p.stdout).text())).toContain('Fetch.enable');
    expect(d.seen.navigated).toEqual([]);
    expect(d.seen.closed).toBe(true);
  } finally { d.srv.stop(true); }
}, 30_000);

test.skipIf(!hasNode)('no time left: no page is visited and the seed says it failed', async () => {
  const d = devtools();
  try {
    const p = Bun.spawn(['node', SEED, String(d.srv.port), '0', '2', 'http://127.0.0.1:9/a'], { stdout: 'pipe', stderr: 'pipe' });
    expect(await p.exited).toBe(1);
    expect(d.seen.navigated).toEqual([]);
    expect(d.seen.closed).toBe(true);
  } finally { d.srv.stop(true); }
}, 30_000);

test.skipIf(!hasNode)('no DevTools: exit 2, nothing else', async () => {
  const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('', { status: 404 }) });
  const port = srv.port;
  srv.stop(true);
  const p = Bun.spawn(['node', SEED, String(port), '5', '1', 'http://127.0.0.1:9/a'], { stdout: 'pipe', stderr: 'pipe' });
  expect(await p.exited).toBe(2);
}, 30_000);
