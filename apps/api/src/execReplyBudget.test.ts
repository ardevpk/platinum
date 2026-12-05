// The large-reply budget's decisions (execReplyBudget.ts): a reply is charged
// its real size when its frame says how large it is, never the org's cap; an
// org holds at most its share and at most 2 large replies held or waiting; a
// reply that does not fit blocks only its own org's line; every byte goes back
// exactly once.
import { beforeEach, expect, test } from 'bun:test';

const MiB = 1024 * 1024;
process.env.PT_EXEC_LARGE_REPLY_BUDGET_BYTES = String(512 * MiB); // share 256 MiB, 2 large replies per org
const b = await import('./execReplyBudget');
type Refusal = InstanceType<typeof b.ExecReplyBudgetExhausted>;

beforeEach(() => b.__resetExecReplyBudgetForTest());

/** Settled within `ms`, or 'pending'. */
const within = <T>(p: Promise<T>, ms = 100) =>
  Promise.race([p.then((v) => ({ v }), (e) => ({ e })), Bun.sleep(ms).then(() => 'pending' as const)]);

test('a reply over its org\'s share waits in its own org\'s line and never blocks another org', async () => {
  const a1 = await b.acquireExecReply(200 * MiB, undefined, 'A');
  const ctl = new AbortController();
  const a2 = b.acquireExecReply(100 * MiB, ctl.signal, 'A'); // 300 > A's 256: waits
  expect(await within(a2)).toBe('pending');
  // B's reply fits the budget and B's share: admitted now, not behind A's waiter.
  const got = await within(b.acquireExecReply(150 * MiB, undefined, 'B'));
  expect(typeof got === 'object' && 'v' in got).toBe(true);
  (got as { v: () => void }).v();
  a1(); // A's waiter fits now
  const a2r = await within(a2);
  expect(typeof a2r === 'object' && 'v' in a2r).toBe(true);
  (a2r as { v: () => void }).v();
  expect(b.execReplyBudgetStats().heldBytes).toBe(0);
});

test('nothing is charged before the run: 100 calls of an org go ahead while one of its large replies is held', async () => {
  const x = await b.acquireExecReply(200 * MiB, undefined, 'X');
  const y = await b.acquireExecReply(60 * MiB, undefined, 'Y');
  const a = await b.acquireExecReply(70 * MiB, undefined, 'A');
  const calls = Array.from({ length: 100 }, () => b.admitBeforeRun('A', 192 * MiB));
  expect(calls.filter((c) => c instanceof b.ExecReplyBudgetExhausted)).toHaveLength(0);
  expect(b.execReplyBudgetStats().heldBytes).toBe(330 * MiB);
  x(); y(); a();
});

test('an org with 2 large replies held or waiting is refused before running; another org is not', async () => {
  const a1 = await b.acquireExecReply(100 * MiB, undefined, 'A');
  const a2 = await b.acquireExecReply(100 * MiB, undefined, 'A');
  const refused = b.admitBeforeRun('A', 192 * MiB);
  expect(refused).toBeInstanceOf(b.ExecReplyBudgetExhausted);
  expect((refused as Refusal).ran).toBe(false);
  expect((refused as Refusal).message).toContain('held or waiting');
  expect(b.admitBeforeRun('B', 192 * MiB)).not.toBeInstanceOf(b.ExecReplyBudgetExhausted);
  a1();
  expect(b.admitBeforeRun('A', 192 * MiB)).not.toBeInstanceOf(b.ExecReplyBudgetExhausted);
  a2();
});

test('an org\'s line holds at most 2; past it a reply is refused at once, and the budget holds nothing after', async () => {
  const a1 = await b.acquireExecReply(100 * MiB, undefined, 'A');
  const a2 = await b.acquireExecReply(100 * MiB, undefined, 'A');
  const ctl = new AbortController();
  const w1 = b.acquireExecReply(20 * MiB, ctl.signal, 'A');
  const w2 = b.acquireExecReply(20 * MiB, ctl.signal, 'A');
  await expect(b.acquireExecReply(20 * MiB, ctl.signal, 'A')).rejects.toThrow('line full');
  ctl.abort();
  await expect(w1).rejects.toBeInstanceOf(b.ExecReplyBudgetExhausted);
  await expect(w2).rejects.toBeInstanceOf(b.ExecReplyBudgetExhausted);
  a1(); a1(); a2(); a2();
  expect(b.execReplyBudgetStats()).toMatchObject({ heldBytes: 0, waitingBytes: 0, waiters: 0 });
  expect(b.execReplyOrgUse('A')).toBe(0);
});

test('a full budget refuses before running; a reply larger than one org\'s share is refused outright', async () => {
  const x = await b.acquireExecReply(256 * MiB, undefined, 'X');
  const y = await b.acquireExecReply(250 * MiB, undefined, 'Y');
  expect(b.admitBeforeRun('A', 64 * MiB)).toBeInstanceOf(b.ExecReplyBudgetExhausted);
  x(); y();
  await expect(b.acquireExecReply(256 * MiB + 1, undefined, 'A')).rejects.toThrow('larger than the budget allows one organization');
});

test('an org\'s share grows to its own cap (never past the budget): one reply of its cap always fits', async () => {
  // Half the budget is 256 MiB here; an org allowed 300 MiB still gets one 300 MiB reply.
  expect(b.orgShareFor(300 * MiB)).toBe(300 * MiB);
  expect(b.orgShareFor(64 * MiB)).toBe(256 * MiB);
  expect(b.orgShareFor(4096 * MiB)).toBe(512 * MiB);
  const a = b.admitBeforeRun('A', 300 * MiB) as { admit: (n: number) => Promise<() => void> };
  const rel = await a.admit(300 * MiB);
  expect(b.execReplyBudgetStats().heldBytes).toBe(300 * MiB);
  rel();
  // An org with the default share is still held to half.
  await expect(b.acquireExecReply(300 * MiB, undefined, 'B')).rejects.toThrow('larger than the budget allows one organization');
});
