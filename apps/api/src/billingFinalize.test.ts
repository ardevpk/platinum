// Pure-function fence for the metering primitive. No DB, no clock.
// The SQL half (the compare-and-swap, the delete over-bill, the concurrency
// guarantee) lives in billingFinalize.int.test.ts.

import { test, expect, mock } from 'bun:test';

// livePrices() reads runtime config, so stub the config module before import.
let CPU_PRICE = 10, RAM_PRICE = 4, STORAGE_PRICE = 90, BILL_STORAGE = false;
mock.module('./config', () => ({
  K: { CPU_PRICE: 'cpu', RAM_PRICE: 'ram', STORAGE_PRICE: 'storage', BILL_STORAGE: 'bill_storage' },
  cfgNumber: (k: string) => (k === 'cpu' ? CPU_PRICE : k === 'ram' ? RAM_PRICE : STORAGE_PRICE),
  cfgBool: () => BILL_STORAGE,
}));

const { boundedSecs, buildRows, isComputeState, livePrices, MAX_SAMPLE_SECS } = await import('./billingFinalize');

const spec = { sandboxId: 'sbx_1', orgId: 'org_1', userId: null, cpu: 2, ramMb: 2048, diskGb: 10 };

// ── boundedSecs ───────────────────────────────────────────────────────────

test('boundedSecs floors at zero, so a future watermark never bills negative', () => {
  expect(boundedSecs(2_000, 1_000)).toBe(0);
});

test('boundedSecs caps at MAX_SAMPLE_SECS, bounding retro-bill after an outage', () => {
  expect(boundedSecs(0, 6 * 3600 * 1000)).toBe(MAX_SAMPLE_SECS);
});

test('boundedSecs returns 0 for non-finite input rather than NaN seconds', () => {
  expect(boundedSecs(NaN, 1_000)).toBe(0);
  expect(boundedSecs(0, Infinity)).toBe(0);
});

// ── compute states ────────────────────────────────────────────────────────

test("'stopping' counts as compute: the guest is alive until the host confirms", () => {
  expect(isComputeState('running')).toBe(true);
  expect(isComputeState('stopping')).toBe(true);
});

test('stopped / starting / archived are not billed as compute', () => {
  for (const s of ['stopped', 'starting', 'resuming', 'archived', 'failed-start', null, undefined]) {
    expect(isComputeState(s as any)).toBe(false);
  }
});

// ── price rounding ────────────────────────────────────────────────────────
// Regression: quantity and unit_price_micros are bigint columns. A FRACTIONAL
// live price (e.g. a modeled target rate pasted into the config) made Postgres
// reject the whole batch with "invalid input syntax for type bigint", silently
// dropping the fragments. Config validation now refuses a non-integer price, and
// livePrices() rounds as a second layer.

test('livePrices rounds a fractional configured price to a whole µ$', () => {
  CPU_PRICE = 4.6667; RAM_PRICE = 4; STORAGE_PRICE = 90.4;
  const p = livePrices();
  expect(Number.isInteger(p.cpu)).toBe(true);
  expect(p.cpu).toBe(5);
  expect(Number.isInteger(p.storage)).toBe(true);
  expect(p.storage).toBe(90);
  CPU_PRICE = 10; STORAGE_PRICE = 90;
});

// ── buildRows ─────────────────────────────────────────────────────────────

test('compute rows are vCPU-seconds and ROUNDED GiB-seconds', () => {
  const rows = buildRows(spec, { computeSecs: 60, storageSecs: 0, prices: livePrices() });
  const cpu = rows.find((r) => r.sizeClass === 'cpu')!;
  const ram = rows.find((r) => r.sizeClass === 'ram_gib')!;
  expect(cpu.quantity).toBe(120);              // 60s x 2 vCPU
  expect(ram.quantity).toBe(120);              // round(60 x 2048 / 1024)
  expect(cpu.micros).toBe(120 * 10);
});

test("size_class stays 'ram_gib' — 'ram_mb' trips the legacy x10 reader branch", () => {
  const rows = buildRows(spec, { computeSecs: 60, storageSecs: 0, prices: livePrices() });
  expect(rows.map((r) => r.sizeClass).sort()).toEqual(['cpu', 'ram_gib']);
});

test('storage is GiB-seconds against a per-GiB-HOUR price, so micros divides by 3600', () => {
  const rows = buildRows(spec, { computeSecs: 0, storageSecs: 3600, prices: livePrices() });
  const st = rows.find((r) => r.sizeClass === 'storage')!;
  expect(st.quantity).toBe(36_000);            // 3600s x 10 GiB
  expect(st.unitPriceMicros).toBe(90);         // per GiB-HOUR
  expect(st.micros).toBe(36_000 * 90 / 3600);  // = 900 µ$ = 10 GiB-hours x 90
});

test('a zero interval produces no rows at all', () => {
  expect(buildRows(spec, { computeSecs: 0, storageSecs: 0, prices: livePrices() })).toEqual([]);
});

test('a sub-second RAM remainder rounds to 0 and is simply not written', () => {
  // 1s x 256MB / 1024 = 0.25 -> round -> 0. The watermark only advances by what
  // was billed, so the remainder is not lost, it stays in the next interval.
  const tiny = { ...spec, cpu: 1, ramMb: 256 };
  const rows = buildRows(tiny, { computeSecs: 1, storageSecs: 0, prices: livePrices() });
  expect(rows.some((r) => r.sizeClass === 'ram_gib')).toBe(false);
  expect(rows.find((r) => r.sizeClass === 'cpu')!.quantity).toBe(1);
});

test('a null/garbage spec cannot produce a NaN quantity row', () => {
  const bad = { ...spec, cpu: null, ramMb: undefined as any, diskGb: NaN };
  expect(buildRows(bad, { computeSecs: 60, storageSecs: 60, prices: livePrices() })).toEqual([]);
});
