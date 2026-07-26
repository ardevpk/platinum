// Pure-function tests for the automatic tier-upgrade engine — no DB. Covers
// pickTier's qualification/ranking rules against the shipped default ladder
// (free < t1 < t2 < t3 < t4) plus deliberately adversarial custom ladders, and
// readLadder's defensive parsing of a malformed billing.tier_ladder value.
//
// readLadder() reads billing.tier_ladder through cfgJson(), which is backed by
// config.ts's in-memory cache — there is no seam to hand it a raw value
// directly. To exercise its malformed-input tolerance without a real Postgres,
// this file mocks './db/client' (the same technique as retention.clamp.test.ts /
// orgLimits.caps.test.ts / orgSpecLimits.caps.test.ts) so loadConfig() can be
// driven from an in-memory row list instead of a database. That is why the
// module under test is imported dynamically, AFTER the mock is registered: a
// static top-level import would resolve './db/client' before mock.module runs.
//
// Run: `bun test src/tierUpgrade.test.ts`

import { test, expect, describe, mock, beforeAll } from 'bun:test';
import type { Rung, Signals } from './tierUpgrade';

// Mutable seed of app_config rows that loadConfig() will read. No Postgres.
let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('./db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { pickTier, readLadder } = await import('./tierUpgrade');
const { loadConfig, K } = await import('./config');

// Reseed the config cache from cfgRows for the current case.
async function seed(rows: Array<{ key: string; value: unknown }>) {
  cfgRows = rows;
  await loadConfig();
}

beforeAll(async () => { await seed([]); });

// ── signals helper ──────────────────────────────────────────────────────────

const sig = (overrides: Partial<Signals> = {}): Signals => ({
  emailVerified: false,
  hasCard: false,
  cashCumCents: 0,
  cashRolling30dCents: 0,
  ownerUserId: null,
  ...overrides,
});

// ── pickTier: matrix over the SHIPPED DEFAULT ladder ────────────────────────
// free(rank0, requires:{}) < t1(rank1, email) < t2(rank2, email+card+$25
// cumulative) < t3(rank3, $500 cumulative) < t4(rank4, $2000 rolling30d).
// Sourced live via readLadder() (cache empty ⇒ the REGISTRY default) rather
// than re-typed by hand, so this matrix fails loudly if the shipped default
// ever drifts out from under it.

describe('pickTier: the default ladder', () => {
  const LADDER = readLadder();

  test('sanity: the default ladder really is the 5 rungs this matrix assumes', () => {
    expect(LADDER.map((r) => r.tier)).toEqual(['free', 't1', 't2', 't3', 't4']);
    expect(LADDER.map((r) => r.rank)).toEqual([0, 1, 2, 3, 4]);
  });

  test('no signals at all → free', () => {
    expect(pickTier(LADDER, sig())?.tier).toBe('free');
  });

  test('email verified only → t1', () => {
    expect(pickTier(LADDER, sig({ emailVerified: true }))?.tier).toBe('t1');
  });

  test('email + card but $0 paid → stays t1 (card alone is not enough)', () => {
    expect(pickTier(LADDER, sig({ emailVerified: true, hasCard: true }))?.tier).toBe('t1');
  });

  test('email + card + $25 cumulative → t2', () => {
    expect(pickTier(LADDER, sig({ emailVerified: true, hasCard: true, cashCumCents: 2500 }))?.tier).toBe('t2');
  });

  test('t2 boundary: $24.99 stays t1, exactly $25.00 reaches t2', () => {
    const base = { emailVerified: true, hasCard: true };
    expect(pickTier(LADDER, sig({ ...base, cashCumCents: 2499 }))?.tier).toBe('t1');
    expect(pickTier(LADDER, sig({ ...base, cashCumCents: 2500 }))?.tier).toBe('t2');
  });

  test('$500 cumulative alone (no email, no card) → t3 — t3 carries no email/card requirement', () => {
    expect(pickTier(LADDER, sig({ cashCumCents: 50_000 }))?.tier).toBe('t3');
  });

  test('$2000 cumulative but NOT within the rolling 30d window → stays t3 (t4 needs rolling)', () => {
    expect(pickTier(LADDER, sig({ cashCumCents: 200_000, cashRolling30dCents: 0 }))?.tier).toBe('t3');
  });

  test('t4 boundary: $1999.99 rolling stays t3, exactly $2000.00 rolling reaches t4', () => {
    expect(pickTier(LADDER, sig({ cashCumCents: 200_000, cashRolling30dCents: 199_999 }))?.tier).toBe('t3');
    expect(pickTier(LADDER, sig({ cashCumCents: 200_000, cashRolling30dCents: 200_000 }))?.tier).toBe('t4');
  });

  test('always the HIGHEST qualifying rung: an org meeting every rung still lands on t4, any array order', () => {
    const maxedOut = sig({ emailVerified: true, hasCard: true, cashCumCents: 1_000_000, cashRolling30dCents: 1_000_000 });
    expect(pickTier(LADDER, maxedOut)?.tier).toBe('t4');
    // Order must not matter — pickTier tracks the max rank seen, not the
    // first or last match in iteration order.
    expect(pickTier([...LADDER].reverse(), maxedOut)?.tier).toBe('t4');
    expect(pickTier([LADDER[2], LADDER[0], LADDER[4], LADDER[1], LADDER[3]], maxedOut)?.tier).toBe('t4');
  });

  test('empty ladder → null (never invents a tier)', () => {
    expect(pickTier([], sig({ emailVerified: true, hasCard: true, cashCumCents: 1_000_000 }))).toBeNull();
  });
});

// ── pickTier: hand-built ladders (edge cases the default ladder can't reach) ─

describe('pickTier: custom ladders', () => {
  test('a rung whose requirement is unmet never qualifies — returns null, not the "closest" rung', () => {
    const ladder: Rung[] = [{ tier: 'x', rank: 1, requires: { savedCard: true } }];
    expect(pickTier(ladder, sig({ hasCard: false }))).toBeNull();
    expect(pickTier(ladder, sig({ hasCard: true }))?.tier).toBe('x');
  });

  test('rank decides "highest", not array position or tier name', () => {
    const ladder: Rung[] = [
      { tier: 'named-high-but-ranked-low', rank: 1, requires: {} },
      { tier: 'named-low-but-ranked-high', rank: 99, requires: {} },
    ];
    expect(pickTier(ladder, sig())?.tier).toBe('named-low-but-ranked-high');
  });

  test('a negative rank is a valid floor', () => {
    const ladder: Rung[] = [{ tier: 'sub-free', rank: -5, requires: {} }];
    expect(pickTier(ladder, sig())?.tier).toBe('sub-free');
  });

  test('requires.window omitted defaults to cumulative (matches readLadder\'s own defensive fill)', () => {
    const ladder: Rung[] = [{ tier: 'x', rank: 1, requires: { cashPaidCents: 1000 } }]; // no window key
    expect(pickTier(ladder, sig({ cashCumCents: 1000, cashRolling30dCents: 0 }))?.tier).toBe('x');
    expect(pickTier(ladder, sig({ cashCumCents: 999, cashRolling30dCents: 999_999 }))).toBeNull(); // rolling is ignored
  });

  test('tie on rank: the FIRST rung in array order to satisfy it wins (no re-pick on an equal rank)', () => {
    const ladder: Rung[] = [
      { tier: 'first', rank: 5, requires: {} },
      { tier: 'second', rank: 5, requires: {} },
    ];
    expect(pickTier(ladder, sig())?.tier).toBe('first');
    expect(pickTier([...ladder].reverse(), sig())?.tier).toBe('second');
  });

  test('requires:{} (a free-style rung) always qualifies, regardless of signals', () => {
    const ladder: Rung[] = [{ tier: 'anyone', rank: 0, requires: {} }];
    expect(pickTier(ladder, sig())?.tier).toBe('anyone');
    expect(pickTier(ladder, sig({ emailVerified: true, hasCard: true, cashCumCents: 999_999 }))?.tier).toBe('anyone');
  });
});

// ── readLadder: defensive parsing of billing.tier_ladder ────────────────────

describe('readLadder', () => {
  test('cache empty (no config row) → the REGISTRY default: 5 rungs, strictly sorted by rank', async () => {
    await seed([]);
    const ladder = readLadder();
    expect(ladder.map((r) => r.tier)).toEqual(['free', 't1', 't2', 't3', 't4']);
    for (let i = 1; i < ladder.length; i++) expect(ladder[i].rank).toBeGreaterThan(ladder[i - 1].rank);
  });

  test('a non-array JSON value (an operator typo: {} instead of []) → []', async () => {
    // {} passes the coarse "is a JSON object" check at the config-load layer —
    // only readLadder itself distinguishes object-vs-array — so this is the
    // one malformed shape reachable through the real config-load path.
    await seed([{ key: K.TIER_LADDER, value: {} }]);
    expect(readLadder()).toEqual([]);
  });

  test('an explicit empty array → []', async () => {
    await seed([{ key: K.TIER_LADDER, value: [] }]);
    expect(readLadder()).toEqual([]);
  });

  test('malformed rungs are DROPPED; well-formed ones are defensively filled and sorted by rank', async () => {
    await seed([{
      key: K.TIER_LADDER,
      value: [
        { tier: 'good', rank: 5, requires: { emailVerified: true } },
        null,
        42,
        'not-an-object',
        { rank: 1 },                                                                // missing tier
        { tier: 123, rank: 1 },                                                     // non-string tier
        { tier: '', rank: 1 },                                                      // empty-string tier
        { tier: 'bad-rank', rank: 'oops' },                                         // non-numeric rank
        { tier: 'coerced-rank', rank: '7' },                                        // numeric STRING rank → coerced
        { tier: 'no-requires', rank: 2 },                                           // requires missing → defaults {}
        { tier: 'weird-window', rank: 3, requires: { window: 'WEEKLY' } },          // unknown window → cumulative
        { tier: 'roll', rank: 6, requires: { window: 'rolling30d', cashPaidCents: '9900' } }, // string cash → coerced
        { tier: 'truthy-bools', rank: 4, requires: { emailVerified: 'yes', savedCard: 1 } },  // truthy-not-true → false
      ],
    }]);
    const ladder = readLadder();

    expect(ladder.map((r) => r.tier)).toEqual([
      'no-requires', 'weird-window', 'truthy-bools', 'good', 'roll', 'coerced-rank',
    ]);
    expect(ladder.map((r) => r.rank)).toEqual([2, 3, 4, 5, 6, 7]);

    const byTier = new Map(ladder.map((r) => [r.tier, r] as [string, Rung]));
    expect(byTier.get('no-requires')!.requires).toEqual({ emailVerified: false, savedCard: false, cashPaidCents: 0, window: 'cumulative' });
    expect(byTier.get('weird-window')!.requires.window).toBe('cumulative');
    expect(byTier.get('roll')!.requires.window).toBe('rolling30d');
    expect(byTier.get('roll')!.requires.cashPaidCents).toBe(9900);          // coerced from the string '9900'
    expect(byTier.get('coerced-rank')!.rank).toBe(7);                       // coerced from the string '7'
    expect(byTier.get('truthy-bools')!.requires.emailVerified).toBe(false); // only === true counts
    expect(byTier.get('truthy-bools')!.requires.savedCard).toBe(false);
  });

  test('a parsing exception anywhere → [] (never throws, never a partial/garbage ladder)', async () => {
    // A hostile shape that throws when read (well past what real jsonb could
    // round-trip, but it proves the outer try/catch is a genuine fail-safe,
    // not just a formality around code that can never actually throw).
    await seed([{ key: K.TIER_LADDER, value: [{ tier: 'x', get rank() { throw new Error('boom'); } }] }]);
    expect(readLadder()).toEqual([]);
  });
});
