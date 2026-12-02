// ISP mode's leader work (ispPool.ts says what ISP mode is):
//
//   billIspClaims        every claimed hour, charged to the org that held the IP (global leader)
//   releaseIdleIspClaims claims unused for ISP_IDLE_RELEASE_DAYS, and claims whose profile is gone (global leader)
//   releaseDeadBrowserIspClaims  a browser's own claim whose browser here is deleted or failed (region leader)
//   reserveIspIps        limits.org_overrides[orgId].ispReserved, kept on pool rows (global leader)
//   syncIspPool          the pool rows in step with the provider, and the optional top-up (global leader)
//
// The global leader only ever runs in the home region (leader.ts globalLeader), where `db` IS
// the global database. That is what lets billIspClaims move a claim's cursor (global) and write
// its billing_events and settlement outbox rows (the home region's own) in one transaction.

import { ulid } from 'ulid';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { dbGlobal } from './db/global';
import { billingSinks, cfgJson, configLoaded, K } from './config';
import { shipKeys } from './billingSettlementShip';
import { debitScope, meterPrice, recordCharge } from './meterCharge';
import { captureMessage } from './observability';
import { configuredIspProviders, ispCapability, type IspIp } from './residentialProxy';
import { ispIdleReleaseDays, ispReuseCooldownDays, releaseIspClaim, type IspReleaseReason } from './ispPool';

type Exec = { execute: (q: any) => Promise<any> };
const ids = (xs: readonly string[]) => sql`(SELECT jsonb_array_elements_text(${JSON.stringify(xs)}::jsonb))`;
const ISO_HOUR = `'YYYY-MM-DD"T"HH24:MI:SS"Z"'`;

// ── billing ─────────────────────────────────────────────────────────────────

/**
 * Charge every claimed hour not yet charged. An hour counts once the claim holds the IP at any
 * moment in it (claimed 10:20 and released 10:40 is one hour; 10:20 to 12:05 is three), at
 * pricing.isp_ip_month_micros per IP-month: quantity in hours, size class isp_ip_hours, whose
 * divisor is 730 (usageSource.ts). The claim holds the IP whether or not a browser runs, so
 * every hour of the claim is billed. A released claim is charged up to its last hour and then
 * never read again.
 *
 * Exactly once: the settlement key is the claim and the hours it covers, billing_events ignores
 * a key it has, and the cursor (billed_through) moves in the same transaction as the charge.
 * With billing.mode disabled the cursor moves and nothing is charged, as egress does: hours
 * held while metering was off are never billed later.
 */
