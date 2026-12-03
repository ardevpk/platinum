// The CDP proxy's part 4 (cdp-proxy.cjs hide): a client's Runtime.enable on a page, frame or
// worker is answered by the proxy and never reaches Chromium, and the client is told of the
// execution contexts Chromium would have reported. The proxy runs as the guest runs it (node, its
// own process), between a raw WebSocket client and a scripted Chromium that records every message
// it is sent and answers the reads the proxy makes (Page.createIsolatedWorld, Runtime.evaluate,
// DOM.describeNode, DOM.resolveNode) as Chromium does.

import { afterAll, beforeEach, expect, test } from 'bun:test';
import { connect } from 'node:net';
import { join } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';

type Msg = { id?: number; method?: string; params?: any; sessionId?: string; result?: any; error?: any };

// ── a scripted Chromium ─────────────────────────────────────────────────────

/** Targets by id: their type and URL, and for pages their frames (id -> parent, origin). */
const TARGETS: Record<string, { type: string; url: string; frames?: Record<string, { parent?: string; origin: string }> }> = {
  T: { type: 'page', url: 'https://a.example/', frames: { T: { origin: 'https://a.example' }, F1: { parent: 'T', origin: 'https://b.example' }, F2: { parent: 'F1', origin: 'https://b.example' } } },
  W: { type: 'worker', url: 'https://a.example/w.js' },
  B: { type: 'browser', url: '' },
};
let seen: Msg[] = [];
let chromium: ServerWebSocket<undefined> | null = null;
let nextContext = 100;
const worlds = new Map<string, number>();      // `${frame} ${name}` -> isolated world id (this document)
const worldFrame = new Map<number, string>();  // isolated world id -> frame
const main = new Map<string, number>();        // frame -> main world id (this document)
const toClient = (o: Msg) => chromium!.send(JSON.stringify(o));
const mainOf = (frame: string) => { if (!main.has(frame)) main.set(frame, ++nextContext); return main.get(frame)!; };
/** A new document in a frame: its worlds and main world are new (the frames under it go). */
function newDocument(frame: string) {
  for (const [k, id] of worlds) if (k.startsWith(`${frame} `)) { worlds.delete(k); worldFrame.delete(id); }
  main.delete(frame);
}

function answer(m: Msg) {
  const p = m.params || {}, reply = (result: object) => toClient({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) });
  const target = m.sessionId ? TARGETS[m.sessionId.slice(2)] : TARGETS.B;
  switch (m.method) {
    case 'Target.attachToTarget': {
      const t = TARGETS[p.targetId];
      toClient({ method: 'Target.attachedToTarget', params: { sessionId: `S-${p.targetId}`, targetInfo: { targetId: p.targetId, type: t.type, url: t.url }, waitingForDebugger: false } });
      return reply({ sessionId: `S-${p.targetId}` });
    }
    case 'Page.getFrameTree': {
      const tree = (id: string): object => ({ frame: { id, parentId: target.frames![id].parent, securityOrigin: target.frames![id].origin },
        childFrames: Object.keys(target.frames!).filter((c) => target.frames![c].parent === id).map(tree) });
      return reply({ frameTree: tree(m.sessionId!.slice(2)) });
    }
    case 'Page.createIsolatedWorld': {
      const k = `${p.frameId} ${p.worldName ?? ''}`;
      if (!worlds.has(k)) { worlds.set(k, ++nextContext); worldFrame.set(nextContext, p.frameId); }
      return reply({ executionContextId: worlds.get(k)! });
    }
    case 'Runtime.evaluate':
      if (p.expression === 'self') return reply({ result: { type: 'object', objectId: '-7701.7.1' } });
      if (p.expression === 'document' && worldFrame.has(p.contextId)) return reply({ result: { type: 'object', objectId: `-7701.${p.contextId}.1` } });
      return reply({ result: { type: 'undefined' } });
    case 'DOM.describeNode': {
      const world = Number(/^-7701\.(\d+)\.1$/.exec(p.objectId)?.[1]);
      if (!worldFrame.has(world)) return toClient({ id: m.id, error: { code: -32000, message: 'Could not find object' }, sessionId: m.sessionId });
      return reply({ node: { nodeType: 9, backendNodeId: 5000 + Object.keys(target.frames!).indexOf(worldFrame.get(world)!) } });
    }
    case 'DOM.resolveNode':
      return reply({ object: { type: 'object', objectId: `-7701.${mainOf(Object.keys(target.frames!)[p.backendNodeId - 5000])}.2` } });
    default:
      return reply({});
  }
}

