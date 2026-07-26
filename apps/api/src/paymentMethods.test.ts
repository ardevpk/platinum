// Saved cards — capture, upsert and removal.
//
// The properties worth guarding:
//   • card capture never throws. It runs AFTER the grant in the webhook, so a
//     Stripe hiccup here must not turn a webhook whose credit already landed into
//     an endless retry;
//   • no PAN / CVC ever reaches the INSERT — only brand/last4/expiry;
//   • the pm_ id is the dedup key and cannot cross tenants;
//   • removing the auto-topup card turns auto top-up OFF while PRESERVING the
//     threshold and amount, and says why. Silently re-pointing at some other card
//     would charge a card the customer never nominated.
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/paymentMethods.test.ts

import { test, expect, beforeEach, mock } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';

const dialect = new PgDialect();
const rendered = (q: any) => {
  try { return dialect.sqlToQuery(q); } catch { return { sql: String(q), params: [] as any[] }; }
};

const state: any = {
  queries: [] as { sql: string; params: any[] }[],
  handlers: [] as { match: string; rows: any[] }[],
  account: null as any,
  setPmCalls: [] as any[],
  setAutoTopupCalls: [] as any[],
  audits: [] as any[],
  piRetrieve: null as null | ((id: string, opts: any) => Promise<any>),
  detachCalls: [] as string[],
  detachImpl: null as null | ((id: string) => Promise<any>),
};

mock.module('./db/client', () => ({
  db: {
    execute: async (q: any) => {
      const r = rendered(q);
      state.queries.push(r);
      for (const h of state.handlers) if (r.sql.includes(h.match)) return h.rows;
      return [];
    },
  },
}));

// paymentMethods fires the tier evaluator after saving a card; stub it so the real
// engine (which imports addCredits from the mocked ./credits below) isn't loaded.
mock.module('./tierUpgrade', () => ({
  maybeEvaluateOrg: async () => {},
  grantCardMilestone: async () => {},
}));

mock.module('./credits', () => ({
  getAccount: async (orgId: string) => state.account ?? {
    orgId, balanceMicros: 0, autoTopupEnabled: false, autoTopupThresholdMicros: null,
    autoTopupAmountMicros: null, autoTopupPaymentMethodId: null,
    autoTopupSuspendedAt: null, autoTopupSuspendedReason: null, negativeSince: null,
  },
  setAutoTopup: async (...a: any[]) => { state.setAutoTopupCalls.push(a); },
  setAutoTopupPaymentMethod: async (...a: any[]) => { state.setPmCalls.push(a); },
}));

mock.module('./billingOrders', () => ({
  billingAudit: async (row: any) => { state.audits.push(row); },
}));

mock.module('./stripe', () => ({
  getStripe: () => ({
    paymentIntents: { retrieve: async (id: string, opts: any) => (state.piRetrieve ? state.piRetrieve(id, opts) : null) },
    paymentMethods: {
      detach: async (id: string) => {
        state.detachCalls.push(id);
        if (state.detachImpl) return state.detachImpl(id);
        return { id };
      },
    },
  }),
}));

const {
  listPaymentMethods, getPaymentMethod, getPaymentMethodById, hasSavedCard,
  recordPaymentMethod, captureCardFromCheckoutSession, detachPaymentMethod,
  markPaymentMethodGone, cardPublic,
} = await import('./paymentMethods');

const ROW = {
  id: 'pm_row1', org_id: 'org_a', stripe_payment_method_id: 'pm_stripe1', stripe_customer_id: 'cus_1',
  brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030, is_default: true,
  detached_at: null, created_at: new Date(),
};

const CARD = {
  id: 'pm_row1', orgId: 'org_a', stripePaymentMethodId: 'pm_stripe1', stripeCustomerId: 'cus_1',
  brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030, isDefault: true,
  detachedAt: null as Date | null, createdAt: new Date(),
};

beforeEach(() => {
  state.queries = [];
  state.handlers = [];
  state.account = null;
  state.setPmCalls = [];
  state.setAutoTopupCalls = [];
  state.audits = [];
  state.piRetrieve = null;
  state.detachCalls = [];
  state.detachImpl = null;
});

// ── reads ─────────────────────────────────────────────────────────────────

