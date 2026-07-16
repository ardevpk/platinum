// negative_since lifecycle + trial-grant idempotency, against the real DB
// (throwaway org, cascade-cleaned). These are the two credit-engine behaviors
// the enforcement PR adds:
//   - bumpBalance stamps negative_since when the balance crosses below zero,
//     holds it while negative (a further debit must NOT reset the clock — that
//     would let a slow bleed dodge the reaper forever), clears it on recovery.
//   - grantTrialCredits is exactly-once per org via the ledger UNIQUE key.

import { test, expect, beforeAll, afterAll } from 'bun:test';
import postgres from 'postgres';
import { url } from './db/client';
import { addCredits, useCredits, grantTrialCredits, getAccount } from './credits';

const DB_OK = await (async () => {
  try {
    const probe = postgres(url, { max: 1, connect_timeout: 3, idle_timeout: 1 });
    await probe`SELECT 1`;
    await probe.end();
    return true;
  } catch { return false; }
})();
if (!DB_OK) console.warn('[credits.negative.test] no DB reachable — skipping');

const t = (name: string, fn: () => Promise<void>) => test.skipIf(!DB_OK)(name, fn);

const ORG = `org_negtest_${process.pid}_${Date.now()}`;
let pg: ReturnType<typeof postgres> | null = null;

const negSince = async (): Promise<Date | null> => {
  const [row] = await pg!`SELECT negative_since FROM credit_accounts WHERE org_id = ${ORG}`;
  return row?.negative_since ?? null;
};

beforeAll(async () => {
  if (!DB_OK) return;
  pg = postgres(url, { max: 2 });
  await pg`INSERT INTO bauth_organization (id, name, slug, created_at)
           VALUES (${ORG}, ${'neg test'}, ${ORG}, now())`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM bauth_organization WHERE id = ${ORG}`; // cascades account + ledger
  await pg.end();
});

t('grant → debit past zero → negative_since stamps; further debit keeps the ORIGINAL stamp', async () => {
  await addCredits({ orgId: ORG, amountMicros: 1_000_000, type: 'grant', description: 'seed' });
  expect(await negSince()).toBeNull();                     // positive: no stamp

  await useCredits({ orgId: ORG, amountMicros: 1_500_000 });  // → -0.50
  const first = await negSince();
  expect(first).not.toBeNull();                            // crossed below zero: stamped

  await useCredits({ orgId: ORG, amountMicros: 200_000 });    // → -0.70, still negative
  const second = await negSince();
  expect(second?.getTime()).toBe(first!.getTime());        // clock NOT reset by further bleed
});

t('top-up back above zero clears negative_since; exact zero also clears', async () => {
  await addCredits({ orgId: ORG, amountMicros: 5_000_000, type: 'purchase', description: 'topup' }); // → +4.30
  expect(await negSince()).toBeNull();

  // Drive to exactly 0 — the reaper keys on balance < 0, so 0 must be clean.
  const acct = await getAccount(ORG);
  await useCredits({ orgId: ORG, amountMicros: acct.balanceMicros });
  expect((await getAccount(ORG)).balanceMicros).toBe(0);
  expect(await negSince()).toBeNull();
});

t('trial grant is exactly-once per org (second call is a no-op)', async () => {
  const before = (await getAccount(ORG)).balanceMicros;
  await grantTrialCredits(ORG);
  const afterFirst = (await getAccount(ORG)).balanceMicros;
  expect(afterFirst).toBeGreaterThan(before);              // default $10 landed

  await grantTrialCredits(ORG);                            // replay — must not double
  expect((await getAccount(ORG)).balanceMicros).toBe(afterFirst);

  const rows = await pg!`SELECT count(*)::int AS n FROM credit_ledger
                          WHERE org_id = ${ORG} AND stripe_event_id = ${'trial:' + ORG}`;
  expect(rows[0].n).toBe(1);
});
