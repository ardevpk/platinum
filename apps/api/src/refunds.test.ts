// Refunds and disputes — the clawback properties.
//
// The four that matter:
//   • a PARTIAL refund claws back only its own portion, never the whole charge;
//   • only status === 'succeeded' moves money (a pending or failed refund never
//     reached the customer, so clawing it back would take money they still hold);
//   • withdrawn + reinstated NET TO ZERO, via two DISTINCT idempotency keys — one
//     shared key would make the reinstatement a silent no-op and leave a customer
//     who WON their dispute permanently short;
//   • a refund arriving BEFORE its purchase grant THROWS so Stripe retries. Acking
//     it would drop the clawback forever, which is the default failure mode of
//     every "log and return 200" webhook.
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/refunds.test.ts

import { test, expect, beforeEach, mock } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';

const dialect = new PgDialect();
const rendered = (q: any) => {
  try { return dialect.sqlToQuery(q); } catch { return { sql: String(q), params: [] as any[] }; }
};

// Comfortably larger than any refund amount exercised below ($50 max pre-clamp),
// so tests that never touch `state.granted` keep exercising the unclamped path
// they were written against.
const DEFAULT_GRANTED_MICROS = 10_000_000_000;

const state: any = {
  queries: [] as { sql: string; params: any[] }[],
  handlers: [] as { match: string; rows: any[] }[],
  adjustCalls: [] as any[],
  audits: [] as any[],
  order: null as any,
  markCalls: [] as any[],
  chargeRetrieve: null as null | ((id: string) => Promise<any>),
  piRetrieve: null as null | ((id: string) => Promise<any>),
  sessionList: null as null | ((args: any) => Promise<any>),
  // false => this dispute has NO recorded withdrawal, so a reinstate must refuse.
  withdrawalRecorded: true as boolean,
  // Per-test override for grantedMicrosFor's SUM query. null = DEFAULT_GRANTED_MICROS.
  granted: null as null | number,
};

mock.module('./db/client', () => ({
  db: {
    execute: async (q: any) => {
      const r = rendered(q);
      state.queries.push(r);
      // grantedMicrosFor's aggregate — matched independently of `state.handlers`
      // (whitespace in the template makes a single-line `.includes` match brittle,
      // and this query must answer for every refund test, not just the ones that
      // opt into a handler for it).
      const sql = r.sql.toLowerCase();
      // A reinstatement may only credit when this dispute actually withdrew funds
      // first, otherwise a lone/redelivered funds_reinstated mints credit from
      // nothing. Default to "withdrawal on record" so the normal dispute tests
      // exercise the money path; set state.withdrawalRecorded = false to drive the
      // unmatched case. Matched on the COLUMN, not the key text: the key is bound
      // as a parameter, so ':withdrawn' never appears in the rendered SQL.
      if (sql.includes('credit_ledger') && sql.includes('idempotency_key')) {
        return state.withdrawalRecorded === false ? [] : [{ '?column?': 1 }];
      }
      if (sql.includes('credit_ledger') && sql.includes('external_ref') && sql.includes('sum(amount_micros')) {
        return [{ net: state.granted ?? DEFAULT_GRANTED_MICROS }];
      }
      for (const h of state.handlers) if (r.sql.includes(h.match)) return h.rows;
      return [];
    },
  },
}));

mock.module('./credits', () => ({
  applyCreditAdjustment: async (a: any) => {
    state.adjustCalls.push(a);
    return { applied: true, balanceMicros: -1234, ledgerId: 'cl_x' };
  },
}));

mock.module('./billingOrders', () => ({
  billingAudit: async (row: any) => { state.audits.push(row); },
  getOrderBySession: async (id: string) => (state.order?.stripeSessionId === id ? state.order : null),
  markOrderState: async (id: string, s: string) => { state.markCalls.push([id, s]); return true; },
}));

mock.module('./stripe', () => ({
  getStripe: () => ({
    charges: { retrieve: async (id: string) => (state.chargeRetrieve ? state.chargeRetrieve(id) : { id, payment_intent: null, customer: null, metadata: {} }) },
    paymentIntents: { retrieve: async (id: string) => (state.piRetrieve ? state.piRetrieve(id) : { id, customer: null, metadata: {} }) },
    checkout: { sessions: { list: async (a: any) => (state.sessionList ? state.sessionList(a) : { data: [] }) } },
  }),
}));

