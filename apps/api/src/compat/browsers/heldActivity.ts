// An OPEN connection is activity for the vendors whose sessions end on inactivity (Kernel:
// "activity includes CDP connections and live view connections"; Anchor waits "for new
// connections after all others are closed"). The native idle clock counts only what a client
// sends (sandboxProxy.ts forwardSandboxProxyMessage), so an agent holding its CDP socket while it
// waits on a model would read as idle.
//
// The registry. Every API process heartbeats, every HELD_TOUCH_MS from boot, one region_state row
// of its own (HELD_KEY_PREFIX + host.pid.boot) with the database time of the beat and the
// sandboxes it holds an open CDP or live-view socket to (browsers/liveRelay.ts track), for the
// browsers that end on idle. The compat idle sweep (idleEnd.ts) never ends a session any live
// process holds, and ends NOTHING while any process's beat is stale (HELD_STALE_MS): a process
// whose database writes fail, whose pool is saturated or whose event loop is stuck stops beating,
// and so blocks every end instead of letting the leader end what it holds. A beat older than
// HELD_EXPIRE_MS is a process that is gone (a restart, a crash, a scale-down): it holds no sockets,
// so it stops blocking. That is made TRUE rather than assumed: relaying never touches the database
// (forwardSandboxProxyMessage), so a process whose database path is broken would go on relaying
// while its beat aged past the expiry. It fences itself instead: once its own beat has not landed
// for HELD_FENCE_MS (well under HELD_EXPIRE_MS), it closes the sockets it holds for browsers that
// end on idle (1013, try again later), and their clients reconnect to a process that can register
// them. A socket whose browser was looked up as one that does not end on idle is never held, so
// never closed; one whose lookup never answered is held and fenced with the rest (it may be one).
// Once a beat lands again, nothing more is closed. Every fence is logged and reported.
//
// Alongside, a held socket refreshes the native idle clock (last_activity_at) every HELD_TOUCH_MS
// with its own write, awaited with a client-side timeout, and records its debounce only once a
// write landed: the native pause (a backstop for compat sessions) then never pauses one held open.
// The native touchActivity (sandboxProxy.ts) is unchanged for its other callers. Whether a browser
// ends on idle is looked up again on every pass, cached on success only; one whose lookup failed
// is held (and listed) until a lookup answers. Each pass handles its sandboxes in parallel
// (HELD_CONCURRENCY) with a timeout on every step, so one locked row delays nothing else.

import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { BOOK } from './core/mapping';

/** How often a process beats and refreshes its held sockets. */
export const HELD_TOUCH_MS = 15_000;
/** At most one refresh write per sandbox in this long (a socket opening between two passes). */
export const HELD_MIN_GAP_MS = 10_000;
/** A beat older than this blocks every idle end: three missed beats. */
export const HELD_STALE_MS = 45_000;
/** A beat older than this is a process that is gone, and blocks nothing. */
export const HELD_EXPIRE_MS = 5 * 60_000;
/** Each database step of a pass (a lookup, a refresh, the beat) gives up after this long. */
export const HELD_STEP_TIMEOUT_MS = 3_000;
/** Sandboxes a pass handles at once. */
export const HELD_CONCURRENCY = 8;
/** Past this many held sandboxes, a beat says it holds "all" (every idle end waits). */
export const HELD_LIST_MAX = 5_000;
/** A process whose own beat has not landed for this long closes the sockets it holds. */
export const HELD_FENCE_MS = 2 * 60_000;
/** The close a fenced socket gets: 1013 Try Again Later, so its client reconnects. */
export const HELD_FENCE_CODE = 1013;
/** Beats that hold() asks for between passes are coalesced into at most one per this long. */
export const HELD_BEAT_COALESCE_MS = 1_000;
/** How long an answer to whether a sandbox's browser ends on idle is remembered. */
export const IDLE_END_CACHE_MS = 5 * 60_000;
const IDLE_END_CACHE_MAX = 10_000;
export const HELD_KEY_PREFIX = 'compat.held.';

/** What this module needs of a socket: open until readyState >= 2 (closing or closed). */
export type HeldSocket = { readyState: number; data: { sbxId: string; plumbing?: boolean }; close?: (code?: number, reason?: string) => void };

