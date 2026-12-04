// The compat idle sweep's SQL (idleEnd.ts) against real Postgres: which browsers' idle clocks ran
// out (and which are never ended: a person holds them, or they are paused with a profile this
// layer must save), the claim under the browser delete mark that start and resume refuse, the
// re-check, the mark given back, the retry ordering, and the record written only for a delete the
// sweep itself made. Rows are made directly (browsers and their sandboxes).

import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../../test/factories';
import { browserDeleting } from '../../browsers/lifetimeKey';
import { db } from '../../db/client';
import { BOOK } from './core/mapping';
import { IDLE_END_TRIED, claimIdle, idleEndReason, idleRows, markTried, recordEnded, releaseClaim, stillIdle, type IdleRow } from './idleEnd';

const pg = intPg();
let orgId = '';
let templateId = '';
let hostId = '';
const ids: Record<string, string> = {};
const sbx: Record<string, string> = {};

type Make = {
  vendor?: string; idleEnd?: string | null; state?: string; activityMinAgo: number; startedMinAgo: number;
  ready?: boolean; failed?: boolean; deleted?: boolean; meta?: Record<string, string>;
};

async function browser(name: string, m: Make) {
  const s = await makeSandbox(pg, { orgId, templateId, hostId }, { state: m.state ?? 'running' });
  await pg`UPDATE sandboxes SET created_at = now() - interval '3 hours',
             last_activity_at = now() - make_interval(secs => ${m.activityMinAgo * 60}),
             started_at = now() - make_interval(secs => ${m.startedMinAgo * 60})
           WHERE id = ${s}`;
  const id = `brw_${name}_${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const metadata: Record<string, string> = { [BOOK.vendor]: m.vendor ?? 'kernel', ...(m.meta ?? {}) };
  if (m.idleEnd !== null) metadata[BOOK.idleEnd] = m.idleEnd ?? '2';
  await pg`INSERT INTO browsers (id, org_id, sandbox_id, created_at, updated_at, ready_at, failed_at, deleted_at, metadata)
           VALUES (${id}, ${orgId}, ${s}, now() - interval '3 hours', now(), ${m.ready === false ? null : pg`now() - interval '3 hours'`},
                   ${m.failed ? pg`now()` : null}, ${m.deleted ? pg`now()` : null}, ${pg.json(metadata)})`;
  ids[name] = id;
  sbx[name] = s;
}

const mine = () => new Set(Object.values(ids));
const byName = () => Object.fromEntries(Object.entries(ids).map(([k, v]) => [v, k]));
const selected = async () => (await idleRows(10_000)).filter((r) => mine().has(r.id)).map((r) => byName()[r.id]);
const rowOf = async (name: string): Promise<IdleRow> => {
  const [r] = await pg`SELECT b.id, b.org_id, s.id AS sandbox_id, b.metadata, s.state FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id WHERE b.id = ${ids[name]}`;
  return r as unknown as IdleRow;
};

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  // Idle 2 minutes asked (BOOK.idleEnd '2').
  await browser('idleRunning', { activityMinAgo: 10, startedMinAgo: 30 });
  await browser('anchorIdle', { vendor: 'anchor', activityMinAgo: 10, startedMinAgo: 30 });
  await browser('active', { activityMinAgo: 1, startedMinAgo: 30 });
  // Past its 2 idle minutes by the clock, but within the slack the clock's write cadence needs.
  await browser('justPast', { activityMinAgo: 2.5, startedMinAgo: 30 });
  await browser('freshStart', { activityMinAgo: 60, startedMinAgo: 1 });
  await browser('pausedIdle', { state: 'stopped', activityMinAgo: 10, startedMinAgo: 1 });
  await browser('pausedPersist', { state: 'stopped', activityMinAgo: 10, startedMinAgo: 1, meta: { [BOOK.profile]: 'bpf_X', [BOOK.persist]: 'release' } });
  await browser('runningPersist', { activityMinAgo: 10, startedMinAgo: 30, meta: { [BOOK.profile]: 'bpf_X', [BOOK.persist]: 'release' } });
  await browser('handedOff', { activityMinAgo: 10, startedMinAgo: 30 });
  await pg`INSERT INTO region_state (key, value) VALUES (${`browser.handoff.${sbx.handedOff}`}, ${pg.json({ status: 'active', id: 'hof_1' })})`;
  await browser('triedRecently', { activityMinAgo: 10, startedMinAgo: 30, meta: { [IDLE_END_TRIED]: String(Date.now() - 60_000) } });
  await browser('triedLongAgo', { activityMinAgo: 10, startedMinAgo: 30, meta: { [IDLE_END_TRIED]: String(Date.now() - 3_600_000) } });
  await browser('steel', { vendor: 'steel', activityMinAgo: 10, startedMinAgo: 30 });
  await browser('noIdleEnd', { idleEnd: null, activityMinAgo: 600, startedMinAgo: 600 });
  await browser('badIdleEnd', { idleEnd: '0', activityMinAgo: 600, startedMinAgo: 600 });
  await browser('notReady', { ready: false, activityMinAgo: 10, startedMinAgo: 30 });
  await browser('failed', { failed: true, activityMinAgo: 10, startedMinAgo: 30 });
  await browser('deleted', { deleted: true, activityMinAgo: 10, startedMinAgo: 30 });
  await browser('starting', { state: 'starting', activityMinAgo: 10, startedMinAgo: 30 });
});

afterAll(async () => {
  if (!DB_READY) return;
  await pg`DELETE FROM region_state WHERE key = ${`browser.handoff.${sbx.handedOff}`}`;
  await pg`DELETE FROM browsers WHERE org_id = ${orgId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${hostId}`.catch(() => {});
  await cleanupOrg(pg, orgId);
});

dbTest('selected: idle past the window, its slack and its fresh-start grace, or paused that long; never a held one or a paused one this layer must save', async () => {
  expect((await selected()).sort()).toEqual(['anchorIdle', 'idleRunning', 'pausedIdle', 'runningPersist', 'triedLongAgo']);
  // Least recently tried first: never tried ones, then the one tried an hour ago.
  expect((await selected()).at(-1)).toBe('triedLongAgo');
});

dbTest('the claim takes the delete mark start and resume refuse, once; activity after it voids it; the mark goes back clean', async () => {
  const r = await rowOf('idleRunning');
  const c = await claimIdle(r);
  expect(c && c.state).toBe('running');
  const [held] = await pg`SELECT metadata FROM sandboxes WHERE id = ${r.sandbox_id}`;
  expect(typeof held.metadata.browser_lifetime.deleting).toBe('number');
  // The mark the start and resume claims refuse (api/sandboxes.ts notDeletingSql).
  expect(await browserDeleting(db, r.sandbox_id)).toBe(true);
  // A second claim (another pass) loses; the claimed one leaves the candidates.
  expect(await claimIdle(r)).toBeNull();
  expect(await selected()).not.toContain('idleRunning');
  expect(await stillIdle(r, c!)).toBe(true);
  // A client message after the claim voids it.
  await pg`UPDATE sandboxes SET last_activity_at = now() + interval '1 second' WHERE id = ${r.sandbox_id}`;
  expect(await stillIdle(r, c!)).toBe(false);
  await releaseClaim(r, c!);
  const [after] = await pg`SELECT metadata FROM sandboxes WHERE id = ${r.sandbox_id}`;
  expect(after.metadata.browser_lifetime).toBeUndefined();
  // A claim on a browser that turned active is refused outright.
  expect(await claimIdle(r)).toBeNull();
});

dbTest('a handoff that starts after the claim voids it', async () => {
  const r = await rowOf('anchorIdle');
  const c = (await claimIdle(r))!;
  await pg`INSERT INTO region_state (key, value) VALUES (${`browser.handoff.${r.sandbox_id}`}, ${pg.json({ status: 'active' })})`;
  expect(await stillIdle(r, c)).toBe(false);
  await pg`DELETE FROM region_state WHERE key = ${`browser.handoff.${r.sandbox_id}`}`;
  await releaseClaim(r, c);
});

dbTest('a delete refused for now is tried again only after the retry wait', async () => {
  const r = await rowOf('triedLongAgo');
  await markTried(r);
  expect(await selected()).not.toContain('triedLongAgo');
  const [b] = await pg`SELECT metadata FROM browsers WHERE id = ${r.id}`;
  expect(Number(b.metadata[IDLE_END_TRIED])).toBeGreaterThan(Date.now() - 60_000);
});

dbTest('the end is recorded only when this sweep\'s delete ended it', async () => {
  const r = await rowOf('pausedIdle');
  const before = new Date();
  // Ended by its owner before this pass's delete: nothing recorded.
  await pg`UPDATE browsers SET deleted_at = ${new Date(before.getTime() - 5_000)} WHERE id = ${r.id}`;
  expect(await recordEnded(r, { id: r.id, ended: true, saved: 'none' }, before)).toBe(false);
  // Ended by this pass: recorded once.
  await pg`UPDATE browsers SET deleted_at = now() + interval '1 second' WHERE id = ${r.id}`;
  expect(await recordEnded(r, { id: r.id, ended: true, saved: 'none' }, before)).toBe(true);
  expect(await recordEnded(r, { id: r.id, ended: true, saved: 'none' }, before)).toBe(false);
  const [b] = await pg`SELECT last_error FROM browsers WHERE id = ${r.id}`;
  expect(b.last_error).toBe(idleEndReason('kernel', '2'));
});