const {
  handleRefund, handleDisputeCreated, handleDisputeFundsWithdrawn,
  handleDisputeFundsReinstated, handleDisputeClosed, resolveOrgForCharge, UnresolvedChargeError,
} = await import('./refunds');

beforeEach(() => {
  state.queries = [];
  state.handlers = [];
  state.adjustCalls = [];
  state.audits = [];
  state.order = null;
  state.markCalls = [];
  state.chargeRetrieve = null;
  state.piRetrieve = null;
  state.sessionList = null;
  state.granted = null;
  state.withdrawalRecorded = true;
});

/** Resolve org_a the cheapest way: a ledger row already references the PI. */
function resolvableViaLedger(pi = 'pi_1') {
  state.handlers = [{ match: 'FROM credit_ledger WHERE external_ref', rows: [{ org_id: 'org_a' }] }];
  state.chargeRetrieve = async (id: string) => ({ id, payment_intent: pi, customer: 'cus_1', metadata: {} });
}

const refundEvent = (over: any = {}, type = 'refund.created', evtId = 'evt_r1') => ({
  id: evtId, type,
  data: { object: { id: 're_1', status: 'succeeded', amount: 5000, currency: 'usd', charge: 'ch_1', payment_intent: 'pi_1', reason: 'requested_by_customer', ...over } },
});

const disputeEvent = (type: string, over: any = {}, evtId = 'evt_d1') => ({
  id: evtId, type,
  data: { object: { id: 'dp_1', amount: 5000, currency: 'usd', charge: 'ch_1', payment_intent: 'pi_1', reason: 'fraudulent', status: 'needs_response', ...over } },
});

// ── refunds ───────────────────────────────────────────────────────────────

test('a full refund claws back the full amount as a NEGATIVE refund row', async () => {
  resolvableViaLedger();
  await handleRefund(refundEvent());
  expect(state.adjustCalls).toHaveLength(1);
  const a = state.adjustCalls[0];
  expect(a.orgId).toBe('org_a');
  expect(a.amountMicros).toBe(-50_000_000);          // 5000¢ × 10 000
  expect(a.type).toBe('refund');
  expect(a.idempotencyKey).toBe('refund:re_1');
  expect(a.externalRef).toBe('re_1');
  expect(a.actorType).toBe('stripe');
});

test('a PARTIAL refund claws back ONLY its portion', async () => {
  resolvableViaLedger();
  // $50 charge, $12.34 refunded.
  await handleRefund(refundEvent({ amount: 1234 }));
  expect(state.adjustCalls[0].amountMicros).toBe(-12_340_000);
  expect(state.adjustCalls[0].amountMicros).not.toBe(-50_000_000);
});

test('two partial refunds of one charge each claw back their own amount under DISTINCT keys', async () => {
  resolvableViaLedger();
  await handleRefund(refundEvent({ id: 're_a', amount: 1000 }));
  await handleRefund(refundEvent({ id: 're_b', amount: 2500 }, 'refund.created', 'evt_r2'));
  expect(state.adjustCalls.map((a: any) => [a.idempotencyKey, a.amountMicros]))
    .toEqual([['refund:re_a', -10_000_000], ['refund:re_b', -25_000_000]]);
});

test('refund.created and refund.updated for ONE refund share the key → a single clawback', async () => {
  resolvableViaLedger();
  await handleRefund(refundEvent({}, 'refund.created', 'evt_c'));
  await handleRefund(refundEvent({}, 'refund.updated', 'evt_u'));
  expect(state.adjustCalls).toHaveLength(2);
  // Two calls, ONE key — credits.ts's UNIQUE(idempotency_key) collapses them. The
  // key is deliberately NOT the event id, which differs between the two events.
  expect(state.adjustCalls[0].idempotencyKey).toBe('refund:re_1');
  expect(state.adjustCalls[1].idempotencyKey).toBe('refund:re_1');
});

test('the key is the REFUND id, never the event id (that would claw back twice)', async () => {
  resolvableViaLedger();
  await handleRefund(refundEvent({}, 'refund.updated', 'evt_different'));
  expect(state.adjustCalls[0].idempotencyKey).not.toContain('evt_');
  expect(state.adjustCalls[0].stripeEventId).toBeUndefined();
});

test('pending / failed / canceled refunds move NO money', async () => {
  for (const status of ['pending', 'failed', 'canceled', 'requires_action']) {
    state.adjustCalls = [];
    resolvableViaLedger();
    await handleRefund(refundEvent({ status }));
    expect(state.adjustCalls).toHaveLength(0);
  }
});

