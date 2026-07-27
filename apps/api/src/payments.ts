// Payments — the operator's view of money that came IN, and the lever to send it back.
//
// The gap this closes: the clawback engine (refunds.ts) was complete and correct,
// but it could only ever be TRIGGERED from the Stripe dashboard. There was no way
// to see what a customer had paid, no way to refund from the product, and no way
// to see what a refund had knocked over on its way through. An operator's whole
// workflow lived in a third-party dashboard and a psql prompt.
//
// Three ideas hold this file together:
//
//   A PAYMENT IS A LEDGER ROW, NOT A STRIPE OBJECT. The list is built from
//   credit_ledger rows of type 'purchase' | 'topup' — the two types that mean
//   "cash arrived". Building it from Stripe instead would be authoritative but
//   unusable: no org join, no credit granted, cursor-paginated, rate-limited, and
//   blind to the bonus a pack carried. Stripe is consulted for exactly ONE thing,
//   on exactly ONE screen: what is still refundable RIGHT NOW (see
//   fetchStripeView). Never trust our own arithmetic for that number — a refund
//   issued in the dashboard five minutes ago is real whether or not its webhook
//   landed.
//
//   A PAYMENT HAS THREE NAMES, AND CLAWBACKS ARE FOUND BY ALL OF THEM. A purchase
//   is a Checkout Session (cs_…) wrapped around a PaymentIntent (pi_…) recorded
//   against an order (bo_…); a top-up is a bare PI. This is the same identity
//   refunds.ts's grantedMicrosFor() reconciles on, and it is deliberately the same
//   matching predicate — a payment whose clawbacks this file cannot see is a
//   payment the refund path would happily reverse twice. paymentIdentitySql() and
//   clawbackMatchSql() are the single expression of it.
//
//   A DISPUTE THAT WE WON IS NOT A REFUND. Clawbacks are summed SIGNED, so a
//   funds_reinstated row (positive) cancels its funds_withdrawn row (negative) and
//   the payment reads as settled again. Summing magnitudes would permanently brand
//   every won chargeback as refunded and would make the Stripe drift check below
//   scream on every one of them.
//
// The refund ISSUE path deliberately does not write the ledger. It hands the
// succeeded refund to refunds.ts's handleRefund() — the same function the webhook
// calls, idempotent on `refund:<id>` — so there is ONE money path with two
// triggers, and the webhook arriving later is a no-op instead of a second
// clawback.

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { getStripe } from './stripe';
import { handleRefund } from './refunds';
import { billingAudit } from './billingOrders';
import { getAccount } from './credits';
import { previewOrgTier, type TierPreview } from './tierUpgrade';
import { cfgBool, cfgNumber, K } from './config';

const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** Stripe's ceiling for a single charge, and therefore for a single refund. */
const MAX_REFUND_CENTS = 99_999_999;

// ── the payment identity, expressed once ──────────────────────────────────

/**
 * The three names a payment goes by, projected off a credit_ledger row.
 *
 * external_ref carries the PI for top-ups and for purchases granted by the
 * current deploy, and the SESSION id for purchases granted by an earlier one —
 * which is why the CASE arms test the prefix rather than assuming. `left(x,3)`
 * over LIKE on purpose: LIKE 'pi\_%' depends on the backslash-escape default
 * staying on, and a standard_conforming_strings change would quietly turn the
 * underscore into a wildcard.
 */
const paymentIdentitySql = sql`
  COALESCE(NULLIF(l.metadata->>'payment_intent', ''),
           CASE WHEN left(l.external_ref, 3) = 'pi_' THEN l.external_ref END)   AS payment_intent,
  COALESCE(NULLIF(l.metadata->>'checkout_session', ''),
           CASE WHEN left(l.external_ref, 3) = 'cs_' THEN l.external_ref END)   AS checkout_session,
  NULLIF(l.metadata->>'order_id', '')                                           AS order_id,
  NULLIF(l.metadata->>'pack_id', '')                                            AS pack_id
`;

/**
 * Does clawback row `c` belong to payment `p`? Mirrors grantedMicrosFor()'s
 * predicate exactly. A clawback's OWN external_ref is the refund/dispute id, so
 * it is attributed through its metadata — the external_ref arms are kept for
 * parity with the clamp, which also tests them.
 */
const clawbackMatchSql = sql`
  (
       (p.payment_intent   IS NOT NULL AND (c.external_ref = p.payment_intent   OR c.metadata->>'payment_intent'   = p.payment_intent))
    OR (p.checkout_session IS NOT NULL AND (c.external_ref = p.checkout_session OR c.metadata->>'checkout_session' = p.checkout_session))
    OR (p.order_id         IS NOT NULL AND  c.metadata->>'order_id'             = p.order_id)
  )
`;

/**
 * Signed clawback totals for a payment.
 *
 * SIGNED IS THE WHOLE POINT. A dispute we won writes a POSITIVE reinstatement
 * against the same payment, so `SUM(-amount_micros)` nets the pair to zero and
 * the payment reads settled again. `SUM(ABS(...))` would leave every won
 * chargeback looking permanently refunded and would fire the Stripe drift check
 * on all of them.
 */
