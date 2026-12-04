// The compat idle sweep's row selection (idleEnd.ts idleRows) against real Postgres: which
// browsers' idle clocks ran out. Rows are made directly (browsers and their sandboxes), so the
// predicate is checked on the columns the reconciler's own idle stop reads.

import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../../test/factories';
import { BOOK } from './core/mapping';
import { idleEndReason, idleRows, productionIdleDeps } from './idleEnd';

const pg = intPg();
let orgId = '';
let templateId = '';
let hostId = '';
const ids: Record<string, string> = {};

type Make = { vendor?: string; idleEnd?: string | null; state?: string; activityMinAgo: number; startedMinAgo: number; ready?: boolean; failed?: boolean; deleted?: boolean };

async function browser(name: string, m: Make) {
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId }, { state: m.state ?? 'running' });
  await pg`UPDATE sandboxes SET created_at = now() - interval '3 hours',
             last_activity_at = now() - make_interval(mins => ${m.activityMinAgo}),
             started_at = now() - make_interval(mins => ${m.startedMinAgo})
           WHERE id = ${sbx}`;
  const id = `brw_${name}_${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const metadata: Record<string, string> = { [BOOK.vendor]: m.vendor ?? 'kernel' };
  if (m.idleEnd !== null) metadata[BOOK.idleEnd] = m.idleEnd ?? '2';
  await pg`INSERT INTO browsers (id, org_id, sandbox_id, created_at, updated_at, ready_at, failed_at, deleted_at, metadata)
           VALUES (${id}, ${orgId}, ${sbx}, now() - interval '3 hours', now(), ${m.ready === false ? null : pg`now() - interval '3 hours'`},
                   ${m.failed ? pg`now()` : null}, ${m.deleted ? pg`now()` : null}, ${pg.json(metadata)})`;
  ids[name] = id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  // Idle 2 minutes asked (BOOK.idleEnd '2').
  await browser('idleRunning', { activityMinAgo: 10, startedMinAgo: 30 });
  await browser('anchorIdle', { vendor: 'anchor', activityMinAgo: 10, startedMinAgo: 30 });
  await browser('active', { activityMinAgo: 1, startedMinAgo: 30 });
  await browser('freshStart', { activityMinAgo: 60, startedMinAgo: 1 });
  await browser('pausedIdle', { state: 'stopped', activityMinAgo: 10, startedMinAgo: 1 });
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
  await pg`DELETE FROM browsers WHERE org_id = ${orgId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${hostId}`.catch(() => {});
  await cleanupOrg(pg, orgId);
});

dbTest('idle Kernel and Anchor sessions are selected: running past the idle window and its fresh-start grace, or paused that long', async () => {
  const mine = new Set(Object.values(ids));
  const got = (await idleRows(10_000)).filter((r) => mine.has(r.id));
  const byName = Object.fromEntries(Object.entries(ids).map(([k, v]) => [v, k]));
  expect(got.map((r) => byName[r.id]).sort()).toEqual(['anchorIdle', 'idleRunning', 'pausedIdle']);
  expect(got.find((r) => r.id === ids.pausedIdle)!.state).toBe('stopped');
  expect(got.find((r) => r.id === ids.idleRunning)!.metadata).toMatchObject({ [BOOK.idleEnd]: '2' });
});

dbTest('an ended session says why in last_error, once', async () => {
  const row = { id: ids.idleRunning, org_id: orgId, state: 'running', metadata: { [BOOK.vendor]: 'kernel', [BOOK.idleEnd]: '2' } };
  await productionIdleDeps.record(row, { id: row.id, ended: true, saved: 'none' });
  await productionIdleDeps.record({ ...row, metadata: { [BOOK.vendor]: 'anchor', [BOOK.idleEnd]: '9' } }, { id: row.id, ended: true, saved: 'none' });
  const [b] = await pg`SELECT last_error FROM browsers WHERE id = ${row.id}`;
  expect(b.last_error).toBe(idleEndReason('kernel', '2'));
});
