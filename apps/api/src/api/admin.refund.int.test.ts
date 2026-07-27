// Operator-issued refunds, end to end, against a REAL Postgres.
//
// The only stub is the Stripe SDK, which cannot be reached from a test. Every
// other layer is the production one: the Hono route, the claim table's UNIQUE,
// the real handleRefund() clawback, the real credit_ledger and credit_accounts.
// That is deliberate — the guarantees this endpoint sells are all guarantees
// about STATE (a claim row that already exists, a ledger key already burnt, a
// balance that already moved), and a mocked DB asserts none of them.
//
// What is pinned:
//   • a non-admin credential cannot reach any of it;
//   • the refundable ceiling comes from STRIPE, not from our own subtraction —
//     over-refunding is refused even when our ledger says there is room;
//   • the SAME idempotency key twice issues exactly ONE Stripe refund, and the
//     second call reports applied:false instead of a second clawback;
//   • the key reaches Stripe as ITS idempotency key (the layer that stops a
//     retry after a lost response);
//   • a succeeded refund lands the credit clawback INLINE via the shared
//     handleRefund path, so the endpoint does not depend on webhook delivery;
//   • a Stripe failure marks the claim 'failed' and never moves the ledger;
//   • the consequences panel reports the auto-top-up re-charge risk, and the
//     suspend flag actually trips the breaker.
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/api/admin.refund.int.test.ts

import { expect, beforeAll, afterAll, beforeEach, mock } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';

// ── Stripe stub ───────────────────────────────────────────────────────────
// Shaped like the real objects the refund path reads. `refundsCreated` is the
// assertion surface for the property that matters most: how many refunds were
// actually issued, and with what idempotency key.
const stripeState = {
  amountReceived: 50_000,
  amountRefunded: 0,
  createThrows: null as null | { message: string; code?: string },
  refundStatus: 'succeeded' as string,
  refundsCreated: [] as Array<{ params: any; options: any }>,
  // Stripe's own idempotency behaviour: the same key returns the ORIGINAL
  // refund instead of creating a second one. Modelled here because the endpoint
  // depends on it as its second line of defence.
  byKey: new Map<string, any>(),
};

let refundSeq = 0;

mock.module('../stripe', () => ({
  getStripe: () => ({
    paymentIntents: {
      retrieve: async (id: string) => ({
        id, status: 'succeeded', currency: 'usd',
        amount: stripeState.amountReceived,
        amount_received: stripeState.amountReceived,
        customer: null, metadata: {},
        latest_charge: {
          id: 'ch_' + id, amount: stripeState.amountReceived,
          amount_captured: stripeState.amountReceived,
          amount_refunded: stripeState.amountRefunded,
          currency: 'usd', disputed: false, payment_intent: id, customer: null, metadata: {},
        },
      }),
    },
    charges: {
      retrieve: async (id: string) => ({
        id, payment_intent: String(id).replace(/^ch_/, ''), customer: null, metadata: {},
        amount: stripeState.amountReceived, amount_captured: stripeState.amountReceived, currency: 'usd',
      }),
    },
    checkout: { sessions: { list: async () => ({ data: [] }), retrieve: async (id: string) => ({ id }) } },
    refunds: {
      list: async () => ({ data: [] }),
      create: async (params: any, options: any) => {
        if (stripeState.createThrows) {
          const e: any = new Error(stripeState.createThrows.message);
          e.code = stripeState.createThrows.code ?? 'card_error';
          throw e;
        }
        const key = options?.idempotencyKey;
        // Stripe replays, it does not re-create.
        if (key && stripeState.byKey.has(key)) return stripeState.byKey.get(key);
        stripeState.refundsCreated.push({ params, options });
        const refund = {
          id: `re_test_${++refundSeq}`,
          status: stripeState.refundStatus,
          amount: params.amount,
          currency: 'usd',
          charge: 'ch_' + params.payment_intent,
          payment_intent: params.payment_intent,
          reason: params.reason ?? null,
          metadata: params.metadata ?? {},
        };
        if (key) stripeState.byKey.set(key, refund);
        stripeState.amountRefunded += params.amount;
        return refund;
      },
    },
  }),
  stripeWebhookSecret: () => 'whsec_test',
  billingConfigured: () => true,
}));

