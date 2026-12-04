// An OPEN connection is activity for the vendors whose sessions end on inactivity (Kernel:
// "activity includes CDP connections and live view connections"; Anchor waits "for new
// connections after all others are closed"). The native idle clock counts only what a client
// sends (sandboxProxy.ts forwardSandboxProxyMessage), so an agent holding its CDP socket while it
// waits on a model would read as idle, and the compat idle sweep (idleEnd.ts) would end the
// session under it.
//
// So, for a browser whose create asked for an idle end (BOOK.idleEnd), every CDP or live-view
// socket this process holds to it (browsers/liveRelay.ts track: the browser's CDP port and live
// links) refreshes its activity time while it is open, every HELD_TOUCH_MS, as a client message
// would (touchActivity: one write per sandbox per 30 s at most). A browser made any other way
// keeps the native contract: an open socket alone does not keep it awake.

import { sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { BOOK } from './core/mapping';

/** How often an open socket refreshes its browser's activity time. */
export const HELD_TOUCH_MS = 30_000;
/** How long whether a sandbox's browser ends on idle is remembered. */
export const IDLE_END_CACHE_MS = 5 * 60_000;
const IDLE_END_CACHE_MAX = 10_000;

/** What this module needs of a socket: open until readyState >= 2 (closing or closed). */
export type HeldSocket = { readyState: number; data: { sbxId: string; plumbing?: boolean } };

export type HeldDeps = {
  /** Whether the sandbox's browser ends on idle (a compat Kernel or Anchor session). */
  endsOnIdle: (sandboxId: string) => Promise<boolean>;
  touch: (sandboxId: string) => void;
};

export async function sandboxEndsOnIdle(sandboxId: string): Promise<boolean> {
  const rows = await db.execute(sql`
    SELECT 1 AS yes FROM browsers
     WHERE sandbox_id = ${sandboxId} AND deleted_at IS NULL AND (metadata ->> ${BOOK.idleEnd}) IS NOT NULL
     LIMIT 1`) as unknown as { yes: number }[];
  return rows.length > 0;
}

export function heldActivity(deps: HeldDeps) {
  const held = new Map<string, Set<HeldSocket>>();
  const known = new Map<string, { endsOnIdle: boolean; until: number }>();
  let timer: ReturnType<typeof setInterval> | null = null;

  async function endsOnIdle(sandboxId: string): Promise<boolean> {
    const k = known.get(sandboxId);
    if (k && k.until > Date.now()) return k.endsOnIdle;
    let v: boolean;
    // A database that does not answer counts the socket: refreshing a browser that does not end
    // on idle only keeps it awake longer, while not refreshing one that does could end it in use.
    try { v = await deps.endsOnIdle(sandboxId); } catch { v = true; }
    if (known.size >= IDLE_END_CACHE_MAX) known.delete(known.keys().next().value!);
    known.set(sandboxId, { endsOnIdle: v, until: Date.now() + IDLE_END_CACHE_MS });
    return v;
  }

  /** One refresh pass: every sandbox with an open held socket is touched; closed sockets go. */
  function sweep(): void {
    for (const [sbx, set] of held) {
      for (const s of set) if (s.readyState >= 2) set.delete(s);
      if (!set.size) { held.delete(sbx); continue; }
      deps.touch(sbx);
    }
    if (!held.size && timer) { clearInterval(timer); timer = null; }
  }

  /** Called for each CDP or live-view socket as it opens. A plumbing socket never counts. */
  async function hold(ws: HeldSocket): Promise<void> {
    if (ws.data.plumbing) return;
    const sbx = ws.data.sbxId;
    if (!await endsOnIdle(sbx)) return;
    if (ws.readyState >= 2) return;
    let set = held.get(sbx);
    if (!set) held.set(sbx, (set = new Set()));
    set.add(ws);
    deps.touch(sbx);
    if (!timer) {
      timer = setInterval(sweep, HELD_TOUCH_MS);
      timer.unref?.();
    }
  }

  return { hold, sweep, held, stop: () => { if (timer) clearInterval(timer); timer = null; } };
}
