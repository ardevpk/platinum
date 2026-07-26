// Saved cards. Card METADATA only — brand/last4/expiry. No PAN, no CVC, nothing
// PCI-relevant ever reaches this process; the card itself lives at Stripe and we
// hold an opaque `pm_…` handle.
//
// Why this file has to exist before auto top-up can work at all: an off-session
// PaymentIntent needs BOTH a customer and a reusable PaymentMethod attached to
// that customer. Stripe only attaches one when the Checkout Session was created
// with `payment_intent_data.setup_future_usage = 'off_session'`. Every session we
// created before that flag existed produced a one-shot payment method, which is
// exactly why every org that "enabled" auto top-up has been silently inert.

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { getStripe } from './stripe';
import { getAccount, setAutoTopup, setAutoTopupPaymentMethod } from './credits';
import { billingAudit } from './billingOrders';
import { maybeEvaluateOrg, grantCardMilestone } from './tierUpgrade';

export interface SavedCard {
  id: string;                       // OUR row id — what the DELETE endpoint takes
  orgId: string;
  stripePaymentMethodId: string;
  stripeCustomerId: string;
  brand: string | null;
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
  isDefault: boolean;
  detachedAt: Date | null;
  createdAt: Date | null;
}

const COLS = sql`id, org_id, stripe_payment_method_id, stripe_customer_id, brand, last4,
                 exp_month, exp_year, is_default, detached_at, created_at`;

function toCard(r: any): SavedCard {
  const n = (v: unknown) => (v == null ? null : Number(v));
  return {
    id: r.id,
    orgId: r.org_id,
    stripePaymentMethodId: r.stripe_payment_method_id,
    stripeCustomerId: r.stripe_customer_id,
    brand: r.brand ?? null,
    last4: r.last4 ?? null,
    expMonth: n(r.exp_month),
    expYear: n(r.exp_year),
    isDefault: !!r.is_default,
    detachedAt: r.detached_at ?? null,
    createdAt: r.created_at ?? null,
  };
}

/** Active (non-detached) cards for an org, default first. Member-readable. */
export async function listPaymentMethods(orgId: string): Promise<SavedCard[]> {
  const rows = await db.execute(sql`
    SELECT ${COLS} FROM billing_payment_methods
     WHERE org_id = ${orgId} AND detached_at IS NULL
     ORDER BY is_default DESC, created_at DESC
  `) as any[];
  return rows.map(toCard);
}

/** One card by OUR row id, org-scoped. Detached rows are still returned so a
 *  historical topup_attempt can be explained; callers that need a chargeable
 *  card must check `detachedAt`. */
export async function getPaymentMethod(orgId: string, id: string): Promise<SavedCard | null> {
  const rows = await db.execute(sql`
    SELECT ${COLS} FROM billing_payment_methods
     WHERE org_id = ${orgId} AND id = ${id} LIMIT 1
  `) as any[];
  return rows.length ? toCard(rows[0]) : null;
}

/** Same lookup without the org filter, for the sweep (which already trusts the
 *  credit_accounts row it read the id from). Returns the org so the caller can
 *  assert the pairing. */
export async function getPaymentMethodById(id: string): Promise<SavedCard | null> {
  const rows = await db.execute(sql`
    SELECT ${COLS} FROM billing_payment_methods WHERE id = ${id} LIMIT 1
  `) as any[];
  return rows.length ? toCard(rows[0]) : null;
}

export async function hasSavedCard(orgId: string): Promise<boolean> {
  const rows = await db.execute(sql`
    SELECT 1 AS ok FROM billing_payment_methods
     WHERE org_id = ${orgId} AND detached_at IS NULL LIMIT 1
  `) as any[];
  return rows.length > 0;
}

/**
 * Idempotent upsert of one card.
 *
 * Keyed on `stripe_payment_method_id` (UNIQUE), so a repeat purchase with the
 * same saved card refreshes the metadata instead of piling up duplicate rows,
 * and re-using a card the customer had previously removed UN-detaches it (the
 * alternative — a second row for the same pm_ id — is impossible under the
 * UNIQUE, so the row must be revived or the customer could never re-add a card).
 *
 * `is_default` is computed as "this org has no other active card". Two concurrent
 * checkouts could both see that as true, so the winner clears everyone else's
 * flag immediately after — last writer wins, exactly one default survives.
 */
