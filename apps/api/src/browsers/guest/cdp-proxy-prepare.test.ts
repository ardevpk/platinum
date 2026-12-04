// The CDP proxy's injector (cdp-proxy.cjs part 2): no page's first document may start before the
// injector's init script is in, on a loaded browser too. A scripted Chromium answers the injector's
// Page.addScriptToEvaluateOnNewDocument late, as a loaded one did (CI 2026-12-04: a Windows
// fingerprint's page without navigator.share), and makes a page a client creates with a URL as
// Chromium does: its document request first, the page after. It records when each command came.

import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';
import { fingerprintEnv, fingerprintFor } from '../fingerprint';

type Msg = { id?: number; method?: string; params?: any; sessionId?: string; result?: any; error?: { code: number; message: string } };
type Sock = ServerWebSocket<{ role: string }>;

/** A Chromium whose injector session's init script is answered `scriptMs` late (never, when null).
 *  With `startPage`, it has a page (P0) the injector attaches with its auto-attach. */
function chromium(scriptMs: number | null, startPage = false) {
  let injector: Sock | null = null;
  const got: { t: number; from: string; m: Msg }[] = [];
  const at: Record<string, number> = {};
  const toInjector = (o: Msg) => injector!.send(JSON.stringify(o));
  const srv: Server<{ role: string }> = Bun.serve<{ role: string }>({
    port: 0, hostname: '127.0.0.1',
    fetch(req, s): Response | undefined {
      if (new URL(req.url).pathname === '/json/version') {
        return Response.json({ Browser: 'Chrome/159.0.8154.6', webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/devtools/browser/fake-id` });
      }
      if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('', { status: 404 });
      return s.upgrade(req, { data: { role: '' } }) ? undefined : new Response('', { status: 400 });
    },
    websocket: {
      // A proxy that could not listen may have opened its session first.
      close(ws) { if (ws === injector) injector = null; },
      message(ws, data) {
        const m: Msg = JSON.parse(String(data));
        const send = (o: Msg) => { ws.send(JSON.stringify(o)); };
        const answer = (result: object = {}) => send({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) });
        if (!ws.data.role) {
          ws.data.role = m.method === 'Target.setDiscoverTargets' ? 'keeper'
            : !injector && !m.sessionId && m.method === 'Target.setAutoAttach' && m.params.waitForDebuggerOnStart ? 'injector' : 'client';
          if (ws.data.role === 'injector') injector = ws;
        }
        if (ws.data.role === 'keeper') {
          answer();
          // A page, so the keeper opens none.
          if (m.method === 'Target.setDiscoverTargets') send({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'P0', type: 'page', url: 'about:blank' } } });
          return;
        }
        got.push({ t: performance.now(), from: ws.data.role, m });
        if (ws.data.role === 'client') {
          if (m.method !== 'Target.createTarget') return answer();
          // As Chromium makes a page with a URL: its document request is under way before the page
          // is attached anywhere (with Fetch on, paused), and a page's own frame asks too.
          at.created = performance.now();
          if (m.params.url !== 'about:blank') {
            toInjector({ method: 'Fetch.requestPaused', params: { requestId: 'R1', frameId: 'T1', resourceType: 'Document', request: { url: m.params.url, method: 'GET', headers: {} } } });
            toInjector({ method: 'Fetch.requestPaused', params: { requestId: 'R2', frameId: 'F2', resourceType: 'Document', request: { url: `${m.params.url}frame`, method: 'GET', headers: {} } } });
          }
          setTimeout(() => toInjector({ method: 'Target.attachedToTarget', params: { sessionId: 'I-T1', waitingForDebugger: true,
            targetInfo: { targetId: 'T1', type: 'page', url: m.params.url, attached: true } } }), 20);
          return answer({ targetId: 'T1' });
        }
        if (m.method === 'Target.setAutoAttach' && !m.sessionId && startPage) {
          // As Chromium: the pages there already are attached (not held) before the answer.
          send({ method: 'Target.attachedToTarget', params: { sessionId: 'I-P0', waitingForDebugger: false,
            targetInfo: { targetId: 'P0', type: 'page', url: 'about:blank', attached: true } } });
        }
        if (m.method === 'Target.getTargetInfo') {
          if (m.params.targetId === 'T1') return answer({ targetInfo: { targetId: 'T1', type: 'page', url: '' } });
          return send({ id: m.id, error: { code: -32602, message: 'No target with given id found' } });
        }
        if (m.method === 'Page.addScriptToEvaluateOnNewDocument') {
          if (scriptMs !== null) setTimeout(() => { at[m.sessionId!] = performance.now(); answer({ identifier: '1' }); }, scriptMs);
          return;
        }
        answer();
      },
    },
  });
  const when = (f: (m: Msg) => boolean, from = 'injector') => got.find((g) => g.from === from && f(g.m))?.t;
  return { srv, at, got, when, ready: () => injector !== null, stop: () => srv.stop(true) };
}

const procs: { kill: (s?: number) => void }[] = [];
const fakes: { stop: () => void }[] = [];
const clients: WebSocket[] = [];
afterEach(() => { for (const w of clients.splice(0)) w.close(); for (const p of procs.splice(0)) p.kill(9); for (const f of fakes.splice(0)) f.stop(); });

const until = async (f: () => boolean, ms: number) => { for (const end = performance.now() + ms; !f() && performance.now() < end;) await Bun.sleep(10); return f(); };

/** The proxy as the guest runs it, with a Windows fingerprint (so its injector session runs), and
 *  a client connected through it. */
async function proxied(c: ReturnType<typeof chromium>) {
  const fp = fingerprintFor('prepare', { platform: 'windows' }, '159.0.8154.6');
  let w: WebSocket | null = null;
  // A port something else on the machine listens on ends the proxy at once (EADDRINUSE): another.
  for (let tries = 0; tries < 5 && !w; tries++) {
    // Below Linux's ephemeral range (#3934), and above every other test's.
    const port = 30000 + Math.floor(Math.random() * 2000);
    const p = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
      env: { ...process.env, ...fingerprintEnv(fp), PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(c.srv.port), PT_PROXY_HOST: '127.0.0.1',
        PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent', PT_CAPTCHA_SOLVER_FILE: '/nonexistent', PT_CONSOLE_EVENTS_FILE: '/nonexistent' },
      stdout: 'ignore', stderr: 'ignore',
    });
    procs.push(p);
    for (const end = performance.now() + 15_000; !w && p.exitCode === null && performance.now() < end;) {
      w = await new Promise<WebSocket | null>((r) => { const s = new WebSocket(`ws://127.0.0.1:${port}/`); s.onopen = () => r(s); s.onerror = () => r(null); });
      if (!w) await Bun.sleep(50);
    }
  }
  expect(c.ready()).toBe(true);
  expect(w).not.toBeNull();
  clients.push(w!);
  return { w: w!, opened: performance.now() };
}

test('a page a client creates with a URL: its document waits for the init script, the page\'s own frame does not', async () => {
  const c = chromium(400);
  fakes.push(c);
  const { w } = await proxied(c);
  w.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: 'https://example.com/' } }));
  const go = (id: string) => c.when((m) => m.method === 'Fetch.continueRequest' && m.params.requestId === id);
  expect(await until(() => c.when((m) => m.method === 'Fetch.disable') !== undefined, 8000)).toBe(true);
  // Document requests were paused before Chromium had the client's command.
  const enabled = c.got.find((g) => g.m.method === 'Fetch.enable')!;
  expect(enabled.m.params).toEqual({ patterns: [{ resourceType: 'Document', requestStage: 'Request' }] });
  expect(c.at.created).toBeGreaterThan(enabled.t);
  // The page's request goes on, it is let go, and the pause ends: all once the script is in.
  const script = c.at['I-T1'], release = c.when((m) => m.method === 'Runtime.runIfWaitingForDebugger' && m.sessionId === 'I-T1')!;
  for (const t of [go('R1')!, release, c.when((m) => m.method === 'Fetch.disable')!]) expect(t).toBeGreaterThanOrEqual(script);
  // Then, not when the wait runs out (PREPARE_WAIT_MS, 2 s).
  expect(go('R1')! - c.at.created).toBeLessThan(1600);
  // The page's own frame (no target of its own) goes at once.
  expect(go('R2')!).toBeLessThan(script);
  // The pause ends after the page's request is let go: Fetch.disable would let it go unprepared.
  const order = (method: string) => c.got.findIndex((g) => g.m.method === method && (method !== 'Fetch.continueRequest' || g.m.params.requestId === 'R1'));
  expect(order('Fetch.disable')).toBeGreaterThan(order('Fetch.continueRequest'));
}, 40_000);

