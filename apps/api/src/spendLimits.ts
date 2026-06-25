// e2b-style per-org spend limits — a HARD usage limit (over it, spend-increasing
// API calls 402) plus a SOFT usage alert (one informational email). Both are
// absolute "spend this period" thresholds in µ$, scoped to a calendar-month-UTC
// period. Independent of flags.billing_enforced / prepaid credits: an org can
// cap its spend even while we run metering-only.
//
// Three pieces:
//   1. evaluateSpendLimits() — the per-cycle sweep (called from billing.ts's 60s
//      sampler). Computes each limited org's period spend, refreshes the gate
//      cache, advances the period at month rollover, and fires threshold emails
//      + webhooks (deduped so each threshold mails once per period).
//   2. isOverLimit(orgId) — O(1) lookup the request gate (server.ts) calls on
//      every request. Fail-OPEN: an org absent from the cache is never blocked,
//      so a cold start or an un-limited org can't be locked out.
//   3. getUsageLimits / setUsageLimits — read/write the two thresholds for the
//      GET/PUT /v1/billing/limits endpoints; setUsageLimits refreshes the org's
//      cache entry inline so a raised cap unblocks within the same request.

import { db } from './db/client';
import { creditAccounts } from './db/schema';
import { sql } from 'drizzle-orm';
import { getOrgUsage } from './billing';
import { sendEmail, appBaseUrl } from './email/client';
import { fireWebhook } from './webhookEmitter';

// Limit-alert thresholds (percent of the hard limit) and their alertedMask bits.
// Order matters only for which subject line is chosen when several cross at once.
const LIMIT_THRESHOLDS: { pct: number; bit: number }[] = [
  { pct: 50, bit: 1 },
  { pct: 80, bit: 2 },
  { pct: 90, bit: 4 },
  { pct: 100, bit: 8 },
];

// Gate cache: orgId → over-limit flag. Only orgs WITH a hard limit set ever land
// here (evaluateSpendLimits skips the rest), so a missing key == "no limit, never
// block". Populated/refreshed every sampler cycle and on each setUsageLimits.
const overLimitCache = new Map<string, boolean>();

export interface UsageLimits {
  usageLimitMicros: number | null;
  usageAlertMicros: number | null;
  periodSpendMicros: number;
  periodStart: string; // ISO, start of the current month (UTC)
}

// First instant of the current month in UTC. The period anchor; spend is summed
// from here, and a stored period_start older than this triggers a reset.
export function monthStartMs(now = Date.now()): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

// The request gate's check. True ONLY when the org is known-over its hard limit.
export function isOverLimit(orgId: string): boolean {
  return overLimitCache.get(orgId) === true;
}

// Read an org's limits + its spend so far this period. Used by GET /limits.
export async function getUsageLimits(orgId: string): Promise<UsageLimits> {
  const [row] = await db
    .select({ limit: creditAccounts.usageLimitMicros, alert: creditAccounts.usageAlertMicros })
    .from(creditAccounts)
    .where(sql`${creditAccounts.orgId} = ${orgId}`)
    .limit(1);
  const startMs = monthStartMs();
  const usage = await getOrgUsage(orgId, startMs);
  return {
    usageLimitMicros: row?.limit == null ? null : Number(row.limit),
    usageAlertMicros: row?.alert == null ? null : Number(row.alert),
    periodSpendMicros: Math.round(Number(usage.total_micros ?? 0)),
    periodStart: new Date(startMs).toISOString(),
  };
}

// Set/clear the two thresholds (null clears). UPSERTs the account row (mirrors
// credits.ts setAutoTopup) and refreshes the gate cache inline so a freshly
// raised/cleared limit takes effect on the very next request, not 60s later.
export async function setUsageLimits(
  orgId: string,
  usageLimitMicros: number | null,
  usageAlertMicros: number | null,
): Promise<void> {
  await db.execute(sql`
    INSERT INTO credit_accounts (org_id, balance_micros, usage_limit_micros, usage_alert_micros, period_start, updated_at)
    VALUES (${orgId}, 0, ${usageLimitMicros}, ${usageAlertMicros}, ${new Date(monthStartMs()).toISOString()}::timestamptz, now())
    ON CONFLICT (org_id) DO UPDATE SET
      usage_limit_micros = ${usageLimitMicros},
      usage_alert_micros = ${usageAlertMicros},
      updated_at = now()
  `);
  // Recompute this org's gate state now (don't wait for the sampler).
  if (usageLimitMicros == null) {
    overLimitCache.delete(orgId);
  } else {
    const usage = await getOrgUsage(orgId, monthStartMs()).catch(() => null);
    const spend = Math.round(Number(usage?.total_micros ?? 0));
    overLimitCache.set(orgId, spend >= usageLimitMicros);
  }
}

