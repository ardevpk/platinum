// Billing router — prepaid credits over Stripe Checkout. Org-scoped via the
// auth context the global authMiddleware set. Mounted at /v1/billing.
//
//   GET  /v1/billing/account        balance + auto-topup + customer presence
//   GET  /v1/billing/credit-packs   purchasable packs (from admin config)
//   POST /v1/billing/checkout       { pack_id } → Stripe hosted Checkout URL
//   GET  /v1/billing/ledger         recent credit ledger rows
//   POST /v1/billing/auto-topup     { enabled, threshold_usd, amount_usd }
//   GET  /v1/billing/usage          metered-usage roll-up (moved from server.ts)
//
// The Stripe webhook that GRANTS credits on a completed checkout is a SEPARATE,
// pre-auth route (see src/api/stripeWebhook.ts + its mount in server.ts) — it
// can't live here because everything under /v1/* requires auth.

import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client';
import { billingCustomers } from '../db/schema';
import { sql } from 'drizzle-orm';
import { cfgJson, cfgNumber } from '../config';
import { K } from '../config';
import { billingEnforcedFor } from '../billingGate';
import { getStripe } from '../stripe';
import { getAccount, getLedger, setAutoTopup } from '../credits';
import { getOrgUsage, getOrgUsageBySandbox, getOrgUsageSeries } from '../billing';
import { getUsageLimits, setUsageLimits } from '../spendLimits';
import { getUserLimit, setUserLimit, sumOtherUserLimitMicros, sumUserLimitMicros } from '../userSpendLimits';
import { err } from '../apiError';
import type { AuthCtx } from '../auth';

// Upper bound (USD) for any spend cap/alert we accept. Keeps a fat-fingered
// value from overflowing the bigint µ$ column ($1B × 1e6 = 1e15, well within int8).
const MAX_LIMIT_USD = 1_000_000_000;

type CreditPack = { id: string; usd: number; bonus_pct?: number };
type CustomAmountCfg = { enabled: boolean; min_usd: number; max_usd: number };

function packs(): CreditPack[] {
  const raw = cfgJson<CreditPack[]>(K.CREDIT_PACKS);
  return Array.isArray(raw) ? raw : [];
}

function customCfg(): CustomAmountCfg {
  const c = cfgJson<CustomAmountCfg>(K.CUSTOM_AMOUNT);
  return {
    enabled: !!c?.enabled,
    min_usd: Number.isFinite(c?.min_usd) ? c.min_usd : 5,
    max_usd: Number.isFinite(c?.max_usd) ? c.max_usd : 1000,
  };
}

// Credit a buyer receives for a pack, in µ$: usd × (1 + bonus%) × 1e6.
function packCreditMicros(p: CreditPack): number {
  return Math.round(p.usd * (1 + (p.bonus_pct ?? 0) / 100) * 1_000_000);
}

// Find-or-create the org's Stripe customer, persisting the mapping.
async function getOrCreateStripeCustomer(orgId: string, email?: string): Promise<string> {
  const [row] = await db.select().from(billingCustomers).where(sql`${billingCustomers.orgId} = ${orgId}`).limit(1);
  if (row) return row.stripeCustomerId;
  const customer = await getStripe().customers.create({ metadata: { org_id: orgId }, email });
  await db.execute(sql`
    INSERT INTO billing_customers (org_id, stripe_customer_id, email, created_at)
    VALUES (${orgId}, ${customer.id}, ${email ?? null}, now())
    ON CONFLICT (org_id) DO NOTHING
  `);
  // Re-read in case a concurrent request won the insert (keep one customer/org).
  const [again] = await db.select().from(billingCustomers).where(sql`${billingCustomers.orgId} = ${orgId}`).limit(1);
  return again?.stripeCustomerId ?? customer.id;
}

// Where Stripe redirects back to after checkout. Honors PT_PUBLIC_APP_ORIGIN
// (the dashboard origin) and falls back to the request's own origin.
function appOrigin(c: any): string {
  return process.env.PT_PUBLIC_APP_ORIGIN || new URL(c.req.url).origin;
}

// Money-moving / policy actions (buy credits, auto-topup, set spend limits) are
// owner/admin only — a plain member must not be able to charge the org or change
// its limits. Reads (balance/usage/limits/ledger) stay open to any member.
// `auth.role === 'admin'` is the PLATFORM super-admin (ADMIN_TOKEN/host tokens),
// not the org admin role — that lives in `auth.orgRole`.
function canManageBilling(auth: AuthCtx): boolean {
  return auth.role === 'admin' || auth.orgRole === 'owner' || auth.orgRole === 'admin';
}

