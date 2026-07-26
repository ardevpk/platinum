// Integration tests for the automatic tier-upgrade engine (tierUpgrade.ts),
// against a REAL Postgres. Exercises evaluateOrg's full DB-backed contract:
//   - the flags.tier_auto_upgrade / billing.tier_upgrade_mode / billing.tier_reclaim
//     gates
//   - real-cash-only qualification (credit_ledger.cash_delta_cents; NULL rows
//     ignored — the anti-gaming invariant)
//   - the org_auto_tier write + the billing_tier_grants audit row
//   - reclaim-to-qualification vs upgrades-only
//   - milestone-credit dedupe PER OWNER USER, not per org
//   - the sacred manual override (limits.org_overrides) skip
//
// SAFETY NOTE (read before running this locally): unlike billingNotify.ts
// (see its sweepBalanceNotifications({ enforcedFor })), evaluateOrg() has no
// injectable flag/mode dependency — it reads flags.tier_auto_upgrade /
// billing.tier_upgrade_mode / billing.tier_reclaim / billing.grant_email_verified_usd
// / limits.org_overrides straight out of the live config cache. Proving the
// enforce path for real therefore requires actually flipping those keys in
// app_config and reloading — there is no seam to inject them instead. This
// suite snapshots every key it touches before the first test and restores the
// EXACT prior row (or deletes it back to "no row", i.e. default) in afterAll,
// and it only ever mutates its own freshly-created test orgs' entry inside
// limits.org_overrides (merged in, never a blind overwrite of the whole blob).
// Still: if this runs against a shared dev database that has a live
// control-plane process polling the SAME Postgres, that process's own
// reconciler will pick up the flag on its next config refresh and may briefly
// run real tier sweeps against real orgs. Prefer an isolated/ephemeral
// database (as CI's postgres:16 service is) when running this file directly.
//
// Run: `bun test src/tierUpgrade.int.test.ts`

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { evaluateOrg, getTierStatus } from './tierUpgrade';
import { loadConfig, setConfig, resetConfig, cfgJson, K } from './config';

let pg: ReturnType<typeof postgres> | null = null;
const ORGS: string[] = [];
const USER_IDS: string[] = [];

// ── config snapshot / restore (see the SAFETY NOTE above) ───────────────────

const TOUCHED_KEYS = [
  K.TIER_AUTO_UPGRADE, K.TIER_UPGRADE_MODE, K.TIER_RECLAIM,
  K.GRANT_EMAIL_VERIFIED_USD, K.ORG_OVERRIDES,
] as const;
const originalRows = new Map<string, { hadRow: boolean; value: unknown }>();

async function setCfg(key: string, value: unknown): Promise<void> {
  await setConfig(key, value, 'tierUpgrade.int.test');
}

// Merge a single org's entry into the LIVE limits.org_overrides map — never a
// blind overwrite of the whole blob, since a shared dev DB may carry real
// entries for other orgs. Pass entry=null to remove just this org's key.
async function setOrgOverride(orgId: string, entry: Record<string, unknown> | null): Promise<void> {
  await loadConfig();
  const current = { ...(cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {}) };
  if (entry === null) delete current[orgId]; else current[orgId] = entry;
  await setCfg(K.ORG_OVERRIDES, current);
}

// ── fixtures (this table set has no factory yet — hand-inserted, like
// promotions.int.test.ts's billing_promotions fixtures) ─────────────────────

async function org(): Promise<string> {
  const id = await makeOrg(pg!);
  ORGS.push(id);
  return id;
}

async function makeUser(opts: { emailVerified?: boolean } = {}): Promise<string> {
  const id = `usr_test_${ulid()}`;
  USER_IDS.push(id);
  await pg!`INSERT INTO bauth_user (id, email, email_verified, name, created_at, updated_at)
            VALUES (${id}, ${`tier-test-${id}@example.com`}, ${opts.emailVerified ?? false}, 'Tier Test User', now(), now())`;
  return id;
}

async function addOwner(orgId: string, userId: string): Promise<void> {
  await pg!`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
            VALUES (${'mem_test_' + ulid()}, ${orgId}, ${userId}, 'owner', now())`;
}

// A fresh owner (new user, role='owner') for one org — the common case.
async function makeOwner(orgId: string, opts: { emailVerified?: boolean } = {}): Promise<string> {
  const userId = await makeUser(opts);
  await addOwner(orgId, userId);
  return userId;
}

async function addCard(orgId: string): Promise<void> {
  await pg!`INSERT INTO billing_payment_methods
      (id, org_id, stripe_payment_method_id, stripe_customer_id, brand, last4, created_at)
    VALUES (${'pm_test_' + ulid()}, ${orgId}, ${'pm_stripe_' + ulid()}, ${'cus_stripe_' + ulid()}, 'visa', '4242', now())`;
}

