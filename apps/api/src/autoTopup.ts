// Off-session auto top-up. Charges a saved card when an org's balance falls
// below its threshold, so long-running work doesn't die at $0.
//
// This is the first code that ever moves money with NO human in the loop, so
// every guarantee below is load-bearing:
//
//   TOP-UP-TO-TARGET, not add-a-fixed-amount. target = threshold + amount and we
//   charge target − balance. "Add a fixed amount" cannot terminate: at balance
//   −$100 / threshold $500 / amount $501 it lands on $401, still below threshold,
//   and re-fires every cooldown window forever. Requiring amount > threshold does
//   NOT fix that, which is why the naive design is absent here entirely.
//
//   AT MOST ONE in-flight attempt per org, enforced by the DATABASE
//   (topup_attempts_one_inflight_idx, a partial UNIQUE on org_id WHERE state IN
//   ('pending','processing')). The sweep INSERTs its claim and treats a 23505 as
//   "someone else is mid-charge, skip". A leader lock would not be sufficient: a
//   split-brained leader is exactly the scenario that double-charges, and the
//   window is wide open because the first PaymentIntent's webhook typically lands
//   several seconds after the charge.
//
//   ONE STRIPE IDEMPOTENCY KEY PER ATTEMPT, derived from the attempt id. A static
//   or per-org key is wrong twice over: Stripe prunes keys after ~24h (so it
//   cannot represent future top-ups), and within the window it would either
//   collapse two legitimate top-ups into one charge or replay a stale response.
//
//   CHARGE AND CREDIT RECONCILE EXACTLY. chargeCents = ceil(want / 10_000) and we
//   grant chargeCents × 10_000 µ$ — never a µ$ more than the customer paid.
//
//   requires_action SUSPENDS. SCA needs the customer back ON-session; a background
//   sweep can never satisfy it, so retrying only piles up failed PaymentIntents
//   and trips the issuer's velocity checks.
//
// sweepAutoTopups() NEVER throws: it runs inside the billing sampler loop.

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { cfgBool, cfgNumber, K } from './config';
import { getStripe } from './stripe';
import {
  applyCreditAdjustment, getAccount, suspendAutoTopup, clearAutoTopupSuspension,
} from './credits';
import { getPaymentMethodById, markPaymentMethodGone } from './paymentMethods';
import { billingAudit } from './billingOrders';

export type AttemptState = 'pending' | 'processing' | 'succeeded' | 'failed' | 'requires_action' | 'canceled';

/** Stripe's floor for a USD charge. Below this the API rejects with amount_too_small. */
const STRIPE_MIN_CENTS = 50;
/** Orgs examined per cycle. Bounds the Stripe fan-out of one sweep. */
const MAX_ORGS_PER_CYCLE = 100;
/**
 * An attempt with no PaymentIntent id this old is presumed dead (the CP died
 * between the claim and the Stripe call). We free the in-flight slot, but only
 * after confirming with Stripe that no charge exists for it — see reapStale().
 */
const STALE_NO_PI_MIN = 30;
/** An attempt WITH a PaymentIntent id this old is reconciled straight off Stripe. */
const STALE_WITH_PI_MIN = 60;

// Decline codes that will keep failing on the same card. Suspend so the sweep
// stops re-presenting it: 6 failed authorisations a day is how a card gets
// flagged, and the customer has to act either way.
const HARD_DECLINES = new Set([
  'card_declined', 'expired_card', 'insufficient_funds', 'incorrect_cvc',
  'card_not_supported', 'currency_not_supported', 'lost_card', 'stolen_card',
  'pickup_card', 'restricted_card', 'do_not_honor', 'transaction_not_allowed',
  'invalid_account', 'card_velocity_exceeded', 'authentication_required',
]);

// Declines that mean "the network hiccuped, present it again later". These arrive
// as StripeCardError like a real decline, so without this carve-out a transient
// issuer blip would suspend the org's auto top-up and need manual re-enabling.
const TRANSIENT_DECLINES = new Set([
  'processing_error', 'try_again_later', 'issuer_not_available',
  'approve_with_id', 'reenter_transaction',
]);

interface TopupConfig {
  minMicros: number;
  maxMicros: number;
  dailyCapCents: number;   // 0 == uncapped
  maxAttempts: number;
  cooldownMin: number;
}

function readConfig(): TopupConfig {
  const num = (k: string, fallback: number) => {
    const v = cfgNumber(k);
    return Number.isFinite(v) && v >= 0 ? v : fallback;
  };
  const minUsd = num(K.TOPUP_MIN_USD, 5);
  const maxUsd = Math.max(minUsd, num(K.TOPUP_MAX_USD, 2000));
  return {
    minMicros: Math.round(minUsd * 1_000_000),
    maxMicros: Math.round(maxUsd * 1_000_000),
    dailyCapCents: Math.round(num(K.TOPUP_DAILY_CAP_USD, 500) * 100),
    maxAttempts: Math.max(1, Math.round(num(K.TOPUP_MAX_ATTEMPTS, 6))),
    cooldownMin: Math.max(1, Math.round(num(K.TOPUP_COOLDOWN_MIN, 15))),
  };
}