const clawbackLateral = sql`
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(-c.amount_micros), 0)::bigint       AS clawed_micros,
           COALESCE(SUM(-c.cash_delta_cents), 0)::bigint    AS refunded_cents,
           COUNT(*) FILTER (WHERE c.type = 'refund')::int   AS refund_rows,
           COUNT(*) FILTER (WHERE c.type = 'dispute')::int  AS dispute_rows,
           MAX(c.created_at)                                AS last_clawback_at
      FROM credit_ledger c
     WHERE c.org_id = p.org_id
       AND c.type IN ('refund', 'dispute')
       AND ${clawbackMatchSql}
  ) cb ON TRUE
`;

/**
 * The order behind a purchase. Two ways in, because metadata.order_id is only on
 * rows written since orders existed, and LIMIT 1 inside the LATERAL rather than a
 * two-armed LEFT JOIN so a session that somehow matches a second order cannot
 * duplicate the payment row.
 */
const orderLateral = sql`
  LEFT JOIN LATERAL (
    -- EVERY column aliased away from a name the pay CTE also has. The projection
    -- below is "p.*, bo.*, ..." flattened into ONE row object, so an unaliased
    -- o.id would overwrite the ledger id with the order id and key every row wrong.
    SELECT o.id AS billing_order_id, o.pack_id AS order_pack_id, o.state AS order_state,
           o.quoted_charge_cents, o.quoted_credit_micros, o.pack_snapshot,
           o.currency AS order_currency
      FROM billing_orders o
     WHERE (p.order_id IS NOT NULL AND o.id = p.order_id)
        OR (p.order_id IS NULL AND p.checkout_session IS NOT NULL AND o.stripe_session_id = p.checkout_session)
     LIMIT 1
  ) bo ON TRUE
`;

/** The auto top-up attempt behind a 'topup' payment — names the card that was charged. */
const topupLateral = sql`
  LEFT JOIN LATERAL (
    SELECT t.id AS attempt_id, t.payment_method_id, t.state AS attempt_state
      FROM topup_attempts t
     WHERE p.payment_intent IS NOT NULL AND t.stripe_payment_intent_id = p.payment_intent
     LIMIT 1
  ) ta ON TRUE
`;

/** Refunds issued from this panel, so a row can show "you already refunded this". */
const requestLateral = sql`
  LEFT JOIN LATERAL (
    SELECT COUNT(*) FILTER (WHERE r.state <> 'failed')::int AS admin_refunds,
           MAX(r.created_at) FILTER (WHERE r.state <> 'failed') AS last_admin_refund_at
      FROM billing_refund_requests r
     WHERE p.payment_intent IS NOT NULL AND r.payment_intent_id = p.payment_intent
  ) rr ON TRUE
`;

export type PaymentState = 'settled' | 'partially_refunded' | 'refunded' | 'disputed';

export interface PaymentRow {
  ledger_id: string;
  org_id: string;
  org_name: string | null;
  type: 'purchase' | 'topup';
  created_at: string | Date;
  /** Cash collected, USD cents. NULL on legacy rows a backfill could not reconstruct. */
  cash_cents: number | null;
  /** Wallet credit this payment granted — includes any pack bonus, so ≠ cash. */
  credit_micros: number;
  payment_intent: string | null;
  checkout_session: string | null;
  order_id: string | null;
  pack_id: string | null;
  order_state: string | null;
  /** Signed net, so a won dispute nets back to zero. */
  refunded_cents: number;
  clawed_back_micros: number;
  net_credit_micros: number;
  refund_rows: number;
  dispute_rows: number;
  last_clawback_at: string | Date | null;
  admin_refunds: number;
  attempt_id: string | null;
  payment_method_id: string | null;
  state: PaymentState;
  /** Cash we believe is still refundable. ADVISORY — Stripe is the authority. */
  refundable_cents_estimate: number | null;
}

function shapeRow(r: any): PaymentRow {
  const cash = r.cash_delta_cents == null ? null : num(r.cash_delta_cents);
  const refundedCents = Math.max(0, num(r.refunded_cents));
  const clawed = Math.max(0, num(r.clawed_micros));
  const credit = num(r.credit_micros);
  // 'disputed' outranks the refund states: a chargeback is the fact an operator
  // must see first, and the order row is the only place its history survives once
  // a won dispute has netted the ledger back to zero.
  const disputed = num(r.dispute_rows) > 0 || r.order_state === 'disputed';
  const state: PaymentState = disputed
    ? 'disputed'
    : cash != null && cash > 0 && refundedCents >= cash ? 'refunded'
    : refundedCents > 0 ? 'partially_refunded'
    : 'settled';
  return {
    ledger_id: r.id,
    org_id: r.org_id,
    org_name: r.org_name ?? null,
    type: r.type,
    created_at: r.created_at,
    cash_cents: cash,
    credit_micros: credit,
    payment_intent: r.payment_intent ?? null,
    checkout_session: r.checkout_session ?? null,
    order_id: r.order_id ?? r.billing_order_id ?? null,
    pack_id: r.pack_id ?? r.order_pack_id ?? null,
    order_state: r.order_state ?? null,
    refunded_cents: refundedCents,
    clawed_back_micros: clawed,
    net_credit_micros: Math.max(0, credit - clawed),
    refund_rows: num(r.refund_rows),
    dispute_rows: num(r.dispute_rows),
    last_clawback_at: r.last_clawback_at ?? null,
    admin_refunds: num(r.admin_refunds),
    attempt_id: r.attempt_id ?? null,
    payment_method_id: r.payment_method_id ?? null,
    state,
    refundable_cents_estimate: cash == null ? null : Math.max(0, cash - refundedCents),
  };
}