export async function billIspClaims(opts: { limit?: number } = {}): Promise<{ charged: number; hours: number; failed: number }> {
  const out = { charged: 0, hours: 0, failed: 0 };
  if (!configLoaded()) return out;
  const sinks = billingSinks();
  const limit = Math.max(1, Math.min(10_000, Math.trunc(opts.limit ?? 2000)));
  const due = await dbGlobal.execute(sql`
    SELECT c.id, c.org_id FROM isp_claims c
     WHERE c.billed_through < date_trunc('hour', COALESCE(c.released_at, now())) + interval '1 hour'
     ORDER BY c.billed_through
     LIMIT ${limit}`) as Array<{ id: string; org_id: string }>;
  if (!due.length) return out;
  const enforced = sinks.metering ? await debitScope(due.map((d) => d.org_id), 'isp-billing') : () => false;
  const price = meterPrice(K.ISP_IP_PRICE);
  for (const d of due) {
    try {
      const r = await dbGlobal.transaction(async (tx) => {
        const [c] = await tx.execute(sql`
          SELECT c.id, c.org_id, c.profile_id, c.browser_id, p.ip, p.country,
                 to_char(c.billed_through AT TIME ZONE 'UTC', ${sql.raw(ISO_HOUR)}) AS from_iso,
                 to_char((date_trunc('hour', COALESCE(c.released_at, now())) + interval '1 hour') AT TIME ZONE 'UTC', ${sql.raw(ISO_HOUR)}) AS to_iso,
                 (EXTRACT(EPOCH FROM (date_trunc('hour', COALESCE(c.released_at, now())) + interval '1 hour' - c.billed_through)) / 3600)::int AS hours
            FROM isp_claims c JOIN isp_pool_ips p ON p.id = c.ip_id
           WHERE c.id = ${d.id}
           FOR UPDATE OF c`) as any[];
        if (!c || !(Number(c.hours) > 0)) return { keys: [] as string[], hours: 0 };
        await tx.execute(sql`UPDATE isp_claims SET billed_through = ${c.to_iso}::timestamptz WHERE id = ${c.id}`);
        if (!sinks.metering) return { keys: [] as string[], hours: 0 };
        const keys = await recordCharge(tx, {
          key: `isp_ip:${c.id}:${c.from_iso}:${c.to_iso}`,
          meter: 'isp_ip', kind: 'isp_ip', eventType: 'browser.isp_ip', sizeClass: 'isp_ip_hours',
          orgId: String(c.org_id), userId: null, sandboxId: null,
          quantity: Number(c.hours), unitPriceMicros: price, ts: new Date(),
          metadata: { ip: c.ip, country: c.country, claim_id: c.id, profile_id: c.profile_id, browser_id: c.browser_id, from: c.from_iso, to: c.to_iso },
        }, { enforced: enforced(String(c.org_id)), accumulators: sinks.accumulators });
        return { keys, hours: Number(c.hours) };
      });
      if (r.keys.length) await shipKeys(r.keys);
      if (r.hours > 0) { out.charged++; out.hours += r.hours; }
    } catch (e) {
      out.failed++;
      console.warn(`[isp-billing] claim ${d.id} failed (retried next pass): ${(e as Error)?.message ?? e}`);
    }
  }
  return out;
}

// ── release ─────────────────────────────────────────────────────────────────

async function releaseAll(rows: Array<{ id: string }>, reason: IspReleaseReason): Promise<number> {
  let n = 0;
  for (const r of rows) if (await releaseIspClaim(String(r.id), reason).catch(() => null)) n++;
  return n;
}

/** Claims no browser used for ISP_IDLE_RELEASE_DAYS, and profile claims whose profile is gone
 *  (its delete releases it; this catches a release that failed after the delete). */
export async function releaseIdleIspClaims(): Promise<{ idle: number; orphaned: number }> {
  const idle = await dbGlobal.execute(sql`
    SELECT id FROM isp_claims
     WHERE released_at IS NULL AND last_used_at < now() - make_interval(days => ${ispIdleReleaseDays()})
     ORDER BY last_used_at LIMIT 500`) as Array<{ id: string }>;
  const orphaned = await dbGlobal.execute(sql`
    SELECT c.id FROM isp_claims c
     WHERE c.released_at IS NULL AND c.profile_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM browser_profiles p WHERE p.id = c.profile_id AND p.org_id = c.org_id)
     LIMIT 500`) as Array<{ id: string }>;
  return { idle: await releaseAll(idle, 'idle'), orphaned: await releaseAll(orphaned, 'profile_deleted') };
}

/**
 * A browser's own claim (no profile) whose browser is in THIS region's browsers table and is
 * deleted, failed, or was left starting by a crashed create. Its delete releases it; this
 * catches a release that failed. A claim whose browser this region has never seen is another
 * region's to judge. Claims younger than 15 minutes are left alone: their create may still run.
 */
export async function releaseDeadBrowserIspClaims(): Promise<number> {
  const open = await dbGlobal.execute(sql`
    SELECT id, org_id, browser_id FROM isp_claims
     WHERE released_at IS NULL AND browser_id IS NOT NULL AND claimed_at < now() - interval '15 minutes'
     LIMIT 1000`) as Array<{ id: string; org_id: string; browser_id: string }>;
  if (!open.length) return 0;
  const dead = new Set((await db.execute(sql`
    SELECT id, org_id FROM browsers
     WHERE id IN ${ids(open.map((c) => c.browser_id))}
       AND (deleted_at IS NOT NULL OR failed_at IS NOT NULL
            OR (ready_at IS NULL AND created_at < now() - interval '15 minutes'))`) as any[])
    .map((b) => `${b.id}\u0000${b.org_id}`));
  return releaseAll(open.filter((c) => dead.has(`${c.browser_id}\u0000${c.org_id}`)), 'browser_deleted');
}