export type HeldDeps = {
  /** Whether the sandbox's browser ends on idle (a compat Kernel or Anchor session); throws when it cannot tell. */
  endsOnIdle: (sandboxId: string) => Promise<boolean>;
  /** Refreshes the sandbox's activity time; throws when the write did not land. */
  touch: (sandboxId: string) => Promise<void>;
  /** Writes this process's beat: the sandboxes it holds, or "all" past HELD_LIST_MAX. */
  heartbeat?: (held: string[] | 'all') => Promise<void>;
  /** Removes this process's beat (a graceful shutdown: its sockets are closing with it). */
  dropBeat?: () => Promise<void>;
  /** Told of every fence: how many sockets were closed, and how long the beat had not landed. */
  onFence?: (closed: number, sinceMs: number) => void;
};
export type HeldOpts = { stepTimeoutMs?: number; concurrency?: number; coalesceMs?: number };

export async function sandboxEndsOnIdle(sandboxId: string): Promise<boolean> {
  const rows = await db.execute(sql`
    SELECT 1 AS yes FROM browsers
     WHERE sandbox_id = ${sandboxId} AND deleted_at IS NULL AND (metadata ->> ${BOOK.idleEnd}) IS NOT NULL
     LIMIT 1`) as unknown as { yes: number }[];
  return rows.length > 0;
}

/** The held-socket refresh: the native idle clock's column, written and awaited. */
export async function touchHeld(sandboxId: string): Promise<void> {
  await db.execute(sql`UPDATE sandboxes SET last_activity_at = NOW() WHERE id = ${sandboxId}`);
}

const BOOT = randomBytes(6).toString('hex');
/** This process's beat row. */
export const heldKey = (): string => `${HELD_KEY_PREFIX}${hostname()}.${process.pid}.${BOOT}`;

/** This process's beat, stamped with the database clock (the sweep reads ages by the same clock). */
export async function writeHeldBeat(held: string[] | 'all'): Promise<void> {
  const list = held === 'all' ? [] : held;
  await db.execute(sql`
    INSERT INTO region_state (key, value, updated_by, updated_at)
    VALUES (${heldKey()},
            jsonb_build_object('at', floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint,
                               'held', ${JSON.stringify(list)}::jsonb, 'all', ${held === 'all'}::boolean,
                               'host', ${hostname()}::text, 'pid', ${process.pid}::int),
            'compat-held', now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`);
}

/** A graceful shutdown's: this process's beat goes, so a deploy does not hold every idle end for
 *  HELD_EXPIRE_MS while the old process's beat ages. */
export async function dropHeldBeat(): Promise<void> {
  await db.execute(sql`DELETE FROM region_state WHERE key = ${heldKey()}`);
}

class StepTimeout extends Error {}
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<T>((_, rej) => { t = setTimeout(() => rej(new StepTimeout(`no answer in ${ms} ms`)), ms); })])
    .finally(() => clearTimeout(t));
}

/** Runs `fn` over `items`, at most `n` at a time. */
async function bounded<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