const fake: Server<undefined> = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req, server): Response | undefined {
    if (new URL(req.url).pathname === '/json/version') {
      return Response.json({ Browser: 'Chrome/155.0.8059.84', webSocketDebuggerUrl: `ws://127.0.0.1:${fake.port}/devtools/browser/fake-id` });
    }
    return server.upgrade(req) ? undefined : new Response('', { status: 404 });
  },
  websocket: {
    maxPayloadLength: 64 * 1024 * 1024,
    open(ws) { chromium = ws; },
    message(_ws, data) { const m = JSON.parse(String(data)); seen.push(m); answer(m); },
  },
});

// ── the proxy, as the guest runs it ─────────────────────────────────────────

const PORT = 21000 + Math.floor(Math.random() * 8000);
const proxy = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
  env: { ...process.env, PT_PROXY_PORT: String(PORT), PT_CHROMIUM_PORT: String(fake.port), PT_PROXY_HOST: '127.0.0.1', PT_BROWSER_FP: '', PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent' },
  stdout: 'ignore', stderr: 'inherit',
});
// The same proxy for a browser created with console_events (part 4 off).
const CONSOLE_PORT = PORT + 1;
const consoleProxy = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
  env: { ...process.env, PT_PROXY_PORT: String(CONSOLE_PORT), PT_CHROMIUM_PORT: String(fake.port), PT_PROXY_HOST: '127.0.0.1', PT_BROWSER_FP: '', PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent', PT_BROWSER_CONSOLE_EVENTS: '1' },
  stdout: 'ignore', stderr: 'inherit',
});
afterAll(() => { proxy.kill(9); consoleProxy.kill(9); fake.stop(true); });

beforeEach(() => { seen = []; worlds.clear(); worldFrame.clear(); main.clear(); });