export interface ListPaymentsArgs {
  limit: number;
  offset: number;
  /** Substring over org id, org name, and all three payment ids. */
  q?: string | null;
  orgId?: string | null;
  type?: 'purchase' | 'topup' | null;
  /** Post-computation filter, so it agrees with the `state` the row displays. */
  state?: PaymentState | null;
}

/**
 * The transaction list. Ordered newest-first and paginated; `total` is computed
 * against the SAME predicate as `rows`, so the pager cannot disagree with the
 * table under it.
 */
export async function listPayments(args: ListPaymentsArgs): Promise<{ rows: PaymentRow[]; total: number }> {
  const q = (args.q ?? '').trim().toLowerCase();
  const like = `%${q}%`;
  const typeFilter = args.type ? sql`AND l.type = ${args.type}` : sql``;
  const orgFilter = args.orgId ? sql`AND l.org_id = ${args.orgId}` : sql``;

  const base = sql`
    WITH pay AS (
      SELECT l.id, l.org_id, l.created_at, l.type,
             l.amount_micros AS credit_micros, l.cash_delta_cents, l.description,
             ${paymentIdentitySql}
        FROM credit_ledger l
       WHERE l.type IN ('purchase', 'topup')
         ${typeFilter}
         ${orgFilter}
    )
    SELECT p.*, o.name AS org_name, bo.*, ta.*, cb.*, rr.*
      FROM pay p
      LEFT JOIN bauth_organization o ON o.id = p.org_id
      ${orderLateral}
      ${topupLateral}
      ${clawbackLateral}
      ${requestLateral}
     WHERE ${q
       ? sql`(lower(p.org_id) LIKE ${like}
              OR lower(COALESCE(o.name, '')) LIKE ${like}
              OR lower(COALESCE(p.payment_intent, '')) LIKE ${like}
              OR lower(COALESCE(p.checkout_session, '')) LIKE ${like}
              OR lower(COALESCE(p.order_id, '')) LIKE ${like}
              OR lower(p.id) LIKE ${like})`
       : sql`TRUE`}
  `;

  // `state` is derived in JS from the signed clawback sums, so filtering on it
  // has to happen after shaping. Over-fetch a bounded window rather than push a
  // duplicate of the derivation into SQL, where the two definitions would drift.
  const wantState = args.state ?? null;
  const fetchLimit = wantState ? Math.min(2000, (args.limit + args.offset) * 8 + 200) : args.limit;
  const fetchOffset = wantState ? 0 : args.offset;

  const rows = await db.execute(sql`
    ${base} ORDER BY p.created_at DESC LIMIT ${fetchLimit} OFFSET ${fetchOffset}
  `) as any[];
  let shaped = rows.map(shapeRow);
  let total: number;
  if (wantState) {
    shaped = shaped.filter((r) => r.state === wantState);
    total = shaped.length;
    shaped = shaped.slice(args.offset, args.offset + args.limit);
  } else {
    const cnt = await db.execute(sql`SELECT count(*)::int AS count FROM (${base}) s`) as any[];
    total = num(cnt[0]?.count);
  }
  return { rows: shaped, total };
}

/** One payment by ledger id or by PaymentIntent id. */
export async function getPayment(idOrPi: string): Promise<PaymentRow | null> {
  const rows = await db.execute(sql`
    WITH pay AS (
      SELECT l.id, l.org_id, l.created_at, l.type,
             l.amount_micros AS credit_micros, l.cash_delta_cents, l.description,
             ${paymentIdentitySql}
        FROM credit_ledger l
       WHERE l.type IN ('purchase', 'topup')
         AND (l.id = ${idOrPi}
              OR l.external_ref = ${idOrPi}
              OR l.metadata->>'payment_intent' = ${idOrPi}
              OR l.metadata->>'checkout_session' = ${idOrPi})
    )
    SELECT p.*, o.name AS org_name, bo.*, ta.*, cb.*, rr.*
      FROM pay p
      LEFT JOIN bauth_organization o ON o.id = p.org_id
      ${orderLateral}
      ${topupLateral}
      ${clawbackLateral}
      ${requestLateral}
     ORDER BY p.created_at DESC
     LIMIT 1
  `) as any[];
  return rows.length ? shapeRow(rows[0]) : null;
}

