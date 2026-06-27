// Per-USER spend limits — a HARD monthly cap on what a single member may spend
// within an org. Mirrors the per-org machinery in spendLimits.ts, but keyed by
// (orgId, userId) and stored in the user_spend_limits table. Over the cap, that
// user's spend-increasing API calls 402 (same gate as the org limit, in
// server.ts). Period is calendar-month-UTC, identical to the org limit.
//
// Pieces (mirror spendLimits.ts):
//   1. evaluateUserSpendLimits() — per-cycle sweep from billing.ts's 60s sampler:
//      computes each capped user's period spend, refreshes the gate cache,
//      advances the period at month rollover, fires 50/80/90/100% emails (deduped).
//   2. isUserOverLimit(orgId, userId) — O(1) gate lookup. Fail-OPEN: a user with
//      no cap row is never in the cache, so never blocked.
//   3. getUserLimit / setUserLimit / listUserLimits — read/write for the
//      /v1/billing/user-limits endpoints; setUserLimit refreshes the cache inline.
//   4. sumOtherUserLimitMicros — for the set-time validation that the sum of
//      per-member caps can't exceed the org's usage_limit.

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { getUserSpendMicros } from './billing';
import { monthStartMs } from './spendLimits';
import { sendEmail, appBaseUrl } from './email/client';
import { renderUsageEmail } from './email/templates/usageLimit';

const LIMIT_THRESHOLDS: { pct: number; bit: number }[] = [
  { pct: 50, bit: 1 },
  { pct: 80, bit: 2 },
  { pct: 90, bit: 4 },
  { pct: 100, bit: 8 },
];

// Gate cache: "orgId:userId" → over-limit flag. Only capped users ever land here
// (the sweep + setUserLimit populate it), so a missing key == "no cap, never
// block". Same fail-open contract as spendLimits.overLimitCache.
const userOverLimitCache = new Map<string, boolean>();
const ck = (orgId: string, userId: string) => `${orgId}:${userId}`;

export interface UserLimit {
  usageLimitMicros: number | null;
  periodSpendMicros: number;
  periodStart: string;
}

// The request gate's check. True ONLY when this user is known-over their cap.
export function isUserOverLimit(orgId: string, userId: string): boolean {
  return userOverLimitCache.get(ck(orgId, userId)) === true;
}

// Read a user's cap + their spend so far this period.
export async function getUserLimit(orgId: string, userId: string): Promise<UserLimit> {
  const rows = (await db.execute(sql`
    SELECT usage_limit_micros FROM user_spend_limits
     WHERE org_id = ${orgId} AND user_id = ${userId} LIMIT 1
  `)) as any[];
  const startMs = monthStartMs();
  const spend = await getUserSpendMicros(orgId, userId, startMs);
  const lim = rows[0]?.usage_limit_micros;
  return {
    usageLimitMicros: lim == null ? null : Number(lim),
    periodSpendMicros: spend,
    periodStart: new Date(startMs).toISOString(),
  };
}

// Set/clear a user's cap (null clears → row deleted). Refreshes the gate cache
// inline so a raised/cleared cap takes effect on the very next request.
export async function setUserLimit(orgId: string, userId: string, usageLimitMicros: number | null): Promise<void> {
  if (usageLimitMicros == null) {
    await db.execute(sql`DELETE FROM user_spend_limits WHERE org_id = ${orgId} AND user_id = ${userId}`);
    userOverLimitCache.delete(ck(orgId, userId));
    return;
  }
  await db.execute(sql`
    INSERT INTO user_spend_limits (org_id, user_id, usage_limit_micros, period_start, alerted_mask, updated_at)
    VALUES (${orgId}, ${userId}, ${usageLimitMicros}, ${new Date(monthStartMs()).toISOString()}::timestamptz, 0, now())
    ON CONFLICT (org_id, user_id) DO UPDATE SET
      usage_limit_micros = ${usageLimitMicros},
      updated_at = now()
  `);
  const spend = await getUserSpendMicros(orgId, userId, monthStartMs()).catch(() => 0);
  userOverLimitCache.set(ck(orgId, userId), spend >= usageLimitMicros);
}

// All capped users in an org + each one's spend this period. Powers the Org-tab
// list and the set-time over-allocation validation.
export async function listUserLimits(orgId: string): Promise<{ userId: string; usageLimitMicros: number; periodSpendMicros: number }[]> {
  const rows = (await db.execute(sql`
    SELECT user_id, usage_limit_micros FROM user_spend_limits
     WHERE org_id = ${orgId} AND usage_limit_micros IS NOT NULL
  `)) as any[];
  const startMs = monthStartMs();
  return Promise.all(rows.map(async (r) => ({
    userId: r.user_id as string,
    usageLimitMicros: Number(r.usage_limit_micros),
    periodSpendMicros: await getUserSpendMicros(orgId, r.user_id, startMs),
  })));
}

