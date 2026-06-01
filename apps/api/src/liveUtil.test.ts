// liveUtil freshness gate — guards a bug that actually shipped: /usage and
// /metrics were reporting a stopped (or long-idle) sandbox's LAST heartbeat
// sample as its CURRENT cpu/mem/disk. The invariant: live numbers are returned
// ONLY when the sandbox is running AND the underlying sample is younger than
// LIVE_STALE_MS; otherwise null (caller shows "no live data"), never stale.
// Pure (reads Date.now + sample timestamps) — samples are stamped relative to
// now so the test is deterministic. Run: `bun test src/liveUtil.test.ts`.
// Also covers execFlood — the per-sandbox /exec flood guard — at the bottom.
import { test, expect } from 'bun:test';
import { liveUtil, LIVE_STALE_MS, execFlood } from './api/sandboxes';
import type { AuthCtx } from './auth';

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const res = (ageMs: number) => ({ at: ago(ageMs), cpuPct: 42, memCurrentBytes: 256 * 1024 * 1024 });
const vmDisk = (ageMs: number) => ({ at: ago(ageMs), usedPct: 30, totalBytes: 2 * 1024 ** 3, availBytes: 1.4 * 1024 ** 3 });

test('stopped sandbox → null even with a recent sample (the shipped bug)', () => {
  expect(liveUtil({ state: 'stopped', metadata: { res: res(1000), vmDisk: vmDisk(1000) } })).toBeNull();
});
test('archived/paused/starting → null', () => {
  for (const state of ['archived', 'paused', 'starting', 'stopping', 'unarchiving']) {
    expect(liveUtil({ state, metadata: { res: res(1000) } })).toBeNull();
  }
});
test('running but no metadata → null', () => {
  expect(liveUtil({ state: 'running', metadata: null })).toBeNull();
  expect(liveUtil({ state: 'running', metadata: {} })).toBeNull();
});

test('running + fresh res → cpu/mem present, disk null (no disk sample)', () => {
  const u = liveUtil({ state: 'running', metadata: { res: res(5000) } })!;
  expect(u.cpu_pct).toBe(42);
  expect(u.mem_used_mb).toBe(256);
  expect(u.disk_used_pct).toBeNull();
});
test('running + STALE res only → null (last-known not served as live)', () => {
  expect(liveUtil({ state: 'running', metadata: { res: res(LIVE_STALE_MS + 1000) } })).toBeNull();
});
test('freshness boundary: just-under LIVE_STALE_MS live, just-over null', () => {
  expect(liveUtil({ state: 'running', metadata: { res: res(LIVE_STALE_MS - 2000) } })!.cpu_pct).toBe(42);
  expect(liveUtil({ state: 'running', metadata: { res: res(LIVE_STALE_MS + 2000) } })).toBeNull();
});

test('running + fresh disk only → disk fields set, cpu/mem null', () => {
  const u = liveUtil({ state: 'running', metadata: { vmDisk: vmDisk(5000) } })!;
  expect(u.cpu_pct).toBeNull();
  expect(u.disk_used_pct).toBe(30);
  expect(u.disk_used_mb).toBe(Math.round((2 * 1024 ** 3 - 1.4 * 1024 ** 3) / (1024 * 1024)));
});

test('mixed freshness: fresh res + stale disk → cpu live, disk null', () => {
  const u = liveUtil({ state: 'running', metadata: { res: res(3000), vmDisk: vmDisk(LIVE_STALE_MS + 5000) } })!;
  expect(u.cpu_pct).toBe(42);
  expect(u.disk_used_pct).toBeNull();
});
test('running + both fresh → all fields populated', () => {
  const u = liveUtil({ state: 'running', metadata: { res: res(1000), vmDisk: vmDisk(1000) } })!;
  expect(u.cpu_pct).toBe(42);
  expect(u.mem_used_mb).toBe(256);
  expect(u.disk_used_pct).toBe(30);
  expect(u.disk_avail_bytes).toBe(1.4 * 1024 ** 3);
});

// execFlood: a co-tenant cannot flood the shared vsock RPC path, but admin
// (operator tooling, health probes) is never throttled, and the limit is keyed
// per-sandbox so one busy sandbox doesn't throttle another.
const org = (orgId = 'o1'): AuthCtx => ({ orgId, apiKeyId: 'k', role: 'org' });
const admin = (): AuthCtx => ({ orgId: 'o1', apiKeyId: 'k', role: 'admin' });

test('execFlood throttles an org sandbox past its 100-burst', () => {
  const id = `sbx-${Math.round(performance.now())}-a`;
  let blocked = 0;
  for (let i = 0; i < 120; i++) if (execFlood(id, org())) blocked++;
  expect(blocked).toBeGreaterThan(0);   // tripped within 120 immediate calls
});
test('execFlood never throttles admin, however many calls', () => {
  const id = `sbx-${Math.round(performance.now())}-b`;
  let blocked = 0;
  for (let i = 0; i < 500; i++) if (execFlood(id, admin())) blocked++;
  expect(blocked).toBe(0);
});
test('execFlood is per-sandbox — flooding one leaves another clear', () => {
  const busy = `sbx-${Math.round(performance.now())}-c`;
  const other = `sbx-${Math.round(performance.now())}-d`;
  for (let i = 0; i < 200; i++) execFlood(busy, org()); // hammer one
  expect(execFlood(other, org())).toBe(false);          // first call on a fresh sandbox is allowed
});
