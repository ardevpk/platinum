// The large-reply budget's decisions (execReplyBudget.ts): a per-org share, a
// reservation before the run past the threshold, and every byte given back
// exactly once however the call ends.
import { beforeEach, expect, test } from 'bun:test';

const MiB = 1024 * 1024;
process.env.PT_EXEC_LARGE_REPLY_BUDGET_BYTES = String(512 * MiB); // share 256 MiB, reserve past 256 MiB
const b = await import('./execReplyBudget');
type Admission = import('./execReplyBudget').ReplyAdmission;

beforeEach(() => b.__resetExecReplyBudgetForTest());

test('one org never holds more than its share; another org still gets in', async () => {
  const mine = await b.acquireExecReply(200 * MiB, undefined, 'A');
  const refused = b.admitBeforeRun('A', 192 * MiB);
  expect(refused).toBeInstanceOf(b.ExecReplyBudgetExhausted);
  expect((refused as InstanceType<typeof b.ExecReplyBudgetExhausted>).ran).toBe(false);
  const other = b.admitBeforeRun('B', 192 * MiB);
  expect(other).not.toBeInstanceOf(b.ExecReplyBudgetExhausted);
  (other as Admission).done();
  mine();
  expect(b.execReplyBudgetStats().heldBytes).toBe(0);
});

test('under the threshold nothing is reserved: small calls never hold each other up', () => {
  const calls = Array.from({ length: 100 }, (_, i) => b.admitBeforeRun(`org${i % 3}`, 192 * MiB));
  for (const c of calls) expect((c as Admission).reserved).toBe(0);
  for (const c of calls) (c as Admission).done();
  expect(b.execReplyBudgetStats().heldBytes).toBe(0);
});

test('past the threshold the cap is reserved; the reply takes its size from it, the rest goes back, each once', async () => {
  const h = await b.acquireExecReply(250 * MiB, undefined, 'X');
  const h2 = await b.acquireExecReply(10 * MiB, undefined, 'Y'); // 260 in use: past 256
  const a = b.admitBeforeRun('A', 192 * MiB) as Admission;
  expect(a.reserved).toBe(192 * MiB);
  expect(b.execReplyBudgetStats().heldBytes).toBe(452 * MiB);
  // Another org cannot take what is reserved: 452 + 100 > 512.
  await expect(b.acquireExecReply(100 * MiB, AbortSignal.timeout(30), 'Z')).rejects.toBeInstanceOf(b.ExecReplyBudgetExhausted);
  const rel = await a.admit(64 * MiB);
  expect(b.execReplyBudgetStats().heldBytes).toBe(260 * MiB + 64 * MiB); // 128 MiB of the reservation went back
  a.done(); a.done();
  rel(); rel();
  expect(b.execReplyBudgetStats().heldBytes).toBe(260 * MiB);
  h(); h2();
  expect(b.execReplyBudgetStats().heldBytes).toBe(0);
  expect(b.execReplyOrgUse('A')).toBe(0);
});

test('a reservation the reply never used (a small reply, a failure) goes back with done()', async () => {
  const h = await b.acquireExecReply(256 * MiB + 1, undefined, 'X').catch(() => null);
  expect(h).toBeNull(); // over one org's share: refused outright
  const h1 = await b.acquireExecReply(200 * MiB, undefined, 'X');
  const h2 = await b.acquireExecReply(100 * MiB, undefined, 'Y');
  const a = b.admitBeforeRun('A', 100 * MiB) as Admission;
  expect(a.reserved).toBe(100 * MiB);
  a.done();
  expect(b.execReplyBudgetStats().heldBytes).toBe(300 * MiB);
  h1(); h2();
});