/** Exported for the API boundary so /auto-topup validates against the same numbers. */
export function topupBoundsUsd(): { min_usd: number; max_usd: number } {
  const c = readConfig();
  return { min_usd: c.minMicros / 1_000_000, max_usd: c.maxMicros / 1_000_000 };
}

interface Candidate {
  orgId: string;
  balanceMicros: number;
  thresholdMicros: number;
  amountMicros: number;
  paymentMethodId: string;
}

/**
 * What to charge, given the live balance. Pure so the termination property is
 * directly testable.
 *
 * Returns null when nothing should be charged. `clampedBelowThreshold` means the
 * configured maximum cannot reach the target in one go: we charge the max and let
 * the NEXT cooldown window continue climbing, rather than looping now.
 */
export function planTopup(
  c: { balanceMicros: number; thresholdMicros: number; amountMicros: number },
  cfg: TopupConfig,
): null | {
  targetMicros: number; creditMicros: number; chargeCents: number;
  clampedBelowThreshold: boolean; clamped: 'min' | 'max' | null;
} {
  const { balanceMicros: balance, thresholdMicros: threshold, amountMicros: amount } = c;
  if (![balance, threshold, amount].every((v) => Number.isFinite(v))) return null;
  if (!(threshold > 0) || !(amount > 0)) return null;
  if (balance >= threshold) return null;                    // no longer eligible

  const targetMicros = threshold + amount;
  const want = targetMicros - balance;                      // > 0 by the guard above
  let creditMicros = want;
  let clamped: 'min' | 'max' | null = null;
  if (creditMicros < cfg.minMicros) { creditMicros = cfg.minMicros; clamped = 'min'; }
  if (creditMicros > cfg.maxMicros) { creditMicros = cfg.maxMicros; clamped = 'max'; }

  // Charge whole cents, then grant EXACTLY what we charged so the two reconcile.
  const chargeCents = Math.ceil(creditMicros / 10_000);
  creditMicros = chargeCents * 10_000;
  if (!Number.isSafeInteger(chargeCents) || chargeCents <= 0) return null;

  return {
    targetMicros,
    creditMicros,
    chargeCents,
    clampedBelowThreshold: balance + creditMicros < threshold,
    clamped,
  };
}

// ── the sweep ─────────────────────────────────────────────────────────────

/**
 * One cycle. Called from the billing sampler loop (NOT wired here). Never throws;
 * every org is isolated so one bad card cannot stall the rest.
 */
export async function sweepAutoTopups(): Promise<void> {
  if (!cfgBool(K.AUTO_TOPUP)) return;                       // cheap-return when off

  const cfg = readConfig();
  let candidates: Candidate[] = [];
  try {
    await reapStaleAttempts();
    candidates = await findCandidates();
  } catch (e: any) {
    console.warn(`[topup] sweep setup failed: ${e?.message ?? e}`);
    return;
  }
  if (candidates.length === 0) return;

  let charged = 0, skipped = 0, failed = 0;
  for (const cand of candidates) {
    try {
      const outcome = await topUpOrg(cand, cfg);
      if (outcome === 'charged') charged++;
      else if (outcome === 'failed') failed++;
      else skipped++;
    } catch (e: any) {
      failed++;
      console.error(`[topup] org=${cand.orgId} unhandled error: ${e?.message ?? e}`);
    }
  }
  console.log(`[topup] cycle: candidates=${candidates.length} charged=${charged} skipped=${skipped} failed=${failed}`);
}

async function findCandidates(): Promise<Candidate[]> {
  const rows = await db.execute(sql`
    SELECT ca.org_id, ca.balance_micros, ca.auto_topup_threshold_micros AS threshold,
           ca.auto_topup_amount_micros AS amount, ca.auto_topup_payment_method_id AS pm_id
      FROM credit_accounts ca
      JOIN bauth_organization o ON o.id = ca.org_id
     WHERE ca.auto_topup_enabled
       AND ca.auto_topup_suspended_at IS NULL
       AND ca.auto_topup_payment_method_id IS NOT NULL
       AND ca.auto_topup_threshold_micros IS NOT NULL
       AND ca.auto_topup_amount_micros IS NOT NULL
       AND ca.balance_micros < ca.auto_topup_threshold_micros
       -- Internal orgs are never charged (same bypass billingGate.ts applies).
       AND COALESCE(o.metadata->>'internal', '') <> 'true'
       -- A soft-deleted tenant must never have its card charged again.
       AND NOT EXISTS (SELECT 1 FROM org_tombstones t WHERE t.org_id = ca.org_id)
     ORDER BY ca.balance_micros ASC
     LIMIT ${MAX_ORGS_PER_CYCLE}
  `) as any[];
  return rows.map((r) => ({
    orgId: r.org_id,
    balanceMicros: Number(r.balance_micros),
    thresholdMicros: Number(r.threshold),
    amountMicros: Number(r.amount),
    paymentMethodId: r.pm_id,
  }));
}

