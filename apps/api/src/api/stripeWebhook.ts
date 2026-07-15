// Stripe webhook — PUBLIC (no auth) and signature-verified. Mounted in
// server.ts BEFORE the /v1/* authMiddleware so it bypasses auth (Hono applies
// middleware only to routes registered after it), exactly like the Better Auth
// handler. Stripe authenticates itself via the stripe-signature header, which
// we verify against the raw request bytes.
//
// Idempotency: credit grants are keyed on the Stripe event id via
// credit_ledger.stripe_event_id UNIQUE inside addCredits — a redelivered event
// hits ON CONFLICT DO NOTHING and returns applied:false. We DO NOT pre-INSERT
// into stripe_webhook_events any more: that used to commit in its own tx BEFORE
// addCredits, so a transient DB blip inside addCredits + a swallow-and-200 in
// the outer catch would poison every retry (dedup wins → grant never re-runs →
// customer paid, wallet empty). Rely on the ledger UNIQUE alone; return 5xx on
// transient errors so Stripe's 3-day retry ladder can recover.

import type { Context } from 'hono';
import { db } from '../db/client';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { getStripe, stripeWebhookSecret } from '../stripe';
import { addCredits } from '../credits';

// Postgres error codes that are PERMANENT for a given payload — retrying with
// the same event will never succeed. Return 200 so Stripe stops hammering; log
// + audit so an operator sees it. Everything else (connection, deadlock,
// timeout, unknown) rethrows → Hono onError → 500 → Stripe retries.
const PERMANENT_PG_CODES = new Set(['23503', '22003', '22P02']);
function isPermanent(err: any): boolean {
  const code = err?.code ?? err?.cause?.code;
  if (code && PERMANENT_PG_CODES.has(code)) return true;
  const msg = String(err?.message ?? '');
  if (msg.includes('amountMicros must be > 0')) return true;
  return false;
}

// Shared grant path for checkout.session.completed (sync/card) and
// async_payment_succeeded (SEPA/ACH/OXXO once settled). Stripe's contract says
// these are mutually exclusive per session; the ledger UNIQUE on
// stripe_event_id defends against Stripe redelivery of either.
async function grantFromCheckoutSession(event: any): Promise<void> {
  const s = event.data.object as any;
  if (s.mode !== 'payment') return;
  const orgId = s.metadata?.org_id;
  const creditMicros = parseInt(s.metadata?.credit_micros ?? '0', 10);
  if (!orgId || !(creditMicros > 0)) {
    console.warn(`[stripe] ${event.type} missing org_id/credit_micros: ${s.id}`);
    return;
  }
  const res = await addCredits({
    orgId,
    amountMicros: creditMicros,
    type: 'purchase',
    description: 'Credit purchase',
    stripeEventId: event.id, // idempotency: redelivery won't double-grant
    metadata: { checkout_session: s.id, pack_id: s.metadata?.pack_id, source_event: event.type },
  });
  console.log(`[stripe] ${event.type} org=${orgId} +${creditMicros}µ$ applied=${res.applied} balance=${res.balanceMicros}µ$`);
}

