// Stripe client — lazy singleton. The SDK key is read from STRIPE_SECRET_KEY
// the first time billing is actually exercised, so a control plane with billing
// disabled (the default) never needs the key set and never constructs a client.
//
// apiVersion is PINNED so a Stripe-side default bump can't silently change
// request/response shapes under us. Bump it deliberately when upgrading.

import Stripe from 'stripe';

let client: Stripe | null = null;

export function getStripe(): Stripe {
  if (client) return client;
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    throw new Error(
      'STRIPE_SECRET_KEY is not set — required to use billing. Set it in apps/api/.env ' +
      '(sk_test_… in dev, sk_live_… in prod). See .env.example.',
    );
  }
  client = new Stripe(key, { apiVersion: '2025-02-24.acacia' });
  return client;
}

// Webhook signing secret (whsec_…) — from the Stripe Dashboard webhook
// endpoint, or printed by `stripe listen` in local dev. Required to verify
// inbound webhook signatures.
export function stripeWebhookSecret(): string {
  const s = process.env.STRIPE_WEBHOOK_SECRET;
  if (!s) throw new Error('STRIPE_WEBHOOK_SECRET is not set — required to verify Stripe webhooks.');
  return s;
}

export function billingConfigured(): boolean {
  return !!process.env.STRIPE_SECRET_KEY;
}
