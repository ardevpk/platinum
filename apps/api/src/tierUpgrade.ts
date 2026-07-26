// Automatic tier upgrades + milestone credit grants (Daytona-style).
//
// An org climbs a ladder (free < t1 < t2 < t3 < t4) as it verifies email, adds a
// card, and pays REAL cash — and, at milestones, receives one-time bonus credit.
// Everything here is gated by flags.tier_auto_upgrade (OFF ships inert) and driven
// by billing.tier_ladder / limits.tiers, all live-tunable.
//
// Hard invariants (each maps to a red-team finding this design closes):
//   - RECLAIM-TO-QUALIFICATION (F1): an org is set to the highest rung it CURRENTLY
//     qualifies for. A refund/chargeback/card-removal that revokes a condition can
//     lower an AUTO tier back down — never below the free floor, never a manual
//     tier. billing.tier_reclaim=false reverts to literal upgrades-only.
//   - REAL CASH ONLY (anti-gaming): spend rungs sum credit_ledger.cash_delta_cents,
//     which is NULL for promo/trial/bonus/admin credit. Bonus credit can't climb.
//   - MILESTONES DEDUPE PER USER (F2): key milestone:<m>:u:<userId>, so one verified
//     user can't farm the bonus across N orgs (parity with trial credit).
//   - DEDICATED STATE (F3/F7): the current auto tier lives in org_auto_tier (one row
//     per org), never in the admin-editable limits.org_overrides blob. Manual always
//     wins (config.ts resolveOrgEntry); an org with a manual tier/limit is skipped.
//   - EXPLICIT RANK, FAIL-SAFE (F4/F6/F11): rank comes from the ladder; a malformed
//     ladder, a missing limits.tiers bundle, or any read error → no change (never a
//     downgrade-by-accident).
//   - DRY-RUN IS DRY (F8): in observe mode nothing moves — no limit change AND no
//     milestone credit; the decision is only logged to billing_tier_grants.

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import {
  cfgBool, cfgNumber, cfgString, cfgJson, K,
  refreshAutoTierOrg, orgIsAutoManaged,
  orgLimits, orgSpecLimits, orgPoolLimits,
} from './config';
import { addCredits } from './credits';

export type TierWindow = 'cumulative' | 'rolling30d';
export interface Rung {
  tier: string;
  rank: number;
  requires: { emailVerified?: boolean; savedCard?: boolean; cashPaidCents?: number; window?: TierWindow };
}
export interface Signals {
  emailVerified: boolean;
  hasCard: boolean;
  cashCumCents: number;
  cashRolling30dCents: number;
  ownerUserId: string | null;
}
type Milestone = 'email_verified' | 'card_linked';

// ── config readers (defensive) ─────────────────────────────────────────────

// Parse billing.tier_ladder into clean, rank-sorted rungs. Drops any malformed
// rung (non-string tier / non-finite rank). Returns [] on a wholly bad value —
// callers treat [] as "no ladder ⇒ no change", never a downgrade.
export function readLadder(): Rung[] {
  try {
    const raw = cfgJson<any>(K.TIER_LADDER);
    if (!Array.isArray(raw)) return [];
    const out: Rung[] = [];
    for (const r of raw) {
      if (!r || typeof r !== 'object') continue;
      const tier = typeof r.tier === 'string' ? r.tier : null;
      const rank = Number(r.rank);
      if (!tier || !Number.isFinite(rank)) continue;
      const req = (r.requires && typeof r.requires === 'object') ? r.requires : {};
      const window: TierWindow = req.window === 'rolling30d' ? 'rolling30d' : 'cumulative';
      out.push({
        tier, rank,
        requires: {
          emailVerified: req.emailVerified === true,
          savedCard: req.savedCard === true,
          cashPaidCents: Number.isFinite(Number(req.cashPaidCents)) ? Number(req.cashPaidCents) : 0,
          window,
        },
      });
    }
    return out.sort((a, b) => a.rank - b.rank);
  } catch { return []; }
}