export async function stripeWebhookHandler(c: Context): Promise<Response> {
  const sig = c.req.header('stripe-signature');
  if (!sig) return c.json({ error: 'missing stripe-signature', code: 'bad_request' }, 400);

  // RAW body — must be the exact bytes Stripe signed. Do NOT use c.req.json().
  const raw = await c.req.text();

  let event: any;
  try {
    // MUST be the async variant: Bun's crypto is SubtleCrypto (async), and the
    // synchronous constructEvent throws "SubtleCryptoProvider cannot be used in
    // a synchronous context" under Bun/Workers/Deno. constructEventAsync uses
    // the same verification with the async provider.
    event = await getStripe().webhooks.constructEventAsync(raw, sig, stripeWebhookSecret());
  } catch (e: any) {
    console.warn(`[stripe] signature verification failed: ${e?.message ?? e}`);
    return c.json({ error: 'invalid signature', code: 'bad_request' }, 400);
  }

  try {
    switch (event.type) {
      // Sync path: card / any method that settles at checkout completion.
      // Async completes arrive unpaid; the async_payment_succeeded case below
      // is what grants for those. Guarding on payment_status='paid' means an
      // unpaid completed is a silent no-op here — the resend that carries the
      // money is a different event with its own event.id.
      case 'checkout.session.completed': {
        const s = event.data.object as any;
        if (s.payment_status === 'paid') await grantFromCheckoutSession(event);
        break;
      }
      // Async path: SEPA/ACH/OXXO/Bacs. Arrives when funds actually settle,
      // hours to days after the checkout completed. Shares the grant path;
      // ledger UNIQUE(stripe_event_id) prevents double-grant if Stripe ever
      // fires both a completed(paid) and an async_payment_succeeded for the
      // same session (their contract says it won't, but we don't rely on it).
      case 'checkout.session.async_payment_succeeded': {
        await grantFromCheckoutSession(event);
        break;
      }
      case 'checkout.session.async_payment_failed': {
        const s = event.data.object as any;
        await db.execute(sql`
          INSERT INTO audit_events (id, org_id, action, resource_type, resource_id, metadata, actor_type, status, created_at)
          VALUES (${'ae_' + ulid()}, ${s.metadata?.org_id ?? null}, ${'billing.async_payment_failed'}, ${'checkout_session'}, ${s.id}, ${JSON.stringify({ payment_method_types: s.payment_method_types ?? null })}::jsonb, 'system', 'error', now())
        `).catch(() => {});
        break;
      }
      case 'payment_intent.payment_failed': {
        const pi = event.data.object as any;
        // Audit only — nothing to revoke for a prepaid model. Fire-and-forget:
        // a duplicate audit row on Stripe's rare manual-resend is preferable
        // to letting an audit hiccup take down the retry.
        // Note: org_id lives in pi.metadata thanks to payment_intent_data in
        // billing.ts's checkout.sessions.create — Stripe does not auto-copy
        // Session metadata to the underlying PaymentIntent.
        await db.execute(sql`
          INSERT INTO audit_events (id, org_id, action, resource_type, resource_id, metadata, actor_type, status, created_at)
          VALUES (${'ae_' + ulid()}, ${pi.metadata?.org_id ?? null}, ${'billing.payment_failed'}, ${'payment_intent'}, ${pi.id}, ${JSON.stringify({ last_payment_error: pi.last_payment_error?.message ?? null })}::jsonb, 'system', 'error', now())
        `).catch(() => {});
        break;
      }
      default:
        // Unknown/uninteresting event type — Stripe delivers many. Ack + skip.
        break;
    }
  } catch (e: any) {
    if (isPermanent(e)) {
      // Payload can never succeed — 200 so Stripe stops retrying; loud log +
      // audit for operator triage.
      console.error(`[stripe] PERMANENT handler error for ${event.type} ${event.id}: ${e?.message ?? e} (code=${e?.code ?? e?.cause?.code ?? 'n/a'})`);
      await db.execute(sql`
        INSERT INTO audit_events (id, org_id, action, resource_type, resource_id, metadata, actor_type, status, created_at)
        VALUES (${'ae_' + ulid()}, ${null}, ${'billing.webhook_permanent_error'}, ${'stripe_event'}, ${event.id}, ${JSON.stringify({ event_type: event.type, error: String(e?.message ?? e), pg_code: e?.code ?? e?.cause?.code ?? null })}::jsonb, 'system', 'error', now())
      `).catch(() => {});
      return c.json({ received: true, error: 'permanent' });
    }
    // Transient — rethrow. Hono onError renders 500 with code:'internal', and
    // Stripe's redelivery ladder (5m, 15m, 1h, up to ~72h) will replay this
    // event. The ledger UNIQUE stops any double-grant when the retry lands.
    console.error(`[stripe] TRANSIENT handler error for ${event.type} ${event.id}: ${e?.message ?? e} — rethrowing so Stripe retries`);
    throw e;
  }

  return c.json({ received: true });
}