/** A client on the proxy: every message it is sent, in order, and send() for its commands. */
async function client(port = PORT) {
  let w: WebSocket | null = null;
  for (let i = 0; i < 100 && !w; i++) {
    w = await new Promise<WebSocket | null>((r) => { const x = new WebSocket(`ws://127.0.0.1:${port}/devtools/browser/x`); x.onopen = () => r(x); x.onerror = () => r(null); });
    if (!w) await Bun.sleep(50);
  }
  const got: Msg[] = [];
  const pend = new Map<number, (m: Msg) => void>();
  let id = 0;
  w!.onmessage = (e) => { const m = JSON.parse(String(e.data)); got.push(m); if (m.id !== undefined) pend.get(m.id)?.(m); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<Msg>((r) => {
    const i = ++id; pend.set(i, r); w!.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const created = () => got.filter((m) => m.method === 'Runtime.executionContextCreated').map((m) => m.params.context);
  return { got, send, created, close: () => w!.close() };
}
const settle = () => Bun.sleep(150);
const sentToChromium = (method: string) => seen.filter((m) => m.method === method);

test("a page's Runtime.enable never reaches Chromium; the client hears of every frame's main world first", async () => {
  const c = await client();
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  const r = await c.send('Runtime.enable', {}, sessionId);
  expect(r).toEqual({ id: 2, result: {}, sessionId });
  expect(sentToChromium('Runtime.enable')).toEqual([]);
  // Each frame's main world, with the id Chromium has for it, before the answer.
  const ids = Object.fromEntries(['T', 'F1', 'F2'].map((f) => [f, main.get(f)]));
  expect(c.created().sort((a, b) => a.id - b.id)).toEqual(['T', 'F1', 'F2'].map((f) => ({
    id: ids[f], origin: TARGETS.T.frames![f].origin, name: '', auxData: { isDefault: true, type: 'default', frameId: f },
  })).sort((a, b) => a.id! - b.id!));
  expect(c.got.findIndex((m) => m.id === 2)).toBeGreaterThan(c.got.findLastIndex((m) => m.method === 'Runtime.executionContextCreated'));
  // Read without the Runtime domain: a world of the proxy's own (the client named none yet).
  expect(sentToChromium('Page.createIsolatedWorld').map((m) => m.params.worldName)).toEqual(['__pt_world__', '__pt_world__', '__pt_world__']);
  // Enabled again: answered, nothing told twice.
  await c.send('Runtime.enable', {}, sessionId);
  expect(c.created()).toHaveLength(3);
  c.close();
});

test("a navigation clears the session's contexts before it is told, then tells the new document's worlds, each with the client's bindings", async () => {
  const c = await client();
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: '', worldName: 'util' }, sessionId);
  await c.send('Runtime.addBinding', { name: 'everywhere' }, sessionId);
  await c.send('Runtime.addBinding', { name: 'utilOnly', executionContextName: 'util' }, sessionId);
  await c.send('Runtime.enable', {}, sessionId);
  await settle();
  const before = c.got.length;
  newDocument('T'); newDocument('F1'); newDocument('F2');
  toClient({ method: 'Page.frameNavigated', params: { frame: { id: 'T', url: 'https://a.example/next', securityOrigin: 'https://a.example' }, type: 'Navigation' }, sessionId });
  await settle();
  const after = c.got.slice(before);
  expect(after.slice(0, 2).map((m) => m.method)).toEqual(['Runtime.executionContextsCleared', 'Page.frameNavigated']);
  const told = after.filter((m) => m.method === 'Runtime.executionContextCreated').map((m) => m.params.context);
  const util = worlds.get('T util')!;
  expect(told).toEqual([
    { id: main.get('T'), origin: 'https://a.example', name: '', auxData: { isDefault: true, type: 'default', frameId: 'T' } },
    { id: util, origin: 'https://a.example', name: 'util', auxData: { isDefault: false, type: 'isolated', frameId: 'T' } },
  ]);
  // The bindings Chromium adds to new contexts only with Runtime on, added by the proxy first.
  const added = sentToChromium('Runtime.addBinding').filter((m) => m.params.executionContextId !== undefined).map((m) => [m.params.name, m.params.executionContextId]);
  expect(added).toContainEqual(['everywhere', main.get('T')]);
  expect(added).toContainEqual(['everywhere', util]);
  expect(added).toContainEqual(['utilOnly', util]);
  expect(added).not.toContainEqual(['utilOnly', main.get('T')]);
  const lastAdd = seen.findLastIndex((m) => m.method === 'Runtime.addBinding');
  expect(lastAdd).toBeGreaterThan(-1);
  c.close();
});

test("the client's own Page.createIsolatedWorld is told as a context before its answer, and only once", async () => {
  const c = await client();
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  await c.send('Runtime.enable', {}, sessionId);
  const n = c.got.length;
  const r = await c.send('Page.createIsolatedWorld', { frameId: 'F1', worldName: 'mine', grantUniveralAccess: true }, sessionId);
  const id = r.result.executionContextId;
  const told = c.got.slice(n);
  expect(told.map((m) => m.method ?? 'answer')).toEqual(['Runtime.executionContextCreated', 'answer']);
  expect(told[0].params.context).toEqual({ id, origin: 'https://b.example', name: 'mine', auxData: { isDefault: false, type: 'isolated', frameId: 'F1' } });
  await c.send('Page.createIsolatedWorld', { frameId: 'F1', worldName: 'mine' }, sessionId);
  expect(c.created().filter((x) => x.id === id)).toHaveLength(1);
  c.close();
});

test("a frame's navigation and detach end the contexts of that frame and the frames under it, no others", async () => {
  const c = await client();
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  await c.send('Runtime.enable', {}, sessionId);
  const [t, f1, f2] = ['T', 'F1', 'F2'].map((f) => main.get(f)!);
  let n = c.got.length;
  newDocument('F1'); newDocument('F2');
  toClient({ method: 'Page.frameNavigated', params: { frame: { id: 'F1', parentId: 'T', url: 'https://b.example/2', securityOrigin: 'https://b.example' }, type: 'Navigation' }, sessionId });
  await settle();
  let after = c.got.slice(n);
  expect(after.filter((m) => m.method === 'Runtime.executionContextDestroyed').map((m) => m.params.executionContextId).sort()).toEqual([f1, f2].sort());
  expect(after.some((m) => m.method === 'Runtime.executionContextsCleared')).toBe(false);
  const f1New = main.get('F1')!;
  expect(after.filter((m) => m.method === 'Runtime.executionContextCreated').map((m) => m.params.context.id)).toEqual([f1New]);
  n = c.got.length;
  toClient({ method: 'Page.frameDetached', params: { frameId: 'F1', reason: 'remove' }, sessionId });
  await settle();
  after = c.got.slice(n);
  expect(after.map((m) => m.method)).toEqual(['Runtime.executionContextDestroyed', 'Page.frameDetached']);
  expect(after[0].params).toEqual({ executionContextId: f1New });
  expect(c.created().map((x) => x.id)).toContain(t);
  c.close();
});

test("a worker's context is its global's, with no frame", async () => {
  const c = await client();
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'W', flatten: true });
  await c.send('Runtime.enable', {}, sessionId);
  expect(sentToChromium('Runtime.enable')).toEqual([]);
  expect(sentToChromium('Runtime.evaluate').map((m) => m.params.expression)).toEqual(['self']);
  expect(c.created()).toEqual([{ id: 7, origin: 'https://a.example/w.js', name: '' }]);
  c.close();
});