// The rank an org sits at when it has NO auto-tier row (the free floor).
function baseRank(ladder: Rung[]): number {
  const free = ladder.find((r) => r.tier === 'free');
  return free ? free.rank : 0;
}

function upgradeMode(): 'enforce' | 'observe' {
  return cfgString(K.TIER_UPGRADE_MODE) === 'observe' ? 'observe' : 'enforce';
}

// ── pure qualification (unit-tested) ───────────────────────────────────────

function rungMet(r: Rung, sig: Signals): boolean {
  if (r.requires.emailVerified && !sig.emailVerified) return false;
  if (r.requires.savedCard && !sig.hasCard) return false;
  const need = r.requires.cashPaidCents ?? 0;
  if (need > 0) {
    const have = r.requires.window === 'rolling30d' ? sig.cashRolling30dCents : sig.cashCumCents;
    if (have < need) return false;
  }
  return true;
}

// The highest-rank rung the signals satisfy. null only if the ladder is empty.
export function pickTier(ladder: Rung[], sig: Signals): Rung | null {
  let best: Rung | null = null;
  for (const r of ladder) {
    if (rungMet(r, sig) && (!best || r.rank > best.rank)) best = r;
  }
  return best;
}

// ── signal reads (fail-safe: null ⇒ skip this org) ─────────────────────────

async function readSignals(orgId: string): Promise<Signals | null> {
  // Exists, not internal, not tombstoned.
  const org = await db.execute(sql`
    SELECT COALESCE(o.metadata->>'internal','') AS internal,
           (tb.org_id IS NOT NULL) AS tombstoned
      FROM bauth_organization o
      LEFT JOIN org_tombstones tb ON tb.org_id = o.id
     WHERE o.id = ${orgId}
     LIMIT 1
  `) as any[];
  if (!org.length) return null;                       // no such org
  if (org[0].internal === 'true') return null;        // internal/exempt — never auto-tiered
  if (org[0].tombstoned) return null;                 // soft-deleted

  // Email verification — prefer the OWNER's, else any member's. owner_user_id is
  // the id the milestone grant dedupes on (owner first, then earliest member).
  const em = await db.execute(sql`
    SELECT COALESCE(bool_or(bu.email_verified) FILTER (WHERE bm.role = 'owner'),
                    bool_or(bu.email_verified)) AS verified,
           (array_agg(bu.id ORDER BY (bm.role = 'owner') DESC, bm.created_at ASC))[1] AS owner_user_id
      FROM bauth_member bm
      JOIN bauth_user bu ON bu.id = bm.user_id
     WHERE bm.organization_id = ${orgId}
  `) as any[];
  const emailVerified = em[0]?.verified === true;
  const ownerUserId = (em[0]?.owner_user_id as string | null) ?? null;

  const card = await db.execute(sql`
    SELECT EXISTS(
      SELECT 1 FROM billing_payment_methods WHERE org_id = ${orgId} AND detached_at IS NULL
    ) AS has_card
  `) as any[];
  const hasCard = card[0]?.has_card === true;

  // Net REAL cash (cash_delta_cents already excludes bonus/promo/trial). Cumulative
  // and trailing-30d; the partial index credit_ledger_cash_org_idx makes both cheap.
  const cash = await db.execute(sql`
    SELECT COALESCE(SUM(cash_delta_cents), 0) AS cum,
           COALESCE(SUM(cash_delta_cents) FILTER (WHERE created_at >= now() - interval '30 days'), 0) AS rolling
      FROM credit_ledger
     WHERE org_id = ${orgId} AND cash_delta_cents IS NOT NULL
  `) as any[];

  return {
    emailVerified,
    hasCard,
    cashCumCents: Number(cash[0]?.cum ?? 0),
    cashRolling30dCents: Number(cash[0]?.rolling ?? 0),
    ownerUserId,
  };
}