// ── reservations ────────────────────────────────────────────────────────────

/** limits.org_overrides[orgId].ispReserved as (org, country, count) triples. */
export function ispReservations(): Array<{ orgId: string; country: string; count: number }> {
  let map: Record<string, { ispReserved?: unknown }> = {};
  try { map = cfgJson<Record<string, { ispReserved?: unknown }>>(K.ORG_OVERRIDES) || {}; } catch { return []; }
  const out: Array<{ orgId: string; country: string; count: number }> = [];
  for (const [orgId, o] of Object.entries(map)) {
    const r = o?.ispReserved;
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    for (const [country, n] of Object.entries(r as Record<string, unknown>)) {
      if (/^[a-z]{2}$/.test(country) && Number.isSafeInteger(n) && (n as number) > 0) out.push({ orgId, country, count: n as number });
    }
  }
  return out;
}

/**
 * Keep each operator reservation on the pool: `count` IPs of `country` that only `orgId` may
 * claim, held or not. A shortfall takes the org's own claimed IPs first, then available IPs
 * this org may claim now (its own, never-held, or rested past the cooldown); an IP another org
 * holds is never reserved away from it. A surplus, or a reservation the operator removed, is
 * given back, unheld IPs first. The reservation itself is not billed: only claimed hours are.
 */
export async function reserveIspIps(wanted = ispReservations()): Promise<{ reserved: number; unreserved: number }> {
  const out = { reserved: 0, unreserved: 0 };
  const want = new Map(wanted.map((w) => [`${w.orgId}\u0000${w.country}`, w]));
  await dbGlobal.transaction(async (tx) => {
    const rows = await tx.execute(sql`
      SELECT p.id, p.reserved_org_id, p.country, (c.org_id IS NOT NULL) AS held
        FROM isp_pool_ips p LEFT JOIN isp_claims c ON c.ip_id = p.id AND c.released_at IS NULL
       WHERE p.reserved_org_id IS NOT NULL
       ORDER BY held, p.id
       FOR UPDATE OF p`) as Array<{ id: string; reserved_org_id: string; country: string; held: boolean }>;
    const have = new Map<string, string[]>();
    for (const r of rows) {
      const k = `${r.reserved_org_id}\u0000${r.country}`;
      have.set(k, [...(have.get(k) ?? []), r.id]);
    }
    const giveBack: string[] = [];
    const kept = new Map<string, number>();
    for (const [k, list] of have) {
      // `list` is unheld first, so a surplus gives back unheld IPs before held ones.
      const surplus = Math.max(0, list.length - (want.get(k)?.count ?? 0));
      giveBack.push(...list.slice(0, surplus));
      kept.set(k, list.length - surplus);
    }
    if (giveBack.length) {
      await tx.execute(sql`UPDATE isp_pool_ips SET reserved_org_id = NULL, updated_at = now() WHERE id IN ${ids(giveBack)}`);
      out.unreserved += giveBack.length;
    }
    for (const [k, w] of want) {
      const short = w.count - (kept.get(k) ?? 0);
      if (short <= 0) continue;
      const picked = await tx.execute(sql`
        SELECT p.id FROM isp_pool_ips p LEFT JOIN isp_claims c ON c.ip_id = p.id AND c.released_at IS NULL
         WHERE p.country = ${w.country} AND p.reserved_org_id IS NULL AND p.state <> 'retired'
           AND (c.org_id = ${w.orgId}
                OR (c.org_id IS NULL AND (p.last_org_id = ${w.orgId} OR p.released_at IS NULL
                    OR p.released_at <= now() - make_interval(days => ${ispReuseCooldownDays()}))))
         ORDER BY (c.org_id IS NOT NULL) DESC, (p.last_org_id IS NOT DISTINCT FROM ${w.orgId}) DESC, p.released_at ASC NULLS FIRST, p.id
         LIMIT ${short}
         FOR UPDATE OF p SKIP LOCKED`) as Array<{ id: string }>;
      if (!picked.length) continue;
      await tx.execute(sql`UPDATE isp_pool_ips SET reserved_org_id = ${w.orgId}, updated_at = now() WHERE id IN ${ids(picked.map((p) => p.id))}`);
      out.reserved += picked.length;
    }
  });
  return out;
}

