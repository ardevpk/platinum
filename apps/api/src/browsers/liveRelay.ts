// The control plane's side of live links and the handoff lock (browsers/live.ts): the preview
// gateway (sandboxProxy.ts) relays every preview WebSocket message by message, so a live link's
// connection is filtered here and an agent's CDP connection is held here, with no hop added.
//
//   liveUpgrade     a preview upgrade whose `?t=` is a live token: checked (signature, expiry,
//                   browser and org, generation, revocation, handoff), then sent on as a plain
//                   preview upgrade with a preview token of this process's own, which never
//                   reaches the client. Anything else: null, and the gateway goes on as before.
//   tagCdpSocket    marks the socket: a live link's (its scope, its CDP sessions), or, on a
//                   CDP port, an agent's.
//   cdpMessage      each client message: a live link's goes through its scope's filter
//                   (liveScope.ts POLICIES); an agent's through the handoff gate while one is
//                   active on its browser. Everything else is untouched (returns false).
//                   A live link is never gated, whichever it is: the handoff's own, or any
//                   other control link (the dashboard's viewer holds one). The gate holds the
//                   connections that came in with a preview token for the CDP port: the agent's.
//   wrapClient      what the edge leg delivers the guest's messages to: for a live link, the
//                   filter's event pass (it records which session is on which page); for an
//                   agent's, while a handoff is active, liveScope.ts gateEvent (Network and
//                   Fetch events lose what the person sends and receives).
//
// The lock holds only connections that come through a control plane. A host's edge serves its
// :80 to any peer unless EDGE_PEER_GATE=enforce (apps/edge/src/peerGate.ts), and a preview
// token for the CDP port sent straight to the host would skip this module.
//
// Every process learns of a handoff from region_state: the one that starts or ends it at once,
// every other one within a second (POLL_MS), from a poll that runs only while this process holds
// a CDP connection. A connection opened while the poll is stale waits for one read first.
// Revoked links are closed by the same poll on every process (at once on the one that revoked).

import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { parseSandboxHost } from '../../../edge/src/sandboxHost';
import { mintExposedPortUrl } from '../api/sandboxes';
import { forwardSandboxProxyMessage, type SandboxProxyWSData } from '../sandboxProxy';
import { BROWSER_PORT } from './image';
import { browsers } from './schema';
import {
  activeHandoffs, endHandoff, expireHandoff, handoffKey, isLiveToken, onHandoffChange, readLiveToken, revocationKey,
  type HandoffRecord, type HandoffResult, type LiveClaims,
} from './live';
import { filter, gateCommand, gateEvent, POLICIES, type FilterState, type LiveMode } from './liveScope';

const POLL_MS = 1000;
/** A poll older than this is not trusted for a new connection: it reads again first. */
const FRESH_MS = 2500;
const CONNECT_READ_TIMEOUT_MS = 2000;

type Ws = import('bun').ServerWebSocket<SandboxProxyWSData>;
type LiveState = { link: LiveClaims; sessions: Map<string, { targetId?: string; type?: string; url?: string }>; st: FilterState };
type CdpTag = { live?: LiveState; agent?: true };
const tagOf = (ws: Ws) => (ws.data as SandboxProxyWSData & { cdp?: CdpTag }).cdp;

// ── what this process knows ─────────────────────────────────────────────────

/** Active handoffs by sandbox. */
const gates = new Map<string, HandoffRecord>();
/** Open CDP connections on this process: live links' and agents'. */
const sockets = new Set<Ws>();
let lastPoll = 0;
let polling: Promise<void> | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

const send = (ws: Ws, m: object) => { try { ws.send(JSON.stringify(m)); } catch { /* closed */ } };
const closeWs = (ws: Ws, code: number, reason: string) => { sockets.delete(ws); try { ws.close(code, reason); } catch { /* closed */ } };
const handoffInfo = (r: HandoffRecord | undefined) =>
  r ? { id: r.id, block: r.block, instructions: r.instructions, started_at: r.started_at, expires_at: r.expires_at } : null;

function started(r: HandoffRecord) {
  const had = gates.get(r.sandbox_id)?.id === r.id;
  gates.set(r.sandbox_id, r);
  if (had) return;
  for (const ws of sockets) if (ws.data.sbxId === r.sandbox_id && tagOf(ws)?.live) send(ws, { method: 'Platinum.handoffStarted', params: handoffInfo(r) });
}