export async function recordPaymentMethod(args: {
  orgId: string;
  stripePaymentMethodId: string;
  stripeCustomerId: string;
  brand?: string | null;
  last4?: string | null;
  expMonth?: number | null;
  expYear?: number | null;
}): Promise<SavedCard> {
  const id = 'pm_' + ulid();
  const int = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);
  const str = (v: unknown) => (typeof v === 'string' && v.length > 0 && v.length <= 64 ? v : null);
  const rows = await db.execute(sql`
    INSERT INTO billing_payment_methods (
      id, org_id, stripe_payment_method_id, stripe_customer_id,
      brand, last4, exp_month, exp_year, is_default, detached_at, created_at
    )
    SELECT ${id}, ${args.orgId}, ${args.stripePaymentMethodId}, ${args.stripeCustomerId},
           ${str(args.brand)}, ${str(args.last4)}, ${int(args.expMonth)}, ${int(args.expYear)},
           NOT EXISTS (
             SELECT 1 FROM billing_payment_methods
              WHERE org_id = ${args.orgId} AND detached_at IS NULL
           ),
           NULL, now()
    ON CONFLICT (stripe_payment_method_id) DO UPDATE SET
      brand       = COALESCE(EXCLUDED.brand, billing_payment_methods.brand),
      last4       = COALESCE(EXCLUDED.last4, billing_payment_methods.last4),
      exp_month   = COALESCE(EXCLUDED.exp_month, billing_payment_methods.exp_month),
      exp_year    = COALESCE(EXCLUDED.exp_year, billing_payment_methods.exp_year),
      -- Revive a previously removed card.
      detached_at = NULL
    -- A pm_ id can never legitimately move tenants (Stripe mints a distinct
    -- PaymentMethod per Customer, and customers are 1:1 with orgs). Refusing the
    -- update rather than letting it through is what stops a colliding id from
    -- rewriting ANOTHER org's card row and handing us a cross-org row id below.
    WHERE billing_payment_methods.org_id = EXCLUDED.org_id
    RETURNING ${COLS}
  `) as any[];
  if (!rows.length) {
    throw new Error(
      `recordPaymentMethod: ${args.stripePaymentMethodId} is already recorded against a different org — refusing cross-tenant write`,
    );
  }
  const card = toCard(rows[0]);
  void grantCardMilestone(card.orgId);   // one-time card-linked bonus (new event)
  void maybeEvaluateOrg(card.orgId);      // a saved card may unlock the next tier
  if (card.isDefault) {
    await db.execute(sql`
      UPDATE billing_payment_methods SET is_default = false
       WHERE org_id = ${card.orgId} AND id <> ${card.id} AND is_default
    `);
  }
  return card;
}

/**
 * Capture the card from a completed Checkout Session and point auto top-up at it
 * when the account has none.
 *
 * Never throws — a card-metadata write must not turn a webhook whose GRANT
 * already landed into a 500, because Stripe would then redeliver forever while
 * the customer's credits are already in place. A miss self-heals on the next
 * purchase, and the operator sees the audit row.
 */
export async function captureCardFromCheckoutSession(session: any): Promise<SavedCard | null> {
  const orgId: string | undefined = session?.metadata?.org_id;
  if (!orgId) return null;
  try {
    const piId = typeof session.payment_intent === 'string'
      ? session.payment_intent
      : session.payment_intent?.id;
    if (!piId) return null;

    const pi: any = await getStripe().paymentIntents.retrieve(piId, { expand: ['payment_method'] });
    const pm = pi?.payment_method;
    const pmId = typeof pm === 'string' ? pm : pm?.id;
    const customerId = (typeof pi?.customer === 'string' ? pi.customer : pi?.customer?.id)
      ?? (typeof session.customer === 'string' ? session.customer : session.customer?.id);
    if (!pmId || !customerId) {
      console.warn(`[payment-methods] session ${session.id}: no reusable payment method on ${piId}`);
      return null;
    }
    // Only cards are storable here (the table's columns are card-shaped) and only
    // cards can be charged off-session by the sweep. Anything else is ignored.
    if (typeof pm === 'object' && pm?.type && pm.type !== 'card') {
      console.log(`[payment-methods] session ${session.id}: skipping non-card method (${pm.type})`);
      return null;
    }
    const card = typeof pm === 'object' ? pm?.card : null;
    const saved = await recordPaymentMethod({
      orgId,
      stripePaymentMethodId: pmId,
      stripeCustomerId: customerId,
      brand: card?.brand ?? null,
      last4: card?.last4 ?? null,
      expMonth: card?.exp_month ?? null,
      expYear: card?.exp_year ?? null,
    });

    // Wire auto top-up to it only if nothing is wired yet. Never re-point an
    // existing selection: a customer who chose which card funds auto top-up must
    // not have that silently changed by an unrelated one-off purchase.
    const acct = await getAccount(orgId);
    if (!acct.autoTopupPaymentMethodId) {
      await setAutoTopupPaymentMethod(orgId, saved.id);
      console.log(`[payment-methods] org=${orgId} auto-topup card set to ${saved.brand ?? 'card'} ••••${saved.last4 ?? '????'}`);
    }
    return saved;
  } catch (e: any) {
    console.warn(`[payment-methods] capture failed for session ${session?.id}: ${e?.message ?? e}`);
    await billingAudit({
      orgId,
      action: 'billing.card_capture_failed',
      resourceType: 'checkout_session',
      resourceId: session?.id ?? null,
      metadata: { error: String(e?.message ?? e) },
      status: 'error',
    });
    return null;
  }
}

