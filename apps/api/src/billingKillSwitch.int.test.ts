// THE KILL SWITCH: stop writing the per-minute rows, change nothing else.
//
// This is the flag that finally stops billing_events growing. The whole safety
// argument is that it removes ONE statement — the evidence INSERT — and leaves
// every mechanism that makes metering correct in place: the 60s tick, the
// watermark compare-and-swap that fences exactly-once, the credit debit, and the
// credit_ledger row.
//
// So the tests assert precisely that: with rows off, no row appears, and the
// watermark, the accumulators, the period totals and the ledger all move exactly
// as they did with rows on.
import { expect, beforeAll, afterAll, afterEach } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from './test/factories';
import { sampleUptime } from './billing';
import { finalizeInterval } from './billingFinalize';
import { setConfig, resetConfig, K } from './config';
import { periodStartMs } from './billingAccumulator';

let pg: ReturnType<typeof postgres> | null = null;

beforeAll(async () => { if (DB_READY) pg = intPg(); });
afterEach(async () => {
  if (!pg) return;
  for (const k of [K.BILLING_EVENTS_WRITE, K.BILLING_ACC_WRITE, K.BILLING_ENFORCED]) {
    await resetConfig(k, 'test').catch(() => {});
  }
});
afterAll(async () => { if (pg) await pg.end(); });

async function dropOrg(orgId: string) {
  const ids = (await pg!`SELECT id FROM sandboxes WHERE org_id = ${orgId}`).map((r: any) => r.id);
  if (ids.length) {
    await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${ids})`;
    await pg!`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  }
  await cleanupOrg(pg!, orgId);
}

