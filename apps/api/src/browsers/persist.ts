// Persist profiles. A browser created with `persist: true` and a `profile_id` is that profile's one
// writer (profiles.ts takePersistLease) until it is deleted, and every stop the API makes saves it
// into the profile first, in the profile's format, then stops it:
//   - pause and delete (service.ts pauseBrowser, deleteBrowser) call saveBeforeStop;
//   - max_duration_minutes, pause or delete (expiry.ts), runs the same save off the sweep's pass;
//   - the idle timeout: the reconciler's idle sweep leaves a live persist browser's sandbox out
//     (persistSql.ts), and stopIdlePersistBrowsers here stops it, after the save, with the same
//     predicate (reconciler.ts idleStopEligibleSql).
//
// The stop always happens. A save that fails, or runs past PERSIST_SAVE_BUDGET_MS, is recorded on
// the browser (last_persist_error) and never keeps it running or blocks a delete. A crash, a host
// loss, or a stop made outside the browsers API (the sandbox API, the spend cap) saves nothing: the
// profile keeps the last good save.

import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { browsers } from './schema';
import { BrowserError } from './service';
import { CAPTURE_TIMEOUT_MS, persistSave } from './profiles';
import { persistBrowserSandboxSql } from './persistSql';
import { claimAndEnqueueSandboxStop } from '../sandboxStopAdmission';
import { idleStopEligibleSql } from '../reconciler';
import { auditRaw } from '../audit';

type Row = typeof browsers.$inferSelect;
export type Persisting = Pick<Row, 'id' | 'orgId' | 'profileId' | 'persist' | 'sandboxId'>;

/**
 * The longest a save may hold a stop: save-profile's own limits. A state capture is one exec of
 * at most 60 s (profiles.ts GUEST_STEP_TIMEOUT_MS); a full save copies for at most CAPTURE_TIMEOUT_MS
 * and gets as long again to move the archive into storage. Past it, the browser stops without it.
 */
export const PERSIST_SAVE_BUDGET_MS = 2 * CAPTURE_TIMEOUT_MS;
/** Test seam: the budget in force. */
export const __persistTest = { budgetMs: PERSIST_SAVE_BUDGET_MS, settle: () => Promise.all([...running.values()]) };

type Outcome = { code: string; message: string } | null;
const outcomeOf = (e: unknown): NonNullable<Outcome> => e instanceof BrowserError
  ? { code: e.code, message: e.message }
  : { code: 'browser_profile_save_failed', message: `the browser could not be saved into its profile: ${(e as Error)?.message ?? e}` };

/** The save's outcome on the browser: a success stamps last_persist_at and clears the error. */
async function record(b: Persisting, outcome: Outcome): Promise<void> {
  const now = new Date();
  try {
    await db.update(browsers).set(outcome
      ? { lastPersistError: { ...outcome, at: now.toISOString() }, updatedAt: now }
      : { lastPersistAt: now, lastPersistError: null, updatedAt: now }).where(eq(browsers.id, b.id));
  } catch (e) { console.warn(`[browsers] persist outcome of ${b.id} not recorded: ${(e as Error).message}`); }
  // A profile written by the system, as save-profile's audit row records one written by a caller.
  void auditRaw({
    orgId: b.orgId, action: 'browser.save_profile', resourceType: 'browser_profile', resourceId: b.profileId,
    actorType: 'system', status: outcome ? 'error' : 'ok', metadata: { browser_id: b.id, persist: true, ...(outcome ? { code: outcome.code } : {}) },
  });
}

/**
 * Save a persist browser into its profile before it stops. Never throws and never takes longer
 * than PERSIST_SAVE_BUDGET_MS. Saves only a ready, live browser whose sandbox runs: a paused one
 * saved when it paused, and a starting one has nothing of its own yet.
 */