type Outcome = 'charged' | 'skipped' | 'failed';

async function topUpOrg(cand: Candidate, cfg: TopupConfig): Promise<Outcome> {
  const { orgId } = cand;

  // ── guards, each with its own log line so an operator can tell WHICH one bit ──
  const g = await readGuards(orgId, cfg.cooldownMin);
  if (g.inCooldown) {
    console.log(`[topup] org=${orgId} skip: cooldown (last attempt ${g.lastAttemptMinAgo}m ago < ${cfg.cooldownMin}m)`);
    return 'skipped';
  }
  if (g.attempts24h >= cfg.maxAttempts) {
    console.warn(`[topup] org=${orgId} skip: attempt cap (${g.attempts24h}/${cfg.maxAttempts} in 24h)`);
    return 'skipped';
  }

  // ── the card must exist and be chargeable BEFORE we burn an attempt row ──
  const card = await getPaymentMethodById(cand.paymentMethodId);
  if (!card || card.orgId !== orgId) {
    console.warn(`[topup] org=${orgId} suspend: auto-topup card ${cand.paymentMethodId} not found`);
    await suspendAutoTopup(orgId, 'saved card missing');
    await notifySuspended(orgId, 'saved card missing');
    return 'skipped';
  }
  if (card.detachedAt) {
    console.warn(`[topup] org=${orgId} suspend: auto-topup card ${card.id} was removed`);
    await suspendAutoTopup(orgId, 'saved card removed');
    await notifySuspended(orgId, 'saved card removed');
    return 'skipped';
  }

  // ── re-read the account: the balance may have recovered since the candidate
  // query (a purchase landed, a refund reversed). Charging on a stale read is a
  // charge the customer did not need. ──
  const acct = await getAccount(orgId);
  if (!acct.autoTopupEnabled || acct.autoTopupSuspendedAt || acct.autoTopupPaymentMethodId !== card.id) {
    console.log(`[topup] org=${orgId} skip: settings changed under the sweep`);
    return 'skipped';
  }
  const plan = planTopup({
    balanceMicros: acct.balanceMicros,
    thresholdMicros: acct.autoTopupThresholdMicros ?? cand.thresholdMicros,
    amountMicros: acct.autoTopupAmountMicros ?? cand.amountMicros,
  }, cfg);
  if (!plan) {
    console.log(`[topup] org=${orgId} skip: balance ${acct.balanceMicros}µ$ no longer below threshold`);
    return 'skipped';
  }
  if (plan.chargeCents < STRIPE_MIN_CENTS) {
    console.warn(`[topup] org=${orgId} skip: computed charge ${plan.chargeCents}¢ below Stripe's ${STRIPE_MIN_CENTS}¢ minimum`);
    return 'skipped';
  }

  // ── money cap over a rolling 24h of SUCCEEDED attempts ──
  // The cap is an ABSOLUTE bound on money: we never charge past it. But refusing
  // outright whenever one top-up would exceed it is wrong, because the shipped
  // defaults make that self-contradictory — max amount $2000 against a $500 daily
  // cap means an org configuring amount=$600 could never top up at all, it would
  // just suspend on its first sweep. So: charge the remaining headroom, and
  // suspend only once the headroom can no longer fund a minimum top-up.
  let chargeCents = plan.chargeCents;
  let creditMicros = plan.creditMicros;
  let capClamped = false;
  if (cfg.dailyCapCents > 0) {
    const remaining = cfg.dailyCapCents - g.chargedCents24h;
    const floorCents = Math.max(STRIPE_MIN_CENTS, Math.ceil(cfg.minMicros / 10_000));
    if (remaining < floorCents) {
      console.warn(
        `[topup] org=${orgId} suspend: daily cap exhausted (charged ${g.chargedCents24h}¢ of ${cfg.dailyCapCents}¢, ` +
        `${remaining}¢ left < ${floorCents}¢ minimum)`,
      );
      await suspendAutoTopup(orgId, 'daily cap exceeded');
      await notifySuspended(orgId, 'daily cap exceeded');
      await billingAudit({
        orgId,
        action: 'billing.topup_daily_cap',
        resourceType: 'credit_account',
        resourceId: orgId,
        metadata: {
          charged_cents_24h: g.chargedCents24h, would_charge_cents: plan.chargeCents,
          cap_cents: cfg.dailyCapCents, remaining_cents: remaining,
        },
        status: 'error',
      });
      return 'skipped';
    }
    if (chargeCents > remaining) {
      chargeCents = remaining;
      creditMicros = chargeCents * 10_000;      // charge and credit stay identical
      capClamped = true;
      console.warn(
        `[topup] org=${orgId} clamped to the remaining daily cap: charging ${chargeCents}¢ ` +
        `instead of ${plan.chargeCents}¢ (${g.chargedCents24h}¢ of ${cfg.dailyCapCents}¢ already used)`,
      );
    }
  }
  const stillBelow = acct.balanceMicros + creditMicros < (acct.autoTopupThresholdMicros ?? cand.thresholdMicros);
  if (plan.clampedBelowThreshold || (capClamped && stillBelow)) {
    console.warn(
      `[topup] org=${orgId} charging $${(creditMicros / 1_000_000).toFixed(2)} — still below threshold ` +
      `afterwards; the next cooldown window continues (NOT looping now)`,
    );
  }

  // ── CLAIM. The partial unique index is the concurrency guarantee. ──
  const attemptId = 'tua_' + ulid();
  const idempotencyKey = `topup_${attemptId}`;
  try {
    await db.execute(sql`
      INSERT INTO topup_attempts (
        id, org_id, state, trigger_balance_micros, threshold_micros, target_micros,
        charge_cents, credit_micros, stripe_idempotency_key, payment_method_id, created_at, updated_at
      ) VALUES (
        ${attemptId}, ${orgId}, 'pending', ${acct.balanceMicros},
        ${acct.autoTopupThresholdMicros ?? cand.thresholdMicros}, ${plan.targetMicros},
        ${chargeCents}, ${creditMicros}, ${idempotencyKey}, ${card.id}, now(), now()
      )
    `);
  } catch (e: any) {
    const code = e?.code ?? e?.cause?.code;
    if (code === '23505') {
      // An attempt is already pending/processing for this org — almost always the
      // previous cycle's charge whose webhook has not landed yet. THIS is what
      // makes a 60s sweep safe.
      console.log(`[topup] org=${orgId} skip: an attempt is already in flight`);
      return 'skipped';
    }
    throw e;
  }

  // ── charge ──
  // 'processing' BEFORE the network call: if the CP dies mid-flight the row still
  // holds the in-flight slot (no second charge), and reapStaleAttempts() resolves
  // it against Stripe later.
  await db.execute(sql`
    UPDATE topup_attempts SET state = 'processing', updated_at = now() WHERE id = ${attemptId}
  `);

  let pi: any;
  try {
    pi = await getStripe().paymentIntents.create({
      amount: chargeCents,
      currency: 'usd',
      customer: card.stripeCustomerId,
      payment_method: card.stripePaymentMethodId,
      off_session: true,
      confirm: true,
      description: 'Platinum auto top-up',
      metadata: { org_id: orgId, topup_attempt_id: attemptId },
    }, { idempotencyKey });
  } catch (e: any) {
    await handleChargeError(orgId, attemptId, card.id, e);
    return 'failed';
  }

  await db.execute(sql`
    UPDATE topup_attempts SET stripe_payment_intent_id = ${pi?.id ?? null}, updated_at = now()
     WHERE id = ${attemptId} AND stripe_payment_intent_id IS NULL
  `);

  if (pi?.status === 'succeeded') {
    await settleSucceeded(orgId, attemptId, pi.id, creditMicros, chargeCents);
    return 'charged';
  }
  // Stripe normally THROWS authentication_required for off_session; a returned
  // requires_action/requires_confirmation means the same thing.
  if (pi?.status === 'requires_action' || pi?.status === 'requires_confirmation' || pi?.status === 'requires_payment_method') {
    await settleRequiresAction(orgId, attemptId, pi.id, pi.status);
    return 'failed';
  }
  // processing (async capture) — leave the row in flight; the webhook settles it.
  console.log(`[topup] org=${orgId} attempt=${attemptId} pi=${pi?.id} status=${pi?.status} — awaiting webhook`);
  return 'skipped';
}

