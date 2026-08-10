// Source guards for the billing write mode.
//
// The behavioural suite cannot catch one hazard: a settlement that resolves the
// mode more than once can observe two different generations of the config — an
// old accumulator answer and a new rows answer — and that interval advances the
// watermark while landing in neither sink. Reproducing it needs a config change
// to land *between* two reads inside one settlement, which no test can arrange.
//
// Verified that gap is real: re-introducing a `billingSinks()` call inside
// insertRows left the whole suite green.
//
// So the invariant is pinned structurally instead: each writer resolves the mode
// exactly once and threads it.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (f: string) => readFileSync(join(import.meta.dir, f), 'utf8');
const SAMPLER = read('billing.ts');
const FINALIZE = read('billingFinalize.ts');

test('each writer resolves the mode exactly once', () => {
  for (const [name, src] of [['billing.ts', SAMPLER], ['billingFinalize.ts', FINALIZE]] as const) {
    const calls = (src.match(/billingSinks\(\)/g) ?? []).length;
    expect(calls, `${name} must call billingSinks() exactly once — ${calls} calls means one ` +
      `settlement can observe two config generations`).toBe(1);
  }
});

test('insertRows takes the decision as a parameter, never reads config', () => {
  const fn = FINALIZE.slice(FINALIZE.indexOf('async function insertRows'));
  const body = fn.slice(0, fn.indexOf('\n}\n') + 3);
  expect(/rowWrite: boolean/.test(body), 'insertRows must accept rowWrite').toBe(true);
  expect(/cfg[A-Za-z]*\(|billingSinks\(/.test(body),
    'insertRows must not consult config itself — the caller already resolved it').toBe(false);
});

// The two-boolean design this replaced was bypassable through resetConfig, which
// deletes an override and falls back to the default. A single enum whose default
// is the safe value removes that path entirely.
test('the mode is one key with a safe default, not two booleans', () => {
  const CONFIG = read('config.ts');
  expect(CONFIG.includes("'billing.write_mode'")).toBe(true);
  expect(CONFIG.includes("'flags.billing_events_write'"),
    'the second boolean must be gone — two independently resettable flags can both end up off').toBe(false);
  expect(CONFIG.includes("'flags.billing_accumulator_write'"),
    'the first boolean must be gone too').toBe(false);
  expect(/'billing\.write_mode':\s*\{[^}]*default:\s*'events'/.test(CONFIG),
    'the default must be events — resetting must land on today behaviour, never on a dead state').toBe(true);
});

test('the sampler refuses to settle when the mode records nowhere', () => {
  expect(/if \(!sinks\.rows && !sinks\.accumulators\)/.test(SAMPLER),
    'the sampler must refuse rather than advance the watermark into nothing').toBe(true);
});

test('the cycle log distinguishes metered from persisted', () => {
  expect(/metered=\$\{metered\}/.test(SAMPLER) && /persisted=\$\{persisted\}/.test(SAMPLER),
    'during cutover an operator watches this line; reporting metered rows as written would lie').toBe(true);
});