/** The clawback rows themselves, for the detail view's history table. */
export async function getPaymentClawbacks(p: PaymentRow): Promise<any[]> {
  const rows = await db.execute(sql`
    WITH p AS (
      SELECT ${p.org_id}::text AS org_id, ${p.payment_intent}::text AS payment_intent,
             ${p.checkout_session}::text AS checkout_session, ${p.order_id}::text AS order_id
    )
    SELECT c.id, c.type, c.amount_micros, c.cash_delta_cents, c.description, c.reason,
           c.external_ref, c.actor_type, c.actor_id, c.created_at, c.metadata
      FROM credit_ledger c, p
     WHERE c.org_id = p.org_id
       AND c.type IN ('refund', 'dispute')
       AND ${clawbackMatchSql}
     ORDER BY c.created_at DESC
     LIMIT 50
  `) as any[];
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    amount_micros: num(r.amount_micros),
    amount_usd: num(r.amount_micros) / 1_000_000,
    cash_delta_cents: r.cash_delta_cents == null ? null : num(r.cash_delta_cents),
    description: r.description ?? null,
    reason: r.reason ?? null,
    external_ref: r.external_ref ?? null,
    actor_type: r.actor_type ?? null,
    actor_id: r.actor_id ?? null,
    created_at: r.created_at,
    kind: str((r.metadata ?? {}).kind),
  }));
}

/** Refund requests this panel issued against a payment. */
export async function getRefundRequests(paymentIntentId: string | null): Promise<any[]> {
  if (!paymentIntentId) return [];
  const rows = await db.execute(sql`
    SELECT id, state, amount_cents, currency, stripe_refund_id, stripe_reason, reason,
           failure_code, failure_message, actor_id, actor_type, created_at, updated_at
      FROM billing_refund_requests
     WHERE payment_intent_id = ${paymentIntentId}
     ORDER BY created_at DESC
     LIMIT 25
  `) as any[];
  return rows.map((r) => ({ ...r, amount_usd: num(r.amount_cents) / 100 }));
}

// ── the live Stripe view ──────────────────────────────────────────────────

export interface StripeView {
  ok: boolean;
  error?: string;
  payment_intent: string | null;
  status: string | null;
  currency: string | null;
  amount_received_cents: number | null;
  amount_refunded_cents: number | null;
  /** amount_received − amount_refunded, floored at 0. The refund ceiling. */
  refundable_cents: number | null;
  charge_id: string | null;
  refunds: Array<{ id: string; amount_cents: number; status: string; reason: string | null; created: number }>;
  disputed: boolean;
}

/**
 * What Stripe says about this payment right now. The ONE place this system asks
 * the network instead of its own tables, and it does so for one reason:
 * `refundable_cents` must never come from our arithmetic. A refund issued in the
 * Stripe dashboard is real the instant it is issued, webhook or no webhook, and
 * refunding against a stale local number is how you refund the same money twice.
 *
 * Fails SOFT. Every caller renders a payment page around this; a Stripe outage
 * must degrade the page to "refundable unknown" (which the issue path then
 * refuses to act on), not 500 the whole screen.
 */
export async function fetchStripeView(paymentIntentId: string | null): Promise<StripeView> {
  const empty: StripeView = {
    ok: false, payment_intent: paymentIntentId, status: null, currency: null,
    amount_received_cents: null, amount_refunded_cents: null, refundable_cents: null,
    charge_id: null, refunds: [], disputed: false,
  };
  if (!paymentIntentId) return { ...empty, error: 'this payment has no PaymentIntent recorded' };
  try {
    const pi: any = await getStripe().paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge'] });
    const charge: any = pi?.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
    const chargeId = charge?.id ?? (typeof pi?.latest_charge === 'string' ? pi.latest_charge : null);
    const received = Number.isSafeInteger(pi?.amount_received) ? pi.amount_received : null;
    // Prefer the CHARGE's amount_refunded: it is the figure Stripe itself
    // validates a new refund against, and it already accounts for refunds we
    // never saw a webhook for.
    const refunded = Number.isSafeInteger(charge?.amount_refunded) ? charge.amount_refunded : null;
    let refunds: StripeView['refunds'] = [];
    try {
      const list: any = await getStripe().refunds.list({ payment_intent: paymentIntentId, limit: 20 });
      refunds = (list?.data ?? []).map((r: any) => ({
        id: r.id,
        amount_cents: num(r.amount),
        status: String(r.status ?? 'unknown'),
        reason: str(r.reason),
        created: num(r.created),
      }));
    } catch { /* the PI answer is enough to render; the list is a nicety */ }
    return {
      ok: true,
      payment_intent: paymentIntentId,
      status: str(pi?.status),
      currency: str(pi?.currency),
      amount_received_cents: received,
      amount_refunded_cents: refunded,
      refundable_cents: received == null ? null : Math.max(0, received - (refunded ?? 0)),
      charge_id: chargeId ?? null,
      refunds,
      disputed: charge?.disputed === true,
    };
  } catch (e: any) {
    return { ...empty, error: e?.message ?? String(e) };
  }
}

// ── what a refund knocks over ─────────────────────────────────────────────

export interface AutoTopupImpact {
  enabled: boolean;
  suspended: boolean;
  suspended_reason: string | null;
  threshold_usd: number | null;
  amount_usd: number | null;
  /** flags.auto_topup — the fleet-wide switch, independent of this org. */
  feature_enabled: boolean;
  /** This org is opted in, has a card, and is not suspended. */
  armed: boolean;
  below_threshold: boolean;
  /**
   * The sweep charges this org's card again on its next pass. Requires the org
   * to be armed and under threshold AND the fleet flag to be on.
   */
  will_recharge: boolean;
  /**
   * Armed and under threshold, with only the fleet flag holding it back.
   * Deliberately separate from will_recharge: an org left in this state is a
   * charge waiting to happen the day someone flips flags.auto_topup on, and an
   * operator refunding a top-up today needs to see that, not a reassuring "no".
   */
  would_recharge_if_enabled: boolean;
  /** Why it will not re-charge, when it will not. */
  note: string | null;
}