export async function saveBeforeStop(b: Persisting): Promise<void> {
  if (!b.persist || !b.profileId || !b.sandboxId) return;
  const [live] = await db.select({ state: sandboxes.state }).from(browsers)
    .innerJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId))
    .where(and(eq(browsers.id, b.id), isNotNull(browsers.readyAt), isNull(browsers.failedAt), isNull(browsers.deletedAt), isNull(sandboxes.deletedAt)))
    .limit(1).catch(() => []);
  if (live?.state !== 'running') return;
  const budget = __persistTest.budgetMs;
  // An archive slot is waited for at most half the budget, so the copy still has its time.
  const save = persistSave(b.orgId, b.profileId, b.id, b.sandboxId, Date.now() + budget / 2)
    .then(() => record(b, null), (e) => record(b, outcomeOf(e)));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((r) => { timer = setTimeout(() => r('late'), budget); });
  const first = await Promise.race([save.then(() => 'done' as const), late]);
  clearTimeout(timer);
  // Out of time: recorded now, and the browser stops. A save that still finishes records its own
  // outcome over this one (its guest reads fail once the browser has stopped, so it rarely does).
  if (first === 'late') {
    await record(b, { code: 'browser_profile_save_failed', message: `the save did not finish within ${Math.round(budget / 1000)} s; the browser stopped without it` });
  }
}

// ── sweeps ──────────────────────────────────────────────────────────────────

/** Save-then-stop runs a sweep started, by browser id: never two for one browser, at most
 *  SWEEP_CONCURRENCY at once in this process. A sweep never waits on one; the next pass takes
 *  whatever did not fit. */
const running = new Map<string, Promise<void>>();
const SWEEP_CONCURRENCY = 4;

/** Start `work` for browser `id` off the sweep's pass. False when it runs already, or no slot is free. */
export function startPersistStop(id: string, work: () => Promise<unknown>): boolean {
  if (running.has(id) || running.size >= SWEEP_CONCURRENCY) return false;
  const p = work().then(() => {}, (e) => console.warn(`[browsers] persist stop of ${id} failed (retried next pass): ${(e as Error)?.message ?? e}`))
    .finally(() => running.delete(id));
  running.set(id, p);
  return true;
}

/** Idle persist browsers read per pass. */
const IDLE_BATCH = 100;

/**
 * The idle timeout of persist browsers: the reconciler's predicate on exactly the sandboxes its own
 * sweep leaves out. Each is saved, then stopped only if it is still running on the start the sweep
 * saw: the save's own guest exec refreshes last_activity_at (invmAgent.ts execHeartbeat), so the
 * idle predicate is not asked twice. Region leader, from the expiry sweep's pass. Returns the
 * browsers it started on.
 */
export async function stopIdlePersistBrowsers(): Promise<string[]> {
  const eligible = sql`${idleStopEligibleSql()} AND ${persistBrowserSandboxSql(sql`${sandboxes}.id`)}`;
  const rows = await db.execute(sql`
    SELECT b.id, b.org_id, b.profile_id, b.persist, b.sandbox_id, e.host_id, e.started_at
      FROM (SELECT id, host_id, started_at::text AS started_at FROM ${sandboxes} WHERE ${eligible} LIMIT ${IDLE_BATCH}) e
      JOIN browsers b ON b.sandbox_id = e.id AND b.persist AND b.deleted_at IS NULL`) as unknown as
    { id: string; org_id: string; profile_id: string | null; persist: boolean; sandbox_id: string; host_id: string | null; started_at: string | null }[];
  const started: string[] = [];
  for (const r of rows) {
    if (!r.host_id) continue;
    const b: Persisting = { id: r.id, orgId: r.org_id, profileId: r.profile_id, persist: r.persist, sandboxId: r.sandbox_id };
    const ok = startPersistStop(r.id, async () => {
      await saveBeforeStop(b);
      const commandId = await claimAndEnqueueSandboxStop(db, {
        sandboxId: r.sandbox_id, hostId: r.host_id!, extraWhere: sql`started_at IS NOT DISTINCT FROM ${r.started_at}::timestamptz`,
      });
      if (commandId) {
        await db.update(browsers).set({ updatedAt: new Date() }).where(eq(browsers.id, r.id));
        console.log(`[browsers] idle persist browser ${r.id}: saved, then stopped`);
      }
    });
    if (ok) started.push(r.id);
  }
  return started;
}