/** A funded org with one billable sandbox whose anchor is `secs` in the past. */
async function rig(secs = 200, opts: { funded?: boolean } = {}) {
  const org = await makeOrg(pg!);
  const tpl = await makeTemplate(pg!);
  if (opts.funded) await makeCreditAccount(pg!, org, 100_000_000);
  const id = await makeSandbox(pg!, { orgId: org, templateId: tpl }, { state: 'running', createdBy: 'usr_ks' });
  await pg!`UPDATE sandboxes SET started_at = now() - (${secs + 100} || ' seconds')::interval WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark SET billed_through = now() - (${secs} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
  return { org, id };
}

const rowsFor = async (id: string) => Number((await pg!`
  SELECT count(*) AS n FROM billing_events WHERE sandbox_id = ${id} AND event_type='sandbox.uptime'`)[0].n);
const wmFor = async (id: string) => (await pg!`
  SELECT billed_through, life_cpu_secs, life_ram_gib_secs, life_sample_count
    FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`)[0] as any;

// ── the interlock ──────────────────────────────────────────────────────────
// The one combination that destroys the record as it goes: rows off AND
// accumulators off means the tick advances the watermark past seconds that were
// written nowhere. Every other misconfiguration here is a flag flip away from
// recovery; this one is not, so it is refused rather than documented.

dbTest('turning rows OFF is refused while the accumulators are also off', async () => {
  await setConfig(K.BILLING_ACC_WRITE, false, 'test');
  let msg = '';
  try { await setConfig(K.BILLING_EVENTS_WRITE, false, 'test'); }
  catch (e: any) { msg = String(e?.message ?? e); }
  expect(msg).toMatch(/record usage nowhere/i);
  // and it really did not take
  const [row] = await pg!`SELECT value FROM app_config WHERE key = ${K.BILLING_EVENTS_WRITE}` as any[];
  expect(row?.value ?? true).not.toBe(false);
});

dbTest('rolling the accumulators back is refused while rows are off', async () => {
  await setConfig(K.BILLING_ACC_WRITE, true, 'test');
  await setConfig(K.BILLING_EVENTS_WRITE, false, 'test');   // legal: accumulators on
  let msg = '';
  try { await setConfig(K.BILLING_ACC_WRITE, false, 'test'); }
  catch (e: any) { msg = String(e?.message ?? e); }
  expect(msg).toMatch(/record usage nowhere/i);
});

dbTest('turning rows off IS allowed once the accumulators are on', async () => {
  await setConfig(K.BILLING_ACC_WRITE, true, 'test');
  await setConfig(K.BILLING_EVENTS_WRITE, false, 'test');
  const [row] = await pg!`SELECT value FROM app_config WHERE key = ${K.BILLING_EVENTS_WRITE}` as any[];
  expect(row.value).toBe(false);
});

// ── the switch itself ──────────────────────────────────────────────────────

dbTest('rows OFF: no billing_events row, but the watermark still advances', async () => {
  await setConfig(K.BILLING_ACC_WRITE, true, 'test');
  await setConfig(K.BILLING_EVENTS_WRITE, false, 'test');
  const { org, id } = await rig();
  try {
    const before = await wmFor(id);
    await sampleUptime();
    const after = await wmFor(id);
    expect(await rowsFor(id), 'no evidence row may be written').toBe(0);
    expect(new Date(after.billed_through).getTime(),
      'the watermark MUST still advance, or the seconds are billed twice next cycle')
      .toBeGreaterThan(new Date(before.billed_through).getTime());
  } finally { await dropOrg(org); }
});

dbTest('rows OFF: the accumulators record exactly what the rows would have', async () => {
  // The SAME sandbox, the SAME interval length, metered twice — once with rows
  // on and once with them off. The accumulator delta must be identical. Using
  // one sandbox matters: the flag is global, so two sandboxes sampled in one
  // cycle both see the same setting and prove nothing.
  await setConfig(K.BILLING_ACC_WRITE, true, 'test');
  await setConfig(K.BILLING_EVENTS_WRITE, true, 'test');
  const { org, id } = await rig(120);
  try {
    const start = await wmFor(id);
    await sampleUptime();
    const withRows = await wmFor(id);
    const deltaOn = Number(withRows.life_cpu_secs) - Number(start.life_cpu_secs);
    expect(deltaOn, 'the rows-on pass must have metered something').toBeGreaterThan(0);
    expect(await rowsFor(id), 'and written evidence').toBeGreaterThan(0);

    // Re-arm the identical interval, then flip the switch.
    await pg!`UPDATE sandbox_billing_watermark
                 SET billed_through = now() - interval '120 seconds' WHERE sandbox_id = ${id}`;
    const rowsBefore = await rowsFor(id);
    await setConfig(K.BILLING_EVENTS_WRITE, false, 'test');
    const mid = await wmFor(id);
    await sampleUptime();
    const withoutRows = await wmFor(id);
    const deltaOff = Number(withoutRows.life_cpu_secs) - Number(mid.life_cpu_secs);

    expect(deltaOff, 'the same interval must meter identically with rows off').toBe(deltaOn);
    expect(await rowsFor(id), 'and must add no new evidence row').toBe(rowsBefore);
  } finally { await dropOrg(org); }
});

dbTest('rows OFF: the credit debit and the ledger row still happen', async () => {
  await setConfig(K.BILLING_ACC_WRITE, true, 'test');
  await setConfig(K.BILLING_EVENTS_WRITE, false, 'test');
  await setConfig(K.BILLING_ENFORCED, true, 'test');
  const { org, id } = await rig(200, { funded: true });
  try {
    await sampleUptime();
    expect(await rowsFor(id)).toBe(0);
    const led = Number((await pg!`SELECT COALESCE(-SUM(amount_micros),0)::bigint AS m FROM credit_ledger
                                   WHERE org_id = ${org} AND type='usage'`)[0].m);
    expect(led, 'money must still move with the rows off').toBeGreaterThan(0);
    const period = new Date(periodStartMs(Date.now())).toISOString();
    const [pr] = await pg!`SELECT debited_micros FROM billing_usage_period_org
                            WHERE org_id = ${org} AND period_start = ${period}::timestamptz` as any[];
    expect(Number(pr.debited_micros), 'and the cash column must still agree with the ledger').toBe(led);
  } finally { await dropOrg(org); }
});

dbTest('rows OFF: the stop flush also writes no row but still settles', async () => {
  await setConfig(K.BILLING_ACC_WRITE, true, 'test');
  await setConfig(K.BILLING_EVENTS_WRITE, false, 'test');
  const { org, id } = await rig(200);
  try {
    const before = await wmFor(id);
    await finalizeInterval({
      spec: { sandboxId: id, orgId: org, userId: 'usr_ks', cpu: 1, ramMb: 512, diskGb: 2 },
      endAt: new Date(), computeUntil: true, terminal: false,
    });
    const after = await wmFor(id);
    expect(await rowsFor(id)).toBe(0);
    expect(Number(after.life_cpu_secs)).toBeGreaterThan(Number(before.life_cpu_secs));
  } finally { await dropOrg(org); }
});

dbTest('the default is ON, so merging this changes nothing', async () => {
  const { org, id } = await rig(200);
  try {
    await sampleUptime();
    expect(await rowsFor(id), 'with no flag set, rows are written exactly as today').toBeGreaterThan(0);
  } finally { await dropOrg(org); }
});