test('listPaymentMethods filters out detached rows and puts the default first', async () => {
  state.handlers = [{ match: 'FROM billing_payment_methods', rows: [ROW] }];
  const cards = await listPaymentMethods('org_a');
  expect(cards).toHaveLength(1);
  expect(cards[0].last4).toBe('4242');
  const q = state.queries[0];
  expect(q.sql).toContain('detached_at IS NULL');
  expect(q.sql).toContain('ORDER BY is_default DESC');
});

test('getPaymentMethod is org-scoped', async () => {
  state.handlers = [{ match: 'FROM billing_payment_methods', rows: [ROW] }];
  await getPaymentMethod('org_a', 'pm_row1');
  expect(state.queries[0].params).toEqual(['org_a', 'pm_row1']);
});

test('hasSavedCard is a bounded existence probe', async () => {
  state.handlers = [{ match: 'FROM billing_payment_methods', rows: [{ ok: 1 }] }];
  expect(await hasSavedCard('org_a')).toBe(true);
  expect(state.queries[0].sql).toContain('LIMIT 1');
  state.handlers = [];
  expect(await hasSavedCard('org_a')).toBe(false);
});

test('cardPublic never leaks the Stripe pm_ handle', () => {
  const pub = cardPublic(CARD)!;
  expect(pub).not.toHaveProperty('stripePaymentMethodId');
  expect(pub).not.toHaveProperty('stripeCustomerId');
  expect(Object.keys(pub).sort()).toEqual(['brand', 'created_at', 'exp_month', 'exp_year', 'id', 'is_default', 'last4']);
  expect(cardPublic(null)).toBeNull();
});

// ── upsert ────────────────────────────────────────────────────────────────

test('recordPaymentMethod writes ONLY card metadata — no PAN, no CVC, no token', async () => {
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [ROW] }];
  await recordPaymentMethod({
    orgId: 'org_a', stripePaymentMethodId: 'pm_stripe1', stripeCustomerId: 'cus_1',
    brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030,
    // Anything else a caller might hand us is simply not part of the signature.
  } as any);
  const q = state.queries[0];
  expect(q.sql).toContain('INSERT INTO billing_payment_methods');
  expect(q.sql).not.toMatch(/\bnumber\b|\bcvc\b|\bpan\b/i);
  expect(q.params).toEqual(expect.arrayContaining(['org_a', 'pm_stripe1', 'cus_1', 'visa', '4242', 12, 2030]));
});

test('recordPaymentMethod dedups on the pm_ id and REVIVES a previously removed card', async () => {
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [ROW] }];
  await recordPaymentMethod({ orgId: 'org_a', stripePaymentMethodId: 'pm_stripe1', stripeCustomerId: 'cus_1' });
  const q = state.queries[0];
  expect(q.sql).toContain('ON CONFLICT (stripe_payment_method_id) DO UPDATE');
  expect(q.sql).toContain('detached_at = NULL');
});

test('is_default is computed as "the org has no other active card"', async () => {
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [ROW] }];
  await recordPaymentMethod({ orgId: 'org_a', stripePaymentMethodId: 'pm_stripe1', stripeCustomerId: 'cus_1' });
  expect(state.queries[0].sql).toContain('NOT EXISTS');
  // The new default demotes the others, so exactly one survives even if two
  // concurrent checkouts both saw NOT EXISTS as true.
  expect(state.queries[1].sql).toContain('SET is_default = false');
});

test('a pm_ id already owned by ANOTHER org is REFUSED, not silently rewritten', async () => {
  // The ON CONFLICT ... WHERE org_id = EXCLUDED.org_id matches nothing → no row back.
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [] }];
  await expect(recordPaymentMethod({ orgId: 'org_evil', stripePaymentMethodId: 'pm_stripe1', stripeCustomerId: 'cus_9' }))
    .rejects.toThrow(/cross-tenant/);
  expect(state.queries[0].sql).toContain('billing_payment_methods.org_id = EXCLUDED.org_id');
});

