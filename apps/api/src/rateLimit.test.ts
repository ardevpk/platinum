// Token-bucket invariants — the property that makes /exec and /sandboxes
// flood-safe: a burst is allowed up to `burst`, then throttled, then refills at
// exactly `ratePerS`. Clock is injected so refill is tested without sleeping
// (a real-time test would be flaky). Each test uses a unique key so the shared
// module-level bucket map can't leak state between cases.
// Run: `bun test src/rateLimit.test.ts`.
import { test, expect } from 'bun:test';
import { rateAllow, clientIpFromHeaders } from './rateLimit';

let n = 0;
const k = () => `t${n++}:${Math.round(performance.now())}`; // unique-enough per case

test('first call on a fresh key is always allowed', () => {
  expect(rateAllow(k(), 5, 20, 1000)).toBe(true);
});

test('burst cap: exactly `burst` calls allowed at one instant, then throttled', () => {
  const key = k();
  const t = 1000;
  let allowed = 0;
  for (let i = 0; i < 25; i++) if (rateAllow(key, 5, 20, t)) allowed++; // same instant → no refill
  expect(allowed).toBe(20);                      // full bucket, not 21
  expect(rateAllow(key, 5, 20, t)).toBe(false);  // still throttled at same instant
});

test('refill is exactly ratePerS: 20-burst drained, +1s @5/s → 5 more allowed', () => {
  const key = k();
  for (let i = 0; i < 20; i++) rateAllow(key, 5, 20, 1000); // drain at t=1000
  expect(rateAllow(key, 5, 20, 1000)).toBe(false);
  let allowed = 0;
  for (let i = 0; i < 10; i++) if (rateAllow(key, 5, 20, 2000)) allowed++; // +1s → +5 tokens
  expect(allowed).toBe(5);
});

test('refill never exceeds burst (idle longer than burst/rate stays capped)', () => {
  const key = k();
  for (let i = 0; i < 20; i++) rateAllow(key, 5, 20, 1000); // drain
  let allowed = 0;
  for (let i = 0; i < 50; i++) if (rateAllow(key, 5, 20, 1_000_000)) allowed++; // huge idle
  expect(allowed).toBe(20); // capped at burst, not 50
});

test('keys are independent — one sandbox flooding does not throttle another', () => {
  const a = k(), b = k();
  for (let i = 0; i < 20; i++) rateAllow(a, 5, 20, 1000); // drain a
  expect(rateAllow(a, 5, 20, 1000)).toBe(false);
  expect(rateAllow(b, 5, 20, 1000)).toBe(true); // b untouched
});

test('clientIpFromHeaders prefers the un-spoofable x-pt-peer-ip', () => {
  const h = new Headers({ 'x-pt-peer-ip': '1.2.3.4', 'x-forwarded-for': '9.9.9.9, 8.8.8.8' });
  expect(clientIpFromHeaders(h)).toBe('1.2.3.4');
});
test('clientIpFromHeaders falls back to first x-forwarded-for hop, else unknown', () => {
  expect(clientIpFromHeaders(new Headers({ 'x-forwarded-for': '9.9.9.9, 8.8.8.8' }))).toBe('9.9.9.9');
  expect(clientIpFromHeaders(new Headers())).toBe('unknown');
});