function ended(r: HandoffRecord) {
  if (gates.get(r.sandbox_id)?.id === r.id) gates.delete(r.sandbox_id);
  for (const ws of [...sockets]) {
    const live = tagOf(ws)?.live;
    if (ws.data.sbxId !== r.sandbox_id || !live) continue;
    send(ws, { method: 'Platinum.handoffEnded', params: { id: r.id, status: r.status, note: r.note } });
    // The handoff's own link controlled the browser for the handoff only.
    if (live.link.h === r.id) closeWs(ws, 1000, `handoff ${r.status}`);
  }
}

function revoked(sandboxId: string, linkId: string) {
  for (const ws of [...sockets]) {
    const live = tagOf(ws)?.live;
    if (live && ws.data.sbxId === sandboxId && live.link.k === linkId) closeWs(ws, 1008, 'live link revoked');
  }
}
onHandoffChange({ started, ended, revoked });

async function poll(): Promise<void> {
  const seen = new Set<string>();
  for (const r of await activeHandoffs()) {
    if (r.expires_at < new Date().toISOString()) { await expireHandoff(r.sandbox_id).catch(() => null); continue; }
    seen.add(r.sandbox_id);
    started(r);
  }
  // Ended on another process: its row is read once, for the event the pages get. One that
  // reads active was started after the list above was read: it stays.
  for (const [sid, r] of [...gates]) {
    if (seen.has(sid)) continue;
    const rows = await db.execute(sql`SELECT value FROM region_state WHERE key = ${handoffKey(sid)}`) as any[];
    const cur = rows[0]?.value as HandoffRecord | undefined;
    if (cur?.id === r.id && cur.status === 'active' && cur.expires_at >= new Date().toISOString()) continue;
    ended(cur?.id === r.id && cur.status !== 'active' ? cur : { ...r, status: 'timeout', ended_at: new Date().toISOString() });
  }
  // Revoked on another process.
  const keys = new Map<string, Ws[]>();
  for (const ws of sockets) {
    const live = tagOf(ws)?.live;
    if (!live) continue;
    const k = revocationKey(live.link.b, live.link.k);
    keys.set(k, [...(keys.get(k) ?? []), ws]);
  }
  if (keys.size) {
    const rows = await db.execute(sql`SELECT token FROM token_revocations WHERE token IN (${sql.join([...keys.keys()].map((k) => sql`${k}`), sql`, `)})`) as any[];
    for (const { token } of rows) for (const ws of keys.get(token) ?? []) closeWs(ws, 1008, 'live link revoked');
  }
  lastPoll = Date.now();
}

let pollingOn = true;
/** One poll at a time; a failed one leaves what was known (and is logged). */
function pollOnce(): Promise<void> {
  if (!pollingOn) return Promise.resolve();
  polling ??= poll().catch((e) => { console.warn('[browsers] live: handoff poll failed:', (e as Error).message); })
    .finally(() => { polling = null; });
  return polling;
}

function track(ws: Ws) {
  sockets.add(ws);
  if (timer) return;
  timer = setInterval(() => {
    for (const s of sockets) if (s.readyState >= 2) sockets.delete(s);
    if (!sockets.size) { clearInterval(timer!); timer = null; return; }
    void pollOnce();
  }, POLL_MS);
  timer.unref?.();
}

/** Before a CDP connection opens: what this process knows of handoffs is at most FRESH_MS old.
 *  A database that does not answer lets the connection through (logged): the lock is the
 *  owner's own tool, and refusing every CDP connection on a database blip would be an outage. */
async function ensureFresh(): Promise<void> {
  if (Date.now() - lastPoll < FRESH_MS) return;
  await Promise.race([pollOnce(), new Promise((r) => setTimeout(r, CONNECT_READ_TIMEOUT_MS))]);
}

// ── the upgrade ─────────────────────────────────────────────────────────────

const refused = (reason: string, status = 404) => new Response('Live link refused', {
  status, headers: { 'x-pt-edge-verdict': `live-${reason}`, 'cache-control': 'no-store' },
});