const { paymentsAdminRoute } = await import('./paymentsAdmin');

let pg: ReturnType<typeof postgres> | null = null;
const ORGS: string[] = [];
const RUN = `${process.pid}${Date.now().toString(36)}`;
let seq = 0;
const uid = (p: string) => `${p}_${RUN}_${seq++}`;

/** The app under test, with a pluggable auth identity. */
const appAs = (auth: any) => {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', auth); await next(); });
  app.route('/internal/admin', paymentsAdminRoute);
  return app;
};
const admin = appAs({ role: 'admin', userId: 'usr_admin_test' });

const post = async (app: any, path: string, body: any) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeAll(async () => { if (DB_READY) pg = intPg(); });

afterAll(async () => {
  if (!pg) return;
  for (const org of ORGS) {
    await pg`DELETE FROM audit_events WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

beforeEach(() => {
  stripeState.amountReceived = 50_000;
  stripeState.amountRefunded = 0;
  stripeState.createThrows = null;
  stripeState.refundStatus = 'succeeded';
  stripeState.refundsCreated = [];
  stripeState.byKey.clear();
});

/** An org holding one $500 purchase that granted $600 of credit. */
async function seedPurchase(opts: { cashCents?: number; creditMicros?: number } = {}) {
  const org = await makeOrg(pg!);
  ORGS.push(org);
  const pi = uid('pi_adm');
  const cash = opts.cashCents ?? 50_000;
  const credit = opts.creditMicros ?? 600_000_000;
  await pg!`INSERT INTO credit_accounts (org_id, balance_micros, updated_at) VALUES (${org}, ${credit}, now())`;
  await pg!`
    INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type, description,
                               idempotency_key, external_ref, cash_delta_cents, metadata, created_at)
    VALUES (${uid('cl')}, ${org}, ${credit}, ${credit}, 'purchase', 'Credit purchase',
            ${uid('evt')}, ${pi}, ${cash}, ${pg!.json({ payment_intent: pi })}, now())`;
  return { org, pi, cash, credit };
}

const balance = async (org: string): Promise<number> => {
  const [row] = await pg!`SELECT balance_micros FROM credit_accounts WHERE org_id = ${org}`;
  return row ? Number(row.balance_micros) : 0;
};

const requests = async (pi: string): Promise<any[]> =>
  pg!`SELECT * FROM billing_refund_requests WHERE payment_intent_id = ${pi} ORDER BY created_at`;

// ── authorization ─────────────────────────────────────────────────────────

dbTest('a non-admin credential cannot list, read, or refund', async () => {
  const { pi } = await seedPurchase();
  for (const auth of [{ role: 'host' }, { role: 'user', userId: 'usr_x' }, {}]) {
    const app = appAs(auth);
    expect((await app.request('/internal/admin/payments')).status).toBe(403);
    expect((await app.request(`/internal/admin/payments/${pi}`)).status).toBe(403);
    const r = await post(app, `/internal/admin/payments/${pi}/refund`,
      { reason: 'test', idempotency_key: 'k1' });
    expect(r.status).toBe(403);
  }
  // Nothing was claimed on any of those rejected calls.
  expect((await requests(pi)).length).toBe(0);
});

// ── validation ────────────────────────────────────────────────────────────

dbTest('a refund without a reason or without a key is refused before Stripe', async () => {
  const { pi } = await seedPurchase();
  const noReason = await post(admin, `/internal/admin/payments/${pi}/refund`, { idempotency_key: 'k' });
  expect(noReason.status).toBe(400);
  const noKey = await post(admin, `/internal/admin/payments/${pi}/refund`, { reason: 'duplicate charge' });
  expect(noKey.status).toBe(400);
  expect((await noKey.json() as any).error).toContain('idempotency_key is required');
  // The whole point of validating first: no Stripe call, no claim row.
  expect(stripeState.refundsCreated.length).toBe(0);
  expect((await requests(pi)).length).toBe(0);
});

dbTest('a payment we never recorded is refused with a pointer to the dashboard', async () => {
  const r = await post(admin, '/internal/admin/payments/pi_never_seen/refund',
    { reason: 'support request', idempotency_key: 'k' });
  expect(r.status).toBe(404);
  const body = await r.json() as any;
  expect(body.code).toBe('payment_not_found');
  expect(body.error).toContain('Stripe dashboard');
});

dbTest('the refundable ceiling comes from STRIPE, not from our ledger', async () => {
  const { pi } = await seedPurchase();
  // Our ledger says $500 was collected and nothing clawed back. Stripe says $450
  // of it is already refunded — a dashboard refund whose webhook never landed.
  // Trusting our own subtraction here is how you refund the same money twice.
  stripeState.amountRefunded = 45_000;
  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'support request', idempotency_key: 'over' });
  expect(r.status).toBe(409);
  const body = await r.json() as any;
  expect(body.code).toBe('amount_exceeds_refundable');
  expect(body.error).toContain('5000');            // 50000 − 45000 still refundable
  expect(stripeState.refundsCreated.length).toBe(0);
});

dbTest('a payment with nothing left to refund is refused, not silently zero-refunded', async () => {
  const { pi } = await seedPurchase();
  stripeState.amountRefunded = 50_000;
  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { reason: 'support request', idempotency_key: 'exhausted' });
  expect(r.status).toBe(409);
  expect((await r.json() as any).code).toBe('nothing_refundable');
  expect(stripeState.refundsCreated.length).toBe(0);
});

// ── the happy path, all the way into the ledger ───────────────────────────

dbTest('a full refund claws the WHOLE grant back — bonus included — via the shared handler', async () => {
  const { org, pi } = await seedPurchase();          // $500 cash → $600 credit
  expect(await balance(org)).toBe(600_000_000);

  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { reason: 'customer asked to cancel', stripe_reason: 'requested_by_customer', idempotency_key: 'full-1' });
  expect(r.status).toBe(200);
  const body = await r.json() as any;
  expect(body.applied).toBe(true);
  expect(body.state).toBe('succeeded');
  expect(body.amount_cents).toBe(50_000);            // omitted amount == everything refundable
  expect(body.clawback.applied).toBe(true);
  expect(body.clawback.error).toBeNull();

  // THE assertion. The refund returned $500 of CASH; the ledger holds CREDIT, and
  // the bonus pack means those are different quantities. Reversing the cash would
  // leave $100 of free credit behind.
  expect(await balance(org)).toBe(0);
  const [claw] = await pg!`SELECT amount_micros, type, cash_delta_cents FROM credit_ledger
                            WHERE org_id = ${org} AND type = 'refund'`;
  expect(Number(claw.amount_micros)).toBe(-600_000_000);
  expect(Number(claw.cash_delta_cents)).toBe(-50_000);

  // The claim row records the outcome, not just the intent.
  const [req] = await requests(pi);
  expect(req.state).toBe('succeeded');
  expect(req.stripe_refund_id).toBe(body.refund_id);
  expect(req.reason).toBe('customer asked to cancel');
  expect(req.stripe_reason).toBe('requested_by_customer');
});

dbTest('a partial refund takes only its proportional share of the grant', async () => {
  const { org, pi } = await seedPurchase();          // $500 → $600
  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 250, reason: 'half back', idempotency_key: 'half-1' });
  expect(r.status).toBe(200);
  // Half the cash reverses half the CREDIT, not half the cash.
  expect(await balance(org)).toBe(300_000_000);
  expect((await r.json() as any).amount_cents).toBe(25_000);
});

// ── idempotency, the property this endpoint is built around ───────────────

dbTest('the same key twice issues exactly ONE refund and one clawback', async () => {
  const { org, pi } = await seedPurchase();
  const body = { amount_usd: 100, reason: 'double-click', idempotency_key: 'dup-1' };

  const first = await post(admin, `/internal/admin/payments/${pi}/refund`, body);
  expect(first.status).toBe(200);
  expect((await first.json() as any).applied).toBe(true);
  const afterFirst = await balance(org);

  const second = await post(admin, `/internal/admin/payments/${pi}/refund`, body);
  expect(second.status).toBe(200);
  const b2 = await second.json() as any;
  // applied:false means the claim row already existed — this call did NOT reach
  // Stripe and did NOT move the ledger.
  expect(b2.applied).toBe(false);
  expect(b2.message).toContain('already requested');

  expect(stripeState.refundsCreated.length).toBe(1);
  expect((await requests(pi)).length).toBe(1);
  expect(await balance(org)).toBe(afterFirst);
});

dbTest('the key reaches Stripe as ITS idempotency key, namespaced per payment', async () => {
  const { pi } = await seedPurchase();
  await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 10, reason: 'key check', idempotency_key: 'abc' });
  const call = stripeState.refundsCreated[0];
  // Namespaced by PAYMENT: the same raw key against a different charge must be a
  // different refund, not a collision that silently no-ops the second one.
  expect(call.options.idempotencyKey).toBe(`refund:${pi}:abc`);
  expect(call.params.payment_intent).toBe(pi);
});

dbTest('an Idempotency-Key header is accepted and beats the body field', async () => {
  const { pi } = await seedPurchase();
  const r = await admin.request(`/internal/admin/payments/${pi}/refund`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'Idempotency-Key': 'from-header' },
    body: JSON.stringify({ amount_usd: 10, reason: 'header key', idempotency_key: 'from-body' }),
  });
  expect(r.status).toBe(200);
  expect(stripeState.refundsCreated[0].options.idempotencyKey).toBe(`refund:${pi}:from-header`);
});

// ── failure handling ──────────────────────────────────────────────────────

dbTest('a Stripe failure marks the claim failed and never moves the ledger', async () => {
  const { org, pi } = await seedPurchase();
  stripeState.createThrows = { message: 'charge_already_refunded', code: 'charge_already_refunded' };

  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'will fail', idempotency_key: 'fail-1' });
  expect(r.status).toBe(502);
  expect((await r.json() as any).code).toBe('stripe_refund_failed');

  expect(await balance(org)).toBe(600_000_000);      // untouched
  const [req] = await requests(pi);
  expect(req.state).toBe('failed');
  expect(req.failure_code).toBe('charge_already_refunded');
  expect(req.stripe_refund_id).toBeNull();
});

dbTest('a PENDING refund records the request but defers the clawback to settlement', async () => {
  const { org, pi } = await seedPurchase();
  stripeState.refundStatus = 'pending';
  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'slow rail', idempotency_key: 'pending-1' });
  expect(r.status).toBe(200);
  const body = await r.json() as any;
  expect(body.state).toBe('pending');
  expect(body.clawback.applied).toBe(false);
  // Money the customer has not received back must not be taken from their wallet.
  expect(await balance(org)).toBe(600_000_000);
  expect((await requests(pi))[0].state).toBe('pending');
});

// ── the consequences panel ────────────────────────────────────────────────

dbTest('the response reports the auto-top-up re-charge risk a refund creates', async () => {
  const { org, pi } = await seedPurchase({ cashCents: 5_500, creditMicros: 55_000_000 });
  // Armed, with a card, threshold above what the balance will be post-refund.
  await pg!`UPDATE credit_accounts
               SET auto_topup_enabled = true, auto_topup_threshold_micros = 50000000,
                   auto_topup_amount_micros = 50000000, auto_topup_payment_method_id = 'pm_x'
             WHERE org_id = ${org}`;

  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { reason: 'refund a top-up', idempotency_key: 'topup-risk' });
  expect(r.status).toBe(200);
  const body = await r.json() as any;
  expect(body.consequences.balance_micros).toBe(0);
  // THE warning. The org is armed, has a card, and is now under its threshold —
  // a charge waiting to happen. `will_recharge` also requires the fleet flag
  // (off by default, and off in this test env), so the org-level risk is
  // reported SEPARATELY: reporting only the flag-gated answer would tell an
  // operator "no re-charge" about an org that gets charged the day someone
  // flips flags.auto_topup on.
  const at = body.consequences.auto_topup;
  expect(at.armed).toBe(true);
  expect(at.below_threshold).toBe(true);
  expect(at.would_recharge_if_enabled).toBe(true);
  expect(at.feature_enabled).toBe(false);
  expect(at.will_recharge).toBe(false);
  expect(at.note).toContain('fleet-wide flag');
  expect(body.auto_topup_suspended).toBe(false);
});

dbTest('an org that is not armed reports WHY, not a bare false', async () => {
  const { org, pi } = await seedPurchase({ cashCents: 5_500, creditMicros: 55_000_000 });
  // Opted in and under threshold, but with no card selected: the sweep has
  // nothing to charge. An operator needs the reason, not just the verdict.
  await pg!`UPDATE credit_accounts
               SET auto_topup_enabled = true, auto_topup_threshold_micros = 50000000,
                   auto_topup_amount_micros = 50000000, auto_topup_payment_method_id = NULL
             WHERE org_id = ${org}`;
  const body = await (await post(admin, `/internal/admin/payments/${pi}/refund`,
    { reason: 'no card', idempotency_key: 'nocard' })).json() as any;
  const at = body.consequences.auto_topup;
  expect(at.armed).toBe(false);
  expect(at.would_recharge_if_enabled).toBe(false);
  expect(at.note).toContain('no card');
});

dbTest('suspend_auto_topup trips the breaker in the same gesture', async () => {
  const { org, pi } = await seedPurchase({ cashCents: 5_500, creditMicros: 55_000_000 });
  await pg!`UPDATE credit_accounts
               SET auto_topup_enabled = true, auto_topup_threshold_micros = 50000000,
                   auto_topup_amount_micros = 50000000, auto_topup_payment_method_id = 'pm_x'
             WHERE org_id = ${org}`;

  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { reason: 'refund a top-up', idempotency_key: 'topup-suspend', suspend_auto_topup: true });
  const body = await r.json() as any;
  expect(body.auto_topup_suspended).toBe(true);
  expect(body.consequences.auto_topup.suspended).toBe(true);
  expect(body.consequences.auto_topup.armed).toBe(false);
  expect(body.consequences.auto_topup.would_recharge_if_enabled).toBe(false);
  expect(body.consequences.auto_topup.will_recharge).toBe(false);
  // Suspension leaves the SETTINGS intact, so resuming restores the exact prior
  // behaviour with no state to reconstruct.
  const [acct] = await pg!`SELECT auto_topup_enabled, auto_topup_threshold_micros, auto_topup_suspended_at
                             FROM credit_accounts WHERE org_id = ${org}`;
  expect(acct.auto_topup_enabled).toBe(true);
  expect(Number(acct.auto_topup_threshold_micros)).toBe(50_000_000);
  expect(acct.auto_topup_suspended_at).not.toBeNull();

  // …and the resume endpoint re-arms it.
  const resumed = await post(admin, `/internal/admin/orgs/${org}/auto-topup/resume`, {});
  expect(resumed.status).toBe(200);
  expect((await resumed.json() as any).consequences.auto_topup.suspended).toBe(false);
});

// ── the detail view ───────────────────────────────────────────────────────

dbTest('the detail view surfaces Stripe drift our ledger cannot see', async () => {
  const { pi } = await seedPurchase();
  // A refund issued in the Stripe dashboard whose webhook never arrived: Stripe
  // knows, our ledger does not. Before this view that stayed invisible until
  // someone reconciled the books by hand.
  stripeState.amountRefunded = 12_345;

  const r = await admin.request(`/internal/admin/payments/${pi}`);
  expect(r.status).toBe(200);
  const body = await r.json() as any;
  expect(body.drift).toBeTruthy();
  expect(body.drift.stripe_refunded_cents).toBe(12_345);
  expect(body.drift.local_refunded_cents).toBe(0);
  expect(body.drift.delta_cents).toBe(12_345);
  expect(body.stripe.refundable_cents).toBe(50_000 - 12_345);
});

dbTest('no drift is reported when Stripe and the ledger agree', async () => {
  const { pi } = await seedPurchase();
  await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'agreed', idempotency_key: 'agree-1' });
  const body = await (await admin.request(`/internal/admin/payments/${pi}`)).json() as any;
  expect(body.drift).toBeNull();
  expect(body.payment.refunded_cents).toBe(10_000);
  expect(body.refund_requests.length).toBe(1);
});
