// billingGate — the spend-gate predicate behind create/start/resume/clone/fork.
// Tested against the REAL database (throwaway orgs, cascade-cleaned): the gate
// is a SQL truth about credit_accounts + bauth_organization, so mocking the DB
// would test nothing. Flags are injected via the GateFlags DI param — the
// process-global config cache is never touched (the local CP shares this DB).

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeCreditAccount } from './test/factories';
import { billingEnforcedFor, creditGateBlocked, type GateFlags } from './billingGate';

const ON: GateFlags = { enforced: true, allowlist: null };
const OFF: GateFlags = { enforced: false, allowlist: null };

let pg: ReturnType<typeof postgres> | null = null;
let ORG_FUNDED = '', ORG_BROKE = '', ORG_ZERO = '', ORG_NOROW = '', ORG_INTERNAL = '';
let ALL: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return; // local/opt-out skip — dbTest() skips too; don't connect
  pg = intPg();
  ORG_FUNDED   = await makeOrg(pg);
  ORG_BROKE    = await makeOrg(pg);
  ORG_ZERO     = await makeOrg(pg);
  ORG_NOROW    = await makeOrg(pg);                 // deliberately NO credit_accounts row
  ORG_INTERNAL = await makeOrg(pg, { internal: true });
  ALL = [ORG_FUNDED, ORG_BROKE, ORG_ZERO, ORG_NOROW, ORG_INTERNAL];
  await makeCreditAccount(pg, ORG_FUNDED, 5_000_000);
  await makeCreditAccount(pg, ORG_BROKE, -1_200_000);
  await makeCreditAccount(pg, ORG_ZERO, 0);
  await makeCreditAccount(pg, ORG_INTERNAL, -900_000);
});

afterAll(async () => {
  if (!pg) return;
  for (const id of ALL) await pg`DELETE FROM bauth_organization WHERE id = ${id}`; // cascades accounts/ledger
  await pg.end();
});

dbTest('flag off → nobody is blocked, even at negative balance', async () => {
  expect(await creditGateBlocked(ORG_BROKE, undefined, OFF)).toBe(false);
  expect(await creditGateBlocked(ORG_ZERO,  undefined, OFF)).toBe(false);
});

dbTest('flag on → positive balance passes, zero and negative block', async () => {
  expect(await creditGateBlocked(ORG_FUNDED, undefined, ON)).toBe(false);
  expect(await creditGateBlocked(ORG_ZERO,   undefined, ON)).toBe(true);
  expect(await creditGateBlocked(ORG_BROKE,  undefined, ON)).toBe(true);
});

dbTest('org with NO credit_accounts row reads as $0 → blocked', async () => {
  expect(await creditGateBlocked(ORG_NOROW, undefined, ON)).toBe(true);
});

dbTest('internal org (metadata.internal="true") is never enforced', async () => {
  expect(await billingEnforcedFor(ORG_INTERNAL, undefined, ON)).toBe(false);
  expect(await creditGateBlocked(ORG_INTERNAL, undefined, ON)).toBe(false);
});

dbTest('allowlist scoping: only listed orgs are enforced', async () => {
  const scoped: GateFlags = { enforced: true, allowlist: [ORG_BROKE] };
  expect(await creditGateBlocked(ORG_BROKE, undefined, scoped)).toBe(true);   // listed + broke → blocked
  expect(await creditGateBlocked(ORG_ZERO,  undefined, scoped)).toBe(false);  // unlisted → exempt
});

dbTest('empty allowlist means ALL orgs enforced (not none)', async () => {
  const empty: GateFlags = { enforced: true, allowlist: [] };
  expect(await creditGateBlocked(ORG_BROKE, undefined, empty)).toBe(true);
});

dbTest('nonexistent org: enforced (no internal metadata to exempt it), blocked at $0', async () => {
  // An org id with no bauth_organization row can't be internal → enforced,
  // and its missing account row reads $0 → blocked. Fail-closed for garbage ids.
  expect(await creditGateBlocked(`org_gatetest_ghost_${process.pid}`, undefined, ON)).toBe(true);
});
