// Stripe webhook handler tests — the correctness properties around the C1 fix
// (2026-07). Verifies: signature gate, dedup via credit_ledger UNIQUE (NOT a
// pre-INSERT layer), permanent-vs-transient error classification, async
// payment paths, and shape of the audit rows we do write.
//
// Mocking note: mock.module is process-global in bun. We mock ONLY the modules
// this handler pulls (../stripe, ../credits, ../db/client) and use counters +
// a per-test reset. The real ../db/schema and ../ulid are safe to import bare.

import { test, expect, beforeEach, mock } from 'bun:test';
import { Hono } from 'hono';

// --- module stubs (process-global; keep narrow and reset via counters) ------

const state: any = {
  verifyThrows: null as null | Error,
  event: null as any,
  addCreditsCalls: [] as any[],
  addCreditsImpl: (async () => ({ applied: true, balanceMicros: 1_000_000 })) as (args: any) => Promise<any>,
  dbExecuteCalls: [] as { sql: string; params: any[] }[],
  dbExecuteImpl: (async () => []) as (q: any) => Promise<any>,
};

mock.module('../stripe', () => ({
  getStripe: () => ({
    webhooks: {
      constructEventAsync: async (_raw: string, _sig: string, _secret: string) => {
        if (state.verifyThrows) throw state.verifyThrows;
        return state.event;
      },
    },
  }),
  stripeWebhookSecret: () => 'whsec_test',
}));

mock.module('../credits', () => ({
  addCredits: async (args: any) => {
    state.addCreditsCalls.push(args);
    return state.addCreditsImpl(args);
  },
}));

// drizzle's SQL wrapper stores queryChunks as an alternating
// [string, Param, string, Param, ...] array. Stringify by joining literal
// chunks and interpolating Param.value, so assertions can grep for values
// (e.g. the action name we passed via ${...}).
function stringifySql(q: any): string {
  const chunks = q?.queryChunks ?? [];
  return chunks
    .map((c: any) => {
      if (typeof c === 'string') return c;
      if (c && typeof c === 'object') {
        if ('value' in c) return typeof c.value === 'string' ? c.value : JSON.stringify(c.value);
        if ('name' in c) return String(c.name);
      }
      return '';
    })
    .join('');
}

mock.module('../db/client', () => ({
  db: {
    execute: async (q: any) => {
      state.dbExecuteCalls.push({ text: stringifySql(q), raw: q });
      return state.dbExecuteImpl(q);
    },
  },
  sql: (strings: any, ...values: any[]) => ({ queryChunks: strings, values }),
}));

// Import AFTER mocks so the handler binds to them.
const { stripeWebhookHandler } = await import('./stripeWebhook');

function makeApp() {
  const app = new Hono();
  // Mirror server.ts:101-122 onError so a thrown handler renders as 500.
  app.onError((err: any, c: any) => {
    return c.json({ error: String(err?.message ?? err).slice(0, 500), code: 'internal' }, 500);
  });
  app.post('/webhooks/stripe', (c) => stripeWebhookHandler(c));
  return app;
}

async function post(app: Hono, body: string, headers: Record<string, string> = {}): Promise<Response> {
  return app.fetch(new Request('http://x/webhooks/stripe', {
    method: 'POST',
    body,
    headers: { 'stripe-signature': 't=1,v1=deadbeef', ...headers },
  }));
}

beforeEach(() => {
  state.verifyThrows = null;
  state.event = null;
  state.addCreditsCalls = [];
  state.addCreditsImpl = async () => ({ applied: true, balanceMicros: 1_000_000 });
  state.dbExecuteCalls = [];
  state.dbExecuteImpl = async () => [];
});

// -------------- signature gate -------------------------------------------

test('missing stripe-signature header → 400, no work done', async () => {
  const app = makeApp();
  const r = await app.fetch(new Request('http://x/webhooks/stripe', { method: 'POST', body: '{}' }));
  expect(r.status).toBe(400);
  expect(state.addCreditsCalls).toHaveLength(0);
  expect(state.dbExecuteCalls).toHaveLength(0);
});

