// browsers/regionNearExit.ts: which creates are placed near their exit, and that a region refusing
// one never fails it (it is made here, and the region is skipped for a while).
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { gzipSync } from 'node:zlib';

const state = {
  on: true, granted: new Set(['us-east']), here: new Set(['eu-west']),
  map: { US: 'us-east', CA: 'us-east' } as Record<string, string>,
  keyed: [] as unknown[],
  answer: (() => Response.json({ id: 'brw_us', region: 'us-east' }, { status: 201 })) as () => Response | Promise<Response> | null,
  forwarded: [] as Array<{ region: string; body: any }>,
};

const real = {
  config: await import('../config'),
  regions: await import('../regions'),
  crossRegionProxy: await import('../crossRegionProxy'),
  regionalCreate: await import('../regionalCreate'),
  db: await import('../db/client'),
};
mock.module('../config', () => ({
  ...real.config,
  browserRegionNearExitOn: () => state.on,
  browserExitRegion: (c: string) => state.map[c.toUpperCase()] ?? null,
  orgMayUseRegion: (_o: string, r: string) => state.granted.has(r),
}));
mock.module('../regions', () => ({
  ...real.regions,
  normalizeToPublicRegion: (r: string) => (['eu-west', 'us-east'].includes(r) ? r : null),
}));
mock.module('../crossRegionProxy', () => ({ ...real.crossRegionProxy, servedHere: (r: string) => state.here.has(r) }));
mock.module('../regionalCreate', () => ({
  ...real.regionalCreate,
  regionalCreate: async (_c: unknown, region: string, _infer: boolean, body?: string) => {
    state.forwarded.push({ region, body: body ? JSON.parse(body) : undefined });
    return state.answer();
  },
}));
// keyedHere's one read: db.select().from().where().limit() resolves to state.keyed.
const chain: any = { from: () => chain, where: () => chain, limit: async () => state.keyed };
mock.module('../db/client', () => ({ ...real.db, db: { ...real.db.db, select: () => chain } }));

const { nearExitRegion, placeNearExit, resetNearExit, SKIP_MS } = await import('./regionNearExit');

const auth = { orgId: 'org_fixture', role: 'member', apiKeyId: 'key_fixture' } as any;
const managedUS = { proxy: { type: 'managed', country: 'us' } };

/** One POST through a Hono context, as the route calls it. */
async function place(raw: Record<string, unknown>, opts: { idemKey?: string; proxied?: boolean } = {}) {
  let out: Response | null | undefined;
  const app = new Hono();
  app.post('/', async (c) => { out = await placeNearExit(c, auth, raw, raw as any, opts.idemKey ?? null); return c.text('done'); });
  await app.request('/', { method: 'POST', headers: { 'content-type': 'application/json', ...(opts.proxied ? { 'x-pt-proxied': '1' } : {}) }, body: JSON.stringify(raw) });
  return out;
}

beforeEach(() => { resetNearExit(); });
afterEach(() => {
  state.on = true; state.granted = new Set(['us-east']); state.here = new Set(['eu-west']);
  state.map = { US: 'us-east', CA: 'us-east' }; state.keyed = []; state.forwarded = [];
  state.answer = () => Response.json({ id: 'brw_us', region: 'us-east' }, { status: 201 });
});

test('which creates move: only a managed exit country with a granted region elsewhere, no region, no profile', () => {
  expect(nearExitRegion('org', managedUS, false)).toEqual({ region: 'us-east' });
  expect(nearExitRegion('org', { proxy: { type: 'managed', country: 'CA' } }, false)).toEqual({ region: 'us-east' });
  // Each condition alone keeps the create where it lands today.
  expect(nearExitRegion('org', { ...managedUS, region: 'eu-west' }, false)).toHaveProperty('skip');
  expect(nearExitRegion('org', { ...managedUS, profile_id: 'bpf_1' }, false)).toEqual({ skip: 'a saved profile stays where it runs' });
  expect(nearExitRegion('org', { proxy: { type: 'managed' } }, false)).toEqual({ skip: 'no managed exit country' });
  expect(nearExitRegion('org', { proxy: { type: 'custom', server: 'http://p:1' } }, false)).toEqual({ skip: 'no managed exit country' });
  expect(nearExitRegion('org', {}, false)).toEqual({ skip: 'no managed exit country' });
  expect(nearExitRegion('org', { proxy: { type: 'managed', country: 'FR' } }, false)).toEqual({ skip: 'no region for exit country FR' });
  expect(nearExitRegion('org', managedUS, true)).toEqual({ skip: 'forwarded by another region' });
  state.on = false;
  expect(nearExitRegion('org', managedUS, false)).toEqual({ skip: 'off' });
  state.on = true; state.granted = new Set();
  expect(nearExitRegion('org', managedUS, false)).toEqual({ skip: 'us-east is not enabled for the org' });
  state.granted = new Set(['us-east']); state.here.add('us-east');
  expect(nearExitRegion('org', managedUS, false)).toEqual({ skip: 'served here' });
  state.here = new Set(['eu-west']); state.map = { US: 'mars-1' };
  expect(nearExitRegion('org', managedUS, false)).toEqual({ skip: 'unknown region mars-1' });
});

