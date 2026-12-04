// The guest's Chromium switches, fingerprint env and CDP proxy, run for real against a local
// Chromium, with a client that does what Playwright and Puppeteer do (Runtime.enable on its page).
// Skipped where no Chromium is found: set PT_TEST_CHROME, or have playwright's in its cache.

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
const PORT = 41000 + Math.floor(Math.random() * 2000);
const procs: { kill: (s?: number) => void }[] = [];
const profile = mkdtempSync(join(tmpdir(), 'pt-guest-test-'));
afterAll(() => { for (const p of procs) p.kill(9); rmSync(profile, { recursive: true, force: true }); });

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

const PROBE = `(async () => {
  let hit = 0; const was = Error.prepareStackTrace;
  Error.prepareStackTrace = () => { hit++; return ''; };
  console.log(new Error('a')); console.log({ e: new Error('b') }); const o = {}; Error.captureStackTrace(o); console.log(o);
  Error.prepareStackTrace = was;
  const big = Array.from({ length: 50 }, () => Object.fromEntries(Array.from({ length: 500 }, (_, i) => [i, i])));
  // Best of 5 after one warm call each: a single cold call measured the table's warm-up, not its cost
  // (7.1 ms against a 0.2 ms log on a loaded CI runner, 2026-12-03).
  const best = (f) => { f(); let m = Infinity; for (let i = 0; i < 5; i++) { const t = performance.now(); f(); m = Math.min(m, performance.now() - t); } return m; };
  const tableMs = best(() => console.table(big)); const logMs = best(() => console.log(big));
  const gl = document.createElement('canvas').getContext('webgl'); const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
  const net = (c) => [c.rtt, c.downlink, c.effectiveType];
  // A worker loaded from the site's URL (the server's /w.js), and about:blank frames, one moved to
  // this page's URL by document.open.
  const urlWorker = await new Promise((res) => { const w = new Worker('/w.js'); w.onmessage = (e) => res(e.data); });
  const blank = document.createElement('iframe'); document.body.append(blank);
  const opened = document.createElement('iframe'); document.body.append(opened);
  opened.contentDocument.open(); opened.contentDocument.write('<p>x</p>'); opened.contentDocument.close();
  const worker = await new Promise((res) => { const w = new Worker(URL.createObjectURL(new Blob([
    'let h=0;Error.prepareStackTrace=()=>{h++};console.log(new Error("w"));Error.prepareStackTrace=undefined;'
    + 'const c=new OffscreenCanvas(1,1).getContext("webgl");const e=c&&c.getExtension("WEBGL_debug_renderer_info");'
    + 'postMessage({h,ua:navigator.userAgent,hc:navigator.hardwareConcurrency,dm:navigator.deviceMemory,gl:c&&c.getParameter(e.UNMASKED_RENDERER_WEBGL),rtt:navigator.connection.rtt,dl:navigator.connection.downlink,ect:navigator.connection.effectiveType})']))); w.onmessage = (e) => res(e.data); });
  return {
    hit, worker, tableMs, logMs, ua: navigator.userAgent, brands: navigator.userAgentData.brands.map((b) => b.brand),
    hc: navigator.hardwareConcurrency, dm: navigator.deviceMemory, gl: gl && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),
    screen: [screen.width, screen.height, screen.availHeight], outer: [outerWidth, outerHeight],
    langs: navigator.languages, locale: Intl.DateTimeFormat().resolvedOptions().locale, tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    voices: speechSynthesis.getVoices().length, notification: typeof Notification, devices: (await navigator.mediaDevices.enumerateDevices()).length,
    rtt: navigator.connection.rtt, dl: navigator.connection.downlink, ect: navigator.connection.effectiveType,
    nets: { page: net(navigator.connection), urlWorker, blank: net(blank.contentWindow.navigator.connection), opened: net(opened.contentWindow.navigator.connection) },
    native: [Navigator.prototype.__lookupGetter__('deviceMemory'), WebGLRenderingContext.prototype.getParameter, console.log, Function.prototype.toString]
      .map((f) => Function.prototype.toString.call(f)),
    // A frame's toString on this realm's functions (each realm has its own registry).
    frame: (() => { const f = document.createElement('iframe'); document.body.append(f); const ts = f.contentWindow.Function.prototype.toString;
      return [ts.call(Navigator.prototype.__lookupGetter__('deviceMemory')), ts.call(Function.prototype.toString)]; })(),
    symbols: Object.getOwnPropertySymbols(window).length,
    cyclic: (() => { const f = Function.prototype.toString; try { Object.setPrototypeOf(f, Object.create(f)); return 'no error'; } catch (e) { return e.constructor.name; } finally { Object.setPrototypeOf(f, Function.prototype); } })(),
  };
})()`;