interface Guards {
  inCooldown: boolean;
  lastAttemptMinAgo: number | null;
  attempts24h: number;
  chargedCents24h: number;
}

async function readGuards(orgId: string, cooldownMin: number): Promise<Guards> {
  // 48h window covers the maximum cooldown (1440 min) and the 24h counters while
  // still riding topup_attempts_org_time_idx.
  const rows = await db.execute(sql`
    SELECT
      EXTRACT(EPOCH FROM (now() - MAX(created_at))) / 60 AS last_min_ago,
      COUNT(*) FILTER (WHERE created_at > now() - interval '24 hours') AS attempts_24h,
      COALESCE(SUM(charge_cents) FILTER (
        WHERE state = 'succeeded' AND created_at > now() - interval '24 hours'
      ), 0) AS charged_cents_24h
    FROM topup_attempts
    WHERE org_id = ${orgId} AND created_at > now() - interval '48 hours'
  `) as any[];
  const r = rows[0] ?? {};
  const lastMinAgo = r.last_min_ago == null ? null : Number(r.last_min_ago);
  return {
    inCooldown: lastMinAgo != null && lastMinAgo < cooldownMin,
    lastAttemptMinAgo: lastMinAgo == null ? null : Math.round(lastMinAgo),
    attempts24h: Number(r.attempts_24h ?? 0),
    chargedCents24h: Number(r.charged_cents_24h ?? 0),
  };
}

/**
 * Grant + settle. The ledger key `topup:<attemptId>` is what makes this safe to
 * call from BOTH the sweep and the webhook — whoever gets there second is a no-op.
 */