test('a refund with no id is ignored', async () => {
  await handleRefund(refundEvent({ id: undefined }));
  expect(state.adjustCalls).toHaveLength(0);
});

test('a non-USD refund is REFUSED (×10 000 would be wrong by the FX rate) and audited', async () => {
  resolvableViaLedger();
  await handleRefund(refundEvent({ currency: 'eur' }));
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.refund_refused');
});

test('a nonsense refund amount is REFUSED, not clawed back', async () => {
  for (const amount of [0, -100, 1.5, NaN, Infinity, '5000' as any, null as any, 1e12]) {
    state.adjustCalls = [];
    state.audits = [];
    resolvableViaLedger();
    await handleRefund(refundEvent({ amount }));
    expect(state.adjustCalls).toHaveLength(0);
    expect(state.audits.map((a: any) => a.action)).toContain('billing.refund_refused');
  }
});

test('a resolved refund marks the order refunded', async () => {
  state.handlers = [{ match: 'FROM credit_ledger WHERE external_ref', rows: [{ org_id: 'org_a' }] }];
  state.chargeRetrieve = async (id: string) => ({ id, payment_intent: 'pi_1', customer: 'cus_1', metadata: {} });
  state.sessionList = async () => ({ data: [{ id: 'cs_1' }] });
  state.order = { id: 'bo_1', orgId: 'org_a', stripeSessionId: 'cs_1' };
  await handleRefund(refundEvent());
  expect(state.markCalls).toEqual([['bo_1', 'refunded']]);
  expect(state.adjustCalls[0].metadata.order_id).toBe('bo_1');
});

// ── the clamp: never claw back more than the payment actually granted ─────

test('a BONUS pack: a full cash refund claws back exactly the cash, not the bonus on top', async () => {
  resolvableViaLedger();
  // $500 charge + a 20% bonus grant = $600 net in credit_ledger for this PI.
  state.granted = 600_000_000;
  await handleRefund(refundEvent({ amount: 50_000 }));      // $500 cash refund
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].amountMicros).toBe(-500_000_000);
});

test('a charge that granted NOTHING is not clawed back at all, and is audited', async () => {
  resolvableViaLedger();
  state.granted = 0;
  await handleRefund(refundEvent());
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.refund_nothing_granted');
});

test('a refund LARGER than what was granted is clamped to the granted amount', async () => {
  resolvableViaLedger();
  state.granted = 100_000_000;
  await handleRefund(refundEvent({ amount: 50_000 }));      // $500 refund request
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].amountMicros).toBe(-100_000_000);
});

test('a partial refund SMALLER than granted passes through unclamped at its own amount', async () => {
  resolvableViaLedger();
  state.granted = 200_000_000;
  await handleRefund(refundEvent({ amount: 1234 }));
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].amountMicros).toBe(-12_340_000);
});

// ── ordering: refund before grant ─────────────────────────────────────────

test('an UNRESOLVABLE refund THROWS (5xx → Stripe retries) instead of acking the clawback away', async () => {
  // Nothing resolves: no ledger row, no metadata, no customer mapping.
  state.chargeRetrieve = async (id: string) => ({ id, payment_intent: 'pi_orphan', customer: null, metadata: {} });
  state.piRetrieve = async (id: string) => ({ id, customer: null, metadata: {} });
  await expect(handleRefund(refundEvent({ charge: 'ch_orphan' }))).rejects.toThrow(UnresolvedChargeError);
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.unresolved_clawback');
});

test('the retry AFTER the grant lands then resolves and claws back', async () => {
  // 1st delivery: unresolvable.
  state.chargeRetrieve = async (id: string) => ({ id, payment_intent: 'pi_late', customer: null, metadata: {} });
  state.piRetrieve = async (id: string) => ({ id, customer: null, metadata: {} });
  await expect(handleRefund(refundEvent({ payment_intent: 'pi_late' }))).rejects.toThrow(UnresolvedChargeError);
  // 2nd delivery: the purchase grant has landed, so the ledger now answers.
  state.handlers = [{ match: 'FROM credit_ledger WHERE external_ref', rows: [{ org_id: 'org_a' }] }];
  await handleRefund(refundEvent({ payment_intent: 'pi_late' }, 'refund.updated', 'evt_retry'));
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].idempotencyKey).toBe('refund:re_1');
});