// Per-cycle sweep over every org that has a limit OR alert set. Cheap when few
// orgs opt in (the WHERE filters to them); each does one getOrgUsage aggregate.
// Never throws — the caller is the billing sampler loop, which must not die.
export async function evaluateSpendLimits(): Promise<void> {
  const rows = (await db.execute(sql`
    SELECT org_id, usage_limit_micros, usage_alert_micros, period_start, alerted_mask, alert_notified
      FROM credit_accounts
     WHERE usage_limit_micros IS NOT NULL OR usage_alert_micros IS NOT NULL
  `)) as any[];

  const periodStartMs = monthStartMs();
  for (const row of rows) {
    try {
      await evaluateOne(row, periodStartMs);
    } catch (e: any) {
      console.warn(`[spend-limits] eval ${row.org_id}: ${e?.message ?? e}`);
    }
  }
}

async function evaluateOne(row: any, periodStartMs: number): Promise<void> {
  const orgId: string = row.org_id;
  const limit = row.usage_limit_micros == null ? null : Number(row.usage_limit_micros);
  const alert = row.usage_alert_micros == null ? null : Number(row.usage_alert_micros);

  // Month rollover: a stored period_start before this month's start means we've
  // crossed into a new period — reset the dedup state so alerts can fire again.
  const storedMs = row.period_start ? new Date(row.period_start).getTime() : 0;
  let mask: number = row.alerted_mask ?? 0;
  let notified: boolean = row.alert_notified ?? false;
  if (storedMs < periodStartMs) {
    mask = 0;
    notified = false;
    await db.execute(sql`
      UPDATE credit_accounts
         SET period_start = ${new Date(periodStartMs).toISOString()}::timestamptz,
             alerted_mask = 0, alert_notified = false
       WHERE org_id = ${orgId}
    `);
  }

  const usage = await getOrgUsage(orgId, periodStartMs);
  const spend = Math.round(Number(usage.total_micros ?? 0));

  // Refresh the gate cache (only meaningful when a hard limit exists).
  if (limit != null) overLimitCache.set(orgId, spend >= limit);
  else overLimitCache.delete(orgId);

  let newMask = mask;

  // Hard-limit threshold emails: 50/80/90/100%, each once per period.
  if (limit != null && limit > 0) {
    for (const t of LIMIT_THRESHOLDS) {
      const at = Math.floor((limit * t.pct) / 100);
      if (spend >= at && !(mask & t.bit)) {
        newMask |= t.bit;
        await notifyLimit(orgId, t.pct, spend, limit).catch(() => {});
      }
    }
  }

  // Soft alert: a single informational email the first time spend crosses it.
  let newNotified = notified;
  if (alert != null && alert > 0 && spend >= alert && !notified) {
    newNotified = true;
    await notifyAlert(orgId, spend, alert).catch(() => {});
  }

  if (newMask !== mask || newNotified !== notified) {
    await db.execute(sql`
      UPDATE credit_accounts
         SET alerted_mask = ${newMask}, alert_notified = ${newNotified}
       WHERE org_id = ${orgId}
    `);
  }
}

// ── notifications ───────────────────────────────────────────────────────────

const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;

// Every member email for an org. Best-effort: a query failure yields no
// recipients (we still fire the webhook), never throws into the sampler.
async function orgMemberEmails(orgId: string): Promise<string[]> {
  try {
    const rows = (await db.execute(sql`
      SELECT u.email
        FROM bauth_member m
        JOIN bauth_user u ON u.id = m.user_id
       WHERE m.organization_id = ${orgId} AND u.email IS NOT NULL
    `)) as any[];
    return rows.map((r) => r.email).filter(Boolean);
  } catch {
    return [];
  }
}

async function notifyLimit(orgId: string, pct: number, spend: number, limit: number): Promise<void> {
  const reached = pct >= 100;
  const subject = reached
    ? `Usage limit reached — new sandboxes are blocked`
    : `You've used ${pct}% of your usage limit`;
  const blurb = reached
    ? `Your team has reached its usage limit of ${usd(limit)} this month. New sandbox creation and other spend-increasing requests are now blocked until the limit is raised or the period resets. Raise it in the dashboard under Billing → Limits.`
    : `Your team has used ${usd(spend)} of its ${usd(limit)} monthly usage limit (${pct}%). At 100% new spend-increasing requests are blocked.`;
  fireWebhook(orgId, 'org.usage_limit_reached', {
    pct, spend_micros: spend, limit_micros: limit, blocked: reached,
  });
  await emailOrg(orgId, subject, blurb);
}

async function notifyAlert(orgId: string, spend: number, alert: number): Promise<void> {
  const subject = `Usage alert — ${usd(spend)} spent this month`;
  const blurb = `Your team's usage has crossed the ${usd(alert)} alert threshold you set (currently ${usd(spend)} this month). This is informational only — nothing is blocked.`;
  fireWebhook(orgId, 'org.usage_alert', { spend_micros: spend, alert_micros: alert });
  await emailOrg(orgId, subject, blurb);
}

async function emailOrg(orgId: string, subject: string, blurb: string): Promise<void> {
  const emails = await orgMemberEmails(orgId);
  if (!emails.length) return;
  const link = `${appBaseUrl()}/dashboard?tab=limits`;
  const html = `<p>${blurb}</p><p><a href="${link}">Manage limits</a></p>`;
  const text = `${blurb}\n\nManage limits: ${link}`;
  await Promise.all(
    emails.map((to) =>
      sendEmail({ to, subject, html, text, category: 'usage-limits' }).catch(() => ({ sent: false })),
    ),
  );
}