async function settleSucceeded(
  orgId: string, attemptId: string, piId: string | null, creditMicros: number, chargeCents: number,
): Promise<void> {
  const res = await applyCreditAdjustment({
    orgId,
    amountMicros: creditMicros,
    type: 'topup',
    idempotencyKey: `topup:${attemptId}`,
    externalRef: piId ?? undefined,
    description: 'Auto top-up',
    actorType: 'system',
    metadata: { topup_attempt_id: attemptId, payment_intent: piId, charge_cents: chargeCents },
  });
  await db.execute(sql`
    UPDATE topup_attempts
       SET state = 'succeeded',
           stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ${piId}),
           granted_at = COALESCE(granted_at, now()),
           settled_at = COALESCE(settled_at, now()),
           failure_code = NULL, failure_message = NULL,
           updated_at = now()
     WHERE id = ${attemptId}
  `);
  await clearNotification(orgId, 'topup_failed');
  await clearNotification(orgId, 'topup_requires_action');
  console.log(
    `[topup] org=${orgId} attempt=${attemptId} CHARGED ${chargeCents}¢ → +${creditMicros}µ$ ` +
    `applied=${res.applied} balance=${res.balanceMicros}µ$ pi=${piId}`,
  );
}

async function settleRequiresAction(orgId: string, attemptId: string, piId: string | null, status: string): Promise<void> {
  await db.execute(sql`
    UPDATE topup_attempts
       SET state = 'requires_action', failure_code = 'authentication_required',
           failure_message = ${`PaymentIntent status ${status}`},
           stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ${piId}),
           settled_at = COALESCE(settled_at, now()), updated_at = now()
     WHERE id = ${attemptId}
  `);
  // SCA cannot be completed by a background sweep — only the customer, on-session.
  await suspendAutoTopup(orgId, 'authentication required');
  await notifySuspended(orgId, 'authentication required', 'topup_requires_action');
  await billingAudit({
    orgId,
    action: 'billing.topup_requires_action',
    resourceType: 'topup_attempt',
    resourceId: attemptId,
    metadata: { payment_intent: piId, status },
    status: 'error',
  });
  console.warn(`[topup] org=${orgId} attempt=${attemptId} REQUIRES ACTION (${status}) — auto top-up suspended`);
}

/**
 * Classify a Stripe throw. The split that matters: a HARD decline suspends (the
 * card will keep failing and the customer must act), a TRANSIENT fault does NOT
 * (the next cooldown window retries), and an INVALID REQUEST suspends because
 * looping on our own misconfiguration burns the org's attempt budget daily.
 */
async function handleChargeError(orgId: string, attemptId: string, cardId: string, e: any): Promise<void> {
  const code: string = e?.code ?? e?.raw?.code ?? '';
  const declineCode: string = e?.decline_code ?? e?.raw?.decline_code ?? '';
  const type: string = e?.type ?? e?.raw?.type ?? '';
  const piId: string | null = e?.payment_intent?.id ?? e?.raw?.payment_intent?.id ?? null;
  const message = String(e?.message ?? e).slice(0, 500);

  if (code === 'authentication_required' || declineCode === 'authentication_required') {
    await settleRequiresAction(orgId, attemptId, piId, 'authentication_required');
    return;
  }

  // UNKNOWN OUTCOME. A connection error or timeout means we never learned whether
  // the PaymentIntent succeeded, and it very well may have. Recording it as
  // 'failed' released the one-in-flight slot AND put the row outside
  // reapStaleAttempts' scan (which only sees pending/processing), so nothing could
  // ever reconcile it. The next sweep then charged the same shortfall again under a
  // FRESH Stripe idempotency key, which Stripe cannot collapse: the customer paid
  // twice for one top-up. Keep the slot claimed and let the reaper settle it
  // against Stripe. Holding a slot is recoverable; double-charging is not.
  if (type === 'StripeConnectionError' || type === 'StripeAPIError' || code === 'lock_timeout') {
    await db.execute(sql`
      UPDATE topup_attempts
         SET state = 'processing',
             stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ${piId}),
             failure_code = ${(code || type || 'unknown_outcome').slice(0, 64)},
             failure_message = ${message},
             updated_at = now()
       WHERE id = ${attemptId}
    `);
    console.warn(`[topup] org=${orgId} attempt=${attemptId} UNKNOWN OUTCOME (${type || code}) — slot held for reconciliation`);
    return;
  }

  const transient = TRANSIENT_DECLINES.has(code) || TRANSIENT_DECLINES.has(declineCode);
  const hard = !transient && (HARD_DECLINES.has(code) || HARD_DECLINES.has(declineCode) || type === 'StripeCardError');
  const missing = code === 'resource_missing' || declineCode === 'resource_missing';
  const invalid = !transient && type === 'StripeInvalidRequestError';

  await db.execute(sql`
    UPDATE topup_attempts
       SET state = 'failed', failure_code = ${(declineCode || code || type || 'unknown').slice(0, 64)},
           failure_message = ${message},
           stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ${piId}),
           settled_at = now(), updated_at = now()
     WHERE id = ${attemptId}
  `);

  if (missing) {
    // The card no longer exists at Stripe (removed in the dashboard, or the
    // customer object was deleted). Our row is stale — mark it so the UI stops
    // offering it and the sweep stops choosing it.
    await markPaymentMethodGone(cardId);
    await suspendAutoTopup(orgId, 'saved card unavailable');
    await notifySuspended(orgId, 'saved card unavailable');
  } else if (hard) {
    const reason = `card declined (${declineCode || code || 'declined'})`;
    await suspendAutoTopup(orgId, reason);
    await notifySuspended(orgId, reason);
  } else if (invalid) {
    const reason = `payment could not be set up (${code || 'invalid_request'})`;
    await suspendAutoTopup(orgId, reason);
    await notifySuspended(orgId, reason);
  }

  const suspended = missing || hard || invalid;
  await billingAudit({
    orgId,
    action: 'billing.topup_failed',
    resourceType: 'topup_attempt',
    resourceId: attemptId,
    metadata: { code, decline_code: declineCode, type, payment_intent: piId, suspended, error: message },
    status: 'error',
  });
  console.warn(
    `[topup] org=${orgId} attempt=${attemptId} FAILED code=${code || type || 'unknown'} ` +
    `decline=${declineCode || '-'} suspended=${suspended}${suspended ? '' : ' (transient — will retry next window)'}`,
  );
}