export interface Consequences {
  org_id: string;
  balance_micros: number;
  balance_usd: number;
  negative_since: string | null;
  grace_minutes: number;
  /** When the reaper STOPS (never deletes) this org's running sandboxes. */
  grace_deadline: string | null;
  auto_topup: AutoTopupImpact;
  tier: TierPreview;
}

/**
 * The three things a clawback can knock over, gathered in one read so the refund
 * result screen can show all of them without a second round trip.
 *
 * `will_recharge` is the one that bites. Refunding an auto top-up while the
 * feature is armed and the balance sits under the threshold means the sweep
 * charges the same card again within its next cycle — the customer sees a refund
 * and an identical fresh charge, and the operator sees a bug report. It is
 * surfaced here so the refund dialog can offer to suspend top-up in the same
 * gesture.
 */
export async function getConsequences(orgId: string): Promise<Consequences> {
  const [acct, tier] = await Promise.all([getAccount(orgId), previewOrgTier(orgId)]);
  const graceMinutes = cfgNumber(K.NEGATIVE_GRACE_MINUTES);
  const negSince = acct.negativeSince ? new Date(acct.negativeSince) : null;
  const suspended = acct.autoTopupSuspendedAt != null;
  const featureOn = cfgBool(K.AUTO_TOPUP);
  const threshold = acct.autoTopupThresholdMicros;
  const belowThreshold = threshold != null && acct.balanceMicros < threshold;

  // ARMED is an org-level fact: opted in, has a card, breaker not tripped. The
  // fleet flag is deliberately NOT folded in here — see would_recharge_if_enabled.
  const armed = acct.autoTopupEnabled && !suspended && !!acct.autoTopupPaymentMethodId;

  let note: string | null = null;
  if (!acct.autoTopupEnabled) note = 'auto top-up is off for this org';
  else if (suspended) note = `suspended: ${acct.autoTopupSuspendedReason ?? 'unknown reason'}`;
  else if (!acct.autoTopupPaymentMethodId) note = 'no card selected for auto top-up';
  else if (!belowThreshold) note = 'balance is above the threshold';
  else if (!featureOn) note = 'armed and under threshold — held back only by the fleet-wide flag being off';

  return {
    org_id: orgId,
    balance_micros: acct.balanceMicros,
    balance_usd: acct.balanceMicros / 1_000_000,
    negative_since: negSince ? negSince.toISOString() : null,
    grace_minutes: graceMinutes,
    grace_deadline: negSince ? new Date(negSince.getTime() + graceMinutes * 60_000).toISOString() : null,
    auto_topup: {
      enabled: acct.autoTopupEnabled,
      suspended,
      suspended_reason: acct.autoTopupSuspendedReason ?? null,
      threshold_usd: threshold == null ? null : threshold / 1_000_000,
      amount_usd: acct.autoTopupAmountMicros == null ? null : acct.autoTopupAmountMicros / 1_000_000,
      feature_enabled: featureOn,
      armed,
      below_threshold: belowThreshold,
      will_recharge: armed && belowThreshold && featureOn,
      would_recharge_if_enabled: armed && belowThreshold,
      note,
    },
    tier,
  };
}

// ── issuing a refund ──────────────────────────────────────────────────────

export class RefundError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'RefundError';
    this.code = code;
    this.status = status;
  }
}

export interface IssueRefundArgs {
  paymentIntentId: string;
  /** Omit for "everything still refundable", resolved before the Stripe call. */
  amountCents?: number | null;
  reason: string;
  stripeReason?: 'duplicate' | 'fraudulent' | 'requested_by_customer' | null;
  /** REQUIRED. Namespaced per payment, then used as the Stripe idempotency key too. */
  idempotencyKey: string;
  actorId: string | null;
}

export interface IssueRefundResult {
  applied: boolean;
  request_id: string;
  state: string;
  refund_id: string | null;
  amount_cents: number;
  amount_usd: number;
  org_id: string;
  /** Whether the clawback landed inline, and what it did. */
  clawback: { applied: boolean; error: string | null };
  /** True when this finished a claim a previous attempt left stalled. */
  resumed?: boolean;
  message?: string;
}