async function currentAutoRank(orgId: string, ladder: Rung[]): Promise<{ tier: string | null; rank: number }> {
  const rows = await db.execute(sql`SELECT tier, rank FROM org_auto_tier WHERE org_id = ${orgId}`) as any[];
  if (rows.length) return { tier: rows[0].tier as string, rank: Number(rows[0].rank) };
  return { tier: null, rank: baseRank(ladder) };       // no row ⇒ on the free floor
}

// ── milestone credit ───────────────────────────────────────────────────────

async function grantMilestone(orgId: string, ownerUserId: string | null, m: Milestone, usd: number, mode: 'enforce' | 'observe'): Promise<void> {
  if (!(usd > 0) || !ownerUserId) return;
  if (mode !== 'enforce') {                             // dry-run: log, move nothing
    console.log(`[tier] observe: WOULD grant ${m} $${usd} to org=${orgId} user=${ownerUserId}`);
    return;
  }
  // Dedupe on the OWNER's user id (not the org) so one verified user can't farm the
  // bonus across many orgs — parity with trial credit's signup-only scope.
  const res = await addCredits({
    orgId,
    amountMicros: Math.round(usd * 1_000_000),
    type: 'grant',                                      // bonus → cash_delta_cents stays NULL
    description: m === 'email_verified' ? 'Email verified bonus' : 'Card linked bonus',
    idempotencyKey: `milestone:${m}:u:${ownerUserId}`,
    metadata: { milestone: m, org_id: orgId },
  });
  if (res.applied) console.log(`[tier] milestone ${m} +$${usd} org=${orgId} user=${ownerUserId}`);
}

// ── the tier write (dedicated table; manual is untouched elsewhere) ─────────

async function recordGrant(orgId: string, fromTier: string | null, toTier: string, rank: number, mode: 'enforce' | 'observe', snapshot: Record<string, unknown>, exec: { execute: (q: any) => Promise<any> } = db): Promise<void> {
  // Observe would otherwise log the same "would move" every sweep — dedupe it to
  // one row per (org, target, observe). Enforce rows are real transitions; keep all
  // (a reclaim cycle legitimately revisits a to_tier, so no unique constraint).
  if (mode === 'observe') {
    await exec.execute(sql`
      INSERT INTO billing_tier_grants (id, org_id, from_tier, to_tier, rank, mode, snapshot, actor_type, created_at)
      SELECT ${'tg_' + ulid()}, ${orgId}, ${fromTier}, ${toTier}, ${rank}, 'observe', ${JSON.stringify(snapshot)}::jsonb, 'system', now()
       WHERE NOT EXISTS (
         SELECT 1 FROM billing_tier_grants WHERE org_id = ${orgId} AND to_tier = ${toTier} AND mode = 'observe'
       )
    `);
    return;
  }
  await exec.execute(sql`
    INSERT INTO billing_tier_grants (id, org_id, from_tier, to_tier, rank, mode, snapshot, actor_type, created_at)
    VALUES (${'tg_' + ulid()}, ${orgId}, ${fromTier}, ${toTier}, ${rank}, 'enforce', ${JSON.stringify(snapshot)}::jsonb, 'system', now())
  `);
}

