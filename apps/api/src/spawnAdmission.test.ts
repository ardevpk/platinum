// The properties the spawn cap has to hold no matter how it is configured.
//
// The cap's whole job is to be STRICTLY BELOW the request pool. A cap that can
// be raised to or past the pool is not a cap — it is a setting that reintroduces
// the starvation it exists to prevent, and it would do so silently, because
// nothing downstream can tell "the pool is full of spawns" from "the pool is
// full". So the ceiling is derived and the operator knob can only lower it.

import { expect, test, beforeEach, afterEach } from 'bun:test';
import { requestPoolMax } from './db/poolSize';
import {
  spawnAdmissionCap, spawnAdmissionCounters, withSpawnSlot, SpawnBusyError, spawnWaiterCap, spawnWaitGraceMs,
  __resetSpawnAdmissionForTest,
} from './spawnAdmission';

const ENV = process.env.PT_SPAWN_TX_MAX;
beforeEach(() => { __resetSpawnAdmissionForTest(); delete process.env.PT_SPAWN_TX_MAX; });
afterEach(() => { if (ENV === undefined) delete process.env.PT_SPAWN_TX_MAX; else process.env.PT_SPAWN_TX_MAX = ENV; });

test('the cap is strictly below the request pool', () => {
  expect(spawnAdmissionCap()).toBeLessThan(requestPoolMax());
  expect(spawnAdmissionCap()).toBeGreaterThanOrEqual(1);
});

test('the operator knob can lower the cap but never raise it past the pool', () => {
  process.env.PT_SPAWN_TX_MAX = '1';
  expect(spawnAdmissionCap()).toBe(1);
  // The number an operator reaches for during an incident is "more", and more is
  // exactly what must not be granted here.
  process.env.PT_SPAWN_TX_MAX = String(requestPoolMax() * 10);
  expect(spawnAdmissionCap()).toBeLessThan(requestPoolMax());
});

test('the knob is read per call, not cached at module load', () => {
  const before = spawnAdmissionCap();
  process.env.PT_SPAWN_TX_MAX = '1';
  expect(spawnAdmissionCap()).toBe(1);
  delete process.env.PT_SPAWN_TX_MAX;
  expect(spawnAdmissionCap()).toBe(before);
});

test('a garbage value falls back to the derived ceiling rather than to no cap', () => {
  process.env.PT_SPAWN_TX_MAX = 'banana';
  expect(spawnAdmissionCap()).toBeLessThan(requestPoolMax());
  process.env.PT_SPAWN_TX_MAX = '-3';
  expect(spawnAdmissionCap()).toBeLessThan(requestPoolMax());
});

test('concurrency never exceeds the cap, and the excess is refused rather than parked', async () => {
  process.env.PT_SPAWN_TX_MAX = '2';
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const inside: Promise<unknown>[] = [];
  for (let i = 0; i < 2; i++) inside.push(withSpawnSlot(async () => { await held; }));
  // Let the two admitted slots take hold before measuring.
  await Bun.sleep(5);
  expect(spawnAdmissionCounters().inFlight).toBe(2);

  // A third waits its grace and is then refused with a readable error, not
  // silently, and not for ever.
  const t0 = Date.now();
  const third = withSpawnSlot(async () => 'admitted').catch((e) => e);
  const outcome = await third;
  const waitedMs = Date.now() - t0;
  expect(outcome).toBeInstanceOf(SpawnBusyError);
  expect((outcome as SpawnBusyError).code).toBe('spawn_busy');
  // It WAITED first — an instant refusal is the amplifier this whole change is
  // about — but it did not wait for ever.
  expect(waitedMs).toBeGreaterThanOrEqual(300);
  expect(waitedMs).toBeLessThan(5_000);
  expect(spawnAdmissionCounters().peak).toBeLessThanOrEqual(2);

  release();
  await Promise.all(inside);
  expect(spawnAdmissionCounters().inFlight).toBe(0);
});

test('a throwing body returns its slot', async () => {
  process.env.PT_SPAWN_TX_MAX = '1';
  await withSpawnSlot(async () => { throw new Error('boom'); }).catch(() => {});
  expect(spawnAdmissionCounters().inFlight).toBe(0);
  // A leaked slot ratchets the cap to zero and sheds every later spawn for ever,
  // which reads exactly like a capacity outage.
  await expect(withSpawnSlot(async () => 'ok')).resolves.toBe('ok');
});

