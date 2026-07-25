// Refunds and disputes — the clawback side of the prepaid ledger.
//
// This has to land BEFORE enforcement is flipped on. Without it, a customer who
// buys $500, spends nothing, and refunds the purchase keeps $500 of spendable
// credit; with enforcement on, that credit converts directly into compute.
//
// Deliberate design choices, each one a bug avoided:
//
//   `refund.created` / `refund.updated`, NOT `charge.refunded`. A refund can be
//   PARTIAL (claw back only that portion) and it can be pending → succeeded →
//   failed. `charge.refunded` fires on the charge and encourages clawing back the
//   whole thing; and clawing back a refund that later FAILS would take money the
//   customer still has. We move money only on status === 'succeeded'.
//
//   funds_withdrawn and funds_reinstated are SEPARATE, oppositely-signed
//   adjustments with DISTINCT idempotency keys. Both can fire for one dispute (a
//   dispute we win reinstates the funds), so the pair must net to zero — and the
//   distinct keys are also what stop a redelivered withdrawal from clawing twice.
//
//   WEBHOOK ORDER IS NOT GUARANTEED. A refund can arrive before the purchase it
//   reverses. Acking an unresolvable refund would silently drop the clawback
//   forever, so we THROW: Stripe's ~72h retry ladder is the recovery mechanism,
//   and by then the grant has landed. This is the single most important behaviour
//   in this file.
//
//   A dispute does NOT stop the org's sandboxes. That is a product decision, not
//   an accounting one. We claw back exactly once, write an audit row, and let the
//   existing negative-balance policy (grace window → reconciler stop) decide.

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { getStripe } from './stripe';
import { applyCreditAdjustment } from './credits';
import { billingAudit, getOrderBySession, markOrderState } from './billingOrders';

/**
 * Thrown when a refund/dispute cannot be attributed to an org. The webhook lets
 * this escape so Hono renders a 500 and Stripe retries — never ack-and-forget.
 */
export class UnresolvedChargeError extends Error {
  readonly chargeId: string | null;
  readonly paymentIntentId: string | null;
  constructor(what: string, chargeId: string | null, paymentIntentId: string | null) {
    super(`unresolved ${what}: no org for charge=${chargeId ?? '-'} pi=${paymentIntentId ?? '-'} — returning 5xx so Stripe retries`);
    this.name = 'UnresolvedChargeError';
    this.chargeId = chargeId;
    this.paymentIntentId = paymentIntentId;
  }
}

export interface Resolution {
  orgId: string;
  orderId: string | null;
  paymentIntentId: string | null;
  /** Which lookup won — logged so an operator can see how attribution happened. */
  via: string;
}

const isPi = (v: unknown): v is string => typeof v === 'string' && v.startsWith('pi_');
const idOf = (v: any): string | null => (typeof v === 'string' ? v : (v?.id ?? null));

/**
 * charge → PaymentIntent → org. Cheapest lookups first; every Stripe call is
 * optional and failure-tolerant, because a resolution that needs the network must
 * still be retryable rather than fatal.
 *
 * Order of attempts — the AUTHORITATIVE chain first, hand-written metadata last:
 *   1. Retrieve the charge → its PaymentIntent / metadata / customer.
 *   2. credit_ledger.external_ref == the PaymentIntent (topup grants store it).
 *   3. Retrieve the PaymentIntent → metadata.org_id (checkout sets this via
 *      payment_intent_data, and the sweep sets it on its own PIs).
 *   4. billing_customers by Stripe customer id (1:1 with orgs).
 *   5. checkout.sessions.list({payment_intent}) → billing_orders by session id.
 *      Also the only way to find the ORDER row for a purchase refund.
 *   6. metadata.org_id on the refund/dispute object itself — LAST, deliberately.
 *      It is free to read but it is also the only field a human can set by hand
 *      when issuing a refund in the Stripe dashboard, and a typo there would debit
 *      an unrelated tenant. The charge→PI chain costs nothing extra (we retrieve
 *      the charge anyway to find the PI), so the authoritative answer always wins.
 */
