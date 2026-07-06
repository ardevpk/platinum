// Stripe webhook — PUBLIC (no auth) and signature-verified. Mounted in
// server.ts BEFORE the /v1/* authMiddleware so it bypasses auth (Hono applies
// middleware only to routes registered after it), exactly like the Better Auth
// handler. Stripe authenticates itself via the stripe-signature header, which
// we verify against the raw request bytes.
//
// Flow: verify → dedup → on checkout.session.completed (mode=payment) grant
// credits idempotently (addCredits is keyed on the Stripe event id). Always
// 200 fast for handled/ignored events so Stripe stops retrying; 400 only on a
// genuinely bad signature.

import type { Context } from 'hono';
import { db } from '../db/client';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { getStripe, stripeWebhookSecret } from '../stripe';
import { addCredits } from '../credits';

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

  // Dedup non-credit events (credit grants are deduped by addCredits's UNIQUE
  // stripe_event_id). Insert-or-skip; if already seen, ack and stop.
  const seen = await db.execute(sql`
    INSERT INTO stripe_webhook_events (event_id, type, processed_at)
    VALUES (${event.id}, ${event.type}, now())
    ON CONFLICT (event_id) DO NOTHING
    RETURNING event_id
  `) as any[];
  if (seen.length === 0) return c.json({ received: true, duplicate: true });

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const s = event.data.object as any;
        if (s.mode === 'payment' && s.payment_status === 'paid') {
          const orgId = s.metadata?.org_id;
          const creditMicros = parseInt(s.metadata?.credit_micros ?? '0');
          if (orgId && creditMicros > 0) {
            const res = await addCredits({
              orgId,
              amountMicros: creditMicros,
              type: 'purchase',
              description: 'Credit purchase',
              stripeEventId: event.id, // idempotency: redelivery won't double-grant
              metadata: { checkout_session: s.id, pack_id: s.metadata?.pack_id }, // raw ids kept here for audit, not shown in UI
            });
            console.log(`[stripe] checkout.completed org=${orgId} +${creditMicros}µ$ applied=${res.applied} balance=${res.balanceMicros}µ$`);
          } else {
            console.warn(`[stripe] checkout.completed missing org_id/credit_micros: ${s.id}`);
          }
        }
        break;
      }
      case 'payment_intent.payment_failed': {
        const pi = event.data.object as any;
        // Audit only — nothing to revoke for a prepaid model.
        await db.execute(sql`
          INSERT INTO audit_events (id, org_id, action, resource_type, resource_id, metadata, actor_type, status, created_at)
          VALUES (${'ae_' + ulid()}, ${pi.metadata?.org_id ?? null}, ${'billing.payment_failed'}, ${'payment_intent'}, ${pi.id}, ${JSON.stringify({ last_payment_error: pi.last_payment_error?.message ?? null })}::jsonb, 'system', 'error', now())
        `).catch(() => {});
        break;
      }
      default:
        // Acked + recorded above; nothing to do.
        break;
    }
  } catch (e: any) {
    // A handler error after a successful verify: log, but still 200 so Stripe
    // doesn't hammer retries. The dedup row is already written; for credit
    // grants the UNIQUE-event-id guard means a manual replay is still safe.
    console.error(`[stripe] handler error for ${event.type} ${event.id}: ${e?.message ?? e}`);
  }

  return c.json({ received: true });
}