test('a placed create is forwarded whole to the region, with that region added, and its answer returned', async () => {
  const raw = { name: 'checkout', proxy: { type: 'managed', country: 'us' }, metadata: { run: '1' } };
  const res = await place(raw);
  expect(res?.status).toBe(201);
  expect(await res!.json()).toEqual({ id: 'brw_us', region: 'us-east' });
  expect(state.forwarded).toEqual([{ region: 'us-east', body: { ...raw, region: 'us-east' } }]);
});

test('off, a profile, a forwarded request or a keyed create already made here: nothing is forwarded', async () => {
  state.on = false;
  expect(await place(managedUS)).toBeNull();
  state.on = true;
  expect(await place({ ...managedUS, profile_id: 'bpf_1' })).toBeNull();
  expect(await place(managedUS, { proxied: true })).toBeNull();
  state.keyed = [{ id: 'brw_here' }];
  expect(await place(managedUS, { idemKey: 'same-retry-key' })).toBeNull();
  expect(state.forwarded).toEqual([]);
  // The same key, not made here yet: placed.
  state.keyed = [];
  expect((await place(managedUS, { idemKey: 'same-retry-key' }))?.status).toBe(201);
  expect(state.forwarded.length).toBe(1);
});

test('a region that made nothing (template not copied, capacity, template building) is made here, then skipped for 60 s', async () => {
  for (const [status, code] of [[409, 'template_not_resident'], [503, 'capacity'], [503, 'browser_template_unavailable']] as const) {
    resetNearExit(); state.forwarded = [];
    state.answer = () => Response.json({ error: 'no', code }, { status });
    expect(await place(managedUS)).toBeNull();
    expect(await place(managedUS)).toBeNull();
    // Asked once: the second create skipped the region without a hop.
    expect(state.forwarded.length).toBe(1);
  }
  expect(nearExitRegion('org', managedUS, false)).toHaveProperty('skip');
  expect(nearExitRegion('org', managedUS, false, Date.now() + SKIP_MS + 1)).toEqual({ region: 'us-east' });
});

test('a refusal the region compressed is still read', async () => {
  state.answer = () => new Response(gzipSync(Buffer.from(JSON.stringify({ error: 'copying', code: 'template_not_resident' }))),
    { status: 409, headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' } });
  expect(await place(managedUS)).toBeNull();
});

test('any other answer is the caller\'s: a 4xx of its own, or a 5xx after which something may exist there', async () => {
  state.answer = () => Response.json({ error: 'bad', code: 'bad_request' }, { status: 400 });
  expect((await place(managedUS))?.status).toBe(400);
  state.answer = () => Response.json({ error: 'boom', code: 'browser_init_failed' }, { status: 502 });
  expect((await place(managedUS))?.status).toBe(502);
  state.answer = () => Response.json({ error: 'busy', code: 'something_else' }, { status: 503 });
  expect((await place(managedUS))?.status).toBe(503);
  // None of them skips the region.
  expect(nearExitRegion('org', managedUS, false)).toEqual({ region: 'us-east' });
});

test('a region that cannot be reached is made here and skipped; a forward that failed midway is not hidden', async () => {
  state.answer = () => { throw Object.assign(new Error('refused'), { code: 'ConnectionRefused' }); };
  expect(await place(managedUS)).toBeNull();
  expect(nearExitRegion('org', managedUS, false)).toHaveProperty('skip');
  resetNearExit();
  state.answer = () => { throw Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }); };
  let thrown: unknown;
  try { await placeNearExit({ req: { header: () => undefined } } as any, auth, managedUS, managedUS as any, null); }
  catch (e) { thrown = e; }
  expect((thrown as { code?: string })?.code).toBe('ECONNRESET');
});