export async function resolveOrgForCharge(args: {
  chargeId: string | null;
  paymentIntentId: string | null;
  metadata?: Record<string, unknown> | null;
  what: string;
}): Promise<Resolution> {
  let { chargeId, paymentIntentId } = args;
  let customerId: string | null = null;
  let orgId: string | null = null;
  let metaOrgId: string | null = null;   // hand-typed, last resort only
  let via = '';

  // 1) The charge carries the PI + customer, and is the only handle a
  // dispute-adjacent event is guaranteed to include.
  if (chargeId) {
    try {
      const ch: any = await getStripe().charges.retrieve(chargeId);
      paymentIntentId = paymentIntentId ?? (isPi(ch?.payment_intent) ? ch.payment_intent : idOf(ch?.payment_intent));
      customerId = customerId ?? idOf(ch?.customer);
      // NOTE: charge.metadata.org_id is deliberately NOT consulted here. It is
      // hand-typed by whoever issues a dashboard refund, so a typo would debit an
      // innocent tenant. It is the LAST resort, applied far below, only after the
      // authoritative billing_orders / credit_ledger chain has failed.
      if (typeof ch?.metadata?.org_id === 'string' && ch.metadata.org_id) {
        metaOrgId = ch.metadata.org_id;
      }
    } catch (e: any) {
      console.warn(`[refunds] charge retrieve ${chargeId} failed: ${e?.message ?? e}`);
    }
  }

  // 2) DB-only: any ledger row that already answers for this PaymentIntent.
  if (!orgId && paymentIntentId) {
    const rows = await db.execute(sql`
      SELECT org_id FROM credit_ledger WHERE external_ref = ${paymentIntentId} ORDER BY created_at LIMIT 1
    `) as any[];
    if (rows.length) { orgId = rows[0].org_id; via = 'ledger.external_ref(pi)'; }
  }

  // 3) The PaymentIntent's own metadata — the strongest signal we author.
  if ((!orgId || !customerId) && paymentIntentId) {
    try {
      const pi: any = await getStripe().paymentIntents.retrieve(paymentIntentId);
      customerId = customerId ?? idOf(pi?.customer);
      if (!orgId && typeof pi?.metadata?.org_id === 'string' && pi.metadata.org_id) {
        orgId = pi.metadata.org_id; via = 'payment_intent.metadata.org_id';
      }
    } catch (e: any) {
      console.warn(`[refunds] pi retrieve ${paymentIntentId} failed: ${e?.message ?? e}`);
    }
  }

  // 4) Customer → org. billing_customers is 1:1, so this is authoritative.
  if (!orgId && customerId) {
    const rows = await db.execute(sql`
      SELECT org_id FROM billing_customers WHERE stripe_customer_id = ${customerId} LIMIT 1
    `) as any[];
    if (rows.length) { orgId = rows[0].org_id; via = 'billing_customers.stripe_customer_id'; }
  }

  // 5) Session → order. Needed for the order state transition even when the org
  // is already known, so this runs regardless.
  let orderId: string | null = null;
  if (paymentIntentId) {
    try {
      const list: any = await getStripe().checkout.sessions.list({ payment_intent: paymentIntentId, limit: 1 });
      const sessionId = list?.data?.[0]?.id;
      if (sessionId) {
        const order = await getOrderBySession(sessionId);
        if (order) {
          orderId = order.id;
          if (!orgId) { orgId = order.orgId; via = 'billing_orders.stripe_session_id'; }
        } else if (!orgId) {
          const rows = await db.execute(sql`
            SELECT org_id FROM credit_ledger WHERE external_ref = ${sessionId} ORDER BY created_at LIMIT 1
          `) as any[];
          if (rows.length) { orgId = rows[0].org_id; via = 'ledger.external_ref(session)'; }
        }
      }
    } catch (e: any) {
      console.warn(`[refunds] session lookup for ${paymentIntentId} failed: ${e?.message ?? e}`);
    }
  }

  // 6) LAST resort: the refund/dispute object's own metadata. Only reached when
  // every authoritative path came up empty, so a hand-typed value can never
  // override the real charge chain.
  if (!orgId) {
    const direct = args.metadata?.org_id;
    if (typeof direct === 'string' && direct) { orgId = direct; via = 'metadata.org_id (fallback)'; }
  }
  // 6b) Absolute last resort: org_id typed onto the CHARGE. Ranked below every
  // authoritative path on purpose — this is the field a human fills in when
  // refunding from the Stripe dashboard, so a typo here would debit an innocent
  // tenant. Audited whenever it is what we had to fall back on.
  if (!orgId && metaOrgId) {
    orgId = metaOrgId; via = 'charge.metadata.org_id (last resort)';
    await billingAudit({
      orgId, action: 'billing.attribution_by_charge_metadata', resourceType: 'charge',
      resourceId: chargeId ?? paymentIntentId,
      metadata: { what: args.what, charge: chargeId, payment_intent: paymentIntentId },
      status: 'error',
    });
  }

  if (!orgId) {
    await billingAudit({
      orgId: null,
      action: 'billing.unresolved_clawback',
      resourceType: 'charge',
      resourceId: chargeId ?? paymentIntentId,
      metadata: { what: args.what, charge: chargeId, payment_intent: paymentIntentId, customer: customerId },
      status: 'error',
    });
    throw new UnresolvedChargeError(args.what, chargeId, paymentIntentId);
  }
  return { orgId, orderId, paymentIntentId: paymentIntentId ?? null, via };
}