// ── the pool against the provider ───────────────────────────────────────────

/** ISP_AUTO_TOPUP=1 lets the leader buy IPs; off by default, because it spends money. */
export const ispAutoTopUp = (): boolean => /^(1|true|on|yes)$/i.test((process.env.ISP_AUTO_TOPUP ?? '').trim());
/** ISP_POOL_MAX_PER_COUNTRY: the top-up never grows one country's pool past this. */
export const ispPoolMaxPerCountry = (): number => {
  const v = Number((process.env.ISP_POOL_MAX_PER_COUNTRY ?? '').trim());
  return Number.isSafeInteger(v) && v >= 0 ? v : 50;
};
/** ISP_TOPUP_BATCH: IPs one top-up buys (Bright Data sells no single-IP order). */
export const ispTopUpBatch = (): number => {
  const v = Number((process.env.ISP_TOPUP_BATCH ?? '').trim());
  return Number.isSafeInteger(v) && v > 0 ? v : 5;
};

async function upsertIps(ex: Exec, provider: string, zone: string, ips: IspIp[]): Promise<number> {
  if (!ips.length) return 0;
  const rows = ips.map((i) => ({ id: `isp_${ulid()}`, provider, ip: i.ip, country: i.country, zone }));
  const ins = await ex.execute(sql`
    INSERT INTO isp_pool_ips (id, provider, ip, country, zone, state)
    SELECT id, provider, ip, country, zone, 'available'
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(id text, provider text, ip text, country text, zone text)
    ON CONFLICT (provider, ip) DO UPDATE
      SET country = EXCLUDED.country, zone = EXCLUDED.zone,
          state = CASE WHEN isp_pool_ips.state = 'retired' THEN 'available' ELSE isp_pool_ips.state END,
          updated_at = now()
    RETURNING (xmax = 0) AS inserted`) as Array<{ inserted: boolean }>;
  return ins.filter((r) => r.inserted).length;
}

/**
 * One provider's zone against its pool rows: new IPs are added available, IPs the zone no
 * longer lists are retired and any claim on them released (the next create of that profile
 * claims another). A provider that lists no IPs at all while rows exist retires nothing: an
 * empty answer is likelier a fault than a zone emptied.
 * With ISP_AUTO_TOPUP=1, a country the pool has with no IP free for a new org (available,
 * unreserved, rested) buys ISP_TOPUP_BATCH more, never past ISP_POOL_MAX_PER_COUNTRY.
 */
export async function syncIspPool(f: typeof fetch = fetch): Promise<{ provider: string; listed: number; added: number; retired: number; bought: number }[]> {
  const out: { provider: string; listed: number; added: number; retired: number; bought: number }[] = [];
  for (const provider of configuredIspProviders()) {
    const cap = ispCapability(provider)!;
    if (!cap.apiConfigured()) continue;
    const zone = cap.zone();
    const listed = await cap.listIps(f);
    const r = { provider, listed: listed.length, added: 0, retired: 0, bought: 0 };
    r.added = await upsertIps(dbGlobal, provider, zone, listed);
    const known = await dbGlobal.execute(sql`
      SELECT id, ip FROM isp_pool_ips WHERE provider = ${provider} AND zone = ${zone} AND state <> 'retired'`) as Array<{ id: string; ip: string }>;
    const keep = new Set(listed.map((i) => i.ip));
    const gone = known.filter((k) => !keep.has(k.ip));
    if (gone.length && listed.length === 0) {
      console.warn(`[isp-sync] ${provider} zone ${zone} listed no IPs while ${known.length} are pooled; retiring nothing`);
    } else if (gone.length) {
      await dbGlobal.execute(sql`UPDATE isp_pool_ips SET state = 'retired', updated_at = now() WHERE id IN ${ids(gone.map((g) => g.id))}`);
      const held = await dbGlobal.execute(sql`
        SELECT id FROM isp_claims WHERE released_at IS NULL AND ip_id IN ${ids(gone.map((g) => g.id))}`) as Array<{ id: string }>;
      await releaseAll(held, 'retired');
      r.retired = gone.length;
    }
    if (ispAutoTopUp()) r.bought = await topUp(provider, zone, f);
    out.push(r);
  }
  return out;
}