/**
 * A preview upgrade carrying a live token: the request to send on instead (same host and path,
 * this process's preview token in `?t=`), with the link; or the refusal. Null for any other
 * request. Every refusal is a 404 that names its reason only in x-pt-edge-verdict.
 */
export async function liveUpgrade(req: Request): Promise<{ req: Request; link: LiveClaims } | Response | null> {
  const url = new URL(req.url);
  const token = url.searchParams.get('t');
  if (!isLiveToken(token)) return null;
  const host = parseSandboxHost(req.headers.get('host') ?? '');
  const link = readLiveToken(token);
  if (!link || !host) return refused('bad-token');
  if (host.port !== BROWSER_PORT || host.shortId !== link.s.replace(/^sbx_/, '').toLowerCase()) return refused('wrong-host');
  try {
    const [row] = await db.select({ id: browsers.id }).from(browsers)
      .where(and(eq(browsers.id, link.b), eq(browsers.orgId, link.o), eq(browsers.sandboxId, link.s), isNull(browsers.deletedAt))).limit(1);
    if (!row) return refused('no-browser');
    const rev = await db.execute(sql`SELECT 1 FROM token_revocations WHERE token = ${revocationKey(link.b, link.k)} LIMIT 1`) as any[];
    if (rev.length) return refused('revoked');
    if (link.h) {
      await ensureFresh();
      if (gates.get(link.s)?.id !== link.h) return refused('handoff-ended');
    }
    // Rotate moves the port's generation: every link minted before it is gone with it.
    const minted = await mintExposedPortUrl(link.s, BROWSER_PORT, 60);
    if (!minted) return refused('port-not-exposed');
    const inner = new URL(minted.url).searchParams.get('t')!;
    const g = JSON.parse(Buffer.from(inner.split('.')[0]!, 'base64url').toString('utf8')).g ?? 0;
    if (g !== link.g) return refused('rotated');
    url.searchParams.set('t', inner);
    const headers = new Headers(req.headers);
    for (const h of ['x-pt-token', 'x-pt-preview-token', 'x-daytona-preview-token']) headers.delete(h);
    return { req: new Request(url.toString(), { method: req.method, headers }), link };
  } catch (e) {
    console.warn('[browsers] live: link check failed:', (e as Error).message);
    return refused('unavailable', 503);
  }
}

/** Marks an upgraded socket's data before its edge leg is prepared. Async: an agent's waits for
 *  a fresh read of the handoffs (ensureFresh). */
export async function tagCdpSocket(data: SandboxProxyWSData, link?: LiveClaims): Promise<void> {
  const d = data as SandboxProxyWSData & { cdp?: CdpTag; wrapClient?: (ws: Ws) => unknown };
  if (link) {
    const sessions = new Map();
    const live: LiveState = { link, sessions, st: filter.newState(sessions) };
    d.cdp = { live };
    d.wrapClient = (ws) => { track(ws); return liveClient(ws, live); };
    return;
  }
  if (data.previewPort !== BROWSER_PORT) return;
  d.cdp = { agent: true };
  d.wrapClient = (ws) => { track(ws); return agentClient(ws); };
  await ensureFresh();
}

/** The handoff active on this sandbox now, if any (one past its timeout no longer holds). */
function activeGate(sbxId: string): HandoffRecord | undefined {
  const g = gates.get(sbxId);
  return g && g.expires_at >= new Date().toISOString() ? g : undefined;
}

/** An agent's client: Chromium's messages as they came, but while a handoff is active, through
 *  liveScope.ts gateEvent. A dropped message counts as delivered (1 byte), as on a live link. */
function agentClient(ws: Ws) {
  return {
    data: ws.data,
    send: (m: string | Uint8Array) => {
      if (typeof m !== 'string' || !activeGate(ws.data.sbxId)) return ws.send(m);
      const out = gateEvent(m);
      return out === null ? 1 : ws.send(out);
    },
    close: (code?: number, reason?: string) => ws.close(code, reason),
    getBufferedAmount: () => ws.getBufferedAmount(),
  };
}

/** The client the edge leg delivers to: Chromium's messages through the filter's event pass. A
 *  message it drops counts as delivered (1 byte), so the leg does not take it for a dead client. */