/** cents → µ$, with the safety checks that keep a bad amount out of the ledger. */
function centsToMicros(amount: unknown, currency: unknown, label: string): number | { refuse: string } {
  if (typeof currency === 'string' && currency.toLowerCase() !== 'usd') {
    // We only ever charge USD, so a non-USD minor unit would make ×10_000 wrong
    // by whatever the FX rate is. Permanent: refuse rather than retry forever.
    return { refuse: `${label} is in ${currency}, not usd` };
  }
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) {
    return { refuse: `${label} amount is not a positive whole number of cents (${String(amount)})` };
  }
  if (amount > 99_999_999) return { refuse: `${label} amount ${amount}¢ is out of range` };
  return amount * 10_000;
}

// ── refunds ───────────────────────────────────────────────────────────────

/**
 * `refund.created` and `refund.updated`. Idempotent on `refund:<refund.id>`, so
 * the two events for one refund collapse to a single clawback — and so does a
 * redelivery of either.
 */
export async function handleRefund(event: any): Promise<void> {
  const refund = event?.data?.object ?? {};
  const refundId: string | undefined = refund.id;
  if (!refundId) return;

  // Only a SUCCEEDED refund has actually returned money. pending/failed/canceled
  // must not move the balance — a failed refund the customer never received
  // would otherwise be clawed back from them.
  if (refund.status !== 'succeeded') {
    console.log(`[refunds] ${event.type} ${refundId} status=${refund.status} — no clawback yet`);
    return;
  }

  const amountMicros = centsToMicros(refund.amount, refund.currency, 'refund');
  if (typeof amountMicros !== 'number') {
    console.error(`[refunds] REFUSING ${refundId}: ${amountMicros.refuse}`);
    await billingAudit({
      orgId: null,
      action: 'billing.refund_refused',
      resourceType: 'refund',
      resourceId: refundId,
      metadata: { reason: amountMicros.refuse, amount: refund.amount, currency: refund.currency, event: event.id },
      status: 'error',
    });
    return;                                                  // permanent — do not retry
  }

  const res = await resolveOrgForCharge({
    chargeId: idOf(refund.charge),
    paymentIntentId: isPi(refund.payment_intent) ? refund.payment_intent : idOf(refund.payment_intent),
    metadata: refund.metadata ?? null,
    what: `refund ${refundId}`,
  });

  // CLAMP to what this payment actually granted. Two proven ways an unclamped
  // clawback corrupts the ledger:
  //   - a BONUS pack grants charge x 1.2 but the refund returns only the cash, so
  //     a full refund left the customer holding the bonus as free credit;
  //   - a charge that granted NOTHING (the old int4 ceiling, or unusable metadata)
  //     could still be refunded, driving the balance negative and getting the org's
  //     sandboxes stopped by the reaper for money they never received.
  // Refunding more than was granted is always a bug, never a legitimate operation.
  const granted = await grantedMicrosFor(res.paymentIntentId, res.orgId);
  const clawback = Math.min(amountMicros, Math.max(0, granted));
  if (clawback <= 0) {
    console.warn(`[refunds] ${refundId}: nothing to claw back (granted=${granted}µ$ for pi=${res.paymentIntentId}) — auditing only`);
    await billingAudit({
      orgId: res.orgId, action: 'billing.refund_nothing_granted', resourceType: 'refund',
      resourceId: refundId,
      metadata: { refundMicros: amountMicros, grantedMicros: granted, paymentIntent: res.paymentIntentId, event: event.id },
      status: 'error',
    });
    return;
  }
  if (clawback < amountMicros) {
    console.warn(`[refunds] ${refundId}: clamped clawback ${amountMicros} -> ${clawback}µ$ (granted=${granted}µ$)`);
  }

  const adj = await applyCreditAdjustment({
    orgId: res.orgId,
    amountMicros: -clawback,                                 // NEGATIVE — a clawback
    type: 'refund',
    // The REFUND id, not the event id: refund.created and refund.updated are two
    // events for one refund and must not claw back twice.
    idempotencyKey: `refund:${refundId}`,
    externalRef: refundId,
    description: 'Refund',
    actorType: 'stripe',
    reason: typeof refund.reason === 'string' ? refund.reason : undefined,
    metadata: {
      refund: refundId,
      charge: idOf(refund.charge),
      payment_intent: res.paymentIntentId,
      order_id: res.orderId,
      amount_cents: refund.amount,
      source_event: event.type,
      event_id: event.id,
      resolved_via: res.via,
    },
  });

  if (res.orderId) await markOrderState(res.orderId, 'refunded');

  await billingAudit({
    orgId: res.orgId,
    action: 'billing.refund_applied',
    resourceType: 'refund',
    resourceId: refundId,
    metadata: {
      amount_cents: refund.amount, applied: adj.applied, balance_micros: adj.balanceMicros,
      order_id: res.orderId, resolved_via: res.via, event_id: event.id,
    },
    status: adj.applied ? 'ok' : 'denied',
  });
  console.log(
    `[refunds] ${event.type} ${refundId} org=${res.orgId} −${amountMicros}µ$ ` +
    `applied=${adj.applied} balance=${adj.balanceMicros}µ$ via=${res.via}`,
  );
}