export const billingRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .get('/account', async (c) => {
    const auth = c.get('auth');
    const acct = await getAccount(auth.orgId);
    const [cust] = await db.select().from(billingCustomers).where(sql`${billingCustomers.orgId} = ${auth.orgId}`).limit(1);
    // enforced + low_balance_warn_usd drive the dashboard's low-credit banner.
    // enforced is PER-ORG truth (flag + allowlist scope + internal bypass) so
    // the banner never threatens consequences that don't apply to this org.
    const enforced = await billingEnforcedFor(auth.orgId);
    return c.json({
      balance_micros: acct.balanceMicros,
      balance_usd: acct.balanceMicros / 1_000_000,
      auto_topup: {
        enabled: acct.autoTopupEnabled,
        threshold_usd: acct.autoTopupThresholdMicros == null ? null : acct.autoTopupThresholdMicros / 1_000_000,
        amount_usd: acct.autoTopupAmountMicros == null ? null : acct.autoTopupAmountMicros / 1_000_000,
      },
      has_customer: !!cust,
      enforced,
      low_balance_warn_usd: cfgNumber(K.LOW_BALANCE_WARN_USD),
    });
  })

  .get('/credit-packs', (c) =>
    c.json({
      packs: packs().map((p) => ({
        id: p.id,
        usd: p.usd,
        bonus_pct: p.bonus_pct ?? 0,
        credit_usd: packCreditMicros(p) / 1_000_000,
      })),
      custom: customCfg(),
    }),
  )

  // Start a checkout. Accepts EITHER a fixed pack ({pack_id}) OR a custom
  // amount ({amount_usd}). Custom amounts are credited 1:1 (no bonus) and must
  // fall within billing.custom_amount {min,max}.
  .post('/checkout', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only — members cannot add credits');
    const body = z.object({
      pack_id: z.string().optional(),
      amount_usd: z.number().positive().optional(),
    }).refine((b) => !!b.pack_id !== (b.amount_usd != null), {
      message: 'provide exactly one of pack_id or amount_usd',
    }).parse(await c.req.json());

    // Resolve what to charge + how much credit to grant.
    let label: string, usd: number, creditMicros: number, metaPackId: string;
    if (body.pack_id) {
      const pack = packs().find((p) => p.id === body.pack_id);
      if (!pack) return err(c, 400, 'bad_request', `unknown credit pack '${body.pack_id}'`);
      label = `Platinum credits — ${pack.id} ($${pack.usd})`;
      usd = pack.usd;
      creditMicros = packCreditMicros(pack);
      metaPackId = pack.id;
    } else {
      const cfg = customCfg();
      const amt = body.amount_usd!;
      if (!cfg.enabled) return err(c, 400, 'bad_request', 'custom amounts are disabled');
      if (amt < cfg.min_usd || amt > cfg.max_usd) {
        return err(c, 400, 'bad_request', `amount must be between $${cfg.min_usd} and $${cfg.max_usd}`);
      }
      // Round to whole cents so the Stripe charge and the credit match exactly.
      usd = Math.round(amt * 100) / 100;
      label = `Platinum credits — custom ($${usd})`;
      creditMicros = Math.round(usd * 1_000_000);
      metaPackId = 'custom';
    }

    let url: string | null;
    try {
      const customerId = await getOrCreateStripeCustomer(auth.orgId);
      const origin = appOrigin(c);
      const session = await getStripe().checkout.sessions.create({
        mode: 'payment',
        customer: customerId,
        // Card-only: async methods (SEPA/ACH/OXXO/Bacs) settle days after the
        // checkout completes, requiring separate async_payment_succeeded/failed
        // handling. The webhook now handles them defensively, but pinning here
        // keeps the surface small — enable async methods only when we're ready
        // to hold provisional state for the settlement window.
        payment_method_types: ['card'],
        // Inline price_data — no pre-created Stripe Price object needed. usd is
        // charged; credit_micros in metadata is what the webhook grants on completion.
        line_items: [{
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: Math.round(usd * 100), // cents
            product_data: { name: label },
          },
        }],
        metadata: { org_id: auth.orgId, pack_id: metaPackId, credit_micros: String(creditMicros) },
        // Propagate org_id to the PaymentIntent too — Stripe does NOT auto-copy
        // Session metadata onto the underlying PI, so the payment_intent.payment_failed
        // audit row would land with org_id=NULL and be unattributable.
        payment_intent_data: {
          metadata: { org_id: auth.orgId, pack_id: metaPackId },
        },
        // Land the user back on the Billing tab specifically — the dashboard
        // reads location.hash to select the tab, so #billing pre-selects it;
        // the ?billing= query param drives the toast + refresh inside
        // CreditsPanel (dashboard/page.tsx). Without the hash, buyers were
        // dropped on the default 'sandboxes' tab and had to click to Billing
        // to see their new balance.
        success_url: `${origin}/dashboard?billing=success#billing`,
        cancel_url: `${origin}/dashboard?billing=cancel#billing`,
      });
      url = session.url;
    } catch (e: any) {
      return err(c, 502, 'upstream_error', `Stripe checkout failed: ${e?.message ?? e}`);
    }
    if (!url) return err(c, 502, 'upstream_error', 'Stripe did not return a checkout URL');
    return c.json({ url });
  })

  .get('/ledger', async (c) => {
    const auth = c.get('auth');
    const limit = c.req.query('limit') ? parseInt(c.req.query('limit')!) : undefined;
    return c.json({ ledger: await getLedger(auth.orgId, limit) });
  })

  .post('/auto-topup', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only — members cannot change auto-topup');
    const body = z.object({
      enabled: z.boolean(),
      threshold_usd: z.number().nonnegative().nullable().optional(),
      amount_usd: z.number().positive().nullable().optional(),
    }).parse(await c.req.json());
    const toMicros = (v: number | null | undefined) => (v == null ? null : Math.round(v * 1_000_000));
    await setAutoTopup(auth.orgId, body.enabled, toMicros(body.threshold_usd), toMicros(body.amount_usd));
    return c.json({ ok: true });
  })

  // Spend limits. GET is read-only for any org member; PUT is
  // owner/admin only (self-serve). Amounts are USD in the wire format, µ$ in
  // storage. null clears a threshold. periodSpendUsd is this calendar month's
  // metered spend so the dashboard can render the gauge against the limit.
  .get('/limits', async (c) => {
    const auth = c.get('auth');
    const l = await getUsageLimits(auth.orgId);
    // Also surface the CALLER's own per-user cap + spend so the Billing tab can
    // show a member their personal usage read-only. Only when we know the user
    // (sessions / user-minted keys); null otherwise.
    const mine = auth.userId ? await getUserLimit(auth.orgId, auth.userId) : null;
    return c.json({
      usage_limit_usd: l.usageLimitMicros == null ? null : l.usageLimitMicros / 1_000_000,
      usage_alert_usd: l.usageAlertMicros == null ? null : l.usageAlertMicros / 1_000_000,
      period_spend_usd: l.periodSpendMicros / 1_000_000,
      period_start: l.periodStart,
      my_limit_usd: mine?.usageLimitMicros == null ? null : mine.usageLimitMicros / 1_000_000,
      my_period_spend_usd: mine == null ? null : mine.periodSpendMicros / 1_000_000,
    });
  })

  .put('/limits', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only');
    const body = z.object({
      usage_limit_usd: z.number().nonnegative().max(MAX_LIMIT_USD).nullable().optional(),
      usage_alert_usd: z.number().nonnegative().max(MAX_LIMIT_USD).nullable().optional(),
    }).parse(await c.req.json());
    // `undefined` means "leave unchanged"; `null` means "clear". Read current
    // values so a PUT touching only one field doesn't wipe the other.
    const cur = await getUsageLimits(auth.orgId);
    const limitMicros = body.usage_limit_usd === undefined
      ? cur.usageLimitMicros
      : (body.usage_limit_usd === null ? null : Math.round(body.usage_limit_usd * 1_000_000));
    const alertMicros = body.usage_alert_usd === undefined
      ? cur.usageAlertMicros
      : (body.usage_alert_usd === null ? null : Math.round(body.usage_alert_usd * 1_000_000));
    // Per-member caps are allocated against this org cap. Don't let the org cap
    // drop below what's already handed out — that would silently violate the
    // Σ(member caps) ≤ org cap invariant the per-user endpoint enforces.
    if (limitMicros != null) {
      const allocated = await sumUserLimitMicros(auth.orgId);
      if (allocated > limitMicros) {
        return err(c, 400, 'bad_request',
          `org limit below allocated per-member caps — $${(allocated / 1_000_000).toFixed(2)} is already allocated; raise members' caps down first`);
      }
    }
    await setUsageLimits(auth.orgId, limitMicros, alertMicros);
    return c.json({
      usage_limit_usd: limitMicros == null ? null : limitMicros / 1_000_000,
      usage_alert_usd: alertMicros == null ? null : alertMicros / 1_000_000,
      period_spend_usd: cur.periodSpendMicros / 1_000_000,
      period_start: cur.periodStart,
    });
  })

  // ── Per-user spend caps ────────────────────────────────────────────────────
  // Owner/admin only. A member's monthly hard cap; over it their spend-increasing
  // calls 402 (server.ts gate via userSpendLimits.isUserOverLimit). Caps are
  // validated so their sum can't exceed the org's usage_limit.

  // List every member with their cap + this-period spend, plus the org cap and
  // how much of it is already allocated (for the allocation UI / validation).
  .get('/user-limits', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only');
    const org = await getUsageLimits(auth.orgId);
    const members = (await db.execute(sql`
      SELECT m.user_id, m.role, u.name, u.email
        FROM bauth_member m JOIN bauth_user u ON u.id = m.user_id
       WHERE m.organization_id = ${auth.orgId}
       ORDER BY u.email
    `)) as any[];
    const rows = await Promise.all(members.map(async (m: any) => {
      const ul = await getUserLimit(auth.orgId, m.user_id);
      return {
        user_id: m.user_id,
        name: m.name ?? null,
        email: m.email ?? null,
        role: m.role,
        limit_usd: ul.usageLimitMicros == null ? null : ul.usageLimitMicros / 1_000_000,
        period_spend_usd: ul.periodSpendMicros / 1_000_000,
      };
    }));
    const allocatedMicros = rows.reduce((s, r) => s + (r.limit_usd == null ? 0 : Math.round(r.limit_usd * 1_000_000)), 0);
    return c.json({
      org_limit_usd: org.usageLimitMicros == null ? null : org.usageLimitMicros / 1_000_000,
      total_allocated_usd: allocatedMicros / 1_000_000,
      members: rows,
    });
  })

  // Set/clear one member's cap. body { limit_usd: number | null }. Validates the
  // allocation against the org cap before writing.
  .put('/user-limits/:userId', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only');
    const targetUserId = c.req.param('userId');
    // limit_usd: a positive dollar cap, or null to clear. Reject 0 (a 0 cap would
    // block the user forever with no signal — use null to remove a cap) and bound
    // the max so a typo can't store a value that overflows the bigint column.
    const body = z.object({ limit_usd: z.number().positive().max(MAX_LIMIT_USD).nullable() }).parse(await c.req.json());
    const newMicros = body.limit_usd == null ? null : Math.round(body.limit_usd * 1_000_000);

    // Target must be a member of this org. Capture their role: owners aren't
    // capped (they manage billing), so refuse to set a cap on one — matches the
    // UI, and prevents an owner accidentally 402-ing themselves.
    const [m] = (await db.execute(sql`
      SELECT role FROM bauth_member WHERE organization_id = ${auth.orgId} AND user_id = ${targetUserId} LIMIT 1
    `)) as any[];
    if (!m) return err(c, 404, 'not_found', 'not a member of this org');
    if (newMicros != null && m.role === 'owner') return err(c, 400, 'bad_request', 'owners cannot be capped');

    // Validation: the sum of per-member caps must not exceed the org's hard cap.
    // Only meaningful when an org cap is set; an unlimited org allows any caps.
    if (newMicros != null) {
      const org = await getUsageLimits(auth.orgId);
      if (org.usageLimitMicros != null) {
        const others = await sumOtherUserLimitMicros(auth.orgId, targetUserId);
        if (others + newMicros > org.usageLimitMicros) {
          const remaining = Math.max(0, org.usageLimitMicros - others);
          return err(c, 400, 'bad_request',
            `exceeds org cap — $${(remaining / 1_000_000).toFixed(2)} of the org's $${(org.usageLimitMicros / 1_000_000).toFixed(2)} limit is left to allocate`);
        }
      }
    }

    await setUserLimit(auth.orgId, targetUserId, newMicros);
    const ul = await getUserLimit(auth.orgId, targetUserId);
    return c.json({
      user_id: targetUserId,
      limit_usd: ul.usageLimitMicros == null ? null : ul.usageLimitMicros / 1_000_000,
      period_spend_usd: ul.periodSpendMicros / 1_000_000,
    });
  })

  // Metered-usage roll-up (moved from server.ts to consolidate /v1/billing).
  // Admin returns all-org with ?org_id=...; otherwise scoped to caller's org.
  .get('/usage', async (c) => {
    const auth = c.get('auth');
    const since = c.req.query('since_ms') ? parseInt(c.req.query('since_ms')!) : undefined;
    const orgId = auth.role === 'admin' && c.req.query('org_id') ? c.req.query('org_id')! : auth.orgId;
    const series = c.req.query('series');
    if (series === 'hour' || series === 'day') {
      return c.json(await getOrgUsageSeries(orgId, since, series));
    }
    if (c.req.query('group') === 'sandbox') {
      const limit = c.req.query('limit') ? parseInt(c.req.query('limit')!) : undefined;
      return c.json(await getOrgUsageBySandbox(orgId, since, limit));
    }
    return c.json(await getOrgUsage(orgId, since));
  });
