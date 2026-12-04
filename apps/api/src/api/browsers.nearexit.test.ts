// POST /v1/browsers naming no region, with browsers.region_near_exit on: a managed-proxy create goes
// whole to the region nearest its exit (browsers/regionNearExit.ts), exactly as if the caller had
// named it, and a region that refuses before making anything leaves the create to be made here.
// The placement's own rules are tested in browsers/regionNearExit.test.ts; this file proves the
// route asks it, and asks it only when the create names no region.
import { afterEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { z } from 'zod';

const calls = { regional: [] as Array<{ region: string; body: any }>, creates: 0, audits: [] as string[] };
const state = {
  on: true,
  answer: (region: string): Response | null => (region === 'eu-west' ? null : Response.json({ forwarded_to: region }, { status: 201 })),
};

const real = {
  regionalCreate: await import('../regionalCreate'),
  service: await import('../browsers/service'),
  profiles: await import('../browsers/profiles'),
  proxy: await import('../browsers/proxy'),
  audit: await import('../audit'),
  config: await import('../config'),
  regions: await import('../regions'),
  crossRegionProxy: await import('../crossRegionProxy'),
};

mock.module('../regionalCreate', () => ({
  ...real.regionalCreate,
  regionalCreate: async (c: any, region: string, _infer?: boolean, body?: string) => {
    calls.regional.push({ region, body: JSON.parse(body ?? await c.req.text()) });
    return state.answer(region);
  },
}));
class BrowserError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
mock.module('../browsers/service', () => ({
  ...real.service,
  BrowserError, DEFAULT_CDP_TTL_S: 3600,
  createBrowser: async () => { calls.creates++; return { status: 201, body: { id: 'brw_local' } }; },
}));
mock.module('../browsers/profiles', () => ({ ...real.profiles, profileLoader: async () => async () => {} }));
mock.module('../browsers/proxy', () => ({ ...real.proxy, ProxyInput: z.object({ type: z.string() }).passthrough(), checkProxy: () => {} }));
mock.module('../audit', () => ({ ...real.audit, audit: async (_c: any, action: string) => { calls.audits.push(action); } }));
mock.module('../config', () => ({
  ...real.config,
  browsersEnabled: () => true,
  browserRegionNearExitOn: () => state.on,
  browserExitRegion: (country: string) => (country.toUpperCase() === 'US' ? 'us-east' : null),
  orgMayUseRegion: () => true,
}));
mock.module('../regions', () => ({ ...real.regions, normalizeToPublicRegion: (r: string) => r }));
mock.module('../crossRegionProxy', () => ({ ...real.crossRegionProxy, servedHere: (r: string) => r === 'eu-west' }));

const { browsersRoute } = await import('./browsers');
const { resetNearExit } = await import('../browsers/regionNearExit');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { orgId: 'org_fixture', role: 'member', apiKeyId: 'key_fixture' }); await next(); });
app.route('/v1/browsers', browsersRoute);

const create = (body: unknown) => app.request('/v1/browsers', {
  method: 'POST', headers: { authorization: 'Bearer pt_live_fixture', 'content-type': 'application/json' }, body: JSON.stringify(body),
});

afterEach(() => {
  calls.regional = []; calls.creates = 0; calls.audits = []; state.on = true; resetNearExit();
  state.answer = (region) => (region === 'eu-west' ? null : Response.json({ forwarded_to: region }, { status: 201 }));
});

test('on: a managed US create naming no region goes whole to us-east, with the region added, and nothing is made here', async () => {
  const body = { name: 'checkout', proxy: { type: 'managed', country: 'us' } };
  const r = await create(body);
  expect(r.status).toBe(201);
  expect(await r.json()).toEqual({ forwarded_to: 'us-east' });
  expect(calls.regional).toEqual([{ region: 'us-east', body: { ...body, region: 'us-east' } }]);
  expect({ creates: calls.creates, audits: calls.audits }).toEqual({ creates: 0, audits: [] });
});

test('on: us-east refuses before making anything, so the create is made here as before', async () => {
  state.answer = () => Response.json({ error: 'copying', code: 'template_not_resident' }, { status: 409 });
  const r = await create({ proxy: { type: 'managed', country: 'US' } });
  expect(r.status).toBe(201);
  expect(await r.json()).toEqual({ id: 'brw_local' });
  expect(calls.regional.map((x) => x.region)).toEqual(['us-east']);
  expect({ creates: calls.creates, audits: calls.audits }).toEqual({ creates: 1, audits: ['browser.create'] });
});

test('off, or a create with a profile or another country, is made here with no hop', async () => {
  state.on = false;
  expect((await create({ proxy: { type: 'managed', country: 'US' } })).status).toBe(201);
  state.on = true;
  expect((await create({ profile_id: 'bpf_fixture', proxy: { type: 'managed', country: 'US' } })).status).toBe(201);
  expect((await create({ proxy: { type: 'managed', country: 'FR' } })).status).toBe(201);
  expect((await create({ name: 'bare' })).status).toBe(201);
  expect(calls.regional).toEqual([]);
  expect(calls.creates).toBe(4);
});

test('a create naming its region is routed by it alone', async () => {
  const r = await create({ region: 'eu-west', proxy: { type: 'managed', country: 'US' } });
  expect(r.status).toBe(201);
  expect(calls.regional.map((x) => x.region)).toEqual(['eu-west']);
  expect(calls.creates).toBe(1);
});