// Sum of all member caps in an org EXCEPT one user (the one being set). Used to
// validate that Σ(caps) stays within the org's usage_limit at set-time.
export async function sumOtherUserLimitMicros(orgId: string, exceptUserId: string): Promise<number> {
  const rows = (await db.execute(sql`
    SELECT COALESCE(SUM(usage_limit_micros), 0) AS total FROM user_spend_limits
     WHERE org_id = ${orgId} AND user_id <> ${exceptUserId} AND usage_limit_micros IS NOT NULL
  `)) as any[];
  return Math.round(Number(rows[0]?.total ?? 0));
}

// Sum of ALL member caps in an org. Used when setting the ORG cap, to refuse
// lowering it below what's already allocated across members.
export async function sumUserLimitMicros(orgId: string): Promise<number> {
  const rows = (await db.execute(sql`
    SELECT COALESCE(SUM(usage_limit_micros), 0) AS total FROM user_spend_limits
     WHERE org_id = ${orgId} AND usage_limit_micros IS NOT NULL
  `)) as any[];
  return Math.round(Number(rows[0]?.total ?? 0));
}

// Per-cycle sweep over every capped user. Cheap when few opt in. Never throws —
// the caller is the 60s billing sampler.
export async function evaluateUserSpendLimits(): Promise<void> {
  const rows = (await db.execute(sql`
    SELECT org_id, user_id, usage_limit_micros, period_start, alerted_mask
      FROM user_spend_limits
     WHERE usage_limit_micros IS NOT NULL
  `)) as any[];
  const periodStartMs = monthStartMs();
  for (const row of rows) {
    try {
      await evaluateOne(row, periodStartMs);
    } catch (e: any) {
      console.warn(`[user-spend-limits] eval ${row.org_id}/${row.user_id}: ${e?.message ?? e}`);
    }
  }
}

async function evaluateOne(row: any, periodStartMs: number): Promise<void> {
  const orgId: string = row.org_id;
  const userId: string = row.user_id;
  const limit = row.usage_limit_micros == null ? null : Number(row.usage_limit_micros);
  if (limit == null) { userOverLimitCache.delete(ck(orgId, userId)); return; }

  // Month rollover: stored period_start older than this month → reset dedup mask.
  const storedMs = row.period_start ? new Date(row.period_start).getTime() : 0;
  let mask: number = row.alerted_mask ?? 0;
  if (storedMs < periodStartMs) {
    mask = 0;
    await db.execute(sql`
      UPDATE user_spend_limits
         SET period_start = ${new Date(periodStartMs).toISOString()}::timestamptz, alerted_mask = 0
       WHERE org_id = ${orgId} AND user_id = ${userId}
    `);
  }

  const spend = await getUserSpendMicros(orgId, userId, periodStartMs);
  userOverLimitCache.set(ck(orgId, userId), spend >= limit);

  let newMask = mask;
  if (limit > 0) {
    for (const t of LIMIT_THRESHOLDS) {
      const at = Math.floor((limit * t.pct) / 100);
      if (spend >= at && !(mask & t.bit)) {
        newMask |= t.bit;
        await notifyUserLimit(userId, t.pct, spend, limit).catch(() => {});
      }
    }
  }
  if (newMask !== mask) {
    await db.execute(sql`UPDATE user_spend_limits SET alerted_mask = ${newMask} WHERE org_id = ${orgId} AND user_id = ${userId}`);
  }
}

// Email the capped member at each threshold. Best-effort; never throws.
const manageUrl = () => `${appBaseUrl()}/dashboard#billing`;

async function userEmail(userId: string): Promise<string | null> {
  try {
    const rows = (await db.execute(sql`SELECT email FROM bauth_user WHERE id = ${userId} LIMIT 1`)) as any[];
    return rows[0]?.email ?? null;
  } catch { return null; }
}

async function notifyUserLimit(userId: string, pct: number, spend: number, limit: number): Promise<void> {
  const to = await userEmail(userId);
  if (!to) return;
  const m = renderUsageEmail({ kind: 'limit', pct, spendUsd: spend / 1_000_000, limitUsd: limit / 1_000_000, manageUrl: manageUrl(), recipientEmail: to });
  await sendEmail({ to, subject: m.subject, html: m.html, text: m.text, category: 'usage-limits' }).catch(() => ({ sent: false }));
}