// ── the resolver ──────────────────────────────────────────────────────────

test('resolver: metadata.org_id is only a LAST-RESORT fallback', async () => {
  const r = await resolveOrgForCharge({ chargeId: null, paymentIntentId: null, metadata: { org_id: 'org_meta' }, what: 'x' });
  expect(r.orgId).toBe('org_meta');
  expect(r.via).toBe('metadata.org_id (fallback)');
});

test('resolver: the AUTHORITATIVE chain OVERRIDES a hand-typed metadata.org_id', async () => {
  // A human issuing a refund in the Stripe dashboard can type anything into
  // metadata. If it won, one typo would debit an unrelated tenant.
  state.chargeRetrieve = async () => ({ id: 'ch_1', payment_intent: 'pi_1', customer: 'cus_1', metadata: {} });
  state.handlers = [{ match: 'FROM credit_ledger WHERE external_ref', rows: [{ org_id: 'org_real' }] }];
  const r = await resolveOrgForCharge({ chargeId: 'ch_1', paymentIntentId: null, metadata: { org_id: 'org_typo' }, what: 'x' });
  expect(r.orgId).toBe('org_real');
  expect(r.via).toBe('ledger.external_ref(pi)');
});

test('a refund whose metadata names another org still claws back from the REAL payer', async () => {
  resolvableViaLedger();
  await handleRefund(refundEvent({ metadata: { org_id: 'org_victim' } }));
  expect(state.adjustCalls[0].orgId).toBe('org_a');
});

test('resolver: charge → PaymentIntent → ledger.external_ref', async () => {
  state.chargeRetrieve = async () => ({ id: 'ch_1', payment_intent: 'pi_7', customer: 'cus_9', metadata: {} });
  state.handlers = [{ match: 'FROM credit_ledger WHERE external_ref', rows: [{ org_id: 'org_led' }] }];
  const r = await resolveOrgForCharge({ chargeId: 'ch_1', paymentIntentId: null, what: 'x' });
  expect(r.orgId).toBe('org_led');
  expect(r.paymentIntentId).toBe('pi_7');
  expect(r.via).toBe('ledger.external_ref(pi)');
});

test('resolver: PaymentIntent metadata is used when the ledger has nothing yet', async () => {
  state.chargeRetrieve = async () => ({ id: 'ch_1', payment_intent: 'pi_8', customer: null, metadata: {} });
  state.piRetrieve = async () => ({ id: 'pi_8', customer: 'cus_2', metadata: { org_id: 'org_pi' } });
  const r = await resolveOrgForCharge({ chargeId: 'ch_1', paymentIntentId: null, what: 'x' });
  expect(r.orgId).toBe('org_pi');
  expect(r.via).toBe('payment_intent.metadata.org_id');
});

test('resolver: billing_customers is the last DB fallback (1:1 with orgs)', async () => {
  state.chargeRetrieve = async () => ({ id: 'ch_1', payment_intent: 'pi_9', customer: 'cus_5', metadata: {} });
  state.piRetrieve = async () => ({ id: 'pi_9', customer: 'cus_5', metadata: {} });
  state.handlers = [{ match: 'FROM billing_customers WHERE stripe_customer_id', rows: [{ org_id: 'org_cust' }] }];
  const r = await resolveOrgForCharge({ chargeId: 'ch_1', paymentIntentId: null, what: 'x' });
  expect(r.orgId).toBe('org_cust');
  expect(r.via).toBe('billing_customers.stripe_customer_id');
});

test('resolver: a Stripe outage during resolution still THROWS Unresolved (retry), never guesses', async () => {
  state.chargeRetrieve = async () => { throw new Error('Stripe unreachable'); };
  state.piRetrieve = async () => { throw new Error('Stripe unreachable'); };
  await expect(resolveOrgForCharge({ chargeId: 'ch_1', paymentIntentId: null, what: 'x' }))
    .rejects.toThrow(UnresolvedChargeError);
});

test('resolver: the order id is found even when the org was already known', async () => {
  state.chargeRetrieve = async () => ({ id: 'ch_1', payment_intent: 'pi_1', customer: null, metadata: { org_id: 'org_a' } });
  state.sessionList = async () => ({ data: [{ id: 'cs_1' }] });
  state.order = { id: 'bo_7', orgId: 'org_a', stripeSessionId: 'cs_1' };
  const r = await resolveOrgForCharge({ chargeId: 'ch_1', paymentIntentId: 'pi_1', metadata: { org_id: 'org_a' }, what: 'x' });
  expect(r.orderId).toBe('bo_7');
  expect(r.orgId).toBe('org_a');
});

