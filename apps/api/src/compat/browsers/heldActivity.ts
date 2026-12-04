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
// never closed; one whose lookup never answered is held and fenced with the rest (it may be one):
// so is a native browser's socket opened while this process could not reach the database.
// Once a beat lands again, nothing more is closed. Every fence is logged and reported.
//
// While fenced it also answers a NEW connection to such a browser with 503 (liveRelay.ts
// fencedRefusal), so the client's retry lands on another process.
//
// The beat and the fence run on their own chain every HELD_TOUCH_MS, never behind the refresh
// work, and the beat goes through the control pool (dbControl, reserved for timer loops), so a
// request flood or a slow refresh cannot make a healthy process miss its beat and fence its own
// clients. A graceful shutdown waits (bounded) for beats already sent, then writes a tombstone the
// beat's upsert will not overwrite: a beat that commits late cannot bring the row back.
//
// Alongside, a held socket refreshes the native idle clock (last_activity_at) every HELD_TOUCH_MS,
// awaited with a client-side timeout, and records its debounce only once a write landed: the
// native pause (a backstop for compat sessions) then never pauses one held open. The native
// touchActivity (sandboxProxy.ts) is unchanged for its other callers. A refresh pass costs one
// statement per HELD_BATCH sandboxes however many are held: one lookup for the uncached (whether a
// browser ends on idle, cached on success only; one whose lookup failed is held and listed until
// a lookup answers) and one UPDATE ... FOR UPDATE SKIP LOCKED, so a row another transaction holds
// is skipped (and written next pass) instead of delaying the rest. While the last beat failed, a
// pass asks the database nothing: that work would only wait out its timeouts.

import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, dbControl } from '../../db/client';
import { BOOK } from './core/mapping';

/** How often a process beats (then checks its fence), and refreshes what it holds. */
export const HELD_TOUCH_MS = 15_000;
/** At most one refresh write per sandbox in this long (a socket opening between two passes). */
export const HELD_MIN_GAP_MS = 10_000;
/** A beat older than this blocks every idle end: three missed beats. */
export const HELD_STALE_MS = 45_000;
/** A beat older than this is a process that is gone, and blocks nothing. */
export const HELD_EXPIRE_MS = 5 * 60_000;
/** Each database statement (a lookup, a refresh, the beat) gives up after this long. */
export const HELD_STEP_TIMEOUT_MS = 3_000;
/** Sandboxes per lookup or refresh statement. */
export const HELD_BATCH = 1_000;
/** Past this many held sandboxes, a beat says it holds "all" (every idle end waits). */
export const HELD_LIST_MAX = 5_000;
/** A process whose own beat has not landed for this long closes the sockets it holds. */
export const HELD_FENCE_MS = 2 * 60_000;
/** The close a fenced socket gets: 1013 Try Again Later, so its client reconnects. */
export const HELD_FENCE_CODE = 1013;
/** Beats that hold() asks for between ticks are coalesced into at most one per this long. */
export const HELD_BEAT_COALESCE_MS = 1_000;
/** How long an answer to whether a sandbox's browser ends on idle is remembered. */
export const IDLE_END_CACHE_MS = 5 * 60_000;
const IDLE_END_CACHE_MAX = 10_000;
export const HELD_KEY_PREFIX = 'compat.held.';

/** What this module needs of a socket: open until readyState >= 2 (closing or closed). */
export type HeldSocket = { readyState: number; data: { sbxId: string; plumbing?: boolean }; close?: (code?: number, reason?: string) => void };