export interface DetachResult {
  card: SavedCard;
  /** True when removing this card also switched auto top-up off. */
  autoTopupDisabled: boolean;
  /** Human explanation for the UI when autoTopupDisabled. */
  reason: string | null;
  /** True when Stripe had already lost the payment method (tolerated). */
  alreadyGoneAtStripe: boolean;
}

/**
 * Remove a card: detach at Stripe, soft-detach the row, and — if this was the
 * auto top-up card — clear the pointer AND switch auto top-up off, preserving the
 * stored threshold/amount so re-adding a card restores the old settings.
 *
 * Deliberately does NOT silently re-point auto top-up at another saved card:
 * charging a card the customer never nominated for recurring use is worse than
 * turning the feature off and saying so.
 *
 * The row is soft-detached rather than deleted so a historical topup_attempt
 * still resolves to the card that funded it.
 */
export async function detachPaymentMethod(orgId: string, card: SavedCard): Promise<DetachResult> {
  let alreadyGone = false;
  try {
    await getStripe().paymentMethods.detach(card.stripePaymentMethodId);
  } catch (e: any) {
    // resource_missing == the customer already removed it in the Stripe dashboard,
    // or it was never attached. Our row is the thing that must end up consistent.
    if (e?.code === 'resource_missing' || e?.raw?.code === 'resource_missing') {
      alreadyGone = true;
    } else {
      throw e;
    }
  }

  await db.execute(sql`
    UPDATE billing_payment_methods
       SET detached_at = COALESCE(detached_at, now()), is_default = false
     WHERE id = ${card.id} AND org_id = ${orgId}
  `);

  const acct = await getAccount(orgId);
  let autoTopupDisabled = false;
  let reason: string | null = null;
  if (acct.autoTopupPaymentMethodId === card.id) {
    await setAutoTopupPaymentMethod(orgId, null);
    if (acct.autoTopupEnabled) {
      // Preserve threshold + amount: the customer's configuration survives, only
      // the funding source is gone.
      await setAutoTopup(orgId, false, acct.autoTopupThresholdMicros, acct.autoTopupAmountMicros);
      autoTopupDisabled = true;
      reason = 'auto top-up was turned off because it was funded by this card — add a card and re-enable it';
    } else {
      reason = 'this card was selected for auto top-up; auto top-up now has no card';
    }
  }

  // Promote a remaining card to default so the org is never left with cards but
  // no default (the UI reads is_default to pre-select).
  if (card.isDefault) {
    await db.execute(sql`
      UPDATE billing_payment_methods SET is_default = true
       WHERE id = (
         SELECT id FROM billing_payment_methods
          WHERE org_id = ${orgId} AND detached_at IS NULL
          ORDER BY created_at DESC LIMIT 1
       )
    `);
  }

  await billingAudit({
    orgId,
    action: 'billing.payment_method_detached',
    resourceType: 'payment_method',
    resourceId: card.id,
    metadata: {
      stripe_payment_method: card.stripePaymentMethodId,
      brand: card.brand,
      last4: card.last4,
      auto_topup_disabled: autoTopupDisabled,
      already_gone_at_stripe: alreadyGone,
    },
  });

  // Removing a card can revoke tier qualification (t2 needs a card on file), so
  // reclaim promptly instead of waiting for the sweep.
  void maybeEvaluateOrg(orgId);

  return {
    card: { ...card, detachedAt: new Date(), isDefault: false },
    autoTopupDisabled,
    reason,
    alreadyGoneAtStripe: alreadyGone,
  };
}

/** Mark a card unusable without a Stripe round-trip. Used by the sweep when
 *  Stripe reports the payment method no longer exists. */
export async function markPaymentMethodGone(cardId: string): Promise<void> {
  await db.execute(sql`
    UPDATE billing_payment_methods
       SET detached_at = COALESCE(detached_at, now()), is_default = false
     WHERE id = ${cardId}
  `);
}

/** Wire-shape for the API. Never exposes the Stripe pm_ handle. */
export function cardPublic(c: SavedCard | null): null | {
  id: string; brand: string | null; last4: string | null;
  exp_month: number | null; exp_year: number | null; is_default: boolean; created_at: Date | null;
} {
  if (!c) return null;
  return {
    id: c.id,
    brand: c.brand,
    last4: c.last4,
    exp_month: c.expMonth,
    exp_year: c.expYear,
    is_default: c.isDefault,
    created_at: c.createdAt,
  };
}