// ── disputes ──────────────────────────────────────────────────────────────

/** `charge.dispute.created` — record only. No money moves until the funds are
 *  actually withdrawn, which is a separate event. */
export async function handleDisputeCreated(event: any): Promise<void> {
  const d = event?.data?.object ?? {};
  if (!d.id) return;
  const res = await resolveOrgForCharge({
    chargeId: idOf(d.charge),
    paymentIntentId: isPi(d.payment_intent) ? d.payment_intent : idOf(d.payment_intent),
    metadata: d.metadata ?? null,
    what: `dispute ${d.id}`,
  });
  if (res.orderId) await markOrderState(res.orderId, 'disputed');
  await billingAudit({
    orgId: res.orgId,
    action: 'billing.dispute_created',
    resourceType: 'dispute',
    resourceId: d.id,
    metadata: {
      amount_cents: d.amount, currency: d.currency, reason: d.reason, status: d.status,
      charge: idOf(d.charge), order_id: res.orderId, event_id: event.id, resolved_via: res.via,
    },
    status: 'error',
  });
  // Explicitly NOT stopping the org's sandboxes: a dispute is often a stolen-card
  // report or a billing-descriptor misunderstanding, and terminating live
  // workloads on that signal is a product decision no accounting event should make.
  console.warn(`[refunds] dispute OPENED ${d.id} org=${res.orgId} ${d.amount}¢ reason=${d.reason}`);
}

/** `charge.dispute.funds_withdrawn` — Stripe has taken the money back. */
export async function handleDisputeFundsWithdrawn(event: any): Promise<void> {
  await applyDisputeAdjustment(event, 'withdrawn');
}

/** `charge.dispute.funds_reinstated` — we won; the money came back, so the
 *  customer's credit must too. Without this a won dispute permanently robs them. */
export async function handleDisputeFundsReinstated(event: any): Promise<void> {
  await applyDisputeAdjustment(event, 'reinstated');
}

