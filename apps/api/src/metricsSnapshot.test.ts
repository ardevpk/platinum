import { test, expect } from 'bun:test';
import { sharedSnapshot } from './metricsSnapshot';

test('one read serves every scrape; a stale one refreshes once in the background and is answered at once', async () => {
  let t = 0;
  let reads = 0;
  let release: (() => void) | null = null;
  const snap = sharedSnapshot(async () => {
    reads++;
    if (reads > 1) await new Promise<void>((r) => { release = r; });
    return reads;
  }, 30_000, () => t);

  expect((await snap()).value).toBe(1);
  t = 10_000;
  expect(await snap()).toEqual({ value: 1, ageMs: 10_000 });
  expect(reads).toBe(1);

  t = 40_000;
  const [a, b] = await Promise.all([snap(), snap()]);
  expect([a.value, b.value]).toEqual([1, 1]);
  expect(reads).toBe(2);
  release!();
  await new Promise((r) => setTimeout(r, 0));
  expect(await snap()).toEqual({ value: 2, ageMs: 0 });
});

test('a failed refresh keeps the last good read and its growing age', async () => {
  let t = 0;
  let fail = false;
  const snap = sharedSnapshot(async () => { if (fail) throw new Error('db down'); return 'ok'; }, 30_000, () => t);
  await snap();
  fail = true;
  t = 60_000;
  expect(await snap()).toEqual({ value: 'ok', ageMs: 60_000 });
  await new Promise((r) => setTimeout(r, 0));
  t = 90_000;
  expect(await snap()).toEqual({ value: 'ok', ageMs: 90_000 });
});

test('the first scrape of a process waits for the read and sees its error', async () => {
  const snap = sharedSnapshot(async () => { throw new Error('db down'); }, 30_000);
  await expect(snap()).rejects.toThrow('db down');
});
