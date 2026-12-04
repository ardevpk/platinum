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
//                   active on its browser (with the connection's GateState; a refused
//                   Runtime.evaluate in a named context is followed by that context announced
//                   again). Everything else is untouched (returns false).
//                   A live link is never gated, whichever it is: the handoff's own, or any
//                   other control link (the dashboard's viewer holds one). The gate holds the
//                   connections that came in with a preview token for the CDP port: the agent's.
//   wrapClient      what the edge leg delivers the guest's messages to: for a live link, the
//                   filter's event pass (it records which session is on which page); for an
//                   agent's, while a handoff is active, liveScope.ts gateEvent (Network and
//                   Fetch events lose what the person sends and receives; under block "all"
//                   everything but the events that keep the agent's page state whole goes, and
//                   the relay acks the screencast frames it drops).
//
// A live link's connection discovers targets itself: the relay sends Target.setDiscoverTargets
// on it (an id of its own, negative, whose answer it keeps) and holds the client's messages until
// Chromium has answered, so every move of a tab (a page script, a history step, a typed URL on
// the new tab page) is reported and re-judged whether or not the client asked for discovery. The
// client sees discovery events only once it turns discovery on itself, as from Chromium.
//
// Every decision on a message, either way, is made on the object JSON.parse reads from it
// (liveScope.ts parseMessage), never on its text: a JSON escape (\u0073 for s, \u002e for a dot)
// spells the same method or key, and must never change what is decided.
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
import { createWsBudget, rateLimitedBudgetLog } from '../../../edge/src/wsBudget';
import { mintExposedPortUrl } from '../api/sandboxes';
import { forwardSandboxProxyMessage, type SandboxProxyWSData } from '../sandboxProxy';
import { BROWSER_PORT } from './image';
import { browsers } from './schema';
import {
  activeHandoffs, endHandoff, expireHandoff, handoffKey, isLiveToken, onHandoffChange, readLiveToken, revocationKey,
  type HandoffRecord, type HandoffResult, type LiveClaims,
} from './live';
import {
  evaluationAnswer, filter, gateCommand, heldBy, judgeEvent, namedContext, newGateState, parseMessage, POLICIES, screencastFrame, stripAnswer, thrownAnswer,
  type FilterState, type GateState, type HandoffBlock, type LiveMode, type RefusedContext,
} from './liveScope';

const POLL_MS = 1000;
/** How long a live link waits for its own target discovery before it closes. */
let discoveryStartMs = 10_000;
/** A poll older than this is not trusted for a new connection: it reads again first. */
const FRESH_MS = 2500;
const CONNECT_READ_TIMEOUT_MS = 2000;

type Ws = import('bun').ServerWebSocket<SandboxProxyWSData>;
type TargetInfo = { targetId: string; type?: string; url?: string; [k: string]: unknown };
type LiveState = {
  link: LiveClaims; sessions: Map<string, { targetId?: string; type?: string; url?: string }>; st: FilterState;
  /** Target discovery is on for this connection (the relay's own Target.setDiscoverTargets answered). */
  ready: boolean;
  /** Client messages that came before that answer, in order. */
  held: string[];
  /** Every target as discovery last reported it, for a client that turns discovery on later. */
  infos: Map<string, TargetInfo>;
  /** The client asked for discovery events (Target.setDiscoverTargets, answered here). */
  clientDiscovers: boolean;
  /** The id of the relay's own Target.setDiscoverTargets, and its deadline. */
  discoverId?: number;
  discoverTimer?: ReturnType<typeof setTimeout>;
};
/** Commands the relay sends on a connection itself (negative ids, whose answers it keeps), and,
 *  on an agent's, the commands it let through during a block "all" handoff, sent on under ids of
 *  the relay's own (negative, from the same counter) and mapped back to the agent's on answer. */
type Own = { next: number; pending: Set<number>; remap: Map<number, unknown> };
/** An agent's connection: the gate's state for it (liveScope.ts GateState); its execution
 *  contexts as Chromium announced them (trackContexts), by session ('' for the browser's own)
 *  and id, each with the bytes it holds of the context budget; the bytes it holds in all, and
 *  its sandbox, which they are charged to; its evaluations that named a context, by session and
 *  command id (noteInflight); and the contexts announced again after a withheld answer during
 *  the handoff `announcedIn`. */