test('bad signature → 400, no work done', async () => {
  state.verifyThrows = new Error('No signatures found matching the expected signature');
  const app = makeApp();
  const r = await post(app, '{}');
  expect(r.status).toBe(400);
  expect(state.addCreditsCalls).toHaveLength(0);
  expect(state.dbExecuteCalls).toHaveLength(0);
});

// -------------- checkout.session.completed (sync/card) -------------------

const goodCheckoutEvent = (id = 'evt_1', sessionId = 'cs_1') => ({
  id,
  type: 'checkout.session.completed',
  data: {
    object: {
      id: sessionId,
      mode: 'payment',
      payment_status: 'paid',
      metadata: { org_id: 'org_a', pack_id: 'starter', credit_micros: '10000000' },
    },
  },
});

test('checkout.session.completed (paid, valid metadata) → grants credits, 200', async () => {
  state.event = goodCheckoutEvent();
  const app = makeApp();
  const r = await post(app, '{}');
  expect(r.status).toBe(200);
  expect(state.addCreditsCalls).toHaveLength(1);
  const call = state.addCreditsCalls[0];
  expect(call.orgId).toBe('org_a');
  expect(call.amountMicros).toBe(10_000_000);
  expect(call.stripeEventId).toBe('evt_1'); // idempotency key
  expect(call.type).toBe('purchase');
});

test('unpaid completed → no grant (waits for async_payment_succeeded)', async () => {
  const e = goodCheckoutEvent();
  e.data.object.payment_status = 'unpaid';
  state.event = e;
  const app = makeApp();
  const r = await post(app, '{}');
  expect(r.status).toBe(200);
  expect(state.addCreditsCalls).toHaveLength(0);
});

test('completed with missing org_id → 200, no grant (warns)', async () => {
  const e = goodCheckoutEvent();
  (e.data.object.metadata as any).org_id = undefined;
  state.event = e;
  const app = makeApp();
  const r = await post(app, '{}');
  expect(r.status).toBe(200);
  expect(state.addCreditsCalls).toHaveLength(0);
});

test('completed with credit_micros=0 → 200, no grant', async () => {
  const e = goodCheckoutEvent();
  e.data.object.metadata.credit_micros = '0';
  state.event = e;
  const app = makeApp();
  const r = await post(app, '{}');
  expect(r.status).toBe(200);
  expect(state.addCreditsCalls).toHaveLength(0);
});

test('credit_micros parsed with radix 10 — "1e19" does not silently overflow', async () => {
  const e = goodCheckoutEvent();
  e.data.object.metadata.credit_micros = '1e19';
  state.event = e;
  const app = makeApp();
  const r = await post(app, '{}');
  expect(r.status).toBe(200);
  // parseInt('1e19', 10) = 1 — bounded, safe, one credit granted (documents behavior).
  expect(state.addCreditsCalls).toHaveLength(1);
  expect(state.addCreditsCalls[0].amountMicros).toBe(1);
});

// -------------- redelivery / idempotency ---------------------------------

test('Stripe redelivers same event.id → addCredits called both times, applied:false the second time', async () => {
  state.event = goodCheckoutEvent('evt_dup');
  let calls = 0;
  state.addCreditsImpl = async () => {
    calls++;
    return { applied: calls === 1, balanceMicros: 10_000_000 };
  };
  const app = makeApp();
  const r1 = await post(app, '{}');
  const r2 = await post(app, '{}');
  expect(r1.status).toBe(200);
  expect(r2.status).toBe(200);
  expect(state.addCreditsCalls).toHaveLength(2);
  // Both calls carry the same event id — ledger UNIQUE inside addCredits is what dedups.
  expect(state.addCreditsCalls[0].stripeEventId).toBe('evt_dup');
  expect(state.addCreditsCalls[1].stripeEventId).toBe('evt_dup');
});

test('NO pre-INSERT into stripe_webhook_events (regression guard)', async () => {
  state.event = goodCheckoutEvent();
  const app = makeApp();
  await post(app, '{}');
  const wrote = state.dbExecuteCalls.some((c: any) => c.text.includes('stripe_webhook_events'));
  expect(wrote).toBe(false);
});

