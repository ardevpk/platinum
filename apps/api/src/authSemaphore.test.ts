// Auth concurrency lanes. The property that matters: under overload the CP
// SHEDS (throws, mapped to 503) instead of queueing every caller onto the DB
// pool, and the reserved lane keeps host-agent auth working while the user lane
// is saturated.
// Run: `bun test src/authSemaphore.test.ts`.
import { test, expect, afterEach } from 'bun:test';
import {
  withAuthSlot, AuthOverloadedError, __inFlightForTest, __resetLanesForTest, authSemaphoreCounters,
} from './authSemaphore';

const ENV_KEYS = ['PT_AUTH_MAX_CONC', 'PT_AUTH_MAX_CONC_INTERNAL', 'PT_AUTH_MAX_CONC_SESSION'];

afterEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  __resetLanesForTest();
});

const never = () => new Promise<void>(() => {});

test('concurrency never exceeds the lane cap', async () => {
  process.env.PT_AUTH_MAX_CONC = '3';
  let peak = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const runs = Array.from({ length: 3 }, () => withAuthSlot('user', async () => {
    peak = Math.max(peak, __inFlightForTest('user'));
    await gate;
  }));
  // A 4th caller finds the lane full and sheds after the wait grace.
  const shed = withAuthSlot('user', never).catch((e) => e);
  await Bun.sleep(5);
  expect(__inFlightForTest('user')).toBe(3);
  expect(await shed).toBeInstanceOf(AuthOverloadedError);
  release();
  await Promise.all(runs);
  expect(peak).toBe(3);
});

test('the internal lane still admits while the user lane is saturated', async () => {
  process.env.PT_AUTH_MAX_CONC = '1';
  process.env.PT_AUTH_MAX_CONC_INTERNAL = '2';
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const held = withAuthSlot('user', () => gate);
  const shed = withAuthSlot('user', never).catch((e) => e);
  expect(await withAuthSlot('internal', async () => 'host-agent ok')).toBe('host-agent ok');
  expect(await shed).toBeInstanceOf(AuthOverloadedError);
  release();
  await held;
});

test('a waiter that outlives the grace rejects with AuthOverloadedError', async () => {
  process.env.PT_AUTH_MAX_CONC_SESSION = '1';
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const held = withAuthSlot('session', () => gate);
  const t0 = performance.now();
  await expect(withAuthSlot('session', never)).rejects.toBeInstanceOf(AuthOverloadedError);
  const waited = performance.now() - t0;
  expect(waited).toBeGreaterThanOrEqual(250);   // waited out the 300ms grace, not instant
  expect(waited).toBeLessThan(2000);
  release();
  await held;
});

test('a waiter is handed the slot when it frees up inside the grace', async () => {
  process.env.PT_AUTH_MAX_CONC = '1';
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const held = withAuthSlot('user', () => gate);
  const queued = withAuthSlot('user', async () => 'served');
  setTimeout(release, 20);
  expect(await queued).toBe('served');
  await held;
  expect(__inFlightForTest('user')).toBe(0);
});

test('the slot is released when fn throws', async () => {
  process.env.PT_AUTH_MAX_CONC = '1';
  await expect(withAuthSlot('user', async () => { throw new Error('db down'); })).rejects.toThrow('db down');
  expect(__inFlightForTest('user')).toBe(0);
  expect(await withAuthSlot('user', async () => 'ok')).toBe('ok');
});

test('the waiter queue is bounded — overflow sheds immediately, not after the grace', async () => {
  process.env.PT_AUTH_MAX_CONC = '1';
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const held = withAuthSlot('user', () => gate);
  // 128 waiters fill the queue; every further caller is refused synchronously.
  const waiters = Array.from({ length: 128 }, () => withAuthSlot('user', async () => 'ok').catch((e) => e));
  const t0 = performance.now();
  const overflow = await withAuthSlot('user', never).catch((e) => e);
  expect(overflow).toBeInstanceOf(AuthOverloadedError);
  expect(performance.now() - t0).toBeLessThan(100);   // did NOT wait out the grace
  release();
  await held;
  await Promise.all(waiters);
});

test('cap 0 is the kill switch — unlimited, never sheds', async () => {
  process.env.PT_AUTH_MAX_CONC = '0';
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const runs = Array.from({ length: 200 }, () => withAuthSlot('user', () => gate));
  await Bun.sleep(5);
  release();
  await Promise.all(runs);
  expect(__inFlightForTest('user')).toBe(0);
});

test('shed counters are exported per lane for /metrics', async () => {
  process.env.PT_AUTH_MAX_CONC = '1';
  const before = authSemaphoreCounters().user;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const held = withAuthSlot('user', () => gate);
  await withAuthSlot('user', never).catch(() => {});
  expect(authSemaphoreCounters().user).toBe(before + 1);
  release();
  await held;
});