// ── webhook reconciliation ────────────────────────────────────────────────
// Off-session top-ups emit PaymentIntent events, NOT Checkout Session events, so
// the purchase grant path in the webhook cannot see them at all.

/** `payment_intent.succeeded` carrying metadata.topup_attempt_id. */
export async function reconcileTopupSucceeded(pi: any, eventId: string): Promise<void> {
  const attemptId: string | undefined = pi?.metadata?.topup_attempt_id;
  if (!attemptId) return;
  const attempt = await getAttempt(attemptId);
  if (!attempt) {
    console.warn(`[topup] ${eventId}: pi ${pi.id} references unknown attempt ${attemptId}`);
    await billingAudit({
      orgId: pi?.metadata?.org_id ?? null,
      action: 'billing.topup_unknown_attempt',
      resourceType: 'payment_intent',
      resourceId: pi?.id ?? null,
      metadata: { topup_attempt_id: attemptId, event: eventId },
      status: 'error',
    });
    return;
  }
  // Trust the ATTEMPT row's amounts, never the event's — the row is what the
  // charge was computed from, and the ledger key makes a re-run a no-op whether
  // the sweep already granted or not.
  await settleSucceeded(
    attempt.orgId, attempt.id, pi.id ?? attempt.stripePaymentIntentId ?? null,
    attempt.creditMicros, attempt.chargeCents,
  );
}

/** `payment_intent.payment_failed` carrying metadata.topup_attempt_id. */
export async function reconcileTopupFailed(pi: any, eventId: string): Promise<void> {
  const attemptId: string | undefined = pi?.metadata?.topup_attempt_id;
  if (!attemptId) return;
  const attempt = await getAttempt(attemptId);
  if (!attempt) return;
  if (attempt.state === 'succeeded') {
    // A later failure event for an already-granted attempt would be Stripe
    // re-ordering; do not un-grant. Money already moved and is reconciled.
    console.warn(`[topup] ${eventId}: ignoring payment_failed for already-succeeded attempt ${attemptId}`);
    return;
  }
  const err = pi?.last_payment_error ?? {};
  const code = String(err.code ?? '');
  const declineCode = String(err.decline_code ?? '');
  if (code === 'authentication_required' || declineCode === 'authentication_required') {
    await settleRequiresAction(attempt.orgId, attempt.id, pi.id ?? null, 'authentication_required');
    return;
  }
  await db.execute(sql`
    UPDATE topup_attempts
       SET state = 'failed', failure_code = ${(declineCode || code || 'payment_failed').slice(0, 64)},
           failure_message = ${String(err.message ?? 'payment failed').slice(0, 500)},
           stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ${pi?.id ?? null}),
           settled_at = COALESCE(settled_at, now()), updated_at = now()
     WHERE id = ${attempt.id}
  `);
  if (HARD_DECLINES.has(code) || HARD_DECLINES.has(declineCode)) {
    const reason = `card declined (${declineCode || code})`;
    await suspendAutoTopup(attempt.orgId, reason);
    await notifySuspended(attempt.orgId, reason);
  }
  await billingAudit({
    orgId: attempt.orgId,
    action: 'billing.topup_failed',
    resourceType: 'topup_attempt',
    resourceId: attempt.id,
    metadata: { code, decline_code: declineCode, payment_intent: pi?.id ?? null, event: eventId, via: 'webhook' },
    status: 'error',
  });
  console.warn(`[topup] ${eventId}: attempt=${attempt.id} failed via webhook code=${code || declineCode || 'unknown'}`);
}