test('a page created on about:blank pauses no document; it is let go once the init script is in', async () => {
  const c = chromium(400);
  fakes.push(c);
  const { w } = await proxied(c);
  w.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: 'about:blank' } }));
  const release = () => c.when((m) => m.method === 'Runtime.runIfWaitingForDebugger' && m.sessionId === 'I-T1');
  expect(await until(() => release() !== undefined, 8000)).toBe(true);
  expect(release()!).toBeGreaterThanOrEqual(c.at['I-T1']);
  expect(c.got.filter((g) => g.m.method?.startsWith('Fetch.'))).toEqual([]);
}, 40_000);

test('an init script that never lands holds a page and its document no longer than PREPARE_WAIT_MS', async () => {
  const c = chromium(null);
  fakes.push(c);
  const { w } = await proxied(c);
  w.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: 'https://example.com/' } }));
  const release = () => c.when((m) => m.method === 'Runtime.runIfWaitingForDebugger' && m.sessionId === 'I-T1');
  const go = () => c.when((m) => m.method === 'Fetch.continueRequest' && m.params.requestId === 'R1');
  const off = () => c.when((m) => m.method === 'Fetch.disable');
  expect(await until(() => release() !== undefined && go() !== undefined && off() !== undefined, 10_000)).toBe(true);
  for (const t of [release()!, go()!, off()!]) {
    expect(t - c.at.created).toBeGreaterThanOrEqual(1900);
    expect(t - c.at.created).toBeLessThan(4500);
  }
}, 40_000);

test('a client is let in once the page already there has its init script, not before', async () => {
  const c = chromium(400, true);
  fakes.push(c);
  const { opened } = await proxied(c);
  expect(c.at['I-P0']).toBeDefined();
  expect(opened).toBeGreaterThanOrEqual(c.at['I-P0']);
}, 40_000);