// Move an org to `target` if that differs from its current auto rank. Returns
// whether state changed. In observe mode it never mutates limits, only logs.
async function applyTier(orgId: string, target: Rung, cur: { tier: string | null; rank: number }, ladder: Rung[], sig: Signals, mode: 'enforce' | 'observe'): Promise<boolean> {
  // F6: refuse to stamp a rung that has no bundle in limits.tiers (it would silently
  // resolve to the free floor). 'free' is always valid (it IS the floor/default).
  if (target.tier !== 'free') {
    const tiers = cfgJson<Record<string, unknown>>(K.TIERS) || {};
    if (!tiers[target.tier]) {
      console.warn(`[tier] org=${orgId}: ladder rung '${target.tier}' has no limits.tiers bundle — skipping`);
      return false;
    }
  }

  const delta = target.rank - cur.rank;
  if (delta === 0) return false;                        // already there
  if (delta < 0 && !cfgBool(K.TIER_RECLAIM)) return false;  // upgrades-only: don't lower

  const snapshot = {
    emailVerified: sig.emailVerified, hasCard: sig.hasCard,
    cashCumCents: sig.cashCumCents, cashRolling30dCents: sig.cashRolling30dCents,
    direction: delta > 0 ? 'upgrade' : 'reclaim',
  };

  if (mode !== 'enforce') {                             // observe: log the decision only
    await recordGrant(orgId, cur.tier, target.tier, target.rank, 'observe', snapshot);
    console.log(`[tier] observe: WOULD ${snapshot.direction} org=${orgId} ${cur.tier ?? 'free'} → ${target.tier}`);
    return false;
  }

  const floor = baseRank(ladder);
  // One transaction: serialize concurrent evaluations of THIS org (advisory lock),
  // re-read the current rank UNDER the lock so a stale evaluator can't overwrite a
  // fresher decision, then write the tier row AND its audit row together (atomic).
  let changed = false;
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'tier:' + orgId}))`);
    const rows = await tx.execute(sql`SELECT rank FROM org_auto_tier WHERE org_id = ${orgId}`) as any[];
    const lockedRank = rows.length ? Number(rows[0].rank) : floor;
    if (lockedRank === target.rank) return;                       // already there
    if (target.rank < lockedRank && !cfgBool(K.TIER_RECLAIM)) return;  // upgrades-only: don't lower
    if (target.rank <= floor) {
      await tx.execute(sql`DELETE FROM org_auto_tier WHERE org_id = ${orgId}`);
    } else {
      await tx.execute(sql`
        INSERT INTO org_auto_tier (org_id, tier, rank, updated_at)
        VALUES (${orgId}, ${target.tier}, ${target.rank}, now())
        ON CONFLICT (org_id) DO UPDATE SET tier = ${target.tier}, rank = ${target.rank}, updated_at = now()
      `);
    }
    await recordGrant(orgId, cur.tier, target.tier, target.rank, 'enforce', snapshot, tx);
    changed = true;
  });
  if (changed) {
    await refreshAutoTierOrg(orgId);                    // resolvers see this org's new tier at once
    console.log(`[tier] ${snapshot.direction} org=${orgId} ${cur.tier ?? 'free'} → ${target.tier} (rank ${target.rank})`);
  }
  return changed;
}

// ── the evaluator ──────────────────────────────────────────────────────────

// Evaluate one org: grant any due milestone credit, then reconcile its tier to
// what it currently qualifies for. Fail-safe: any error skips the org. A no-op
// when the flag is off, the org is manual, or the org is internal/tombstoned.
export async function evaluateOrg(orgId: string): Promise<boolean> {
  try {
    if (!orgId || !cfgBool(K.TIER_AUTO_UPGRADE)) return false;
    if (!orgIsAutoManaged(orgId)) return false;          // manual/enterprise/explicit — sacred
    const sig = await readSignals(orgId);
    if (!sig) return false;                              // missing / internal / tombstoned
    const mode = upgradeMode();

    if (sig.emailVerified) await grantMilestone(orgId, sig.ownerUserId, 'email_verified', cfgNumber(K.GRANT_EMAIL_VERIFIED_USD), mode);
    if (sig.hasCard)       await grantMilestone(orgId, sig.ownerUserId, 'card_linked',    cfgNumber(K.GRANT_CARD_LINKED_USD),    mode);

    const ladder = readLadder();
    // Only consider rungs that actually have a limits.tiers bundle (free is always
    // valid — it's the floor/default). Otherwise a single bundle-less TOP rung would
    // stall the WHOLE upgrade, stranding an org at free instead of the best rung it
    // earned that DOES have a bundle.
    const tiers = cfgJson<Record<string, unknown>>(K.TIERS) || {};
    const bundled = ladder.filter((r) => r.tier === 'free' || !!tiers[r.tier]);
    const target = pickTier(bundled, sig);
    if (!target) return false;                           // empty/malformed ladder ⇒ no change
    const cur = await currentAutoRank(orgId, ladder);
    return await applyTier(orgId, target, cur, ladder, sig, mode);
  } catch (e: any) {
    console.warn(`[tier] evaluate org=${orgId} failed: ${e?.message ?? e}`);
    return false;
  }
}

// Fire-and-forget entry point for event triggers (checkout, topup, card-link,
// email-verify). Never throws — a tier hiccup must not break the webhook/hook.
export async function maybeEvaluateOrg(orgId: string): Promise<void> {
  try { await evaluateOrg(orgId); } catch { /* evaluateOrg already swallows */ }
}

// Periodic reconcile. Scopes to a DIRTY SET (F7), not the whole fleet: every
// already-tiered org (to catch reclaim / rolling-30d expiry) plus orgs with a
// recent cash row or a recently-added card. Email-verify is caught by its own
// event hook. Never throws.
export async function sweepTierUpgrades(): Promise<{ evaluated: number; upgraded: number }> {
  if (!cfgBool(K.TIER_AUTO_UPGRADE)) return { evaluated: 0, upgraded: 0 };
  const CAP = 5000;
  let ids: string[] = [];
  try {
    const rows = await db.execute(sql`
      SELECT org_id FROM (
        SELECT org_id FROM org_auto_tier
        UNION
        SELECT org_id FROM credit_ledger
          WHERE cash_delta_cents IS NOT NULL AND created_at >= now() - interval '2 days'
        UNION
        SELECT org_id FROM billing_payment_methods
          WHERE created_at >= now() - interval '2 days'
      ) u
      ORDER BY org_id
      LIMIT ${CAP}
    `) as any[];
    ids = rows.map((r) => r.org_id as string);
    // No silent truncation: if the dirty set is bigger than the cap, say so — some
    // orgs won't be reconciled this cycle (deterministic order, so it's the same
    // tail; a rotating cursor is the follow-up if a fleet ever gets this large).
    if (ids.length >= CAP) console.warn(`[tier] sweep candidate set hit cap ${CAP} — tail deferred to a later cycle`);
  } catch (e: any) {
    console.warn(`[tier] sweep candidate query failed: ${e?.message ?? e}`);
    return { evaluated: 0, upgraded: 0 };
  }
  let upgraded = 0;
  for (const id of ids) { if (await evaluateOrg(id)) upgraded++; }
  if (ids.length) console.log(`[tier] sweep evaluated=${ids.length} changed=${upgraded}`);
  return { evaluated: ids.length, upgraded };
}

// ── status for the dashboard / admin (works whether the flag is on or off) ──

export interface TierStatus {
  enabled: boolean;
  managed: boolean;                 // false ⇒ manual/internal (no auto progression)
  currentTier: string;
  limits: { poolCpu: number; poolRamMb: number; poolDiskGb: number; maxCpu: number; maxRamMb: number; maxDiskGb: number; inflight: number; templates: number };
  ladder?: Array<{ tier: string; rank: number; requires: Rung['requires']; met: boolean; current: boolean }>;
  next?: { tier: string; missing: string[] } | null;
  signals?: { emailVerified: boolean; hasCard: boolean; cashPaidUsd: number; cashRolling30dUsd: number };
}

function effectiveTier(orgId: string, ladder: Rung[]): { tier: string; managed: boolean } {
  // Mirror resolveOrgEntry's precedence without exporting internals: manual wins.
  try {
    const manual = (cfgJson<Record<string, any>>(K.ORG_OVERRIDES) || {})?.[orgId];
    if (manual && (manual.tier || !orgIsAutoManaged(orgId))) {
      return { tier: typeof manual.tier === 'string' ? manual.tier : 'custom', managed: false };
    }
  } catch { /* fall through */ }
  return { tier: 'free', managed: true };   // baseline; the auto tier is layered by the caller
}

function limitsOf(orgId: string): TierStatus['limits'] {
  const pool = orgPoolLimits(orgId);
  const spec = orgSpecLimits(orgId);
  const lim = orgLimits(orgId);
  return {
    poolCpu: pool.maxTotalCpu, poolRamMb: pool.maxTotalRamMb, poolDiskGb: pool.maxTotalDiskGb,
    maxCpu: spec.maxCpu, maxRamMb: spec.maxRamMb, maxDiskGb: spec.maxDiskGb,
    inflight: lim.inflight, templates: lim.templates,
  };
}

function missingFor(r: Rung, sig: Signals): string[] {
  const miss: string[] = [];
  if (r.requires.emailVerified && !sig.emailVerified) miss.push('Verify your email');
  if (r.requires.savedCard && !sig.hasCard) miss.push('Add a payment card');
  const need = r.requires.cashPaidCents ?? 0;
  if (need > 0) {
    const have = r.requires.window === 'rolling30d' ? sig.cashRolling30dCents : sig.cashCumCents;
    if (have < need) {
      const gap = (need - Math.max(0, have)) / 100;
      miss.push(`Pay $${gap.toFixed(2)} more${r.requires.window === 'rolling30d' ? ' (last 30 days)' : ''}`);
    }
  }
  return miss;
}

export async function getTierStatus(orgId: string): Promise<TierStatus> {
  const enabled = cfgBool(K.TIER_AUTO_UPGRADE);
  const eff = effectiveTier(orgId, readLadder());
  const limits = limitsOf(orgId);

  // Flag off, or a manual/internal org: current plan + limits only, no progression.
  if (!enabled || !eff.managed) {
    // Manual/internal → its own tier. Managed but flag off → 'free': the kill switch
    // stops applying the dormant auto-tier, so the reported tier matches the base
    // limits above (both revert together — no "T2 label over free limits" mismatch).
    const current = !eff.managed ? eff.tier : 'free';
    return { enabled, managed: eff.managed, currentTier: current, limits };
  }

  const sig = await readSignals(orgId);
  if (!sig) return { enabled, managed: false, currentTier: eff.tier, limits };  // internal/tombstoned

  const ladder = readLadder();
  const current = await resolvedManagedTier(orgId);
  const currentRank = (ladder.find((r) => r.tier === current)?.rank) ?? baseRank(ladder);
  const rungs = ladder.map((r) => ({
    tier: r.tier, rank: r.rank, requires: r.requires,
    met: rungMet(r, sig), current: r.tier === current,
  }));
  const nextRung = ladder.filter((r) => r.rank > currentRank && !rungMet(r, sig)).sort((a, b) => a.rank - b.rank)[0]
    ?? ladder.filter((r) => r.rank > currentRank).sort((a, b) => a.rank - b.rank)[0] ?? null;

  return {
    enabled, managed: true, currentTier: current, limits,
    ladder: rungs,
    next: nextRung ? { tier: nextRung.tier, missing: missingFor(nextRung, sig) } : null,
    signals: {
      emailVerified: sig.emailVerified, hasCard: sig.hasCard,
      cashPaidUsd: sig.cashCumCents / 100, cashRolling30dUsd: sig.cashRolling30dCents / 100,
    },
  };
}

// The tier a managed org actually resolves to right now: its org_auto_tier row, or
// 'free' when it has none.
async function resolvedManagedTier(orgId: string): Promise<string> {
  try {
    const rows = await db.execute(sql`SELECT tier FROM org_auto_tier WHERE org_id = ${orgId}`) as any[];
    return rows.length ? (rows[0].tier as string) : 'free';
  } catch { return 'free'; }
}