export type HeldDeps = {
  /** Of these sandboxes, the ones whose browser ends on idle (a compat Kernel or Anchor session);
   *  throws when it cannot tell. */
  endsOnIdle: (sandboxIds: string[]) => Promise<Set<string>>;
  /** Refreshes these sandboxes' activity time; resolves to the ones written (a locked row is
   *  skipped), throws when the write did not land. */
  touch: (sandboxIds: string[]) => Promise<string[]>;
  /** Writes this process's beat: the sandboxes it holds, or "all" past HELD_LIST_MAX. */
  heartbeat?: (held: string[] | 'all') => Promise<void>;
  /** Retires this process's beat (a graceful shutdown: its sockets are closing with it). */
  dropBeat?: () => Promise<void>;
  /** Told of every fence: how many sockets were closed, and how long the beat had not landed. */
  onFence?: (closed: number, sinceMs: number) => void;
};
export type HeldOpts = { stepTimeoutMs?: number; coalesceMs?: number; batch?: number };

/** Ids that can go into a text[] literal as they are (sandbox ids are sbx_<ulid>). */
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const textArray = (ids: string[]): string => `{${ids.filter((id) => SAFE_ID.test(id)).join(',')}}`;

export async function sandboxesEndingOnIdle(sandboxIds: string[]): Promise<Set<string>> {
  if (!sandboxIds.length) return new Set();
  const rows = await db.execute(sql`
    SELECT DISTINCT sandbox_id FROM browsers
     WHERE sandbox_id = ANY(${textArray(sandboxIds)}::text[]) AND deleted_at IS NULL
       AND (metadata ->> ${BOOK.idleEnd}) IS NOT NULL`) as unknown as { sandbox_id: string }[];
  return new Set(rows.map((r) => r.sandbox_id));
}

/** The held-socket refresh: the native idle clock's column, one statement for the batch. A row
 *  another transaction holds locked is skipped, not waited for: the next pass writes it. */
export async function touchHeld(sandboxIds: string[]): Promise<string[]> {
  if (!sandboxIds.length) return [];
  const rows = await db.execute(sql`
    UPDATE sandboxes SET last_activity_at = NOW()
     WHERE id IN (SELECT id FROM sandboxes WHERE id = ANY(${textArray(sandboxIds)}::text[]) FOR UPDATE SKIP LOCKED)
     RETURNING id`) as unknown as { id: string }[];
  return rows.map((r) => r.id);
}

const BOOT = randomBytes(6).toString('hex');
/** This process's beat row. */
export const heldKey = (): string => `${HELD_KEY_PREFIX}${hostname()}.${process.pid}.${BOOT}`;

/** This process's beat, stamped with the database clock (the sweep reads ages by the same clock),
 *  through the control pool. It never overwrites the tombstone a graceful shutdown left. */
export async function writeHeldBeat(held: string[] | 'all'): Promise<void> {
  const list = held === 'all' ? [] : held;
  await dbControl.execute(sql`
    INSERT INTO region_state (key, value, updated_by, updated_at)
    VALUES (${heldKey()},
            jsonb_build_object('at', floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint,
                               'held', ${JSON.stringify(list)}::jsonb, 'all', ${held === 'all'}::boolean,
                               'host', ${hostname()}::text, 'pid', ${process.pid}::int),
            'compat-held', now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at
     WHERE (region_state.value ->> 'gone') IS NULL`);
}

/** A graceful shutdown's: this process's beat is retired, so a deploy does not hold every idle end
 *  for HELD_EXPIRE_MS while it ages. A tombstone, not a DELETE: its 'at' of 0 reads as long gone
 *  (idleEnd.ts liveBeat; pruned within the hour), and a beat that commits after it is refused. */
export async function dropHeldBeat(): Promise<void> {
  await dbControl.execute(sql`
    INSERT INTO region_state (key, value, updated_by, updated_at)
    VALUES (${heldKey()},
            jsonb_build_object('at', 0, 'held', '[]'::jsonb, 'all', false, 'gone', true,
                               'host', ${hostname()}::text, 'pid', ${process.pid}::int),
            'compat-held', now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`);
}

class StepTimeout extends Error {}
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<T>((_, rej) => { t = setTimeout(() => rej(new StepTimeout(`no answer in ${ms} ms`)), ms); })])
    .finally(() => clearTimeout(t));
}