test('garbage brand/expiry values are normalised to NULL instead of poisoning the row', async () => {
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [ROW] }];
  await recordPaymentMethod({
    orgId: 'org_a', stripePaymentMethodId: 'pm_x', stripeCustomerId: 'cus_1',
    brand: 'x'.repeat(500), last4: '', expMonth: 1.5 as any, expYear: NaN as any,
  });
  const p = state.queries[0].params;
  expect(p).toContain(null);
  expect(p).not.toContain(1.5);
  expect(p.some((v: any) => typeof v === 'string' && v.length > 64)).toBe(false);
});

// ── capture from a completed checkout ─────────────────────────────────────

test('capture retrieves the PI with the payment method expanded and stores the card', async () => {
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [ROW] }];
  state.piRetrieve = async (id: string, opts: any) => {
    expect(id).toBe('pi_1');
    expect(opts.expand).toContain('payment_method');
    return { id, customer: 'cus_1', payment_method: { id: 'pm_stripe1', type: 'card', card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030 } } };
  };
  const saved = await captureCardFromCheckoutSession({ id: 'cs_1', metadata: { org_id: 'org_a' }, payment_intent: 'pi_1' });
  expect(saved?.id).toBe('pm_row1');
  // Nothing was pointed at yet, so auto top-up gets wired to the new card.
  expect(state.setPmCalls).toEqual([['org_a', 'pm_row1']]);
});

test('capture does NOT re-point an EXISTING auto-topup selection', async () => {
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [ROW] }];
  state.account = { orgId: 'org_a', autoTopupPaymentMethodId: 'pm_chosen', autoTopupEnabled: true, autoTopupThresholdMicros: 1, autoTopupAmountMicros: 1 };
  state.piRetrieve = async (id: string) => ({ id, customer: 'cus_1', payment_method: { id: 'pm_stripe1', type: 'card', card: { brand: 'visa', last4: '4242' } } });
  await captureCardFromCheckoutSession({ id: 'cs_1', metadata: { org_id: 'org_a' }, payment_intent: 'pi_1' });
  expect(state.setPmCalls).toHaveLength(0);
});

test('capture skips a NON-card payment method (the sweep can only charge cards)', async () => {
  state.piRetrieve = async (id: string) => ({ id, customer: 'cus_1', payment_method: { id: 'pm_sepa', type: 'sepa_debit' } });
  const saved = await captureCardFromCheckoutSession({ id: 'cs_1', metadata: { org_id: 'org_a' }, payment_intent: 'pi_1' });
  expect(saved).toBeNull();
  expect(state.queries.some((q: any) => q.sql.includes('INSERT INTO billing_payment_methods'))).toBe(false);
});

test('capture is a no-op without an org or a PaymentIntent', async () => {
  expect(await captureCardFromCheckoutSession({ id: 'cs_1', metadata: {} })).toBeNull();
  expect(await captureCardFromCheckoutSession({ id: 'cs_1', metadata: { org_id: 'org_a' } })).toBeNull();
  expect(state.queries).toHaveLength(0);
});

test('capture NEVER throws — a failure here must not retry a webhook whose grant landed', async () => {
  state.piRetrieve = async () => { throw new Error('Stripe timeout'); };
  const saved = await captureCardFromCheckoutSession({ id: 'cs_1', metadata: { org_id: 'org_a' }, payment_intent: 'pi_1' });
  expect(saved).toBeNull();
  expect(state.audits.map((a: any) => a.action)).toContain('billing.card_capture_failed');
});

test('capture tolerates a PI where the payment method is only an id (no expansion)', async () => {
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [ROW] }];
  state.piRetrieve = async (id: string) => ({ id, customer: 'cus_1', payment_method: 'pm_stripe1' });
  const saved = await captureCardFromCheckoutSession({ id: 'cs_1', metadata: { org_id: 'org_a' }, payment_intent: 'pi_1' });
  expect(saved?.id).toBe('pm_row1');
});

// ── removal ───────────────────────────────────────────────────────────────

test('detach removes at Stripe, soft-detaches the row, and audits', async () => {
  const r = await detachPaymentMethod('org_a', CARD);
  expect(state.detachCalls).toEqual(['pm_stripe1']);
  const upd = state.queries.find((q: any) => q.sql.includes('detached_at = COALESCE'))!;
  expect(upd.sql).toContain('is_default = false');
  expect(upd.params).toEqual(['pm_row1', 'org_a']);
  expect(r.autoTopupDisabled).toBe(false);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.payment_method_detached');
});