// cashDeltaCents=null simulates a promo/grant/admin row exactly as
// applyCreditAdjustment writes one (see credits.ts's CASH_LEDGER_TYPES) — real
// money moved only on purchase/topup/refund/dispute rows.
async function addLedgerRow(orgId: string, opts: { type: string; cashDeltaCents: number | null }): Promise<void> {
  const amountMicros = opts.cashDeltaCents != null ? opts.cashDeltaCents * 10_000 : 9_999_000_000;
  await pg!`INSERT INTO credit_ledger
      (id, org_id, amount_micros, balance_after_micros, type, cash_delta_cents, idempotency_key, created_at)
    VALUES (${'cl_test_' + ulid()}, ${orgId}, ${amountMicros}, 0, ${opts.type}, ${opts.cashDeltaCents}, ${'test:' + ulid()}, now())`;
}

const autoTier = async (orgId: string): Promise<{ tier: string; rank: number } | null> => {
  const rows = await pg!`SELECT tier, rank FROM org_auto_tier WHERE org_id = ${orgId}`;
  return rows.length ? { tier: rows[0].tier as string, rank: Number(rows[0].rank) } : null;
};
const grantRows = async (orgId: string) =>
  pg!`SELECT * FROM billing_tier_grants WHERE org_id = ${orgId} ORDER BY created_at ASC`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  // Snapshot every key we might touch BEFORE the first mutation, so afterAll
  // can restore the shared dev DB to exactly what it looked like before.
  for (const key of TOUCHED_KEYS) {
    const rows = await pg`SELECT value FROM app_config WHERE key = ${key}`;
    originalRows.set(key, { hadRow: rows.length > 0, value: rows.length ? rows[0].value : undefined });
  }
});

afterAll(async () => {
  if (!pg) return;
  for (const [key, snap] of originalRows) {
    if (snap.hadRow) await setConfig(key, snap.value, 'tierUpgrade.int.test.restore');
    else await resetConfig(key, 'tierUpgrade.int.test.restore');
  }
  // org_auto_tier / billing_tier_grants are NO ACTION on org_id (like every
  // other financial/audit table here) — must go before cleanupOrg's org
  // DELETE or it 23503s.
  if (ORGS.length) {
    await pg`DELETE FROM billing_tier_grants WHERE org_id = ANY(${ORGS})`;
    await pg`DELETE FROM org_auto_tier      WHERE org_id = ANY(${ORGS})`;
  }
  // cleanupOrg deletes credit_ledger / billing_payment_methods / org_tombstones
  // / the org itself; bauth_member cascades off the org delete (onDelete:
  // 'cascade' on organization_id).
  for (const id of ORGS) await cleanupOrg(pg, id);
  if (USER_IDS.length) await pg`DELETE FROM bauth_user WHERE id = ANY(${USER_IDS})`;
  await pg.end();
});

// ── 1. flag OFF → total no-op ────────────────────────────────────────────────

dbTest('flag OFF: evaluateOrg is a no-op even for an org that would otherwise fully qualify', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, false);

  const orgId = await org();
  await makeOwner(orgId, { emailVerified: true });
  await addCard(orgId);
  await addLedgerRow(orgId, { type: 'purchase', cashDeltaCents: 999_900 }); // $9,999 — would reach t4

  expect(await evaluateOrg(orgId)).toBe(false);
  expect(await autoTier(orgId)).toBeNull();
  expect((await grantRows(orgId)).length).toBe(0);
});

// ── 2. enforce: a real upgrade to t2 ─────────────────────────────────────────

dbTest('enforce: email + card + $25 cumulative cash → org_auto_tier=t2, one enforce grant row', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');

  const orgId = await org();
  await makeOwner(orgId, { emailVerified: true });
  await addCard(orgId);
  await addLedgerRow(orgId, { type: 'purchase', cashDeltaCents: 2500 });

  expect(await evaluateOrg(orgId)).toBe(true);

  const tier = await autoTier(orgId);
  expect(tier?.tier).toBe('t2');
  expect(tier?.rank).toBe(2);

  const grants = await grantRows(orgId);
  const enforceGrants = grants.filter((g: any) => g.mode === 'enforce');
  expect(enforceGrants.length).toBe(1);
  expect(enforceGrants[0].to_tier).toBe('t2');
  expect(enforceGrants[0].from_tier).toBeNull();

  const status = await getTierStatus(orgId);
  expect(status.enabled).toBe(true);
  expect(status.managed).toBe(true);
  expect(status.currentTier).toBe('t2');
});

// ── 3. anti-gaming: promo/grant credit never counts as cash ─────────────────