test('cap 0 disables the gate outright', async () => {
  process.env.PT_SPAWN_TX_MAX = '0';
  expect(spawnAdmissionCap()).toBe(0);
  const results = await Promise.all(
    Array.from({ length: 32 }, () => withSpawnSlot(async () => { await Bun.sleep(1); return 'ok'; })),
  );
  expect(results.every((r) => r === 'ok')).toBe(true);
  expect(spawnAdmissionCounters().shed).toBe(0);
});

// A benchmark client's daily benchmark: 100 creates at once from one runner, against one
// control plane. The cap here is whatever the test's request pool allows
// (PT_SPAWN_TX_MAX is clamped below it; 6 slots on the default pool of 8, 22 on
// prod's 24). With ~50 ms bodies even 6 slots drain 100 creates in under a
// second: inside the burst grace (2 s), past the default one (750 ms).
const burst100 = (burst: boolean) => Promise.all(Array.from({ length: 100 }, () =>
  withSpawnSlot(async () => { await Bun.sleep(50); return 'admitted'; }, { burst }).catch((e) => e)));

test('by default (no org setting) a 100-create burst still sheds its tail, as before', async () => {
  delete process.env.PT_SPAWN_TX_WAITERS;
  delete process.env.PT_SPAWN_TX_GRACE_MS;
  process.env.PT_SPAWN_TX_MAX = '22';
  const outcomes = await burst100(false);
  expect(outcomes.filter((o) => o instanceof SpawnBusyError).length).toBeGreaterThan(0);
  expect(spawnAdmissionCounters().inFlight).toBe(0);
}, 20_000);

test('with burst room (spawnBurstQueue) the same burst is admitted whole', async () => {
  delete process.env.PT_SPAWN_TX_WAITERS;
  delete process.env.PT_SPAWN_TX_GRACE_MS;
  process.env.PT_SPAWN_TX_MAX = '22';
  const outcomes = await burst100(true);
  expect(outcomes.filter((o) => o instanceof SpawnBusyError).length).toBe(0);
  expect(spawnAdmissionCounters().peak).toBeLessThanOrEqual(spawnAdmissionCap());
  expect(spawnAdmissionCounters().inFlight).toBe(0);
}, 20_000);

test('the waiter bound and the grace: defaults as before, burst room, per-call knobs, bounded', () => {
  delete process.env.PT_SPAWN_TX_WAITERS;
  delete process.env.PT_SPAWN_TX_GRACE_MS;
  expect(spawnWaiterCap()).toBe(64);
  expect(spawnWaitGraceMs()).toBe(750);
  expect(spawnWaiterCap(true)).toBe(256);
  expect(spawnWaitGraceMs(true)).toBe(2_000);
  process.env.PT_SPAWN_TX_WAITERS = '10';
  process.env.PT_SPAWN_TX_GRACE_MS = '400';
  expect(spawnWaiterCap()).toBe(10);
  expect(spawnWaiterCap(true)).toBe(10);
  expect(spawnWaitGraceMs(true)).toBe(400);
  process.env.PT_SPAWN_TX_GRACE_MS = '999999';
  expect(spawnWaitGraceMs()).toBe(10_000);           // capped: a typo cannot park spawns for ever
  process.env.PT_SPAWN_TX_WAITERS = 'garbage';
  process.env.PT_SPAWN_TX_GRACE_MS = '-5';
  expect(spawnWaiterCap()).toBe(64);
  expect(spawnWaitGraceMs()).toBe(750);
  delete process.env.PT_SPAWN_TX_WAITERS;
  delete process.env.PT_SPAWN_TX_GRACE_MS;
});

test('with no waiter room the excess is refused at once', async () => {
  process.env.PT_SPAWN_TX_MAX = '1';
  process.env.PT_SPAWN_TX_WAITERS = '0';
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const inside = withSpawnSlot(async () => { await held; });
  await Bun.sleep(5);
  const t0 = Date.now();
  const refused = await withSpawnSlot(async () => 'admitted').catch((e) => e);
  expect(refused).toBeInstanceOf(SpawnBusyError);
  expect(Date.now() - t0).toBeLessThan(100);
  release();
  await inside;
  delete process.env.PT_SPAWN_TX_WAITERS;
});
