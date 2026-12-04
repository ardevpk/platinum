// Idle sessions END for the vendors whose contract says so (Kernel timeout_seconds, Anchor
// session.timeout.idle_timeout): after that long with no client activity, the session is
// released as an SDK release would release it (its profile saved first when this layer saves it,
// then the browser deleted) instead of paused. A native idle timeout only pauses: a paused
// browser keeps its disk and memory snapshot and is outside the org's running-browser cap, so a
// forgotten session would be kept (and billed for its storage) for good, its profile never saved.
//
// The vendor create stores the idle minutes in the browser's metadata (BOOK.idleEnd, reserved to
// this layer: a native create carrying any pt.compat. key is refused, api/browsers.ts). This
// sweep, on the region leader every minute, reads the idle clock the native auto-stop reads
// (reconciler.ts enforceIdleStop: GREATEST(last_activity_at, created_at), and a fresh start's
// grace of one window), and ends each such browser while it still RUNS, so a profile it saves into
// is read from a live Chromium.
//
// The browser also carries a native idle timeout IDLE_BACKSTOP_MIN longer: if this sweep cannot
// run (no leader, a failing pass), the browser pauses rather than running on, and the next pass
// that runs ends the paused one too (no save is possible from a paused browser; the audit row
// says so). A browser paused through the native API is ended the same way once idle that long:
// these vendors have no paused session.

import { sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { auditRaw } from '../../audit';
import type { AuthCtx } from '../../auth';
import { BrowserError, deleteBrowser } from '../../browsers/service';
import { saveProfile } from '../../browsers/profiles';
import { BOOK, IDLE_BACKSTOP_MIN } from './core/mapping';

export { IDLE_BACKSTOP_MIN };
import { persistOf } from './core/session';
import type { NativeBrowser } from './core/types';

export const IDLE_END_SWEEP_MS = 60_000;
/** Browsers ended per pass; the next pass takes the rest. */
export const IDLE_END_BATCH = 200;
/** The vendors whose idle timeout ends a session. */
export const IDLE_END_VENDORS = ['kernel', 'anchor'] as const;

export type IdleRow = { id: string; org_id: string; metadata: Record<string, string> | null; state: string };
export type IdleOutcome = { id: string; ended: boolean; saved: 'saved' | 'not_saved' | 'native' | 'none'; why?: string };

/** The browser's own org acting on its own browser, as the expiry sweep acts (browsers/expiry.ts). */
const ownerOf = (orgId: string): AuthCtx => ({ orgId, apiKeyId: null, role: 'org', orgRole: 'owner' });

const idleMinutes = sql`(b.metadata ->> ${BOOK.idleEnd})::int`;

/**
 * Browsers of an idle-ending vendor whose idle clock ran out: running ones past one window since
 * their last start too (a fresh start's grace, as enforceIdleStop has), and paused ones (the
 * native backstop, or a native pause) whose last activity is that old.
 */
export async function idleRows(limit = IDLE_END_BATCH): Promise<IdleRow[]> {
  return await db.execute(sql`
    SELECT b.id, b.org_id, b.metadata, s.state
      FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
     WHERE b.ready_at IS NOT NULL AND b.failed_at IS NULL AND b.deleted_at IS NULL AND s.deleted_at IS NULL
       AND (b.metadata ->> ${BOOK.vendor}) IN ('kernel', 'anchor')
       AND (b.metadata ->> ${BOOK.idleEnd}) ~ '^[1-9][0-9]{0,4}$'
       AND s.state IN ('running', 'stopped', 'archived')
       AND GREATEST(s.last_activity_at, s.created_at) < NOW() - make_interval(mins => ${idleMinutes})
       AND (s.state <> 'running' OR COALESCE(s.started_at, s.created_at) < NOW() - make_interval(mins => ${idleMinutes}))
     ORDER BY b.id
     LIMIT ${limit}`) as unknown as IdleRow[];
}

export type IdleDeps = {
  rows: () => Promise<IdleRow[]>;
  save: (auth: AuthCtx, browserId: string, profileId: string) => Promise<unknown>;
  remove: (auth: AuthCtx, browserId: string) => Promise<unknown>;
  /** Records why the browser ended (last_error, when none is set) and its audit row. */
  record: (row: IdleRow, outcome: IdleOutcome) => Promise<void>;
};

/** last_error of a browser this sweep ended. */
export const idleEndReason = (vendor: string, minutes: string) =>
  `ended after ${minutes} idle minute${minutes === '1' ? '' : 's'} (${vendor === 'kernel' ? 'Kernel timeout_seconds' : 'Anchor idle_timeout'})`;

export const productionIdleDeps: IdleDeps = {
  rows: () => idleRows(),
  save: (auth, id, profileId) => saveProfile(auth, id, profileId),
  // DESTROY(browser-compat-idle-end): the vendor's own contract, asked for at create (BOOK.idleEnd); deleted exactly as DELETE /v1/browsers/:id.
  remove: (auth, id) => deleteBrowser(auth, id),
  record: async (row, outcome) => {
    const m = row.metadata ?? {};
    await db.execute(sql`UPDATE browsers SET last_error = ${idleEndReason(m[BOOK.vendor] ?? '', m[BOOK.idleEnd] ?? '')}
                          WHERE id = ${row.id} AND last_error IS NULL`);
    void auditRaw({
      orgId: row.org_id, action: 'browser.compat_idle_end', resourceType: 'browser', resourceId: row.id,
      actorType: 'system', status: 'ok',
      metadata: { vendor: m[BOOK.vendor], idle_minutes: Number(m[BOOK.idleEnd]), state: row.state, profile: outcome.saved, ...(outcome.why ? { why: outcome.why } : {}) },
    });
  },
};

/**
 * Ends one idle browser: saves its profile first when this layer saves it (BOOK.persist
 * "release") and the browser still runs, then deletes it whether or not the save worked (as an
 * SDK release does). A delete the sandbox API refuses for now (a live child) is retried next pass.
 */
export async function endIdle(row: IdleRow, deps: IdleDeps): Promise<IdleOutcome> {
  const auth = ownerOf(row.org_id);
  const p = persistOf({ metadata: row.metadata ?? {}, profile_id: null } as unknown as NativeBrowser);
  let saved: IdleOutcome['saved'] = p ? (p.by === 'native' ? 'native' : 'not_saved') : 'none';
  let why: string | undefined;
  if (p?.by === 'release') {
    if (row.state !== 'running') {
      why = 'the browser was paused, so its profile could not be read';
    } else {
      try { await deps.save(auth, row.id, p.profileId); saved = 'saved'; }
      catch (e) { why = `profile save failed: ${(e as Error).message}`.slice(0, 300); }
    }
  }
  try {
    await deps.remove(auth, row.id);
  } catch (e) {
    if (e instanceof BrowserError && e.code === 'sandbox_has_children') return { id: row.id, ended: false, saved, why: 'delete waits on a child sandbox' };
    throw e;
  }
  const outcome: IdleOutcome = { id: row.id, ended: true, saved, ...(why ? { why } : {}) };
  await deps.record(row, outcome);
  return outcome;
}

let inFlight = false;

/** One pass; null when a pass is still running. */
export async function endIdleSessions(deps: IdleDeps = productionIdleDeps): Promise<IdleOutcome[] | null> {
  if (inFlight) return null;
  inFlight = true;
  try {
    const out: IdleOutcome[] = [];
    for (const row of await deps.rows()) {
      try { out.push(await endIdle(row, deps)); }
      catch (e: any) { console.warn(`[compat-browsers] idle end of ${row.id} failed (retried next pass): ${e?.message ?? e}`); }
    }
    const ended = out.filter((o) => o.ended).length;
    if (ended) console.log(`[compat-browsers] idle sessions ended: ${ended}`);
    return out;
  } finally {
    inFlight = false;
  }
}

let started = false;
/** Region leader only, every IDLE_END_SWEEP_MS: browsers and sandboxes are regional. */
export function startCompatIdleSweep(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  setInterval(() => {
    if (!isLeader()) return;
    endIdleSessions().catch((e: any) => console.warn(`[compat-browsers] idle sweep failed: ${e?.message ?? e}`));
  }, IDLE_END_SWEEP_MS).unref?.();
}