test.skipIf(!chrome)('a client with Runtime on sees the fingerprint, in the page and its worker, and no CDP', async () => {
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];
  const fp = fingerprintFor('e2e', { country: 'DE' }, version);
  const env = { ...process.env, ...fingerprintEnv(fp) } as Record<string, string>;
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${PORT + 1}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  procs.push(Bun.spawn(['sh', '-c', `TZ="\${PT_BROWSER_TZ:-UTC}" exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS}`], { env, stdout: 'ignore', stderr: 'ignore' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...env, PT_PROXY_PORT: String(PORT), PT_CHROMIUM_PORT: String(PORT + 1), PT_PROXY_HOST: '127.0.0.1' }, stdout: 'ignore', stderr: 'inherit',
  }));
  let c: Awaited<ReturnType<typeof cdp>> | null = null;
  for (let i = 0; i < 100 && !c; i++) { await Bun.sleep(100); c = await cdp(`ws://127.0.0.1:${PORT}/`).catch(() => null); }
  expect(c).not.toBeNull();
  // A page of its own origin, as any site (a data: URL is opaque and may not start a blob Worker).
  const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (q) => new URL(q.url).pathname === '/w.js'
    ? new Response('const c=navigator.connection;postMessage([c.rtt,c.downlink,c.effectiveType])', { headers: { 'content-type': 'text/javascript' } })
    : new Response('<p>hi</p>', { headers: { 'content-type': 'text/html' } }) });
  procs.push({ kill: () => site.stop(true) });
  const { targetId } = await c!.send('Target.createTarget', { url: `http://127.0.0.1:${site.port}/` });
  const { sessionId } = await c!.send('Target.attachToTarget', { targetId, flatten: true });
  await c!.send('Runtime.enable', {}, sessionId);
  const res = await c!.send('Runtime.evaluate', { expression: PROBE, awaitPromise: true, returnByValue: true }, sessionId);
  expect(res.exceptionDetails).toBeUndefined();
  const r = res.result.value;
  c!.close();

  expect(r.hit).toBe(0);
  expect(r.worker.h).toBe(0);
  expect(r.ua).toBe(fp.userAgent);
  expect(r.worker.ua).toBe(fp.userAgent);
  expect(r.brands).toContain('Google Chrome');
  expect([r.hc, r.worker.hc]).toEqual([fp.hardwareConcurrency, fp.hardwareConcurrency]);
  expect([r.dm, r.worker.dm]).toEqual([fp.deviceMemory, fp.deviceMemory]);
  expect([r.gl, r.worker.gl]).toEqual([fp.webgl.renderer, fp.webgl.renderer]);
  // navigator.connection as Chromium shows it: on the page's host, the drawn figures times a
  // multiplier of 0.90 to 1.10, then rounded; in the blob worker (no host), only rounded.
  const { rtt, downlink, effectiveType } = fp.network;
  const steps = Array.from({ length: 21 }, (_, i) => 0.9 + i / 100);
  expect(steps.map((m) => Math.round(rtt * m / 50) * 50)).toContain(r.rtt);
  expect(steps.map((m) => Math.round(Math.min(downlink * m, 10) * 20) / 20)).toContain(r.dl);
  expect([r.worker.rtt, r.worker.dl]).toEqual([Math.round(rtt / 50) * 50, downlink]);
  expect([r.ect, r.worker.ect]).toEqual([effectiveType, effectiveType]);
  // As in Chromium: a worker from the site's URL reads the page's figures, an about:blank frame the
  // host-less ones until document.open gives it the page's URL. (This fingerprint's figures differ
  // between the page's host and none: 9.8 against 10 Mbit/s.)
  const hostless = [Math.round(rtt / 50) * 50, downlink, effectiveType];
  expect(r.nets.page).not.toEqual(hostless);
  expect(r.nets).toEqual({ page: r.nets.page, urlWorker: r.nets.page, blank: hostless, opened: r.nets.page });
  expect(effectiveType).toBe('4g');
  expect(r.screen).toEqual([fp.screen.width, fp.screen.height, fp.screen.height - fp.workArea.top - fp.workArea.bottom]);
  expect(r.outer).toEqual([fp.window.width, fp.window.height]);
  expect(r.langs).toEqual(fp.languages);
  expect(r.locale).toBe(fp.languages[0]);
  expect(r.tz).toBe(fp.timezone);
  expect(r.voices).toBe(fp.voices.length);
  expect(r.notification).toBe('function');
  expect(r.devices).toBe(3);
  expect(r.native).toEqual(['function get deviceMemory() { [native code] }', 'function getParameter() { [native code] }',
    'function log() { [native code] }', 'function toString() { [native code] }']);
  expect(r.cyclic).toBe('TypeError');
  expect(r.frame).toEqual(['function get deviceMemory() { [native code] }', 'function toString() { [native code] }']);
  expect(r.symbols).toBe(0);
  // console.table goes out as a log: a table of a large object costs no more than its log.
  expect(r.tableMs).toBeLessThan(10 * Math.max(r.logMs, 1));
}, 30_000);