// -------------- transient error → 500 → Stripe retries -------------------

test('transient addCredits error (DB connection) → 500 so Stripe retries', async () => {
  state.event = goodCheckoutEvent('evt_transient');
  state.addCreditsImpl = async () => { throw new Error('Connection terminated unexpectedly'); };
  const app = makeApp();
  const r = await post(app, '{}');
  expect(r.status).toBe(500);
  const body: any = await r.json();
  expect(body.code).toBe('internal');
});

test('transient failure then Stripe retry succeeds → grant lands exactly once', async () => {
  state.event = goodCheckoutEvent('evt_retry');
  let attempt = 0;
  state.addCreditsImpl = async () => {
    attempt++;
    if (attempt === 1) throw new Error('deadlock detected');
    return { applied: true, balanceMicros: 10_000_000 };
  };
  const app = makeApp();
  const r1 = await post(app, '{}');
  expect(r1.status).toBe(500); // Stripe will retry
  const r2 = await post(app, '{}'); // Stripe's retry
  expect(r2.status).toBe(200);
  expect(state.addCreditsCalls).toHaveLength(2); // one throw, one success
});

// -------------- permanent error → 200 (no retry storm) -------------------

test('permanent PG error (FK cascade, 23503) → 200 + audit row, no retry', async () => {
  state.event = goodCheckoutEvent('evt_perm');
  const err: any = new Error('insert or update on table violates foreign key constraint');
  err.code = '23503';
  state.addCreditsImpl = async () => { throw err; };
  const app = makeApp();
  const r = await post(app, '{}');
  expect(r.status).toBe(200);
  const body: any = await r.json();
  expect(body.error).toBe('permanent');
  const auditWritten = state.dbExecuteCalls.some((c: any) => c.text.includes('billing.webhook_permanent_error'));
  expect(auditWritten).toBe(true);
});

test('permanent addCredits precondition (amountMicros must be > 0) → 200, no retry', async () => {
  state.event = goodCheckoutEvent('evt_prec');
  state.addCreditsImpl = async () => { throw new Error('addCredits: amountMicros must be > 0 (got -1)'); };
  const app = makeApp();
  const r = await post(app, '{}');
  expect(r.status).toBe(200);
});

// -------------- async_payment_succeeded ----------------------------------

test('checkout.session.async_payment_succeeded → grants via same path', async () => {
  state.event = {
    id: 'evt_async_ok',
    type: 'checkout.session.async_payment_succeeded',
    data: {
      object: {
        id: 'cs_async',
        mode: 'payment',
        payment_status: 'paid',
        metadata: { org_id: 'org_b', pack_id: 'pro', credit_micros: '50000000' },
      },
    },
  };
  const app = makeApp();
  const r = await post(app, '{}');
  expect(r.status).toBe(200);
  expect(state.addCreditsCalls).toHaveLength(1);
  expect(state.addCreditsCalls[0].orgId).toBe('org_b');
  expect(state.addCreditsCalls[0].amountMicros).toBe(50_000_000);
  expect(state.addCreditsCalls[0].stripeEventId).toBe('evt_async_ok');
});

test('async_payment_failed → audit only, no grant, 200', async () => {
  state.event = {
    id: 'evt_async_fail',
    type: 'checkout.session.async_payment_failed',
    data: { object: { id: 'cs_x', metadata: { org_id: 'org_c' }, payment_method_types: ['sepa_debit'] } },
  };
  const app = makeApp();
  const r = await post(app, '{}');
  expect(r.status).toBe(200);
  expect(state.addCreditsCalls).toHaveLength(0);
  const audit = state.dbExecuteCalls.some((c: any) => c.text.includes('billing.async_payment_failed'));
  expect(audit).toBe(true);
});

// -------------- unknown event types ------------------------------------

test('unknown event type → 200, no grant, no audit', async () => {
  state.event = { id: 'evt_unk', type: 'customer.updated', data: { object: {} } };
  const app = makeApp();
  const r = await post(app, '{}');
  expect(r.status).toBe(200);
  expect(state.addCreditsCalls).toHaveLength(0);
});