/**
 * Issue a refund against one of OUR recorded payments.
 *
 * SCOPE, DELIBERATELY. This refunds a payment that exists in credit_ledger. A
 * charge with no ledger row cannot be attributed to an org, so refunding it here
 * would move real money with no idea whose credit to claw back — exactly the
 * hand-typed-org_id failure mode refunds.ts refuses by design. Those stay a
 * Stripe-dashboard job; the webhook still handles them, and the drift check on
 * the detail screen is what surfaces them.
 *
 * ORDER OF OPERATIONS, and why each step is where it is:
 *
 *   1. Resolve the payment locally → we know the org before any money moves.
 *   2. Ask STRIPE what is refundable. Never our own subtraction: a dashboard
 *      refund from five minutes ago is real whether or not its webhook landed,
 *      and refunding against a stale local number double-refunds.
 *   3. CLAIM a billing_refund_requests row, UNIQUE on the namespaced key, BEFORE
 *      the network call. Two operators clicking at once collide here, in our own
 *      DB, before either reaches Stripe. A 23505 means "already asked" and
 *      returns the existing request rather than issuing a second refund.
 *   4. Call Stripe WITH that same key as its idempotency key. This is the layer
 *      the claim row cannot provide: a retry after a lost response (timeout,
 *      dropped connection, a proxy replaying the POST) returns Stripe's original
 *      refund instead of creating a second one. Neither layer is sufficient
 *      alone — the claim stops concurrency, the Stripe key stops retries.
 *   5. Hand the succeeded refund to handleRefund(), the webhook's own function.
 *      The ledger is written THERE and nowhere else, keyed `refund:<id>`, so the
 *      real webhook landing later is a no-op. A failure here is reported, never
 *      thrown: the money has already gone back to the customer and a 500 would
 *      tell the operator the opposite of the truth.
 */
export async function issueRefund(args: IssueRefundArgs): Promise<IssueRefundResult> {
  const payment = await getPayment(args.paymentIntentId);
  if (!payment) {
    throw new RefundError('payment_not_found',
      `no recorded payment for ${args.paymentIntentId}. Only payments this system granted credit for can be refunded here — ` +
      'refund it in the Stripe dashboard instead; the webhook will still apply the clawback.', 404);
  }
  if (!payment.payment_intent) {
    throw new RefundError('no_payment_intent',
      'this payment has no PaymentIntent recorded, so there is nothing Stripe can refund', 409);
  }
  const pi = payment.payment_intent;

  // 2. What Stripe says is refundable RIGHT NOW.
  const view = await fetchStripeView(pi);
  if (!view.ok || view.refundable_cents == null) {
    throw new RefundError('stripe_unavailable',
      `could not read the live refundable amount from Stripe (${view.error ?? 'unknown error'}) — refusing to refund blind`, 502);
  }
  if (view.refundable_cents <= 0) {
    throw new RefundError('nothing_refundable',
      `this payment has nothing left to refund (Stripe reports ${view.amount_refunded_cents ?? 0}¢ of ` +
      `${view.amount_received_cents ?? 0}¢ already refunded)`, 409);
  }

  const requested = args.amountCents == null ? view.refundable_cents : Math.round(args.amountCents);
  if (!Number.isSafeInteger(requested) || requested <= 0) {
    throw new RefundError('bad_amount', 'refund amount must be a positive whole number of cents');
  }
  if (requested > MAX_REFUND_CENTS) {
    throw new RefundError('bad_amount', `refund amount ${requested}¢ is out of range`);
  }
  if (requested > view.refundable_cents) {
    throw new RefundError('amount_exceeds_refundable',
      `Stripe reports only ${view.refundable_cents}¢ still refundable on this payment, but ${requested}¢ was requested`, 409);
  }

  // 3. Claim. The UNIQUE on idempotency_key is what makes a double-submit safe.
  const requestId = 'rr_' + ulid();
  const claimed = await db.execute(sql`
    INSERT INTO billing_refund_requests (
      id, org_id, payment_intent_id, checkout_session_id, order_id, amount_cents, currency,
      state, stripe_reason, reason, idempotency_key, actor_id, actor_type, created_at, updated_at
    ) VALUES (
      ${requestId}, ${payment.org_id}, ${pi}, ${payment.checkout_session}, ${payment.order_id},
      ${requested}, ${(view.currency ?? 'usd').toLowerCase()}, 'pending', ${args.stripeReason ?? null},
      ${args.reason}, ${args.idempotencyKey}, ${args.actorId}, 'admin', now(), now()
    )
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id
  `) as any[];

  if (!claimed.length) {
    // This exact key was already claimed. What that means depends ENTIRELY on how
    // far the first attempt got, and the two cases need opposite responses.
    const [prior] = await db.execute(sql`
      SELECT id, state, amount_cents, stripe_refund_id, org_id, reason, stripe_reason, failure_message
        FROM billing_refund_requests WHERE idempotency_key = ${args.idempotencyKey} LIMIT 1
    `) as any[];
    if (!prior) {
      // The row lost the INSERT race and then vanished — only reachable if
      // something deleted it mid-flight. Refuse rather than guess.
      throw new RefundError('claim_vanished',
        'the refund claim for this idempotency key disappeared mid-request — retry with a new key', 409);
    }

    // TERMINAL: the first attempt reached Stripe and got an answer. Report it;
    // issuing a second refund here would be a duplicate.
    if (prior.stripe_refund_id || prior.state === 'succeeded' || prior.state === 'failed') {
      return {
        applied: false,
        request_id: prior.id,
        state: prior.state,
        refund_id: prior.stripe_refund_id ?? null,
        amount_cents: num(prior.amount_cents),
        amount_usd: num(prior.amount_cents) / 100,
        org_id: prior.org_id ?? payment.org_id,
        clawback: { applied: false, error: null },
        message: prior.state === 'failed'
          // A failed attempt is NOT retryable under the same key: Stripe replays
          // the original response for an idempotency key it has already seen, so
          // the retry would just re-read the failure. Say so, instead of leaving
          // an operator clicking a button that can never work.
          ? `an earlier attempt with this idempotency key FAILED (${prior.failure_message ?? 'no detail recorded'}) — retry with a NEW idempotency key`
          : 'this refund was already issued with the same idempotency key — no second refund was issued',
      };
    }

    // NON-TERMINAL: 'pending' with no refund id. The first attempt claimed the
    // row and then died — before the Stripe call, during it, or after it but
    // before we could record the answer. We CANNOT tell which from here, and the
    // three have completely different meanings for the customer.
    //
    // THE BUG THIS REPLACES: this used to return "already requested — no second
    // refund was issued", which is a guess dressed as a fact. In the
    // died-before-Stripe case nothing was ever refunded, so the row became a
    // tombstone that permanently blocked the refund it existed to protect: the
    // customer never got their money and the operator was told it was handled.
    //
    // So resume instead of reporting. resumeRefund() asks Stripe what actually
    // happened and finishes the job either way.
    console.warn(`[payments] resuming stalled refund request ${prior.id} (pi=${pi}) — claimed but never settled`);
    return resumeRefund(prior, payment, args);
  }

  // 4. Stripe. Same key, so a retry that never saw our response cannot double-refund.
  const refund = await createStripeRefund({
    requestId, payment, pi, requested,
    stripeReason: args.stripeReason ?? null,
    reason: args.reason,
    idempotencyKey: args.idempotencyKey,
    actorId: args.actorId,
  });

  return settleRefund({ requestId, refund, payment, pi, requested, args });
}

