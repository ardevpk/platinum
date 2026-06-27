// Tests for the per-user spend-limit endpoints on the billing router.
//   GET  /user-limits          owner/admin only; lists members + caps + spend
//   PUT  /user-limits/:userId  owner/admin only; validates Σ(caps) <= org cap
//   GET  /limits               now also returns the caller's own cap + spend
//
// Mocking note (same discipline as billing.access.test.ts): bun's mock.module is
// process-global, so we mock ONLY this router's direct deps and avoid touching
// shared modules like ../config whose stubs leak into other suites.

import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';

// db.execute drives the members list (GET) + the member-existence check (PUT).
// Tests flip `dbRows` to simulate "not a member" (empty) for the 404 case.
let dbRows: any[] = [{ user_id: 'u_member', role: 'member', name: 'Mem', email: 'mem@x.io' }];
mock.module('../db/client', () => {
  const chain: any = { from() { return this; }, where() { return this; }, limit() { return Promise.resolve([]); } };
  return { db: { select: () => chain, execute: async () => dbRows }, sql: (s: any) => s, url: '' };
});

mock.module('../credits', () => ({
  getAccount: async () => ({ balanceMicros: 0, autoTopupEnabled: false, autoTopupThresholdMicros: null, autoTopupAmountMicros: null }),
  getLedger: async () => [],
  setAutoTopup: async () => {},
}));

mock.module('../billing', () => ({
  getOrgUsage: async () => ({ by_event: {}, total_micros: 0, total_usd: 0 }),
  getOrgUsageBySandbox: async () => ({ by_sandbox: [] }),
  getOrgUsageSeries: async () => ({ series: [] }),
}));

// Org cap = $500 (500e6 µ$). Used for the validation math.
mock.module('../spendLimits', () => ({
  getUsageLimits: async () => ({ usageLimitMicros: 500_000_000, usageAlertMicros: null, periodSpendMicros: 0, periodStart: '2026-06-01' }),
  setUsageLimits: async () => {},
}));

// Controllable per-user limit layer.
let otherCapsMicros = 0;        // Σ of OTHER members' caps, for validation
let setUserLimitCalls: any[] = [];
mock.module('../userSpendLimits', () => ({
  getUserLimit: async (_o: string, userId: string) => ({
    usageLimitMicros: userId === 'u_capped' ? 50_000_000 : null,
    periodSpendMicros: 12_340_000,
    periodStart: '2026-06-01',
  }),
  setUserLimit: async (o: string, u: string, micros: number | null) => { setUserLimitCalls.push({ o, u, micros }); },
  sumOtherUserLimitMicros: async () => otherCapsMicros,
}));

const { billingRoute } = await import('./billing');

let currentAuth: any;
const app = new Hono();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c: any) => {
  if (err?.name === 'ZodError') return c.json({ error: 'invalid request body', code: 'bad_request', issues: err.issues ?? null }, 400);
  return c.json({ error: String(err?.message ?? err), code: 'internal' }, 500);
});
app.route('/', billingRoute);

const ORG = 'org_test';
const member = { orgId: ORG, userId: 'u_member', role: 'org', orgRole: 'member' };
const owner  = { orgId: ORG, userId: 'u_owner',  role: 'org', orgRole: 'owner' };
const as = (a: any) => { currentAuth = a; };
const get = (p: string) => app.request(p);
const put = (p: string, b: any) => app.request(p, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });

// ── access control ───────────────────────────────────────────────────────────
test('member cannot GET /user-limits (403)', async () => {
  as(member);
  expect((await get('/user-limits')).status).toBe(403);
});

test('member cannot PUT /user-limits/:id (403)', async () => {
  as(member);
  const before = setUserLimitCalls.length;
  const r = await put('/user-limits/u_member', { limit_usd: 10 });
  expect(r.status).toBe(403);
  expect(setUserLimitCalls.length).toBe(before);
});

// ── owner happy paths ────────────────────────────────────────────────────────
test('owner GET /user-limits returns members + org cap', async () => {
  as(owner);
  dbRows = [{ user_id: 'u_member', role: 'member', name: 'Mem', email: 'mem@x.io' }];
  const r = await get('/user-limits');
  expect(r.status).toBe(200);
  const body = await r.json();
  expect(body.org_limit_usd).toBe(500);
  expect(body.members[0].user_id).toBe('u_member');
  expect(body.members[0].period_spend_usd).toBeCloseTo(12.34, 2);
});

test('owner PUT within org cap succeeds', async () => {
  as(owner);
  dbRows = [{ ok: 1 }];          // member-exists check passes
  otherCapsMicros = 400_000_000; // others use $400 of the $500 org cap
  const before = setUserLimitCalls.length;
  const r = await put('/user-limits/u_member', { limit_usd: 50 }); // 400 + 50 = 450 <= 500 ✓
  expect(r.status).toBe(200);
  expect(setUserLimitCalls.length).toBe(before + 1);
  expect(setUserLimitCalls.at(-1).micros).toBe(50_000_000);
});

// ── validation: sum of caps must not exceed the org cap ──────────────────────
test('owner PUT that over-allocates the org cap is rejected (400)', async () => {
  as(owner);
  dbRows = [{ ok: 1 }];
  otherCapsMicros = 400_000_000; // others already $400
  const before = setUserLimitCalls.length;
  const r = await put('/user-limits/u_member', { limit_usd: 200 }); // 400 + 200 = 600 > 500 ✗
  expect(r.status).toBe(400);
  expect((await r.json()).error).toContain('exceeds org cap');
  expect(setUserLimitCalls.length).toBe(before); // nothing written
});

test('owner PUT for a non-member is 404', async () => {
  as(owner);
  dbRows = []; // member-exists check fails
  const r = await put('/user-limits/u_ghost', { limit_usd: 10 });
  expect(r.status).toBe(404);
});

test('clearing a cap (null) skips org-cap validation', async () => {
  as(owner);
  dbRows = [{ ok: 1 }];
  otherCapsMicros = 999_000_000; // even wildly over — null should bypass the check
  const before = setUserLimitCalls.length;
  const r = await put('/user-limits/u_member', { limit_usd: null });
  expect(r.status).toBe(200);
  expect(setUserLimitCalls.at(-1).micros).toBe(null);
  expect(setUserLimitCalls.length).toBe(before + 1);
});

// ── GET /limits exposes the caller's own cap + spend ─────────────────────────
test('GET /limits includes my_limit_usd + my_period_spend_usd', async () => {
  as({ orgId: ORG, userId: 'u_capped', role: 'org', orgRole: 'member' });
  const r = await get('/limits');
  expect(r.status).toBe(200);
  const body = await r.json();
  expect(body.my_limit_usd).toBe(50);          // u_capped has a $50 cap
  expect(body.my_period_spend_usd).toBeCloseTo(12.34, 2);
});
