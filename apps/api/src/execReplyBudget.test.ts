// The bound on large replies streaming through one control-plane process
// (execReplyBudget.ts): decided before a command runs, never after; nothing is
// reserved, so any number of calls may run while it is not full; every stream
// counts once and goes back once, however it ends.
import { beforeEach, expect, test } from 'bun:test';

process.env.PT_EXEC_LARGE_STREAMS_MAX = '3';
const b = await import('./execReplyBudget');

beforeEach(() => b.__resetExecReplyBudgetForTest());

test('nothing is reserved before the run: 100 calls go ahead while fewer than the most are streaming', () => {
  const s1 = b.beginLargeStream();
  const s2 = b.beginLargeStream();
  const calls = Array.from({ length: 100 }, () => b.admitBeforeRun());
  expect(calls.filter((c) => c !== null)).toHaveLength(0);
  expect(b.execReplyBudgetStats()).toMatchObject({ activeStreams: 2, maxStreams: 3 });
  s1(); s2();
});

test('at the most streaming, a call is refused before it runs, naming the bound; it runs once one ends', () => {
  const streams = [b.beginLargeStream(), b.beginLargeStream(), b.beginLargeStream()];
  const refused = b.admitBeforeRun();
  expect(refused).toBeInstanceOf(b.ExecReplyBudgetExhausted);
  expect(refused!.ran).toBe(false);
  expect(refused!.message).toContain('streaming 3 exec replies over 16 MiB');
  expect(refused!.message).toContain('not run');
  streams[0]();
  expect(b.admitBeforeRun()).toBeNull();
  streams[1](); streams[2]();
});

test('a reply that turns out large past the bound still streams (never refused after the run); each release counts once', () => {
  const streams = [b.beginLargeStream(), b.beginLargeStream(), b.beginLargeStream(), b.beginLargeStream()];
  expect(b.execReplyBudgetStats()).toMatchObject({ activeStreams: 4, peakActive: 4, started: 4 });
  for (const s of streams) { s(); s(); }
  expect(b.execReplyBudgetStats().activeStreams).toBe(0);
});