/**
 * The Stripe call, plus the failure bookkeeping that must survive it.
 *
 * `platinum_request_id` on the refund's metadata is not decoration: it is the
 * identity resumeRefund() uses to ask "did my earlier attempt actually create
 * this?" long after Stripe's ~24h idempotency-key window has closed.
 */
async function createStripeRefund(a: {
  requestId: string;
  payment: PaymentRow;
  pi: string;
  requested: number;
  stripeReason: string | null;
  reason: string;
  idempotencyKey: string;
  actorId: string | null;
}): Promise<any> {
  try {
    return await getStripe().refunds.create({
      payment_intent: a.pi,
      amount: a.requested,
      ...(a.stripeReason ? { reason: a.stripeReason as any } : {}),
      metadata: {
        // org_id is recorded for a human reading the Stripe dashboard. The
        // clawback path deliberately REFUSES to attribute off this field
        // (allowMetadataFallback: false) — it is documentation, not authority.
        org_id: a.payment.org_id,
        platinum_request_id: a.requestId,
        platinum_reason: a.reason.slice(0, 400),
      },
    }, { idempotencyKey: a.idempotencyKey });
  } catch (e: any) {
    const code = str(e?.code) ?? str(e?.type) ?? 'stripe_error';
    const message = e?.message ?? String(e);
    await db.execute(sql`
      UPDATE billing_refund_requests
         SET state = 'failed', failure_code = ${code}, failure_message = ${String(message).slice(0, 1000)}, updated_at = now()
       WHERE id = ${a.requestId}
    `);
    await billingAudit({
      orgId: a.payment.org_id, action: 'billing.admin_refund_failed', resourceType: 'payment_intent',
      resourceId: a.pi,
      metadata: { request_id: a.requestId, amount_cents: a.requested, code, message, actor_id: a.actorId },
      status: 'error',
    });
    throw new RefundError('stripe_refund_failed', `Stripe refused the refund: ${message}`, 502);
  }
}

/**
 * Record what Stripe returned, then move the money. Shared by the first attempt
 * and by resumeRefund(), so a resumed request settles through exactly the same
 * steps — there is no second, subtly-different completion path to drift.
 */