test('the row is SOFT-detached, never deleted (a historical attempt must still resolve)', async () => {
  await detachPaymentMethod('org_a', CARD);
  const all = state.queries.map((q: any) => q.sql).join('\n');
  expect(all).not.toContain('DELETE FROM billing_payment_methods');
});

test('removing the AUTO-TOPUP card turns auto top-up off and PRESERVES threshold + amount', async () => {
  state.account = {
    orgId: 'org_a', autoTopupPaymentMethodId: 'pm_row1', autoTopupEnabled: true,
    autoTopupThresholdMicros: 10_000_000, autoTopupAmountMicros: 50_000_000,
  };
  const r = await detachPaymentMethod('org_a', CARD);
  expect(state.setPmCalls).toEqual([['org_a', null]]);
  // enabled=false, but the numbers survive so re-adding a card restores the setup.
  expect(state.setAutoTopupCalls).toEqual([['org_a', false, 10_000_000, 50_000_000]]);
  expect(r.autoTopupDisabled).toBe(true);
  expect(r.reason).toContain('auto top-up was turned off');
});

test('auto top-up is NOT silently re-pointed at another saved card', async () => {
  state.account = { orgId: 'org_a', autoTopupPaymentMethodId: 'pm_row1', autoTopupEnabled: true, autoTopupThresholdMicros: 1, autoTopupAmountMicros: 1 };
  await detachPaymentMethod('org_a', CARD);
  // The ONLY pointer write is the clear. Charging a card the customer never
  // nominated for recurring use is worse than switching the feature off.
  expect(state.setPmCalls).toEqual([['org_a', null]]);
});

test('removing a card that auto top-up merely POINTED at (disabled) reports it without disabling', async () => {
  state.account = { orgId: 'org_a', autoTopupPaymentMethodId: 'pm_row1', autoTopupEnabled: false, autoTopupThresholdMicros: 1, autoTopupAmountMicros: 1 };
  const r = await detachPaymentMethod('org_a', CARD);
  expect(r.autoTopupDisabled).toBe(false);
  expect(r.reason).toContain('no card');
  expect(state.setAutoTopupCalls).toHaveLength(0);
});

test('a card already gone at Stripe (resource_missing) still detaches locally', async () => {
  state.detachImpl = async () => { const e: any = new Error('No such PaymentMethod'); e.code = 'resource_missing'; throw e; };
  const r = await detachPaymentMethod('org_a', CARD);
  expect(r.alreadyGoneAtStripe).toBe(true);
  expect(state.queries.some((q: any) => q.sql.includes('detached_at = COALESCE'))).toBe(true);
});

test('any OTHER Stripe error aborts the detach (the local row must not diverge silently)', async () => {
  state.detachImpl = async () => { const e: any = new Error('rate limited'); e.code = 'rate_limit'; throw e; };
  await expect(detachPaymentMethod('org_a', CARD)).rejects.toThrow('rate limited');
  expect(state.queries).toHaveLength(0);
});

test('removing the default promotes a remaining card so the org is never default-less', async () => {
  await detachPaymentMethod('org_a', CARD);
  expect(state.queries.some((q: any) => q.sql.includes('SET is_default = true'))).toBe(true);
});

test('removing a non-default card does not touch defaults', async () => {
  await detachPaymentMethod('org_a', { ...CARD, isDefault: false });
  expect(state.queries.some((q: any) => q.sql.includes('SET is_default = true'))).toBe(false);
});

test('markPaymentMethodGone detaches without any Stripe round-trip', async () => {
  await markPaymentMethodGone('pm_row1');
  expect(state.detachCalls).toHaveLength(0);
  expect(state.queries[0].sql).toContain('detached_at = COALESCE');
});

test('getPaymentMethodById is NOT org-filtered (the sweep already trusts its source row)', async () => {
  state.handlers = [{ match: 'FROM billing_payment_methods', rows: [ROW] }];
  const c = await getPaymentMethodById('pm_row1');
  expect(c!.orgId).toBe('org_a');            // caller asserts the pairing
  expect(state.queries[0].params).toEqual(['pm_row1']);
});