export function heldActivity(deps: HeldDeps, opts: HeldOpts = {}) {
  const stepMs = opts.stepTimeoutMs ?? HELD_STEP_TIMEOUT_MS;
  const width = opts.concurrency ?? HELD_CONCURRENCY;
  const coalesceMs = opts.coalesceMs ?? HELD_BEAT_COALESCE_MS;
  const held = new Map<string, Set<HeldSocket>>();
  const known = new Map<string, { endsOnIdle: boolean; until: number }>();
  const lastOk = new Map<string, number>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let always = false;
  let sweeping: Promise<void> | null = null;
  /** When this process's beat last landed (its start counts: nothing has failed yet). */
  let beatOkAt = Date.now();
  let beatStartedAt = 0;
  let pendingBeat: Promise<void> | null = null;
  /** After drop(): no beat may land again (a late one would bring the removed row back). */
  let dropped = false;
  const stats = { fences: 0, fenced: 0, beats: 0, beatFailures: 0 };

  /** true or false when known; 'unknown' when the lookup failed or timed out (nothing is cached then). */
  async function lookup(sandboxId: string): Promise<boolean | 'unknown'> {
    const k = known.get(sandboxId);
    if (k && k.until > Date.now()) return k.endsOnIdle;
    try {
      const v = await within(deps.endsOnIdle(sandboxId), stepMs);
      if (known.size >= IDLE_END_CACHE_MAX) known.delete(known.keys().next().value!);
      known.set(sandboxId, { endsOnIdle: v, until: Date.now() + IDLE_END_CACHE_MS });
      return v;
    } catch {
      return 'unknown';
    }
  }

  async function refresh(sandboxId: string): Promise<void> {
    if (Date.now() - (lastOk.get(sandboxId) ?? 0) < HELD_MIN_GAP_MS) return;
    try {
      await within(deps.touch(sandboxId), stepMs);
      lastOk.set(sandboxId, Date.now());
    } catch { /* not recorded: the next pass writes again */ }
  }

  async function beat(): Promise<void> {
    if (!deps.heartbeat || dropped) return;
    beatStartedAt = Date.now();
    const ids = [...held.keys()];
    stats.beats++;
    try {
      await within(deps.heartbeat(ids.length > HELD_LIST_MAX ? 'all' : ids), stepMs);
      beatOkAt = Date.now();
    } catch {
      // A beat that did not land ages; past HELD_STALE_MS it blocks every idle end, and past
      // HELD_FENCE_MS this process fences itself (fence below).
      stats.beatFailures++;
    }
  }

  /** At most one beat per HELD_BEAT_COALESCE_MS for sandboxes newly held between passes: a burst of
   *  new sockets costs one beat (up to HELD_LIST_MAX ids), not one each. */
  function beatSoon(): Promise<void> {
    if (pendingBeat) return pendingBeat;
    const wait = Math.max(0, beatStartedAt + coalesceMs - Date.now());
    pendingBeat = (async () => {
      // Always yields first, so every hold() up to the moment it fires joins this beat.
      await new Promise((r) => setTimeout(r, wait));
      pendingBeat = null;
      await beat();
    })();
    return pendingBeat;
  }

  /** This process's beat has not landed for HELD_FENCE_MS: its row is about to stop protecting
   *  what it holds, so it closes those sockets (their clients reconnect where a beat lands). */
  function fence(): void {
    if (!deps.heartbeat) return;
    const since = Date.now() - beatOkAt;
    if (since < HELD_FENCE_MS) return;
    let closed = 0;
    for (const [sbx, set] of held) {
      for (const ws of set) {
        if (ws.readyState < 2) {
          try { ws.close?.(HELD_FENCE_CODE, 'this control plane cannot register the connection: reconnect'); } catch { /* closed */ }
          closed++;
        }
      }
      held.delete(sbx);
      lastOk.delete(sbx);
    }
    if (!closed) return;
    stats.fences++;
    stats.fenced += closed;
    deps.onFence?.(closed, since);
  }

  /** One pass: closed sockets go; a browser that does not end on idle is dropped; every other
   *  sandbox with an open socket (an unknown one too) is refreshed; then the beat. */
  async function pass(): Promise<void> {
    await bounded([...held.keys()], width, async (sbx) => {
      const set = held.get(sbx);
      if (!set) return;
      for (const s of set) if (s.readyState >= 2) set.delete(s);
      if (!set.size) { held.delete(sbx); lastOk.delete(sbx); return; }
      if (await lookup(sbx) === false) { held.delete(sbx); lastOk.delete(sbx); return; }
      await refresh(sbx);
    });
    await beat();
    fence();
    if (!held.size && timer && !always) { clearInterval(timer); timer = null; }
  }

  /** One pass at a time: a pass held up makes the next tick a no-op. */
  function sweep(): Promise<void> {
    sweeping ??= pass().finally(() => { sweeping = null; });
    return sweeping;
  }

  function arm() {
    if (timer) return;
    timer = setInterval(() => { void sweep(); }, HELD_TOUCH_MS);
    timer.unref?.();
  }

  /** Called for each CDP or live-view socket as it opens. A plumbing socket never counts. */
  async function hold(ws: HeldSocket): Promise<void> {
    if (ws.data.plumbing) return;
    const sbx = ws.data.sbxId;
    if (await lookup(sbx) === false) return;
    if (ws.readyState >= 2) return;
    let set = held.get(sbx);
    const first = !set;
    if (!set) held.set(sbx, (set = new Set()));
    set.add(ws);
    arm();
    await refresh(sbx);
    // A sandbox newly held is in the registry within HELD_BEAT_COALESCE_MS, not a pass later.
    if (first) await beatSoon();
  }

  /** Beats from now on, holding sockets or not (an API process, from boot). */
  function start(): void { always = true; beatOkAt = Date.now(); arm(); void beat(); }

  const stop = () => { always = false; if (timer) clearInterval(timer); timer = null; };
  /** Stops beating and removes this process's beat (graceful shutdown). */
  async function drop(): Promise<void> {
    stop();
    dropped = true;
    if (deps.dropBeat) await within(deps.dropBeat(), stepMs);
  }

  return { hold, sweep, held, start, stop, drop, stats };
}
