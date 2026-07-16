// emitDelete correctness (C2 fix, 2026-07):
//   - A box already stopped bills the create → stoppedAt window only.
//     The stopped → delete gap is NOT consumption and must not be billed.
//   - A running-state delete bills up to now (whatever's elapsed since the
//     last sample IS legitimate uptime; no artificial 60s cap).
//   - Zero elapsed → no row written.
//
// We inject a tiny mock DB that answers the two queries emitDelete makes.

import { test, expect, beforeEach, mock } from 'bun:test';

const state: any = {
  lastTs: null as Date | null,
  boxState: 'running' as string,
  stoppedAt: null as Date | null,
  createdBy: null as string | null,
  insertedRows: [] as any[],
  now: Date.now(),
};

// Mock db.execute with two shapes:
//   1) SELECT COALESCE(...) ... — the "lookup" query at the top of emitDelete.
//   2) db.insert(billingEvents).values([...]) — the two uptime rows in emitUptimeRow.
mock.module('./db/client', () => {
  const db: any = {
    execute: async (_q: any) => [
      { last_ts: state.lastTs, created_by: state.createdBy, state: state.boxState, stopped_at: state.stoppedAt },
    ],
    insert: (_table: any) => ({
      values: async (rows: any) => { state.insertedRows.push(...(Array.isArray(rows) ? rows : [rows])); },
    }),
    transaction: async (_fn: any) => undefined, // debitCredits path — guarded by BILLING_ENFORCED off
  };
  return { db, sql: (strings: any, ...values: any[]) => ({ strings, values }) };
});

// debitCredits inside billing.ts only fires when cfgBool(BILLING_ENFORCED)
// returns true. Our config mock (below) returns false, so useCredits is never
// reached — we deliberately do NOT mock ../credits here, so we don't collide
// with other test suites that mock ../credits with a different export shape.

mock.module('./config', () => ({
  cfgNumber: (_k: string) => 10,   // CPU_PRICE and RAM_PRICE default
  cfgBool:   (_k: string) => false, // BILLING_ENFORCED, BILL_STORAGE
  cfgJson:   (_k: string) => null,  // ENFORCE_ORG_ALLOWLIST (via billingGate import chain)
  K: { CPU_PRICE: 'cpu', RAM_PRICE: 'ram', STORAGE_PRICE: 'stor', BILLING_ENFORCED: 'bill', BILL_STORAGE: 'store', ENFORCE_ORG_ALLOWLIST: 'allow' },
}));

// Now import (after mocks so schema import + billing.ts wire to the stubs).
const { emitDelete } = await import('./billing');

beforeEach(() => {
  state.lastTs = null;
  state.boxState = 'running';
  state.stoppedAt = null;
  state.createdBy = null;
  state.insertedRows = [];
});

test('stopped box with stoppedAt → bills only up to stoppedAt (not now)', async () => {
  // last sample 100s before stop; stopped 3 days ago; deleting now.
  // Expected billed window = 100s (not 3 days + 100s).
  const stoppedAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  state.stoppedAt = stoppedAt;
  state.lastTs = new Date(stoppedAt.getTime() - 100_000);
  state.boxState = 'stopped';

  await emitDelete('org_x', 'sbx_x', 2, 1024); // 2 vCPU, 1 GiB

  // Two rows written: cpu + ram_gib.
  expect(state.insertedRows).toHaveLength(2);
  const cpu = state.insertedRows.find((r: any) => r.sizeClass === 'cpu');
  expect(cpu).toBeDefined();
  // cpu quantity = seconds * cpu = 100 * 2 = 200
  expect(cpu.quantity).toBe(200);
});

test('running box → bills up to now, no cap (long since-last-sample IS billed)', async () => {
  // last sample 5 minutes ago (300s), still running when /delete lands.
  state.lastTs = new Date(Date.now() - 300_000);
  state.boxState = 'running';
  state.stoppedAt = null;

  await emitDelete('org_x', 'sbx_x', 1, 512);

  const cpu = state.insertedRows.find((r: any) => r.sizeClass === 'cpu');
  // quantity should reflect ~300s * 1 vCPU, not a 60s cap.
  expect(cpu.quantity).toBeGreaterThanOrEqual(295);
  expect(cpu.quantity).toBeLessThanOrEqual(305);
});

test('stopped-with-null-stoppedAt (edge) → falls back to now, safe no-op is not required', async () => {
  // Legacy: state=stopped but stopped_at is null (early-migration row). We
  // fall back to now(); at worst we bill the gap, at best it's zero.
  state.lastTs = new Date(Date.now() - 10_000);
  state.boxState = 'stopped';
  state.stoppedAt = null;
  await emitDelete('org_x', 'sbx_x', 1, 512);
  expect(state.insertedRows.length).toBe(2);
});

test('no last_ts (missing sandbox row) → no bill', async () => {
  state.lastTs = null;
  await emitDelete('org_x', 'sbx_x', 1, 512);
  expect(state.insertedRows).toHaveLength(0);
});

test('zero elapsed (immediate delete after sample) → no bill', async () => {
  state.lastTs = new Date(Date.now());
  state.boxState = 'running';
  await emitDelete('org_x', 'sbx_x', 1, 512);
  expect(state.insertedRows).toHaveLength(0);
});

test('failed-start with stoppedAt → bills to stoppedAt', async () => {
  const stoppedAt = new Date(Date.now() - 60_000);
  state.stoppedAt = stoppedAt;
  state.lastTs = new Date(stoppedAt.getTime() - 30_000);
  state.boxState = 'failed-start';

  await emitDelete('org_x', 'sbx_x', 1, 512);
  const cpu = state.insertedRows.find((r: any) => r.sizeClass === 'cpu');
  expect(cpu.quantity).toBe(30); // 30 seconds * 1 vCPU
});