export function heldActivity(deps: HeldDeps, opts: HeldOpts = {}) {
  const stepMs = opts.stepTimeoutMs ?? HELD_STEP_TIMEOUT_MS;
  const coalesceMs = opts.coalesceMs ?? HELD_BEAT_COALESCE_MS;
  const batch = Math.max(1, opts.batch ?? HELD_BATCH);
  const held = new Map<string, Set<HeldSocket>>();
  const known = new Map<string, { endsOnIdle: boolean; until: number }>();
  const lastOk = new Map<string, number>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let always = false;
  let sweeping: Promise<void> | null = null;
  let beating: Promise<void> | null = null;
  /** Beats sent and not settled yet (one that timed out may still commit): drop() waits for them. */
  const sent = new Set<Promise<void>>();
  /** When this process's beat last landed (its start counts: nothing has failed yet). */
  let beatOkAt = Date.now();
  let beatFailing = false;
  let beatStartedAt = 0;
  let pendingBeat: Promise<void> | null = null;
  /** After drop(): no beat is sent again. */
  let dropped = false;
  const stats = { beats: 0, beatFailures: 0, fences: 0, fenced: 0, refused: 0, quietPasses: 0 };

  const cached = (sandboxId: string): boolean | undefined => {
    const k = known.get(sandboxId);
    return k && k.until > Date.now() ? k.endsOnIdle : undefined;
  };
  const forget = (sandboxId: string) => { held.delete(sandboxId); lastOk.delete(sandboxId); };
  /** Closed sockets go (no database): a beat never lists a sandbox whose last socket closed. */
  const prune = () => {
    for (const [sbx, set] of held) {
      for (const s of set) if (s.readyState >= 2) set.delete(s);
      if (!set.size) forget(sbx);
    }
  };

  /** Asks about the uncached ones, a statement per batch; a failed or slow answer caches nothing
   *  (those stay unknown, so held) and ends the lookup. */
  async function lookup(ids: string[]): Promise<void> {
    const ask = ids.filter((s) => cached(s) === undefined);
    for (let i = 0; i < ask.length; i += batch) {
      const part = ask.slice(i, i + batch);
      let yes: Set<string>;
      try { yes = await within(deps.endsOnIdle(part), stepMs); } catch { return; }
      const until = Date.now() + IDLE_END_CACHE_MS;
      for (const s of part) {
        if (!known.has(s) && known.size >= IDLE_END_CACHE_MAX) known.delete(known.keys().next().value!);
        known.set(s, { endsOnIdle: yes.has(s), until });
      }
    }
  }

  /** Refreshes the ones due, a statement per batch; only a write that landed is recorded. */
  async function refresh(ids: string[]): Promise<void> {
    const due = ids.filter((s) => Date.now() - (lastOk.get(s) ?? 0) >= HELD_MIN_GAP_MS);
    for (let i = 0; i < due.length; i += batch) {
      let done: string[];
      try { done = await within(deps.touch(due.slice(i, i + batch)), stepMs); } catch { return; }
      const at = Date.now();
      for (const s of done) if (held.has(s)) lastOk.set(s, at);
    }
  }

  async function beat(): Promise<void> {
    if (!deps.heartbeat || dropped) return;
    beatStartedAt = Date.now();
    prune();
    const ids = [...held.keys()];
    stats.beats++;
    let write: Promise<void>;
    try { write = deps.heartbeat(ids.length > HELD_LIST_MAX ? 'all' : ids); } catch (e) { write = Promise.reject(e); }
    const settled = write.then(() => {}, () => {});
    sent.add(settled);
    void settled.then(() => { sent.delete(settled); });
    try {
      await within(write, stepMs);
      beatOkAt = Date.now();
      beatFailing = false;
    } catch {
      // Unlanded, it ages: past HELD_STALE_MS it blocks every idle end, past HELD_FENCE_MS this
      // process fences itself.
      stats.beatFailures++;
      beatFailing = true;
    }
  }

  /** At most one beat per HELD_BEAT_COALESCE_MS for sandboxes newly held between ticks: a burst of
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

  /** The beat has not landed for HELD_FENCE_MS (a process that never beat, a script, is not fenced). */
  const fenced = (): boolean => !!deps.heartbeat && stats.beats > 0 && !dropped && Date.now() - beatOkAt >= HELD_FENCE_MS;

  /** Fenced: this process's row is about to stop protecting what it holds, so it closes those
   *  sockets (their clients reconnect where a beat lands). */
  function fence(): void {
    if (!fenced()) return;
    const since = Date.now() - beatOkAt;
    let closed = 0;
    for (const [sbx, set] of held) {
      for (const ws of set) {
        if (ws.readyState < 2) {
          try { ws.close?.(HELD_FENCE_CODE, 'this control plane cannot register the connection: reconnect'); } catch { /* closed */ }
          closed++;
        }
      }
      forget(sbx);
    }
    if (!closed) return;
    stats.fences++;
    stats.fenced += closed;
    deps.onFence?.(closed, since);
  }

  /** The beat, then the fence: one at a time, and never behind the refresh work. */
  function beatAndFence(): Promise<void> {
    beating ??= beat().then(fence).finally(() => { beating = null; });
    return beating;
  }

  /** A refresh pass: closed sockets go; while the beat lands, the uncached are looked up, a browser
   *  that does not end on idle is dropped, and the rest are refreshed. While the last beat failed,
   *  the pass asks the database nothing. */
  async function pass(): Promise<void> {
    prune();
    if (beatFailing) { stats.quietPasses++; return; }
    await lookup([...held.keys()]);
    for (const sbx of [...held.keys()]) if (cached(sbx) === false) forget(sbx);
    await refresh([...held.keys()]);
  }

  /** One pass at a time: a pass held up makes the next tick's pass a no-op (its beat still runs). */
  function sweep(): Promise<void> {
    sweeping ??= pass().finally(() => { sweeping = null; });
    return sweeping;
  }

  /** Every HELD_TOUCH_MS: the beat and fence, and the refresh pass, side by side. */
  async function tick(): Promise<void> {
    await Promise.all([beatAndFence(), sweep()]);
    if (!held.size && timer && !always) { clearInterval(timer); timer = null; }
  }

  function arm() {
    if (timer) return;
    timer = setInterval(() => { void tick(); }, HELD_TOUCH_MS);
    timer.unref?.();
  }

  /** Called for each CDP or live-view socket as it opens. A plumbing socket never counts. */
  async function hold(ws: HeldSocket): Promise<void> {
    if (ws.data.plumbing) return;
    const sbx = ws.data.sbxId;
    if (!beatFailing) await lookup([sbx]);
    if (cached(sbx) === false) return;
    if (ws.readyState >= 2) return;
    let set = held.get(sbx);
    const first = !set;
    if (!set) held.set(sbx, (set = new Set()));
    set.add(ws);
    arm();
    if (!beatFailing) await refresh([sbx]);
    // A sandbox newly held is in the registry within HELD_BEAT_COALESCE_MS, not a tick later.
    if (first) await beatSoon();
  }

  /** Whether a new connection to this sandbox must be refused: fenced, and its browser not known
   *  to be one that does not end on idle (an unknown one may be a Kernel or Anchor session). */
  function refuses(sandboxId: string): boolean {
    if (!fenced() || cached(sandboxId) === false) return false;
    stats.refused++;
    return true;
  }

  /** Beats from now on, holding sockets or not (an API process, from boot). */
  function start(): void { always = true; beatOkAt = Date.now(); arm(); void beatAndFence(); }

  const stop = () => { always = false; if (timer) clearInterval(timer); timer = null; };
  /** Stops beating, waits (bounded) for beats already sent, and retires this process's beat. */
  async function drop(): Promise<void> {
    stop();
    dropped = true;
    if (sent.size) { try { await within(Promise.all([...sent]), stepMs); } catch { /* the tombstone refuses it anyway */ } }
    if (deps.dropBeat) await within(deps.dropBeat(), stepMs);
  }

  return { hold, tick, sweep, held, start, stop, drop, refuses, fenced, stats };
}
