// Fence for POST /v1/templates/:id/cancel (build-cancel, 2026-07-22). Before this,
// a heavy kortix build ran 30-46 min with no stop button: DELETE 409'd
// 'build_in_progress' the whole time. Cancel must:
//   1. terminalize the live build host_command (so the reaper won't fight it and a
//      late /commands/complete lands as a finished-row duplicate),
//   2. enqueue template.build_cancel to the BUILD HOST (SIGKILL the build pgroup),
//   3. flip the template to 'failed' guarded on state='building' (never clobber a
//      row that raced to ready/failed, never resurrect a deprecated one),
//   4. be idempotent: cancelling a non-building template is a no-op 200, not error,
//   5. be owner/admin scoped.

import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { getTableName } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const state = {
  tplRow: null as any,
  activeBuildCmds: [] as any[],   // rows for the "live build command?" probe (SELECT)
  termReturn: [] as any[],        // rows the terminalize UPDATE ... RETURNING host_id yields
  tplUpdates: [] as any[],        // captured { set, where } of templates UPDATEs
  tplUpdateReturn: [] as any[],   // what a templates UPDATE .returning() yields
  rawSql: [] as string[],
};
function resetState() {
  state.tplRow = null;
  state.activeBuildCmds = [];
  state.termReturn = [];
  state.tplUpdates = [];
  state.tplUpdateReturn = [];
  state.rawSql = [];
}

const dialect = new PgDialect();
const render = (q: any): { text: string; params: any[] } => {
  try { const r = dialect.sqlToQuery(q); return { text: r.sql, params: r.params as any[] }; }
  catch { return { text: '', params: [] }; }
};

const rowsForTable = (tbl: any): any[] => {
  const name = (() => { try { return getTableName(tbl); } catch { return ''; } })();
  if (name === 'templates') return state.tplRow ? [state.tplRow] : [];
  return [];
};

function makeSelect() {
  const chain: any = {
    _rows: [] as any[],
    from(tbl: any) { this._rows = rowsForTable(tbl); return this; },
    where() { return this; },
    limit() { return Promise.resolve(this._rows); },
  };
  return chain;
}

function makeUpdate(tbl: any) {
  const name = (() => { try { return getTableName(tbl); } catch { return ''; } })();
  const captured: any = { table: name, set: null, where: null };
  return {
    set(vals: any) { captured.set = vals; return this; },
    where(expr: any) {
      captured.where = expr;
      if (name === 'templates') state.tplUpdates.push(captured);
      return {
        returning: async () => (name === 'templates' ? state.tplUpdateReturn : []),
        then(res: any, rej: any) { return Promise.resolve(undefined).then(res, rej); },
      };
    },
  };
}

const dbMock: any = {
  execute: async (q: any) => {
    const { text } = render(q);
    state.rawSql.push(text);
    const upper = text.toUpperCase();
    // The terminalize UPDATE ... RETURNING host_id re-reads the current owner (claim
    // race). Distinguish it from the live-command SELECT probe.
    if (text.includes('host_commands') && upper.includes('UPDATE') && upper.includes('RETURNING')) return state.termReturn;
    if (text.includes('host_commands') && upper.includes('SELECT')) return state.activeBuildCmds;
    return [];
  },
  select: () => makeSelect(),
  update: (tbl: any) => makeUpdate(tbl),
  insert: () => ({ values: () => ({ then: (r: any) => Promise.resolve(undefined).then(r) }) }),
  transaction: async (fn: any) => fn(dbMock),
};

mock.module('../db/client', () => ({ db: dbMock, sql: {}, url: '' }));

const enqueued: any[] = [];
mock.module('../hostCommandPolicy', () => ({
  enqueueHostCommand: async (args: any) => { enqueued.push(args); return 'cmd_test'; },
  policyFor: () => ({}),
}));

const { templatesRoute } = await import('./templates');

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/templates', templatesRoute);

const BUILDING_TPL = {
  id: 'tpl_b1', orgId: 'org_test', name: 'my-tpl', hostId: 'host_a',
  state: 'building', capture: 'none', image: 'docker.io/library/python',
};