async function settleRefund(a: {
  requestId: string;
  refund: any;
  payment: PaymentRow;
  pi: string;
  requested: number;
  args: { stripeReason?: string | null; reason: string; actorId: string | null };
  resumed?: boolean;
}): Promise<IssueRefundResult> {
  const { requestId, refund, payment, pi, requested } = a;
  const refundId = str(refund?.id);
  const status = String(refund?.status ?? 'unknown');
  // 'succeeded' and 'pending' are both non-failures. A card refund settles
  // immediately; slower rails report 'pending' and settle via webhook later.
  const state = status === 'failed' || status === 'canceled' ? 'failed'
    : status === 'succeeded' ? 'succeeded' : 'pending';
  await db.execute(sql`
    UPDATE billing_refund_requests
       SET state = ${state}, stripe_refund_id = ${refundId}, amount_cents = ${num(refund?.amount) || requested},
           failure_code = ${state === 'failed' ? status : null}, updated_at = now()
     WHERE id = ${requestId}
  `);

  // 5. The money. One path, shared with the webhook, idempotent on `refund:<id>`.
  const clawback: { applied: boolean; error: string | null } = { applied: false, error: null };
  if (state === 'succeeded') {
    try {
      await handleRefund({
        id: `admin:${requestId}`,
        type: 'refund.created',
        data: { object: refund },
      });
      clawback.applied = true;
    } catch (e: any) {
      // The customer HAS their money back. Report the reconciliation failure;
      // never rethrow, or the operator is told the refund did not happen.
      clawback.error = e?.message ?? String(e);
      console.error(`[payments] refund ${refundId} issued but the clawback failed: ${clawback.error}`);
      await billingAudit({
        orgId: payment.org_id, action: 'billing.admin_refund_clawback_failed', resourceType: 'refund',
        resourceId: refundId,
        metadata: { request_id: requestId, error: clawback.error, amount_cents: requested },
        status: 'error',
      });
    }
  }

  await billingAudit({
    orgId: payment.org_id,
    action: 'billing.admin_refund_issued',
    resourceType: 'refund',
    resourceId: refundId,
    metadata: {
      request_id: requestId, payment_intent: pi, checkout_session: payment.checkout_session,
      order_id: payment.order_id, amount_cents: num(refund?.amount) || requested,
      stripe_status: status, stripe_reason: a.args.stripeReason ?? null, reason: a.args.reason,
      actor_id: a.args.actorId, clawback_applied: clawback.applied, clawback_error: clawback.error,
      resumed: a.resumed === true,
    },
    status: state === 'failed' ? 'error' : 'ok',
  });

  return {
    applied: true,
    request_id: requestId,
    state,
    refund_id: refundId,
    amount_cents: num(refund?.amount) || requested,
    amount_usd: (num(refund?.amount) || requested) / 100,
    org_id: payment.org_id,
    clawback,
    ...(state === 'pending'
      ? { message: 'Stripe accepted the refund but has not settled it yet — the credit clawback lands when it does' }
      : {}),
    ...(a.resumed ? { resumed: true } : {}),
  };
}

/**
 * Finish a refund request that was claimed but never settled.
 *
 * The window: we write the claim row BEFORE calling Stripe (that ordering is what
 * stops two operators racing into two real refunds). If the process dies in that
 * window the row sits at 'pending' with no refund id, and from the row alone
 * there is no way to tell whether Stripe was never called, was called and
 * answered into a dropped connection, or answered fine and we died before the
 * UPDATE. Those three differ by whether the customer has their money.
 *
 * So ask Stripe, in this order:
 *
 *   1. IS THERE ALREADY A REFUND CARRYING THIS REQUEST ID? Every refund we create
 *      stamps `metadata.platinum_request_id`, so this identifies our own work
 *      with no dependence on Stripe's idempotency-key window — which matters,
 *      because that window is ~24h and a stalled row can be found much later.
 *      Found ⇒ adopt it: the money already moved, we just never recorded it.
 *
 *   2. OTHERWISE RE-DRIVE THE CREATE, under the SAME idempotency key. This is
 *      precisely what the key is for: if the original request did reach Stripe,
 *      Stripe replays that refund instead of making a second one; if it never
 *      arrived, this is the first real attempt.
 *
 * Step 1 is what makes step 2 safe once the key has expired. With step 2 alone, a
 * resume after 24h of a request that HAD reached Stripe would issue a duplicate
 * refund — the exact failure the claim row exists to prevent.
 */
async function resumeRefund(
  prior: any,
  payment: PaymentRow,
  args: IssueRefundArgs,
): Promise<IssueRefundResult> {
  const pi = payment.payment_intent as string;
  const requestId = prior.id as string;
  const requested = num(prior.amount_cents);
  // Replay the ORIGINAL request's terms, not the current caller's: the same
  // idempotency key must always mean the same refund. A retry that quietly
  // changed the amount would be a different refund wearing the same name.
  const settleArgs = {
    stripeReason: (str(prior.stripe_reason) as any) ?? null,
    reason: str(prior.reason) ?? args.reason,
    actorId: args.actorId,
  };

  let adopted: any = null;
  try {
    const list: any = await getStripe().refunds.list({ payment_intent: pi, limit: 100 });
    adopted = (list?.data ?? []).find((r: any) => r?.metadata?.platinum_request_id === requestId) ?? null;
  } catch (e: any) {
    // Without this answer we cannot safely re-drive: a re-create past the key
    // window would double-refund. Refuse and let the operator retry.
    throw new RefundError('stripe_unavailable',
      `a previous attempt for this idempotency key stalled, and Stripe could not be read to find out whether it went through (${e?.message ?? e}) — retry shortly`, 502);
  }

  if (adopted) {
    console.warn(`[payments] resume ${requestId}: adopting refund ${adopted.id} that Stripe already had`);
    return settleRefund({ requestId, refund: adopted, payment, pi, requested, args: settleArgs, resumed: true });
  }

  const refund = await createStripeRefund({
    requestId, payment, pi, requested,
    stripeReason: settleArgs.stripeReason,
    reason: settleArgs.reason,
    idempotencyKey: args.idempotencyKey,
    actorId: args.actorId,
  });
  console.warn(`[payments] resume ${requestId}: no prior refund at Stripe — issued ${refund?.id}`);
  return settleRefund({ requestId, refund, payment, pi, requested, args: settleArgs, resumed: true });
}
