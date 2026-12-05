// Stream slots for large exec replies (execReplyBudget.ts): taken atomically
// when a large reply starts, never before a command runs; past the bound a
// reply waits in line until its call's deadline; while another org waits, an
// org holds at most its share (a quarter), and alone it may use them all.
import { beforeEach, expect, test } from 'bun:test';

process.env.PT_EXEC_LARGE_STREAMS_MAX = '8'; // share: 2
const b = await import('./execReplyBudget');

beforeEach(() => b.__resetExecReplyBudgetForTest());

const settled = <T>(p: Promise<T>, ms = 30) =>
  Promise.race([p.then(() => 'granted', () => 'refused'), Bun.sleep(ms).then(() => 'waiting')]);

test('many replies starting at once never pass the bound; the rest wait in line and start as slots free', async () => {
  const all = Array.from({ length: 20 }, () => b.acquireLargeStream('A'));
  const states = await Promise.all(all.map((p) => settled(p)));
  expect(states.filter((s) => s === 'granted')).toHaveLength(8);
  expect(states.filter((s) => s === 'waiting')).toHaveLength(12);
  expect(b.execReplyBudgetStats()).toMatchObject({ activeStreams: 8, peakActive: 8, waiting: 12 });
  // Release them as they come: every one is granted, never more than 8 at once.
  for (const p of all) (await p)();
  expect(b.execReplyBudgetStats()).toMatchObject({ activeStreams: 0, peakActive: 8, waiting: 0, started: 20 });
});

test('one org alone may use every slot; while another org waits, it gets no more than its share', async () => {
  const a = await Promise.all(Array.from({ length: 8 }, () => b.acquireLargeStream('A')));
  const aMore = b.acquireLargeStream('A');      // A waits first...
  const bWaits = b.acquireLargeStream('B');     // ...then B
  expect(await settled(aMore)).toBe('waiting');
  a[0]();                                       // a slot frees: B's, not A's (A holds 7, past its share 2)
  expect(await settled(bWaits)).toBe('granted');
  expect(await settled(aMore)).toBe('waiting');
  expect(b.execReplyOrgStreams('B')).toBe(1);
  // While B has nothing more waiting, A may take slots again.
  a[1]();
  expect(await settled(aMore)).toBe('granted');
  for (const r of a) r();
  (await bWaits)();
  (await aMore)();
  expect(b.execReplyBudgetStats().activeStreams).toBe(0);
});

test('a reply that finds no slot before its call\'s deadline is refused, saying the command ran', async () => {
  const held = await Promise.all(Array.from({ length: 8 }, () => b.acquireLargeStream('A')));
  const ctl = new AbortController();
  const late = b.acquireLargeStream('B', ctl.signal);
  ctl.abort();
  const e = await late.then(() => null, (err) => err);
  expect(e).toBeInstanceOf(b.ExecReplyBudgetExhausted);
  expect(e.ran).toBe(true);
  expect(e.message).toContain('the command ran');
  expect(b.execReplyBudgetStats()).toMatchObject({ waiting: 0, timedOut: 1 });
  for (const r of held) { r(); r(); }
  expect(b.execReplyBudgetStats().activeStreams).toBe(0);
});