async function topUp(provider: string, zone: string, f: typeof fetch): Promise<number> {
  const cap = ispCapability(provider)!;
  const max = ispPoolMaxPerCountry();
  const per = await dbGlobal.execute(sql`
    SELECT country, count(*)::int AS total,
           count(*) FILTER (WHERE state = 'available' AND reserved_org_id IS NULL
             AND (released_at IS NULL OR released_at <= now() - make_interval(days => ${ispReuseCooldownDays()})))::int AS free
      FROM isp_pool_ips WHERE provider = ${provider} AND zone = ${zone} AND state <> 'retired'
     GROUP BY country`) as Array<{ country: string; total: number; free: number }>;
  let bought = 0;
  for (const c of per) {
    if (c.free > 0) continue;
    const n = Math.min(ispTopUpBatch(), max - c.total);
    if (n <= 0) {
      captureMessage(`isp: the ${c.country.toUpperCase()} ISP pool is full (${c.total} of ISP_POOL_MAX_PER_COUNTRY=${max}) and has no IP free; raise the cap or buy by hand`,
        'error', { alertKey: `isp.pool_capped.${c.country}` });
      continue;
    }
    try {
      const fresh = await cap.addIps(c.country, n, f);
      bought += await upsertIps(dbGlobal, provider, zone, fresh.map((ip) => ({ ip, country: c.country })));
      console.log(`[isp-sync] bought ${fresh.length} ${c.country} ISP IPs from ${provider}`);
    } catch (e) {
      captureMessage(`isp: buying ${n} ${c.country.toUpperCase()} ISP IPs from ${provider} failed: ${(e as Error)?.message ?? e}`,
        'error', { alertKey: `isp.topup_failed.${c.country}` });
    }
  }
  return bought;
}

// ── the loops ───────────────────────────────────────────────────────────────

const BILL_EVERY_MS = 5 * 60_000;
const SYNC_EVERY_MS = 15 * 60_000;
let started = false;

/**
 * Start ISP mode's leader work. Billing, idle release and reservations run on the global leader
 * every 5 minutes; the pool sync every 15. The dead-browser release runs on each region's
 * leader, since browsers are regional. Each pass checks its leadership when it fires. Nothing
 * here queries anything while the pool is empty and no provider is configured, beyond one
 * cheap read of the claims table.
 */
export function startIspSweeps(isGlobalLeader: () => boolean, isRegionLeader: () => boolean): void {
  if (started) return;
  started = true;
  const pass = async () => {
    if (isGlobalLeader()) {
      await billIspClaims().catch((e) => console.warn(`[isp-billing] pass failed: ${(e as Error)?.message ?? e}`));
      await releaseIdleIspClaims().catch((e) => console.warn(`[isp] idle release failed: ${(e as Error)?.message ?? e}`));
      await reserveIspIps().catch((e) => console.warn(`[isp] reservations failed: ${(e as Error)?.message ?? e}`));
    }
    if (isRegionLeader()) {
      await releaseDeadBrowserIspClaims().catch((e) => console.warn(`[isp] dead-browser release failed: ${(e as Error)?.message ?? e}`));
    }
  };
  const sync = async () => {
    if (!isGlobalLeader() || !configuredIspProviders().length) return;
    await syncIspPool().catch((e) => {
      console.warn(`[isp-sync] failed: ${(e as Error)?.message ?? e}`);
      captureMessage(`isp: the ISP pool sync failed: ${(e as Error)?.message ?? e}`, 'warning', { alertKey: 'isp.sync_failed' });
    });
  };
  for (const [fn, ms] of [[pass, BILL_EVERY_MS], [sync, SYNC_EVERY_MS]] as const) {
    const t = setInterval(() => { void fn(); }, ms);
    if (typeof t === 'object' && t !== null && 'unref' in t) (t as any).unref();
  }
}
