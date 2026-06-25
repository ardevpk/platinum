// Spend-limit pure logic. Covers the two things that don't touch the DB and
// must be exactly right or the gate misfires:
//   - monthStartMs(): the period anchor is the FIRST instant of the month in
//     UTC, regardless of the local timezone or where in the month `now` falls.
//   - isOverLimit(): the request-gate lookup is fail-OPEN — an org the sampler
//     hasn't evaluated (cold cache, or no limit set) must NEVER be blocked.
// Run: `bun test src/spendLimits.test.ts`.
import { test, expect } from 'bun:test';
import { monthStartMs, isOverLimit } from './spendLimits';

test('monthStartMs anchors to the first of the month at 00:00:00 UTC', () => {
  const mid = Date.parse('2026-06-25T12:22:00Z');
  expect(new Date(monthStartMs(mid)).toISOString()).toBe('2026-06-01T00:00:00.000Z');
});

test('monthStartMs is stable across the whole month', () => {
  const first = Date.parse('2026-06-01T00:00:00Z');
  const last = Date.parse('2026-06-30T23:59:59Z');
  expect(monthStartMs(first)).toBe(monthStartMs(last));
});

test('monthStartMs uses UTC month boundaries, not local', () => {
  // 2026-07-01T00:30:00Z is July in UTC even though it can be June 30 in some
  // negative-offset zones — the anchor must follow UTC.
  const justAfterRollover = Date.parse('2026-07-01T00:30:00Z');
  expect(new Date(monthStartMs(justAfterRollover)).toISOString()).toBe('2026-07-01T00:00:00.000Z');
});

test('isOverLimit fails open for an org the sampler never evaluated', () => {
  expect(isOverLimit('org_never_seen_' + Math.random())).toBe(false);
});