test('Runtime.disable is answered by the proxy too, and nothing more is told after it', async () => {
  const c = await client();
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  await c.send('Runtime.enable', {}, sessionId);
  expect(await c.send('Runtime.disable', {}, sessionId)).toEqual({ id: 3, result: {}, sessionId });
  expect(sentToChromium('Runtime.disable')).toEqual([]);
  const n = c.got.length;
  toClient({ method: 'Page.frameNavigated', params: { frame: { id: 'T', url: 'https://a.example/3', securityOrigin: 'https://a.example' } }, sessionId });
  await settle();
  expect(c.got.slice(n).map((m) => m.method)).toEqual(['Page.frameNavigated']);
  c.close();
});

test("Runtime.enable on any other target, or on none, goes to Chromium; so does every other command, as the client sent it", async () => {
  const c = await client();
  await c.send('Runtime.enable');
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'B', flatten: true });
  await c.send('Runtime.enable', {}, sessionId);
  expect(sentToChromium('Runtime.enable')).toEqual([{ id: 1, method: 'Runtime.enable', params: {} }, { id: 3, method: 'Runtime.enable', params: {}, sessionId }]);
  expect(c.created()).toEqual([]);
  c.close();
});

test('a browser created with console_events: Runtime.enable reaches Chromium as sent, and its console messages and page errors reach the client', async () => {
  const c = await client(CONSOLE_PORT);
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  await c.send('Runtime.enable', {}, sessionId);
  await c.send('Runtime.disable', {}, sessionId);
  expect(seen.filter((m) => m.method?.startsWith('Runtime.'))).toEqual([
    { id: 2, method: 'Runtime.enable', params: {}, sessionId }, { id: 3, method: 'Runtime.disable', params: {}, sessionId }]);
  // The proxy reads nothing and tells nothing of its own.
  expect(seen.some((m) => ['Page.getFrameTree', 'Page.createIsolatedWorld', 'DOM.resolveNode'].includes(m.method!))).toBe(false);
  const consoleCall = { type: 'log', args: [{ type: 'string', value: 'hello' }], executionContextId: 1, timestamp: 1 };
  const pageError = { timestamp: 2, exceptionDetails: { exceptionId: 1, text: 'Uncaught', lineNumber: 0, columnNumber: 0 } };
  toClient({ method: 'Runtime.consoleAPICalled', params: consoleCall, sessionId });
  toClient({ method: 'Runtime.exceptionThrown', params: pageError, sessionId });
  await settle();
  expect(c.got.filter((m) => m.method?.startsWith('Runtime.'))).toEqual([
    { method: 'Runtime.consoleAPICalled', params: consoleCall, sessionId }, { method: 'Runtime.exceptionThrown', params: pageError, sessionId }]);
  c.close();
});

test('messages of every size pass both ways unchanged, and a fragmented client message is joined', async () => {
  const c = await client();
  for (const size of [100, 70_000, 300_000]) {
    const expression = 'x'.repeat(size);
    const r = await c.send('Runtime.evaluate', { expression });
    expect(seen.at(-1)).toEqual({ id: r.id, method: 'Runtime.evaluate', params: { expression } });
    const params = { data: 'y'.repeat(size) };
    toClient({ method: 'Page.screencastFrame', params });
    await settle();
    expect(c.got.at(-1)).toEqual({ method: 'Page.screencastFrame', params });
  }
  c.close();
  // A raw client: its own handshake, then (once answered, as every client waits) one message in
  // three masked fragments.
  const sock = connect(PORT, '127.0.0.1');
  await new Promise((r) => sock.on('connect', r));
  const answered = new Promise((r) => sock.once('data', r));
  sock.write(`GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  expect(String(await answered)).toStartWith('HTTP/1.1 101 ');
  const text = JSON.stringify({ id: 9, method: 'Browser.getVersion', params: {} });
  const key = Buffer.from([1, 2, 3, 4]);
  const part = (op: number, fin: boolean, s: string) => {
    const p = Buffer.from(s), h = Buffer.from([(fin ? 128 : 0) | op, 128 | p.length]);
    return Buffer.concat([h, key, Buffer.from(p.map((b, i) => b ^ key[i & 3]))]);
  };
  sock.write(Buffer.concat([part(1, false, text.slice(0, 10)), part(0, false, text.slice(10, 20)), part(0, true, text.slice(20))]));
  await settle();
  expect(seen.at(-1)).toEqual({ id: 9, method: 'Browser.getVersion', params: {} });
  sock.destroy();
});
