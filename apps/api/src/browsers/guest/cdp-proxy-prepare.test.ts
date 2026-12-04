// The CDP proxy's injector (cdp-proxy.cjs part 2) against a client that navigates a new page at
// once: Chromium's hold of a new target covers its first document only, so the client must not
// hear of the page before the injector's init script is in. A scripted Chromium answers the
// injector's Page.addScriptToEvaluateOnNewDocument late, as a loaded browser did (a Windows
// fingerprint's page without navigator.share, webshare.e2e on CI 2026-12-04), and records when.

import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';
import { fingerprintEnv, fingerprintFor } from '../fingerprint';

type Msg = { id?: number; method?: string; params?: any; sessionId?: string; result?: any };
type Sock = ServerWebSocket<{ role: string }>;

/** A Chromium with one page the keeper sees (so it opens none), whose injector session's init
 *  script is answered after `scriptMs` (never, when null). */
function chromium(scriptMs: number | null) {
  let injector: Sock | null = null;
  const at: Record<string, number> = {};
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
      message(ws, data) {
        const m: Msg = JSON.parse(String(data));
        const send = (o: Msg) => { ws.send(JSON.stringify(o)); };
        if (!ws.data.role) {
          ws.data.role = m.method === 'Target.setDiscoverTargets' ? 'keeper' : m.method === 'Target.setAutoAttach' && !m.sessionId && m.params.waitForDebuggerOnStart && !injector ? 'injector' : 'client';
          if (ws.data.role === 'injector') injector = ws;
        }
        if (ws.data.role === 'keeper' && m.method === 'Target.setDiscoverTargets') {
          send({ id: m.id, result: {} });
          return send({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'P0', type: 'page', url: 'about:blank' } } });
        }
        if (ws.data.role === 'injector' && m.method === 'Page.addScriptToEvaluateOnNewDocument') {
          if (scriptMs !== null) setTimeout(() => { at.script = performance.now(); send({ id: m.id, result: { identifier: '1' }, sessionId: m.sessionId }); }, scriptMs);
          return;
        }
        if (ws.data.role === 'client' && m.method === 'Target.createTarget') {
          // As Chromium: the injector's auto-attach (the target held) before the client's answer.
          at.created = performance.now();
          injector!.send(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'I-T1', waitingForDebugger: true,
            targetInfo: { targetId: 'T1', type: 'page', url: 'about:blank', attached: true } } }));
          return send({ id: m.id, result: { targetId: 'T1' } });
        }
        if (ws.data.role === 'client' && m.method === 'Target.attachToTarget') {
          // The event first, then the answer, then a later event of the browser's.
          send({ method: 'Target.attachedToTarget', params: { sessionId: 'C-T1', waitingForDebugger: false,
            targetInfo: { targetId: m.params.targetId, type: 'page', url: 'about:blank', attached: true } } });
          send({ id: m.id, result: { sessionId: 'C-T1' } });
          return send({ method: 'Target.targetInfoChanged', params: { targetInfo: { targetId: 'P0', type: 'page', url: 'about:blank#later' } } });
        }
        send({ id: m.id, result: {}, ...(m.sessionId ? { sessionId: m.sessionId } : {}) });
      },
    },
  });
  return { srv, at, injected: () => injector !== null, stop: () => srv.stop(true) };
}

const procs: { kill: (s?: number) => void }[] = [];
const fakes: { stop: () => void }[] = [];
const clients: WebSocket[] = [];
afterEach(() => { for (const w of clients.splice(0)) w.close(); for (const p of procs.splice(0)) p.kill(9); for (const f of fakes.splice(0)) f.stop(); });

const until = async (f: () => boolean, ms: number) => { for (const end = performance.now() + ms; !f() && performance.now() < end;) await Bun.sleep(10); return f(); };

/** The proxy as the guest runs it, with a Windows fingerprint (so its injector session runs), and
 *  a client through it that opens a page and attaches to it: every message it gets, with its time. */
async function run(scriptMs: number | null) {
  const c = chromium(scriptMs);
  fakes.push(c);
  // Below Linux's ephemeral range (#3934), and above every other test's.
  const port = 30000 + Math.floor(Math.random() * 2000);
  const fp = fingerprintFor('prepare', { platform: 'windows' }, '159.0.8154.6');
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...process.env, ...fingerprintEnv(fp), PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(c.srv.port), PT_PROXY_HOST: '127.0.0.1',
      PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent', PT_CAPTCHA_SOLVER_FILE: '/nonexistent', PT_CONSOLE_EVENTS_FILE: '/nonexistent' },
    stdout: 'ignore', stderr: 'inherit',
  }));
  expect(await until(() => c.injected(), 15_000)).toBe(true);
  let w: WebSocket | null = null;
  for (let i = 0; i < 50 && !w; i++) {
    w = await new Promise<WebSocket | null>((r) => { const s = new WebSocket(`ws://127.0.0.1:${port}/`); s.onopen = () => r(s); s.onerror = () => r(null); });
    if (!w) await Bun.sleep(100);
  }
  expect(w).not.toBeNull();
  clients.push(w!);
  const got: { t: number; m: Msg }[] = [];
  w!.onmessage = (e) => got.push({ t: performance.now(), m: JSON.parse(String(e.data)) });
  w!.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: 'about:blank' } }));
  expect(await until(() => got.some((g) => g.m.id === 1), 5000)).toBe(true);
  w!.send(JSON.stringify({ id: 2, method: 'Target.attachToTarget', params: { targetId: 'T1', flatten: true } }));
  expect(await until(() => got.some((g) => g.m.method === 'Target.targetInfoChanged'), 5000)).toBe(true);
  return { at: c.at, got: got.filter((g) => g.m.id !== 1) };
}

test('a client hears of a new page only once the injector\'s init script is in, then all it was sent, in order', async () => {
  const { at, got } = await run(400);
  // The attach event, its answer and the later event: in Chromium's order, none before the script.
  expect(got.map((g) => g.m.method ?? `answer ${g.m.id}`)).toEqual(['Target.attachedToTarget', 'answer 2', 'Target.targetInfoChanged']);
  expect(got[1].m.result).toEqual({ sessionId: 'C-T1' });
  expect(got.filter((g) => !(g.t >= at.script)).map((g) => g.m.method ?? `answer ${g.m.id}`)).toEqual([]);
  // Let go when the script is in, not when the wait runs out (PREPARE_WAIT_MS, 2 s).
  expect(got[0].t - at.created).toBeLessThan(1600);
}, 40_000);

test('an init script that never lands holds the client no longer than PREPARE_WAIT_MS', async () => {
  const { at, got } = await run(null);
  expect(got.map((g) => g.m.method ?? `answer ${g.m.id}`)).toEqual(['Target.attachedToTarget', 'answer 2', 'Target.targetInfoChanged']);
  expect(got[0].t - at.created).toBeGreaterThanOrEqual(1900);
  expect(got[0].t - at.created).toBeLessThan(4500);
}, 40_000);