dbTest('anti-gaming: $9,999 of promo/grant credit (NULL cash_delta_cents) does not move an email-only org past t1', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');

  const orgId = await org();
  await makeOwner(orgId, { emailVerified: true }); // deliberately no card
  await addLedgerRow(orgId, { type: 'promotion', cashDeltaCents: null });
  await addLedgerRow(orgId, { type: 'grant', cashDeltaCents: null });

  expect(await evaluateOrg(orgId)).toBe(true); // free -> t1 on email verification alone

  const tier = await autoTier(orgId);
  expect(tier?.tier).toBe('t1'); // NOT t2/t3/t4 — the promo/grant credit never counted as cash
});

// ── 4. reclaim ───────────────────────────────────────────────────────────────

dbTest('reclaim ON (default): a refund that zeroes net cash lowers t2 back to t1', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');
  await setCfg(K.TIER_RECLAIM, true);

  const orgId = await org();
  await makeOwner(orgId, { emailVerified: true });
  await addCard(orgId);
  await addLedgerRow(orgId, { type: 'purchase', cashDeltaCents: 2500 });
  expect(await evaluateOrg(orgId)).toBe(true);
  expect((await autoTier(orgId))?.tier).toBe('t2');

  await addLedgerRow(orgId, { type: 'refund', cashDeltaCents: -2500 }); // net real cash -> 0
  expect(await evaluateOrg(orgId)).toBe(true);

  const tier = await autoTier(orgId);
  expect(tier?.tier).toBe('t1'); // email+card still hold; cash < $25 -> back down to t1
  expect(tier?.rank).toBe(1);

  const grants = await grantRows(orgId);
  const reclaimGrant = grants.find((g: any) => g.to_tier === 't1');
  expect(reclaimGrant).toBeTruthy();
  expect(reclaimGrant!.from_tier).toBe('t2');
  expect(reclaimGrant!.mode).toBe('enforce');
  expect(reclaimGrant!.snapshot.direction).toBe('reclaim');
});

dbTest('reclaim OFF: the same refund leaves an earned t2 untouched (upgrades-only)', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');
  await setCfg(K.TIER_RECLAIM, true); // reach t2 the normal way first

  const orgId = await org();
  await makeOwner(orgId, { emailVerified: true });
  await addCard(orgId);
  await addLedgerRow(orgId, { type: 'purchase', cashDeltaCents: 2500 });
  expect(await evaluateOrg(orgId)).toBe(true);
  expect((await autoTier(orgId))?.tier).toBe('t2');

  await setCfg(K.TIER_RECLAIM, false); // now flip to upgrades-only
  try {
    await addLedgerRow(orgId, { type: 'refund', cashDeltaCents: -2500 });
    expect(await evaluateOrg(orgId)).toBe(false); // refused: it would be a downgrade

    const tier = await autoTier(orgId);
    expect(tier?.tier).toBe('t2'); // unchanged — the earned tier survives the clawback

    const grants = await grantRows(orgId);
    expect(grants.filter((g: any) => g.mode === 'enforce').length).toBe(1); // no second grant row
  } finally {
    await setCfg(K.TIER_RECLAIM, true); // restore for the rest of the suite
  }
});

// ── 5. milestone dedupe PER USER, not per org ────────────────────────────────

dbTest('milestone dedupe: one verified owner across TWO orgs gets exactly one email_verified grant', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');
  await setCfg(K.GRANT_EMAIL_VERIFIED_USD, 5);

  try {
    const userId = await makeUser({ emailVerified: true });
    const orgA = await org(); await addOwner(orgA, userId);
    const orgB = await org(); await addOwner(orgB, userId);

    await evaluateOrg(orgA);
    await evaluateOrg(orgB);

    const key = `milestone:email_verified:u:${userId}`;
    const rows = await pg!`SELECT org_id, cash_delta_cents FROM credit_ledger WHERE idempotency_key = ${key}`;
    expect(rows.length).toBe(1); // landed once, not once per org
    expect(rows[0].cash_delta_cents).toBeNull(); // bonus credit — never counted as real cash
  } finally {
    await setCfg(K.GRANT_EMAIL_VERIFIED_USD, 0); // restore for the rest of the suite
  }
});

// ── 6. manual override is sacred ─────────────────────────────────────────────

dbTest('manual override: an org pinned via limits.org_overrides.tier is skipped entirely', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');

  const orgId = await org();
  await makeOwner(orgId, { emailVerified: true });
  await addCard(orgId);
  await addLedgerRow(orgId, { type: 'purchase', cashDeltaCents: 50_000 }); // would otherwise reach t3

  await setOrgOverride(orgId, { tier: 'enterprise' });
  try {
    expect(await evaluateOrg(orgId)).toBe(false);
    expect(await autoTier(orgId)).toBeNull();
    expect((await grantRows(orgId)).length).toBe(0);
  } finally {
    await setOrgOverride(orgId, null);
  }
});