/**
 * Re-arm after the customer authenticates or replaces a card.
 *
 * Cancelling the stuck 'requires_action' attempt is the important half: it is not
 * in a terminal state for the in-flight index, so leaving it there would block
 * every future top-up for the org even once the card is fixed.
 */
export async function recoverAutoTopup(orgId: string): Promise<{ cleared: boolean; canceled: number }> {
  const canceled = await db.execute(sql`
    UPDATE topup_attempts
       SET state = 'canceled', settled_at = COALESCE(settled_at, now()), updated_at = now()
     WHERE org_id = ${orgId}
       AND state IN ('requires_action', 'pending', 'processing')
       AND granted_at IS NULL
       -- Never cancel an attempt that might still be a live authorisation.
       AND (stripe_payment_intent_id IS NULL OR state = 'requires_action')
     RETURNING id
  `) as any[];
  await clearAutoTopupSuspension(orgId);
  await clearNotification(orgId, 'topup_failed');
  await clearNotification(orgId, 'topup_requires_action');
  if (canceled.length) {
    console.log(`[topup] org=${orgId} recovery: suspension cleared, ${canceled.length} stuck attempt(s) canceled`);
  }
  return { cleared: true, canceled: canceled.length };
}

// ── stale-attempt reaper ──────────────────────────────────────────────────

/**
 * Free in-flight slots wedged by a CP that died mid-charge.
 *
 * Two cases, deliberately handled differently:
 *   • A PaymentIntent id IS recorded → ask Stripe what happened and settle. The
 *     money question has a definite answer; take it.
 *   • No PaymentIntent id → the charge may or may not have been created. We LIST
 *     the customer's recent PaymentIntents and match on metadata.topup_attempt_id
 *     before freeing the slot, because blindly failing the row would let the next
 *     cycle open a second charge for a shortfall that was already funded.
 */
async function reapStaleAttempts(): Promise<void> {
  const rows = await db.execute(sql`
    SELECT id, org_id, state, charge_cents, credit_micros, stripe_payment_intent_id, payment_method_id
      FROM topup_attempts
     WHERE state IN ('pending', 'processing')
       AND updated_at < now() - make_interval(mins => ${STALE_NO_PI_MIN}::int)
     ORDER BY updated_at
     LIMIT 50
  `) as any[];
  for (const r of rows) {
    const attempt = {
      id: r.id as string,
      orgId: r.org_id as string,
      chargeCents: Number(r.charge_cents),
      creditMicros: Number(r.credit_micros),
      piId: (r.stripe_payment_intent_id ?? null) as string | null,
      cardId: (r.payment_method_id ?? null) as string | null,
    };
    try {
      if (attempt.piId) {
        const ageOkRows = await db.execute(sql`
          SELECT 1 AS ok FROM topup_attempts
           WHERE id = ${attempt.id} AND updated_at < now() - make_interval(mins => ${STALE_WITH_PI_MIN}::int)
        `) as any[];
        if (!ageOkRows.length) continue;                    // give the webhook longer
        const pi: any = await getStripe().paymentIntents.retrieve(attempt.piId);
        await settleFromRetrievedPI(attempt, pi);
        continue;
      }
      // No PI id. Look for a charge Stripe may have created for this attempt.
      const found = await findPaymentIntentForAttempt(attempt.orgId, attempt.cardId, attempt.id);
      if (found) {
        await db.execute(sql`
          UPDATE topup_attempts SET stripe_payment_intent_id = ${found.id}, updated_at = now()
           WHERE id = ${attempt.id} AND stripe_payment_intent_id IS NULL
        `);
        await settleFromRetrievedPI({ ...attempt, piId: found.id }, found);
        continue;
      }
      await db.execute(sql`
        UPDATE topup_attempts
           SET state = 'failed', failure_code = 'abandoned',
               failure_message = 'no PaymentIntent was created for this attempt',
               settled_at = now(), updated_at = now()
         WHERE id = ${attempt.id} AND state IN ('pending', 'processing')
      `);
      console.warn(`[topup] reaped abandoned attempt=${attempt.id} org=${attempt.orgId} (no charge found at Stripe)`);
    } catch (e: any) {
      console.warn(`[topup] reap failed for attempt=${attempt.id}: ${e?.message ?? e}`);
    }
  }
}

async function settleFromRetrievedPI(
  attempt: { id: string; orgId: string; chargeCents: number; creditMicros: number; piId: string | null },
  pi: any,
): Promise<void> {
  if (pi?.status === 'succeeded') {
    await settleSucceeded(attempt.orgId, attempt.id, pi.id, attempt.creditMicros, attempt.chargeCents);
    console.log(`[topup] reaper settled attempt=${attempt.id} from Stripe (succeeded)`);
    return;
  }
  if (pi?.status === 'requires_action' || pi?.status === 'requires_confirmation' || pi?.status === 'requires_payment_method') {
    await settleRequiresAction(attempt.orgId, attempt.id, pi.id, pi.status);
    return;
  }
  if (pi?.status === 'processing') return;                  // still in flight; leave it
  await db.execute(sql`
    UPDATE topup_attempts
       SET state = 'failed', failure_code = ${String(pi?.status ?? 'unknown').slice(0, 64)},
           failure_message = 'resolved from Stripe by the stale-attempt reaper',
           settled_at = now(), updated_at = now()
     WHERE id = ${attempt.id} AND state IN ('pending', 'processing')
  `);
  console.warn(`[topup] reaper failed attempt=${attempt.id} (pi status ${pi?.status})`);
}

