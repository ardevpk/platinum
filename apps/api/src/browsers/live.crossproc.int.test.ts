// The handoff lock across control-plane processes. A handoff is known at once only on the process
// that starts it; every other one reads it from region_state on its next poll (liveRelay.ts). Here
// the agent's CDP connection is on a second process (live.crossproc.fixture.ts, polling this
// database) and the person's control link on this one, which starts the handoff. The person types
// the moment the link is attached: the input waits on this process until the record's input_at,
// and by then the other process holds the agent, so no frame captured after the input went
// through, and no console message of the typing, reaches the agent.
// Needs DATABASE_URL (region_state) and a Chromium (PT_TEST_CHROME, or Playwright's cache).

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS } from './image';
import { forwardSandboxProxyMessage } from '../sandboxProxy';
import { prepareGuestWebSocket } from '../../../edge/src/guestWebSocket';
import { _test, cdpMessage, tagCdpSocket } from './liveRelay';
import { HANDOFF_POLL_MS, HANDOFF_SETTLE_MS, handoffKey, type HandoffRecord, type LiveClaims } from './live';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  for (const cache of [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), '.cache/ms-playwright'), '/opt/pt/ms-playwright']) {
    if (!cache || !existsSync(cache)) continue;
    for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
      const p = join(cache, d, 'chrome-linux64/chrome');
      if (existsSync(p)) return p;
    }
  }
  return null;
}
const chrome = findChrome();
const run = !!chrome && !!process.env.DATABASE_URL;
const { db } = run ? await import('../db/client') : { db: null as never };

// A page whose typing it logs to the console, and that keeps repainting (screencast frames).
const TYPED = `<title>typed</title><input id=pw autofocus><script>onload=()=>pw.focus();pw.oninput=()=>console.log('typed:'+pw.value);`
  + `let n=0;setInterval(()=>{document.body.style.background=(n++%2)?'#123':'#321'},100)</script>`;
const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(TYPED, { headers: { 'content-type': 'text/html' } }) });

const procs: { kill: (s?: number) => void }[] = [];
const dirs: string[] = [];
let guestPort = 0;
/** When this process's relay sent the person's first input on to the guest. */
let firstInputAt = 0;

// This process, as far as the person's socket goes (live.e2e.test.ts has the same gateway).
const cp = Bun.serve<any>({
  port: 0, hostname: '127.0.0.1',
  async fetch(req, srv) {
    const q = new URL(req.url).searchParams;
    const sbx = q.get('sbx')!;
    const data: any = { kind: 'sandbox-proxy', sbxId: sbx, previewPort: 3000, pendingFromClient: [], pendingBytes: 0 };
    const link: LiveClaims = { s: sbx, b: 'brw_XP', o: 'org_xp', m: 'control', k: 'lvl_XP', g: 0, x: Math.floor(Date.now() / 1000) + 600, h: q.get('h')! };
    await tagCdpSocket(data, link);
    data.prepared = await prepareGuestWebSocket({ hostname: '127.0.0.1', port: guestPort, pathAndQs: '/', headers: {} },
      { maxMessageBytes: 64 << 20, pendingBufferBytes: 16 << 20 }, { log: () => {} });
    return srv.upgrade(req, { data }) ? undefined : new Response('no upgrade', { status: 400 });
  },
  websocket: {
    open(ws) {
      ws.data.prepared.attach(ws.data.wrapClient?.(ws) ?? ws);
      const up = ws.data.upstream;
      const send = up.send.bind(up);
      up.send = (m: string) => { if (!firstInputAt && String(m).includes('"Input.')) firstInputAt = Date.now(); return send(m); };
    },
    message(ws, m) { if (!cdpMessage(ws as any, m as string)) forwardSandboxProxyMessage(ws as any, m as string); },
    drain(ws) { ws.data.prepared?.drain(); },
    close(ws) { try { ws.data.prepared?.close(1000, 'client closed'); } catch { /* gone */ } },
  },
});

beforeAll(async () => {
  // This process learns of the handoff only by starting it, as the process that starts one does.
  _test.setPolling(false);
  if (!run) return;
  const port = 21000 + Math.floor(Math.random() * 5000) * 2;
  const profile = mkdtempSync(join(tmpdir(), 'pt-live-xp-'));
  dirs.push(profile);
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port + 1}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  procs.push(Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS} about:blank`], { stdout: 'ignore', stderr: 'ignore' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'guest/cdp-proxy.cjs')], {
    env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(port + 1), PT_PROXY_HOST: '127.0.0.1',
      PT_CDP_FILTER_FILE: join(profile, 'no-filter-here.cjs'), PT_CDP_DOWNLOAD_DIR: join(profile, 'downloads') } as Record<string, string>,
    stdout: 'ignore', stderr: 'ignore',
  }));
  for (let i = 0; i < 100; i++) {
    await Bun.sleep(100);
    if (await fetch(`http://127.0.0.1:${port + 1}/json/version`).then((r) => r.ok, () => false)) break;
  }
  guestPort = port;
});
afterAll(() => {
  for (const p of procs) p.kill(9);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  site.stop(true); cp.stop(true); _test.reset();
});

