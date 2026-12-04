// An OPEN connection is activity for the vendors whose sessions end on inactivity (Kernel:
// "activity includes CDP connections and live view connections"; Anchor waits "for new
// connections after all others are closed"). The native idle clock counts only what a client
// sends (sandboxProxy.ts forwardSandboxProxyMessage), so an agent holding its CDP socket while it
// waits on a model would read as idle, and the compat idle sweep (idleEnd.ts) would end the
// session under it.
//
// So, for a browser whose create asked for an idle end (BOOK.idleEnd), every CDP or live-view
// socket this process holds to it (browsers/liveRelay.ts track: the browser's CDP port and live
// links) refreshes its activity time while it is open, every HELD_TOUCH_MS. A browser made any
// other way keeps the native contract: an open socket alone does not keep it awake.
//
// The refresh is its own write, awaited, and its debounce is recorded only once a write landed:
// the native touchActivity (sandboxProxy.ts, left as it is for its other callers) records its
// debounce before a fire-and-forget write, so after a failed write it skips the next 30 s, and a
// database stall would leave a held session's clock as stale as the stall was long. Whether a
// browser ends on idle is looked up again on every refresh (cached on success only): a socket whose
// browser turns out not to end on idle is dropped, and one whose lookup failed is held only until
// a lookup answers.

import { sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { BOOK } from './core/mapping';

/** How often an open socket refreshes its browser's activity time. */
export const HELD_TOUCH_MS = 15_000;
/** At most one refresh write per sandbox in this long (a socket opening between two passes). */
export const HELD_MIN_GAP_MS = 10_000;
/** How long an answer to whether a sandbox's browser ends on idle is remembered. */
export const IDLE_END_CACHE_MS = 5 * 60_000;
const IDLE_END_CACHE_MAX = 10_000;

/** What this module needs of a socket: open until readyState >= 2 (closing or closed). */
export type HeldSocket = { readyState: number; data: { sbxId: string; plumbing?: boolean } };

export type HeldDeps = {
  /** Whether the sandbox's browser ends on idle (a compat Kernel or Anchor session); throws when it cannot tell. */
  endsOnIdle: (sandboxId: string) => Promise<boolean>;
  /** Refreshes the sandbox's activity time; throws when the write did not land. */
  touch: (sandboxId: string) => Promise<void>;
};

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

export function heldActivity(deps: HeldDeps) {
  const held = new Map<string, Set<HeldSocket>>();
  const known = new Map<string, { endsOnIdle: boolean; until: number }>();
  const lastOk = new Map<string, number>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let sweeping: Promise<void> | null = null;

  /** true or false when known; 'unknown' when the lookup failed (nothing is cached then). */
  async function lookup(sandboxId: string): Promise<boolean | 'unknown'> {
    const k = known.get(sandboxId);
    if (k && k.until > Date.now()) return k.endsOnIdle;
    try {
      const v = await deps.endsOnIdle(sandboxId);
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
      await deps.touch(sandboxId);
      lastOk.set(sandboxId, Date.now());
    } catch { /* not recorded: the next pass writes again */ }
  }

  /** One refresh pass: closed sockets go; a browser that does not end on idle is dropped; every
   *  other sandbox with an open socket (an unknown one too, until a lookup answers) is refreshed. */
  async function pass(): Promise<void> {
    for (const [sbx, set] of [...held]) {
      for (const s of set) if (s.readyState >= 2) set.delete(s);
      if (!set.size) { held.delete(sbx); lastOk.delete(sbx); continue; }
      if (await lookup(sbx) === false) { held.delete(sbx); lastOk.delete(sbx); continue; }
      await refresh(sbx);
    }
    if (!held.size && timer) { clearInterval(timer); timer = null; }
  }

  /** One pass at a time: a pass held up by a slow database makes the next tick a no-op. */
  function sweep(): Promise<void> {
    sweeping ??= pass().finally(() => { sweeping = null; });
    return sweeping;
  }

  /** Called for each CDP or live-view socket as it opens. A plumbing socket never counts. */
  async function hold(ws: HeldSocket): Promise<void> {
    if (ws.data.plumbing) return;
    const sbx = ws.data.sbxId;
    if (await lookup(sbx) === false) return;
    if (ws.readyState >= 2) return;
    let set = held.get(sbx);
    if (!set) held.set(sbx, (set = new Set()));
    set.add(ws);
    if (!timer) {
      timer = setInterval(() => { void sweep(); }, HELD_TOUCH_MS);
      timer.unref?.();
    }
    await refresh(sbx);
  }

  return { hold, sweep, held, stop: () => { if (timer) clearInterval(timer); timer = null; } };
}