function liveClient(ws: Ws, live: LiveState) {
  return {
    data: ws.data,
    send: (m: string | Uint8Array) => {
      if (typeof m !== 'string') return ws.send(m);
      const out = filter.event(m, live.sessions, live.st);
      return out === null ? 1 : ws.send(out);
    },
    close: (code?: number, reason?: string) => ws.close(code, reason),
    getBufferedAmount: () => ws.getBufferedAmount(),
  };
}

// ── messages ────────────────────────────────────────────────────────────────

const text = (m: string | Buffer | ArrayBuffer | Uint8Array) =>
  typeof m === 'string' ? m : Buffer.from(m instanceof ArrayBuffer ? new Uint8Array(m) : m).toString('utf8');

/**
 * One client message on a preview socket. True when this module handled it (forwarded what
 * its policy let through, or answered a refusal); false to let the gateway forward it as is.
 */
export function cdpMessage(ws: Ws, message: string | Buffer | ArrayBuffer | Uint8Array): boolean {
  const tag = (ws.data as { kind?: string }).kind === 'sandbox-proxy' ? tagOf(ws) : undefined;
  if (!tag) return false;
  if (tag.live) {
    const t = text(message);
    if (platinumMethod(ws, tag.live, t)) return true;
    const v = filter.command(t, tag.live.sessions, tag.live.st, POLICIES[tag.live.link.m as LiveMode]);
    if (v.forward !== undefined) forwardSandboxProxyMessage(ws, v.forward);
    else try { ws.send(v.reply!); } catch { /* closed */ }
    return true;
  }
  const gate = activeGate(ws.data.sbxId);
  if (!gate) return false;
  const v = gateCommand(text(message), { id: gate.id, block: gate.block });
  if ('reply' in v) { try { ws.send(v.reply); } catch { /* closed */ } }
  else forwardSandboxProxyMessage(ws, v.forward);
  return true;
}

/**
 * The live page's own calls, answered here and never sent to Chromium:
 *   Platinum.getLiveInfo      the link's mode and expiry, and the handoff, if any
 *   Platinum.completeHandoff  {result: "done"|"failed", note?}, on a handoff's link only
 */
function platinumMethod(ws: Ws, live: LiveState, t: string): boolean {
  if (!t.includes('"Platinum.')) return false;
  let m: any;
  try { m = JSON.parse(t); } catch { return false; }
  if (typeof m?.method !== 'string' || !m.method.startsWith('Platinum.')) return false;
  const id = Number.isSafeInteger(m.id) ? m.id : 0;
  const reply = (body: object) => send(ws, { id, ...body });
  const { link } = live;
  if (m.method === 'Platinum.getLiveInfo') {
    const gate = gates.get(link.s);
    reply({
      result: {
        mode: link.m, link_id: link.k, browser_id: link.b, expires_at: new Date(link.x * 1000).toISOString(),
        handoff: handoffInfo(gate), own_handoff: !!link.h && gate?.id === link.h,
      },
    });
    return true;
  }
  if (m.method === 'Platinum.completeHandoff') {
    const result: HandoffResult = m.params?.result === 'failed' ? 'failed' : 'done';
    const note = typeof m.params?.note === 'string' ? m.params.note : undefined;
    if (!link.h) { reply({ error: { code: -32601, message: 'Platinum.completeHandoff needs a handoff\'s live link' } }); return true; }
    void endHandoff(link.s, link.h, result, note, { via: 'live_link' }).then(
      (r) => reply(r ? { result: { id: r.id, status: r.status } } : { error: { code: -32000, message: 'this handoff has already ended' } }),
      (e) => reply({ error: { code: -32000, message: `the handoff could not be completed: ${(e as Error).message}` } }),
    );
    return true;
  }
  reply({ error: { code: -32601, message: `${m.method} is not a Platinum method` } });
  return true;
}

/** Tests: what this process knows, and a way to start clean. */
export const _test = {
  gates, sockets, pollOnce, started, ended, revoked,
  markFresh() { lastPoll = Date.now(); },
  /** Off: nothing is read from the database (a test that sets the handoffs itself). */
  setPolling(on: boolean) { pollingOn = on; },
  reset() { gates.clear(); sockets.clear(); lastPoll = 0; pollingOn = true; if (timer) { clearInterval(timer); timer = null; } },
};