type Msg = { id?: number; method?: string; params?: any; result?: any; error?: any; sessionId?: string };
async function cdp(url: string, onEvent: (m: Msg) => void = () => {}) {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = () => j(new Error('no connection')); });
  let id = 0;
  const pend = new Map<number, (m: Msg) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)) as Msg; if (x.id) pend.get(x.id)?.(x); else onEvent(x); };
  const call = (method: string, params: object = {}, sessionId?: string) => new Promise<Msg>((r) => {
    const i = ++id; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return { call, close: () => w.close() };
}

/** The second process: its port, and every line it printed, with this process's clock at arrival. */
async function otherProcess() {
  const proc = Bun.spawn([process.execPath, 'run', join(import.meta.dir, 'live.crossproc.fixture.ts')], {
    env: { ...process.env, GUEST_PORT: String(guestPort) }, stdout: 'pipe', stderr: 'inherit',
  });
  procs.push(proc);
  const lines: string[] = [];
  let ready: (port: number) => void = () => {};
  const port = new Promise<number>((r) => { ready = r; });
  void (async () => {
    let buf = '';
    for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
      buf += new TextDecoder().decode(chunk);
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        lines.push(line);
        if (line.startsWith('READY ')) ready(Number(line.slice(6)));
      }
    }
  })();
  return { port: await Promise.race([port, Bun.sleep(15_000).then(() => { throw new Error('the second process did not start'); })]), lines, proc };
}

test.skipIf(!run)('the agent on another control-plane process is held before the person\'s first input goes through', async () => {
  const sbx = `sbx_01KXP${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  const hid = `hnd_XP${Date.now()}`;
  const secret = `otp-xp-${Math.floor(Math.random() * 1e6)}`;
  const b = await otherProcess();
  // The agent, on the other process: its own screencast, acked as each frame arrives.
  const frames: { ts: number; at: number }[] = [];
  const logs: { text: string; at: number }[] = [];
  let ack: (sid: number) => void = () => {};
  const agent = await cdp(`ws://127.0.0.1:${b.port}/?sbx=${sbx}`, (e) => {
    if (e.method === 'Page.screencastFrame') { frames.push({ ts: e.params.metadata.timestamp * 1000, at: Date.now() }); ack(e.params.sessionId); }
    if (e.method === 'Runtime.consoleAPICalled') logs.push({ text: JSON.stringify(e.params.args), at: Date.now() });
  });
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: `http://127.0.0.1:${site.port}/` });
  const a = (await agent.call('Target.attachToTarget', { targetId, flatten: true })).result.sessionId as string;
  ack = (sid) => { void agent.call('Page.screencastFrameAck', { sessionId: sid }, a); };
  await agent.call('Runtime.enable', {}, a);
  await Bun.sleep(400);
  expect((await agent.call('Page.startScreencast', { format: 'jpeg', quality: 40, maxWidth: 400, maxHeight: 300 }, a)).error).toBeUndefined();
  // Anywhere in the other process's poll cycle: it reads the handoff at most two polls after it is written.
  await Bun.sleep(1000 + Math.random() * HANDOFF_POLL_MS);
  const before = frames.length;

  // The handoff, started here: the row every process polls, written as startHandoff writes it, and
  // this process told at once.
  const now = Date.now();
  const rec: HandoffRecord = {
    id: hid, browser_id: 'brw_XP', org_id: 'org_xp', sandbox_id: sbx, status: 'active', block: 'all', instructions: null,
    link_id: 'lvl_XP', started_at: new Date(now).toISOString(), expires_at: new Date(now + 60_000).toISOString(),
    input_at: new Date(now + HANDOFF_SETTLE_MS).toISOString(), ended_at: null, note: null,
  };
  firstInputAt = 0;
  try {
    await db.execute(sql`
      INSERT INTO region_state (key, value, updated_by, updated_at)
      VALUES (${handoffKey(sbx)}, ${JSON.stringify(rec)}::jsonb, 'browsers', now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`);
    const writtenAt = Date.now();
    _test.started(rec);
    // The person, on this process, types the moment the link is attached.
    const person = await cdp(`ws://127.0.0.1:${cp.port}/?sbx=${sbx}&h=${hid}`);
    const s = (await person.call('Target.attachToTarget', { targetId, flatten: true })).result.sessionId as string;
    const sentAt = Date.now();
    const typed = await person.call('Input.insertText', { text: secret }, s);
    const answeredAt = Date.now();
    await Bun.sleep(1500);
    const doneAt = Date.now();
    const gate = b.lines.find((l) => l.startsWith(`GATE ${sbx} ${hid} `));
    const gatedAt = gate ? Number(gate.split(' ')[3]) : NaN;
    const late = frames.filter((f) => f.ts >= firstInputAt && f.at <= doneAt);
    const leaked = logs.filter((l) => l.at <= doneAt && l.text.includes('typed:'));
    const rel = (t: number) => `${t - writtenAt} ms`;
    console.log(`[live xp] handoff written at 0; other process held the agent at ${rel(gatedAt)}; person sent input at ${rel(sentAt)}, `
      + `it went through at ${rel(firstInputAt)} (input_at ${rel(Date.parse(rec.input_at!))}), answered at ${rel(answeredAt)}; `
      + `agent frames before ${before}, captured after the input ${late.length}; typing logged to the agent ${leaked.length}`);
    expect(typed.error).toBeUndefined();
    expect(before).toBeGreaterThan(0);
    // The other process held the agent before the input went through, and nothing after it leaked.
    expect(gatedAt).toBeLessThan(firstInputAt);
    expect(firstInputAt).toBeGreaterThanOrEqual(Date.parse(rec.input_at!));
    expect(late).toEqual([]);
    expect(leaked).toEqual([]);
    person.close();
  } finally {
    await db.execute(sql`DELETE FROM region_state WHERE key = ${handoffKey(sbx)}`);
    _test.ended({ ...rec, status: 'done' });
    agent.close();
    b.proc.kill();
  }
}, 30_000);