// ── disputes ──────────────────────────────────────────────────────────────

test('dispute.created records only — NO money movement', async () => {
  resolvableViaLedger();
  await handleDisputeCreated(disputeEvent('charge.dispute.created'));
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.dispute_created');
});

test('dispute.created does NOT stop the org\'s sandboxes (accounting must not make product calls)', async () => {
  resolvableViaLedger();
  await handleDisputeCreated(disputeEvent('charge.dispute.created'));
  const all = state.queries.map((q: any) => q.sql.toLowerCase()).join('\n');
  expect(all).not.toContain('update sandboxes');
  expect(all).not.toContain("state = 'stopping'");
});

test('funds_withdrawn debits with the :withdrawn key', async () => {
  resolvableViaLedger();
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn'));
  const a = state.adjustCalls[0];
  expect(a.amountMicros).toBe(-50_000_000);
  expect(a.type).toBe('dispute');
  expect(a.idempotencyKey).toBe('dispute:dp_1:withdrawn');
  expect(a.externalRef).toBe('dp_1');
});

test('funds_reinstated CREDITS with the :reinstated key — a won dispute restores the credit', async () => {
  resolvableViaLedger();
  await handleDisputeFundsReinstated(disputeEvent('charge.dispute.funds_reinstated'));
  const a = state.adjustCalls[0];
  expect(a.amountMicros).toBe(+50_000_000);
  expect(a.idempotencyKey).toBe('dispute:dp_1:reinstated');
});

test('withdrawn + reinstated NET TO ZERO under two distinct keys', async () => {
  resolvableViaLedger();
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn'));
  await handleDisputeFundsReinstated(disputeEvent('charge.dispute.funds_reinstated', {}, 'evt_d2'));
  const keys = state.adjustCalls.map((a: any) => a.idempotencyKey);
  expect(new Set(keys).size).toBe(2);                    // NOT collapsed by a shared key
  expect(state.adjustCalls.reduce((s: number, a: any) => s + a.amountMicros, 0)).toBe(0);
});

test('a redelivered funds_withdrawn reuses ONE key, so it cannot claw back twice', async () => {
  resolvableViaLedger();
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn', {}, 'evt_first'));
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn', {}, 'evt_redeliver'));
  expect(new Set(state.adjustCalls.map((a: any) => a.idempotencyKey)).size).toBe(1);
});

test('an unresolvable dispute withdrawal THROWS for retry', async () => {
  state.chargeRetrieve = async () => ({ id: 'ch_x', payment_intent: null, customer: null, metadata: {} });
  await expect(handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn', { charge: 'ch_x', payment_intent: null })))
    .rejects.toThrow(UnresolvedChargeError);
  expect(state.adjustCalls).toHaveLength(0);
});

test('a non-USD or nonsense dispute amount is REFUSED', async () => {
  resolvableViaLedger();
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn', { currency: 'gbp' }));
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.dispute_refused');
});

test('a partial dispute (amount < the charge) withdraws only that amount', async () => {
  resolvableViaLedger();
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn', { amount: 1500 }));
  expect(state.adjustCalls[0].amountMicros).toBe(-15_000_000);
});

test('dispute.closed audits only and tolerates an unresolvable charge (no money at stake)', async () => {
  state.chargeRetrieve = async () => { throw new Error('gone'); };
  state.piRetrieve = async () => { throw new Error('gone'); };
  await handleDisputeClosed(disputeEvent('charge.dispute.closed', { status: 'won' }));
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.dispute_closed');
});

test('a resolved dispute marks the order disputed', async () => {
  state.handlers = [{ match: 'FROM credit_ledger WHERE external_ref', rows: [{ org_id: 'org_a' }] }];
  state.chargeRetrieve = async () => ({ id: 'ch_1', payment_intent: 'pi_1', customer: null, metadata: {} });
  state.sessionList = async () => ({ data: [{ id: 'cs_1' }] });
  state.order = { id: 'bo_1', orgId: 'org_a', stripeSessionId: 'cs_1' };
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn'));
  expect(state.markCalls).toEqual([['bo_1', 'disputed']]);
});