async function cancel(id: string, auth?: any) {
  currentAuth = auth ?? { role: 'org', orgId: 'org_test', apiKeyId: 'key_test' };
  return app.request(`/templates/${id}/cancel`, { method: 'POST' });
}

test('cancel on a building template with a live build command: kills cmd, enqueues build_cancel to the host, flips to failed', async () => {
  resetState(); enqueued.length = 0;
  state.tplRow = { ...BUILDING_TPL };
  state.activeBuildCmds = [{ id: 'cmd_b', host_id: 'host_a' }];   // a live build command
  state.termReturn = [{ host_id: 'host_a' }];                      // terminalize re-reads owner
  state.tplUpdateReturn = [{ id: 'tpl_b1' }];                      // building→failed matched
  const res = await cancel('tpl_b1');
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.cancelled).toBe(true);
  expect(body.killedCommand).toBe(true);
  expect(body.state).toBe('failed');
  // Enqueued the kill op to the BUILD HOST (from the command's host_id).
  const kill = enqueued.find(e => e.op === 'template.build_cancel');
  expect(kill).toBeTruthy();
  expect(kill.hostId).toBe('host_a');
  expect(kill.payload.templateId).toBe('tpl_b1');
  // Flipped templates → failed, guarded on state='building'.
  const flip = state.tplUpdates.find(u => u.set?.state === 'failed');
  expect(flip).toBeTruthy();
  const { params } = render(flip.where);
  expect(params).toContain('tpl_b1');
  expect(params).toContain('building');
});

test('claim race: a pending command claimed between SELECT and terminalize → kill goes to the CLAIMING host (from RETURNING)', async () => {
  resetState(); enqueued.length = 0;
  state.tplRow = { ...BUILDING_TPL, hostId: null };
  // SELECT saw a still-pending command with no host yet…
  state.activeBuildCmds = [{ id: 'cmd_b', host_id: null }];
  // …but by terminalize time a host had CLAIMED it (RETURNING carries the new owner).
  state.termReturn = [{ host_id: 'host_claimer' }];
  state.tplUpdateReturn = [{ id: 'tpl_b1' }];
  const res = await cancel('tpl_b1');
  expect(res.status).toBe(200);
  const kill = enqueued.find(e => e.op === 'template.build_cancel');
  expect(kill, 'must still enqueue a kill even though the SELECT saw host_id=null').toBeTruthy();
  expect(kill.hostId).toBe('host_claimer'); // uses the RETURNING host_id, not the stale null
});

test('cancel on a stuck building corpse (no live command) still flips to failed but enqueues no kill', async () => {
  resetState(); enqueued.length = 0;
  state.tplRow = { ...BUILDING_TPL };
  state.activeBuildCmds = [];                     // command already terminal / host gone
  state.tplUpdateReturn = [{ id: 'tpl_b1' }];
  const res = await cancel('tpl_b1');
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.cancelled).toBe(true);
  expect(body.killedCommand).toBe(false);
  expect(enqueued.find(e => e.op === 'template.build_cancel')).toBeUndefined();
});

test('cancel on a non-building template is an idempotent no-op 200 (not an error)', async () => {
  resetState(); enqueued.length = 0;
  state.tplRow = { ...BUILDING_TPL, state: 'ready' };
  const res = await cancel('tpl_b1');
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.cancelled).toBe(false);
  expect(state.tplUpdates.length).toBe(0);        // no flip write
  expect(state.rawSql.some(t => t.includes('host_commands'))).toBe(false); // no probe either
});

test("cancel on someone else's template → 403", async () => {
  resetState();
  state.tplRow = { ...BUILDING_TPL, orgId: 'org_other' };
  const res = await cancel('tpl_b1', { role: 'org', orgId: 'org_test', apiKeyId: 'k' });
  expect(res.status).toBe(403);
  expect(state.tplUpdates.length).toBe(0);
});

test('cancel on a missing template → 404', async () => {
  resetState();
  state.tplRow = null;
  const res = await cancel('tpl_missing');
  expect(res.status).toBe(404);
});