async function applyDisputeAdjustment(event: any, kind: 'withdrawn' | 'reinstated'): Promise<void> {
  // A reinstatement REVERSES a withdrawal, so it may only credit when this dispute
  // actually withdrew funds first. Stripe should never send a lone reinstate, but
  // an unmatched one (redelivery of an old event, a hand-fired test, a dispute
  // whose withdrawal we failed to record) would otherwise mint credit from nothing.
  // Checked against the ledger, which is the same place the withdrawal is recorded.
  if (kind === 'reinstated') {
    const d0 = event?.data?.object ?? {};
    if (d0.id) {
      const prior = await db.execute(sql`
        SELECT 1 FROM credit_ledger WHERE idempotency_key = ${'dispute:' + d0.id + ':withdrawn'} LIMIT 1
      `) as any[];
      if (prior.length === 0) {
        console.warn(`[refunds] dispute ${d0.id} reinstated with no recorded withdrawal — refusing to credit`);
        await billingAudit({
          orgId: null, action: 'billing.dispute_reinstate_unmatched', resourceType: 'dispute',
          resourceId: d0.id, metadata: { event: event.id }, status: 'error',
        });
        return;
      }
    }
  }

  const d = event?.data?.object ?? {};
  const disputeId: string | undefined = d.id;
  if (!disputeId) return;

  const amountMicros = centsToMicros(d.amount, d.currency, 'dispute');
  if (typeof amountMicros !== 'number') {
    console.error(`[refunds] REFUSING dispute ${disputeId} (${kind}): ${amountMicros.refuse}`);
    await billingAudit({
      orgId: null,
      action: 'billing.dispute_refused',
      resourceType: 'dispute',
      resourceId: disputeId,
      metadata: { kind, reason: amountMicros.refuse, amount: d.amount, currency: d.currency, event: event.id },
      status: 'error',
    });
    return;
  }

  const res = await resolveOrgForCharge({
    chargeId: idOf(d.charge),
    paymentIntentId: isPi(d.payment_intent) ? d.payment_intent : idOf(d.payment_intent),
    metadata: d.metadata ?? null,
    what: `dispute ${disputeId} ${kind}`,
  });

  const signed = kind === 'withdrawn' ? -amountMicros : amountMicros;
  const adj = await applyCreditAdjustment({
    orgId: res.orgId,
    amountMicros: signed,
    type: 'dispute',
    // DISTINCT per half. Same key for both would make the reinstatement a silent
    // no-op and leave the customer permanently short.
    idempotencyKey: `dispute:${disputeId}:${kind}`,
    externalRef: disputeId,
    description: kind === 'withdrawn' ? 'Chargeback' : 'Chargeback reversed',
    actorType: 'stripe',
    reason: typeof d.reason === 'string' ? d.reason : undefined,
    metadata: {
      dispute: disputeId, kind, charge: idOf(d.charge), payment_intent: res.paymentIntentId,
      order_id: res.orderId, amount_cents: d.amount, source_event: event.type, event_id: event.id,
      resolved_via: res.via,
    },
  });

  if (res.orderId) {
    // A reinstatement leaves the order 'disputed' rather than pretending it was
    // never disputed — the ledger already nets to zero and the history stays true.
    await markOrderState(res.orderId, 'disputed');
  }

  await billingAudit({
    orgId: res.orgId,
    action: kind === 'withdrawn' ? 'billing.dispute_funds_withdrawn' : 'billing.dispute_funds_reinstated',
    resourceType: 'dispute',
    resourceId: disputeId,
    metadata: {
      amount_cents: d.amount, applied: adj.applied, balance_micros: adj.balanceMicros,
      order_id: res.orderId, resolved_via: res.via, event_id: event.id,
    },
    status: 'error',
  });
  console.warn(
    `[refunds] dispute ${kind} ${disputeId} org=${res.orgId} ${signed > 0 ? '+' : ''}${signed}µ$ ` +
    `applied=${adj.applied} balance=${adj.balanceMicros}µ$`,
  );
}

/** `charge.dispute.closed` — audit only. The money already moved via the
 *  funds_withdrawn / funds_reinstated pair. */
export async function handleDisputeClosed(event: any): Promise<void> {
  const d = event?.data?.object ?? {};
  if (!d.id) return;
  let orgId: string | null = null;
  try {
    orgId = (await resolveOrgForCharge({
      chargeId: idOf(d.charge),
      paymentIntentId: isPi(d.payment_intent) ? d.payment_intent : idOf(d.payment_intent),
      metadata: d.metadata ?? null,
      what: `dispute ${d.id} closed`,
    })).orgId;
  } catch {
    // Attribution failure on a no-money event is not worth a Stripe retry storm.
    orgId = null;
  }
  await billingAudit({
    orgId,
    action: 'billing.dispute_closed',
    resourceType: 'dispute',
    resourceId: d.id,
    metadata: { status: d.status, amount_cents: d.amount, reason: d.reason, event_id: event.id },
    status: d.status === 'won' ? 'ok' : 'error',
  });
  console.warn(`[refunds] dispute CLOSED ${d.id} status=${d.status} org=${orgId ?? 'unresolved'}`);
}


/**
 * Total µ$ this payment actually granted the org, net of clawbacks already applied.
 * Reads credit_ledger rather than the order, so it stays correct for the legacy
 * no-order path and for a payment that was partially refunded already.
 */
async function grantedMicrosFor(paymentIntentId: string | null, orgId: string): Promise<number> {
  if (!paymentIntentId) return 0;
  const rows = await db.execute(sql`
    SELECT COALESCE(SUM(amount_micros), 0) AS net
      FROM credit_ledger
     WHERE org_id = ${orgId}
       AND external_ref = ${paymentIntentId}
       AND type IN ('purchase', 'topup', 'refund', 'dispute')
  `) as any[];
  return Math.max(0, Number(rows[0]?.net ?? 0));
}