type AgentState = {
  gate: GateState; sbx: string; org: string; heldBytes: number;
  contexts: Map<string, { sessionId: string; context: Context; bytes: number }>;
  inflight: Map<string, RefusedContext>;
  announced: Set<string>; announcedIn?: string;
};
type CdpTag = { live?: LiveState; agent?: AgentState; own: Own };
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

/** Closed connections leave: what an agent's held of the context budget goes back. */
function sweep() {
  for (const s of sockets) if (s.readyState >= 2) { releaseContexts(tagOf(s)?.agent); sockets.delete(s); }
}

function track(ws: Ws) {
  sockets.add(ws);
  if (timer) return;
  timer = setInterval(() => {
    sweep();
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
    const live: LiveState = { link, sessions, st: filter.newState(sessions), ready: false, held: [], infos: new Map(), clientDiscovers: false };
    const own: Own = { next: -1, pending: new Set(), remap: new Map() };
    d.cdp = { live, own };
    d.wrapClient = (ws) => {
      track(ws);
      startDiscovery(ws, live, own);
      return liveClient(ws, live, own);
    };
    return;
  }
  if (data.previewPort !== BROWSER_PORT) return;
  const own: Own = { next: -1, pending: new Set(), remap: new Map() };
  const agent: AgentState = { gate: newGateState(), sbx: data.sbxId, org: data.orgId ?? '', heldBytes: 0, contexts: new Map(), inflight: new Map(), announced: new Set() };
  d.cdp = { agent, own };
  d.wrapClient = (ws) => { track(ws); return agentClient(ws, own, agent); };
  await ensureFresh();
}

/** Sends a command of the relay's own on the guest leg; its answer never reaches the client. */
function sendOwn(ws: Ws, own: Own, method: string, params: object, sessionId?: string): number {
  const id = own.next--;
  own.pending.add(id);
  forwardSandboxProxyMessage(ws, JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  return id;
}
/** The answer (parsed) to one of the relay's own commands, taken off the stream: its id, or null. */
function ownAnswer(own: Own, m: any): number | null {
  if (!own.pending.size || m === undefined || m.method !== undefined || !Number.isSafeInteger(m.id)) return null;
  return own.pending.delete(m.id) ? m.id : null;
}
/** block "all": an agent command the gate let through goes on under a fresh id of the relay's,
 *  so its answer cannot be mistaken for one to a command sent before the handoff that reused the
 *  agent's id; the answer gets the agent's id back (remapped). */
function remapped(own: Own, forwarded: string): string {
  const m = parseMessage(forwarded);
  if (!m) return forwarded;
  const id = own.next--;
  if (own.remap.size >= 4096) own.remap.delete(own.remap.keys().next().value!);
  own.remap.set(id, m.id);
  return JSON.stringify({ ...m, id });
}
/** The answer (parsed) to a command sent on under a relay id: the agent's id restored, or null. */
function remappedAnswer(own: Own, m: any): any {
  if (!own.remap.size || m === undefined || m.method !== undefined || !Number.isSafeInteger(m.id) || !own.remap.has(m.id)) return null;
  const id = own.remap.get(m.id);
  own.remap.delete(m.id);
  return { ...m, id };
}
/** block "all": an answer to a command the agent sent before the handoff (a Runtime.evaluate
 *  awaiting a promise, say) resolves with what the page holds now: it is withheld, with an error
 *  the agent's client can retry on, so nothing waits for it forever. An evaluation's is withheld
 *  as its script throwing that error (liveScope.ts thrownAnswer: Playwright would read a CDP error
 *  there as a navigation). */
const withheld = (m: any, gateId: string) => {
  const message = `the answer is withheld: ${heldBy(gateId)}`;
  return evaluationAnswer(m) ? thrownAnswer(m.id, m.sessionId, message) : JSON.stringify({
    id: m.id, error: { code: -32000, message }, ...(typeof m.sessionId === 'string' ? { sessionId: m.sessionId } : {}),
  });
};

// ── an agent's execution contexts ───────────────────────────────────────────

/** Chromium writes an event with its method first: the context events are read from text that
 *  starts so, and no other message of the agent's is parsed for this. */
const CONTEXT_EVENT = '{"method":"Runtime.executionContext';
const DETACHED_EVENT = '{"method":"Target.detachedFromTarget"';
/** What the relay keeps of an agent's contexts, whatever the page or the agent names them: an
 *  event larger than CONTEXT_EVENT_MAX is not kept (Chromium's own are a few hundred bytes, and
 *  the worlds Playwright and Puppeteer make have names under 64 characters; an isolated world's
 *  name is the agent's to choose, up to the message cap); a connection keeps at most CONTEXTS_MAX,
 *  the oldest going first; and every kept context is charged to its sandbox and to this process
 *  (contextBudget) and to its org (orgContextBudget), so neither many sessions nor many
 *  connections nor many sandboxes can grow it past CONTEXT_BYTES_PER_SANDBOX,
 *  CONTEXT_BYTES_PER_ORG and CONTEXT_BYTES. A context the budget refuses is not kept (it is
 *  not announced again: its client may keep a refused set-up until the page navigates). */
export const CONTEXT_EVENT_MAX = 1024;
export const CONTEXTS_MAX = 256;
export const CONTEXT_BYTES_PER_SANDBOX = 1024 * 1024;
export const CONTEXT_BYTES_PER_ORG = 8 * 1024 * 1024;
export const CONTEXT_BYTES = 64 * 1024 * 1024;
const contextBudget = createWsBudget({ maxBytes: CONTEXT_BYTES, maxPerSandboxBytes: CONTEXT_BYTES_PER_SANDBOX },
  rateLimitedBudgetLog((line) => console.warn(line), 10_000, Date.now, '[browsers] live contexts, per sandbox:'));
/** The same bytes by org: one org fills at most an eighth of the process's, so the others keep
 *  theirs. Refusals are logged, at most one line in 10 s each. */
const orgContextBudget = createWsBudget({ maxBytes: CONTEXT_BYTES, maxPerSandboxBytes: CONTEXT_BYTES_PER_ORG },
  rateLimitedBudgetLog((line) => console.warn(line), 10_000, Date.now, '[browsers] live contexts, per org:'));
/** A kept context's charge: the event's text, and the entry around it. */
const CONTEXT_ENTRY_BYTES = 128;
/** Evaluations naming a context kept per connection, the latest first to stay. */
const INFLIGHT_MAX = 256;

/** An execution context as an announcement needs it: Chromium's description, its fields only. */
type Context = { id: number; origin?: string; name?: string; uniqueId?: string; auxData?: { frameId?: string; isDefault?: boolean; type?: string } };
function slim(c: any): Context {
  const a = c.auxData && typeof c.auxData === 'object' ? c.auxData : undefined;
  const str = (k: string, o: any) => (typeof o[k] === 'string' ? { [k]: o[k] as string } : {});
  return {
    id: c.id, ...str('origin', c), ...str('name', c), ...str('uniqueId', c),
    ...(a ? { auxData: { ...str('frameId', a), ...(typeof a.isDefault === 'boolean' ? { isDefault: a.isDefault } : {}), ...str('type', a) } } : {}),
  };
}
const contextKey = (sessionId: string, id: number) => `${sessionId}\n${id}`;
function forget(agent: AgentState, k: string) {
  const v = agent.contexts.get(k);
  if (!v) return;
  agent.contexts.delete(k);
  agent.heldBytes -= v.bytes;
  contextBudget.give(agent.sbx, v.bytes);
  orgContextBudget.give(agent.org, v.bytes);
}
function dropSession(agent: AgentState, sessionId: string) {
  for (const [k, v] of agent.contexts) if (v.sessionId === sessionId) forget(agent, k);
}
/** A connection gone: what it held of the context budget goes back. */
function releaseContexts(agent: AgentState | undefined) {
  if (!agent) return;
  for (const k of [...agent.contexts.keys()]) forget(agent, k);
  agent.inflight.clear();
}

/** One Chromium message to an agent: its execution contexts as announced (created, destroyed,
 *  cleared, and a session's when it detaches), with or without a handoff, so a context a handoff
 *  refuses a Runtime.evaluate in, even one made before it, can be announced again. */
function trackContexts(agent: AgentState, text: string) {
  if (!text.startsWith(CONTEXT_EVENT) && !text.startsWith(DETACHED_EVENT)) return;
  const created = text.startsWith('{"method":"Runtime.executionContextCreated"');
  if (created && text.length > CONTEXT_EVENT_MAX) return;
  const m = parseMessage(text);
  if (!m) return;
  const sid = typeof m.sessionId === 'string' ? m.sessionId : '';
  if (m.method === 'Runtime.executionContextCreated') {
    const c = m.params?.context;
    if (!c || typeof c !== 'object' || !Number.isSafeInteger(c.id)) return;
    const k = contextKey(sid, c.id);
    forget(agent, k);
    if (agent.contexts.size >= CONTEXTS_MAX) forget(agent, agent.contexts.keys().next().value!);
    const bytes = text.length + CONTEXT_ENTRY_BYTES;
    if (!orgContextBudget.take(agent.org, bytes)) return;
    if (!contextBudget.take(agent.sbx, bytes)) { orgContextBudget.give(agent.org, bytes); return; }
    agent.contexts.set(k, { sessionId: sid, context: slim(c), bytes });
    agent.heldBytes += bytes;
  } else if (m.method === 'Runtime.executionContextDestroyed') {
    if (Number.isSafeInteger(m.params?.executionContextId)) forget(agent, contextKey(sid, m.params.executionContextId));
  } else if (m.method === 'Runtime.executionContextsCleared') {
    dropSession(agent, sid);
  } else if (m.method === 'Target.detachedFromTarget' && typeof m.params?.sessionId === 'string') {
    dropSession(agent, m.params.sessionId);
  }
}

/** One of the agent's commands on its way to Chromium under its own id: an evaluation that names
 *  an execution context (liveScope.ts namedContext: how Playwright and Puppeteer set a context
 *  up) is noted by session and command id, so that if its answer is withheld (a handoff began
 *  while it ran), the context it named, and only that one, is announced again. Parsed only when
 *  its text names both an evaluation and a context; nothing longer than Chromium's own ids is
 *  noted (namedContext); its answer settles it (settleInflight), a withheld one takes it, and at
 *  most INFLIGHT_MAX are kept, the latest. A spelling the text test misses (a JSON escape) is not
 *  noted, and its context is not announced again: nothing is decided on the text but whether to
 *  parse. */
function noteInflight(agent: AgentState, t: string) {
  if (!(t.includes('"Runtime.evaluate"') || t.includes('"Runtime.callFunctionOn"'))) return;
  if (!(t.includes('"contextId"') || t.includes('"uniqueContextId"') || t.includes('"executionContextId"'))) return;
  const m = parseMessage(t);
  const named = namedContext(m);
  if (!named || !Number.isSafeInteger(m.id)) return;
  const k = contextKey(named.sessionId ?? '', m.id);
  agent.inflight.delete(k);
  if (agent.inflight.size >= INFLIGHT_MAX) agent.inflight.delete(agent.inflight.keys().next().value!);
  agent.inflight.set(k, named);
}

/** The execution context `which` names, announced again (Runtime.executionContextCreated as
 *  Chromium announced it, judged as any event of the handoff), if it still exists: right after a
 *  refused evaluation that named it, or after the withheld answer to one sent before the handoff
 *  (noteInflight). Playwright keeps the outcome of the evaluate that sets a context up for the
 *  context's life (liveScope.ts RefusedContext); the announcement replaces the context with a
 *  fresh one, so the refusal is reported once and the next evaluate, during the handoff or after
 *  it, sets the context up again, with no reconnect and no navigation. Playwright dispatches
 *  each CDP message in a task of its own (setImmediate), so the refusal has settled before the
 *  announcement is read. Only that context: a replaced context takes the handles Playwright
 *  made in it (an ElementHandle the agent kept) with it. A worker's context Playwright reads once
 *  (session.once), so a worker keeps a refused set-up until it restarts. */
function announceAgain(ws: Ws, agent: AgentState, which: RefusedContext, block: HandoffBlock) {
  const sid = which.sessionId ?? '';
  const c = which.contextId !== undefined ? agent.contexts.get(contextKey(sid, which.contextId))?.context
    : [...agent.contexts.values()].find((v) => v.sessionId === sid && v.context.uniqueId === which.uniqueContextId)?.context;
  if (!c) return;
  const event = { method: 'Runtime.executionContextCreated', params: { context: structuredClone(c) }, ...(sid ? { sessionId: sid } : {}) };
  const out = judgeEvent(event, JSON.stringify(event), block);
  if (out !== null) { try { ws.send(out); } catch { /* closed */ } }
}

/** A message either way with no hold on the agent's connection: the record of contexts announced
 *  again during the last hold is done with, so a hold that comes back under the same id (as a
 *  fence's does) announces again. */
function unheld(agent: AgentState) {
  if (agent.announcedIn === undefined) return;
  agent.announced.clear();
  agent.announcedIn = undefined;
}

/** A withheld answer (parsed): if it answers an evaluation that named a context (noteInflight),
 *  that context announced again, at most once per context during the hold, however many answers
 *  to it are withheld. */
/** Chromium writes an answer as {"id":N,...} with ,"sessionId":"S"} last on a session's: read
 *  from the text so a plain answer is not parsed for this. A miss leaves a note to be pushed out
 *  by later ones. */
const ANSWER_ID = /^\{"id":(\d{1,15}),/;
const ANSWER_SESSION = /,"sessionId":"([^"\\]{1,64})"\}$/;
function settleInflight(agent: AgentState, text: string) {
  if (!agent.inflight.size) return;
  const id = ANSWER_ID.exec(text);
  if (!id) return;
  agent.inflight.delete(contextKey(ANSWER_SESSION.exec(text.slice(-96))?.[1] ?? '', Number(id[1])));
}

function announceWithheld(ws: Ws, agent: AgentState, o: any, gateId: string) {
  const k = contextKey(typeof o.sessionId === 'string' ? o.sessionId : '', o.id);
  const named = Number.isSafeInteger(o.id) ? agent.inflight.get(k) : undefined;
  if (!named) return;
  agent.inflight.delete(k);
  if (agent.announcedIn !== gateId) { agent.announced.clear(); agent.announcedIn = gateId; }
  const once = JSON.stringify([named.sessionId ?? '', named.contextId, named.uniqueContextId]);
  if (agent.announced.has(once) || agent.announced.size >= INFLIGHT_MAX) return;
  agent.announced.add(once);
  announceAgain(ws, agent, named, 'all');
}

/** A live link's own discovery session: Target.setDiscoverTargets on its guest connection, once
 *  the edge leg is attached (it is, by the time a microtask runs). The client's messages wait for
 *  the answer; no answer within discoveryStartMs (10 s) closes the link. */
function startDiscovery(ws: Ws, live: LiveState, own: Own) {
  const start = () => {
    live.discoverId = sendOwn(ws, own, 'Target.setDiscoverTargets', { discover: true });
    live.discoverTimer = setTimeout(() => { if (!live.ready) closeWs(ws, 1011, 'live link: the browser did not start target discovery'); }, discoveryStartMs);
    live.discoverTimer.unref?.();
  };
  if (ws.data.upstream?.readyState === WebSocket.OPEN) start(); else queueMicrotask(start);
}

const DISCOVERY_EVENTS = new Set(['Target.targetCreated', 'Target.targetInfoChanged', 'Target.targetDestroyed', 'Target.targetCrashed']);

/** The handoff active on this sandbox now, if any (one past its timeout no longer holds). */
function activeGate(sbxId: string): HandoffRecord | undefined {
  const g = gates.get(sbxId);
  return g && g.expires_at >= new Date().toISOString() ? g : undefined;
}

/** An agent's client: Chromium's messages as they came, but while a handoff is active, through
 *  liveScope.ts gateEvent. Its execution contexts are tracked either way (trackContexts). A
 *  dropped message counts as delivered (1 byte), as on a live link.
 *  Under block "all" a screencast frame (one the agent started before the handoff, or Playwright's
 *  video) is dropped and acked by the relay, so Chromium keeps its stream going for after. The
 *  answers to the relay's own acks never reach the agent, during the handoff or after it. */
function agentClient(ws: Ws, own: Own, agent: AgentState) {
  return {
    data: ws.data,
    send: (m: string | Uint8Array) => {
      if (typeof m !== 'string') return ws.send(m);
      trackContexts(agent, m);
      const gate = activeGate(ws.data.sbxId);
      if (!gate) unheld(agent);
      // An answer settles a noted evaluation; under block "all" it is withheld first (announceWithheld takes its note).
      if (gate?.block !== 'all') settleInflight(agent, m);
      if (!gate && !own.pending.size && !own.remap.size) return ws.send(m);
      const o = parseMessage(m);
      if (ownAnswer(own, o) !== null) return 1;
      const back = remappedAnswer(own, o);
      if (!gate) return ws.send(back ? JSON.stringify(back) : m);
      if (gate.block === 'all') {
        const frame = screencastFrame(o);
        if (frame) { sendOwn(ws, own, 'Page.screencastFrameAck', { sessionId: frame.frame }, frame.sessionId); return 1; }
        // Only an answer to a command sent on during the handoff (a relay id) passes; any other
        // answer is to one sent before it, whatever id it reuses.
        if (back) return ws.send(stripAnswer(back));
        if (o !== undefined && o.method === undefined && o.id !== undefined) {
          const sent = ws.send(withheld(o, gate.id));
          // It may be the evaluate that set a context up (one in flight when the handoff began).
          announceWithheld(ws, agent, o, gate.id);
          return sent;
        }
      } else if (back) return ws.send(JSON.stringify(back));
      const out = judgeEvent(o, m, gate.block);
      return out === null ? 1 : ws.send(out);
    },
    close: (code?: number, reason?: string) => ws.close(code, reason),
    getBufferedAmount: () => ws.getBufferedAmount(),
  };
}

/** The client the edge leg delivers to: Chromium's messages through the filter's event pass. A
 *  message it drops counts as delivered (1 byte), so the leg does not take it for a dead client. */
function liveClient(ws: Ws, live: LiveState, own: Own) {
  return {
    data: ws.data,
    send: (m: string | Uint8Array) => {
      if (typeof m !== 'string') return ws.send(m);
      const o = parseMessage(m);
      const mine = ownAnswer(own, o);
      if (mine !== null) {
        if (mine === live.discoverId) discoveryAnswered(ws, live, o);
        return 1;
      }
      // A discovery event updates what is known either way; the client sees it only if it asked.
      const drop = discoveryEvent(live, o) === false;
      const out = filter.event(m, live.sessions, live.st);
      return drop || out === null ? 1 : ws.send(out);
    },
    close: (code?: number, reason?: string) => ws.close(code, reason),
    getBufferedAmount: () => ws.getBufferedAmount(),
  };
}

/** The relay's own discovery is on (or failed, which closes the link): the held messages go. */
function discoveryAnswered(ws: Ws, live: LiveState, m: any) {
  clearTimeout(live.discoverTimer);
  if (m.error !== undefined) { closeWs(ws, 1011, 'live link: the browser refused target discovery'); return; }
  live.ready = true;
  for (const h of live.held.splice(0)) cdpMessage(ws, h);
}

/** One discovery event: the target's state is recorded (the filter judges sessions by it), and
 *  the event goes on (true) only to a client that asked for discovery itself. */
function discoveryEvent(live: LiveState, e: any): boolean | undefined {
  if (!DISCOVERY_EVENTS.has(e?.method)) return undefined;
  const t = e.params?.targetInfo as TargetInfo | undefined;
  if ((e.method === 'Target.targetCreated' || e.method === 'Target.targetInfoChanged') && t && typeof t.targetId === 'string') {
    live.infos.set(t.targetId, t);
    live.st.targets.set(t.targetId, { type: t.type, url: t.url });
  } else if (e.method === 'Target.targetDestroyed' && typeof e.params?.targetId === 'string') {
    live.infos.delete(e.params.targetId);
    live.st.targets.delete(e.params.targetId);
  }
  return live.clientDiscovers;
}

/** The client's own Target.setDiscoverTargets (browser level, parsed), answered here: the relay's
 *  discovery stays on whatever the client asks, and the method is in neither scope, so no
 *  spelling of it reaches Chromium. Turning it on reports every known target as Chromium would
 *  (Target.targetCreated, then the answer). One with a session, or no integer id, is the scope's
 *  to refuse. */
function clientDiscovery(ws: Ws, live: LiveState, m: any): boolean {
  if (m?.method !== 'Target.setDiscoverTargets' || m.sessionId !== undefined || !Number.isSafeInteger(m.id)) return false;
  const on = m.params?.discover === true;
  if (on && !live.clientDiscovers) for (const info of live.infos.values()) send(ws, { method: 'Target.targetCreated', params: { targetInfo: info } });
  live.clientDiscovers = on;
  send(ws, { id: m.id, result: {} });
  return true;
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
    // Decided on the parsed message, never on its text (parseMessage).
    const m = parseMessage(t);
    // The page's own calls never reach Chromium: they need no discovery first.
    if (platinumMethod(ws, tag.live, m)) return true;
    if (!tag.live.ready) { tag.live.held.push(t); return true; }
    if (clientDiscovery(ws, tag.live, m)) return true;
    const v = filter.command(t, tag.live.sessions, tag.live.st, POLICIES[tag.live.link.m as LiveMode]);
    if (v.forward !== undefined) forwardSandboxProxyMessage(ws, v.forward);
    else try { ws.send(v.reply!); } catch { /* closed */ }
    return true;
  }
  const t = text(message);
  const gate = activeGate(ws.data.sbxId);
  // What goes on to Chromium under the agent's own id is noted (noteInflight): all of it with no
  // hold (the gateway forwards it), and what block "input" lets through. Under block "all"
  // evaluations are refused, and what goes on does under ids of the relay's.
  if (!gate) { if (tag.agent) { unheld(tag.agent); noteInflight(tag.agent, t); } return false; }
  const v = gateCommand(t, { id: gate.id, block: gate.block }, tag.agent?.gate);
  if ('reply' in v) {
    try { ws.send(v.reply); } catch { /* closed */ }
    if (v.context && tag.agent) announceAgain(ws, tag.agent, v.context, gate.block);
    return true;
  }
  if (gate.block === 'all') { forwardSandboxProxyMessage(ws, remapped(tag.own, v.forward)); return true; }
  if (tag.agent) noteInflight(tag.agent, v.forward);
  forwardSandboxProxyMessage(ws, v.forward);
  return true;
}

/**
 * The live page's own calls, answered here and never sent to Chromium:
 *   Platinum.getLiveInfo      the link's mode and expiry, and the handoff, if any
 *   Platinum.completeHandoff  {result: "done"|"failed", note?}, on a handoff's link only
 */
function platinumMethod(ws: Ws, live: LiveState, m: any): boolean {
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
  gates, sockets, pollOnce, started, ended, revoked, sweep,
  contextBudget: () => contextBudget.diagnostics(),
  orgContextBudget: () => orgContextBudget.diagnostics(),
  markFresh() { lastPoll = Date.now(); },
  setDiscoveryStartMs(ms: number) { discoveryStartMs = ms; },
  /** Off: nothing is read from the database (a test that sets the handoffs itself). */
  setPolling(on: boolean) { pollingOn = on; },
  reset() { for (const s of sockets) releaseContexts(tagOf(s)?.agent); gates.clear(); sockets.clear(); lastPoll = 0; pollingOn = true; discoveryStartMs = 10_000; if (timer) { clearInterval(timer); timer = null; } },
};