/** Scan the customer's recent PaymentIntents for one tagged with this attempt. */
async function findPaymentIntentForAttempt(
  orgId: string, cardId: string | null, attemptId: string,
): Promise<any | null> {
  try {
    const card = cardId ? await getPaymentMethodById(cardId) : null;
    const customer = card?.stripeCustomerId;
    // "I can't check" is NOT "there is no charge". Returning null here would free
    // the in-flight slot on an unverified guess; throwing leaves the row alone
    // (recoverAutoTopup() releases it when the customer fixes their card).
    if (!customer) throw new Error(`cannot resolve a Stripe customer for attempt ${attemptId}`);
    const list: any = await getStripe().paymentIntents.list({ customer, limit: 25 });
    for (const pi of list?.data ?? []) {
      if (pi?.metadata?.topup_attempt_id === attemptId) return pi;
    }
    return null;
  } catch (e: any) {
    console.warn(`[topup] org=${orgId} PI lookup for attempt=${attemptId} failed: ${e?.message ?? e}`);
    // Unknown is NOT "no charge": returning null would free the slot. Signal
    // "leave it alone" by throwing, which the caller logs and skips.
    throw e;
  }
}

interface AttemptRow {
  id: string; orgId: string; state: AttemptState; chargeCents: number; creditMicros: number;
  stripePaymentIntentId: string | null; grantedAt: Date | null;
}

async function getAttempt(id: string): Promise<AttemptRow | null> {
  const rows = await db.execute(sql`
    SELECT id, org_id, state, charge_cents, credit_micros, stripe_payment_intent_id, granted_at
      FROM topup_attempts WHERE id = ${id} LIMIT 1
  `) as any[];
  if (!rows.length) return null;
  const r = rows[0];
  return {
    id: r.id,
    orgId: r.org_id,
    state: r.state,
    chargeCents: Number(r.charge_cents),
    creditMicros: Number(r.credit_micros),
    stripePaymentIntentId: r.stripe_payment_intent_id ?? null,
    grantedAt: r.granted_at ?? null,
  };
}

/** Most recent attempt for an org — surfaced by /account so the UI can explain
 *  a suspension with the real failure text instead of a generic banner. */
export async function lastAttempt(orgId: string): Promise<null | {
  id: string; state: AttemptState; charge_cents: number; failure_code: string | null;
  failure_message: string | null; created_at: Date | null;
}> {
  const rows = await db.execute(sql`
    SELECT id, state, charge_cents, failure_code, failure_message, created_at
      FROM topup_attempts WHERE org_id = ${orgId}
     ORDER BY created_at DESC LIMIT 1
  `) as any[];
  if (!rows.length) return null;
  const r = rows[0];
  return {
    id: r.id,
    state: r.state,
    charge_cents: Number(r.charge_cents),
    failure_code: r.failure_code ?? null,
    failure_message: r.failure_message ?? null,
    created_at: r.created_at ?? null,
  };
}

// ── notification bookkeeping ──────────────────────────────────────────────
// Edge-triggered, one row per (org, kind): notified on the way down, cleared when
// the condition resolves so the next failure notifies again. Writing the row is
// all this file does — delivery belongs to whoever owns the email surface.

async function notifySuspended(orgId: string, reason: string, kind = 'topup_failed'): Promise<void> {
  try {
    const acct = await getAccount(orgId);
    await db.execute(sql`
      INSERT INTO billing_notifications (org_id, kind, notified_at, balance_at_notify, cleared_at)
      VALUES (${orgId}, ${kind}, now(), ${acct.balanceMicros}, NULL)
      ON CONFLICT (org_id, kind) DO UPDATE SET
        notified_at = now(),
        balance_at_notify = ${acct.balanceMicros},
        cleared_at = NULL
      WHERE billing_notifications.cleared_at IS NOT NULL
         OR billing_notifications.notified_at < now() - interval '24 hours'
    `);
    console.log(`[topup] org=${orgId} notification armed kind=${kind} reason="${reason}"`);
  } catch (e: any) {
    console.warn(`[topup] notification write failed org=${orgId} kind=${kind}: ${e?.message ?? e}`);
  }
}

async function clearNotification(orgId: string, kind: string): Promise<void> {
  try {
    await db.execute(sql`
      UPDATE billing_notifications SET cleared_at = now()
       WHERE org_id = ${orgId} AND kind = ${kind} AND cleared_at IS NULL
    `);
  } catch { /* best-effort */ }
}
