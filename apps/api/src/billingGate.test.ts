// billingGate — the spend-gate predicate behind create/start/resume/clone/fork.
// Tested against the REAL database (throwaway orgs, cascade-cleaned): the gate
// is a SQL truth about credit_accounts + bauth_organization, so mocking the DB
// would test nothing. Flags are injected via the GateFlags DI param — the
// process-global config cache is never touched (the local CP shares this DB).
// Skipped when no DB is reachable, like claim.concurrency.test.ts.

import { test, expect, beforeAll, afterAll } from 'bun:test';
import postgres from 'postgres';
import { url } from './db/client';
import { billingEnforcedFor, creditGateBlocked, type GateFlags } from './billingGate';

const DB_OK = await (async () => {
  try {
    const probe = postgres(url, { max: 1, connect_timeout: 3, idle_timeout: 1 });
    await probe`SELECT 1`;
    await probe.end();
    return true;
  } catch { return false; }
})();
if (!DB_OK) console.warn('[billingGate.test] no DB reachable — skipping');

const t = (name: string, fn: () => Promise<void>) => test.skipIf(!DB_OK)(name, fn);

const SUF = `${process.pid}_${Date.now()}`;
const ORG_FUNDED   = `org_gatetest_funded_${SUF}`;
const ORG_BROKE    = `org_gatetest_broke_${SUF}`;
const ORG_ZERO     = `org_gatetest_zero_${SUF}`;
const ORG_NOROW    = `org_gatetest_norow_${SUF}`;
const ORG_INTERNAL = `org_gatetest_internal_${SUF}`;
const ALL = [ORG_FUNDED, ORG_BROKE, ORG_ZERO, ORG_NOROW, ORG_INTERNAL];

const ON:  GateFlags = { enforced: true,  allowlist: null };
const OFF: GateFlags = { enforced: false, allowlist: null };

let pg: ReturnType<typeof postgres> | null = null;

beforeAll(async () => {
  if (!DB_OK) return;
  pg = postgres(url, { max: 2 });
  for (const id of ALL) {
    await pg`INSERT INTO bauth_organization (id, name, slug, created_at, metadata)
             VALUES (${id}, ${'gate test'}, ${id}, now(),
                     ${id === ORG_INTERNAL ? pg.json({ internal: 'true' }) : null})`;
  }
  await pg`INSERT INTO credit_accounts (org_id, balance_micros, updated_at) VALUES
    (${ORG_FUNDED},    5000000, now()),
    (${ORG_BROKE},   -1200000, now()),
    (${ORG_ZERO},           0, now()),
    (${ORG_INTERNAL}, -900000, now())`;
});

afterAll(async () => {
  if (!pg) return;
  for (const id of ALL) await pg`DELETE FROM bauth_organization WHERE id = ${id}`; // cascades accounts/ledger
  await pg.end();
});

t('flag off → nobody is blocked, even at negative balance', async () => {
  expect(await creditGateBlocked(ORG_BROKE, undefined, OFF)).toBe(false);
  expect(await creditGateBlocked(ORG_ZERO,  undefined, OFF)).toBe(false);
});

t('flag on → positive balance passes, zero and negative block', async () => {
  expect(await creditGateBlocked(ORG_FUNDED, undefined, ON)).toBe(false);
  expect(await creditGateBlocked(ORG_ZERO,   undefined, ON)).toBe(true);
  expect(await creditGateBlocked(ORG_BROKE,  undefined, ON)).toBe(true);
});

t('org with NO credit_accounts row reads as $0 → blocked', async () => {
  expect(await creditGateBlocked(ORG_NOROW, undefined, ON)).toBe(true);
});

t('internal org (metadata.internal="true") is never enforced', async () => {
  expect(await billingEnforcedFor(ORG_INTERNAL, undefined, ON)).toBe(false);
  expect(await creditGateBlocked(ORG_INTERNAL, undefined, ON)).toBe(false);
});

t('allowlist scoping: only listed orgs are enforced', async () => {
  const scoped: GateFlags = { enforced: true, allowlist: [ORG_BROKE] };
  expect(await creditGateBlocked(ORG_BROKE, undefined, scoped)).toBe(true);   // listed + broke → blocked
  expect(await creditGateBlocked(ORG_ZERO,  undefined, scoped)).toBe(false);  // unlisted → exempt
});

t('empty allowlist means ALL orgs enforced (not none)', async () => {
  const empty: GateFlags = { enforced: true, allowlist: [] };
  expect(await creditGateBlocked(ORG_BROKE, undefined, empty)).toBe(true);
});

t('nonexistent org: enforced (no internal metadata to exempt it), blocked at $0', async () => {
  // An org id with no bauth_organization row can't be internal → enforced,
  // and its missing account row reads $0 → blocked. Fail-closed for garbage ids.
  expect(await creditGateBlocked(`org_gatetest_ghost_${SUF}`, undefined, ON)).toBe(true);
});
