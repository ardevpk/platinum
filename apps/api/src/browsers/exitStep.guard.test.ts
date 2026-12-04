// Source guards for browsers.answer_at_restore (service.ts):
// - every create's exit check goes through one function, exitStep, so a change to how an exit is
//   checked, moved or looked up (#4034's rotation, #4059's host lookup) reaches the path before the
//   answer and the path after it alike: applyProxy is called once in service.ts, inside exitStep;
// - a shutdown waits for the checks still running after their answer (server.ts gracefulShutdown);
// - the check after an early answer is capped below the guest's client hold, so a held client gets
//   the check's own 502, not the hold's 504.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = (p: string) => readFileSync(join(import.meta.dir, p), 'utf8');
const service = src('service.ts');

test('applyProxy is called once in service.ts, inside exitStep', () => {
  const calls = [...service.matchAll(/\bapplyProxy\(/g)].map((m) => m.index!);
  expect(calls.length).toBe(1);
  const fn = service.indexOf('async function exitStep(');
  expect(fn).toBeGreaterThan(-1);
  const end = service.indexOf('\n}\n', fn);
  expect(calls[0]).toBeGreaterThan(fn);
  expect(calls[0]).toBeLessThan(end);
  // Both paths use it: the check before the answer (setUpProxy) and the one after (checkThenRelease).
  for (const caller of ['async function setUpProxy(', 'async function checkThenRelease(']) {
    const at = service.indexOf(caller);
    expect(at).toBeGreaterThan(-1);
    expect(service.slice(at, service.indexOf('\n}\n', at))).toContain('exitStep(');
  }
});

test('a graceful shutdown waits for the exit checks still running after their answer', () => {
  const server = src('../server.ts');
  const fn = server.indexOf('async function gracefulShutdown(');
  expect(fn).toBeGreaterThan(-1);
  expect(server.slice(fn, server.indexOf('\n}\n', fn))).toContain('drainBrowserFinishes(');
});

test('the check after an early answer ends before the guest stops holding its clients', () => {
  const cap = Number(/EARLY_CHECK = \{ capMs: ([\d_]+) \}/.exec(service)?.[1]?.replace(/_/g, ''));
  const hold = Number(/PT_EXIT_HOLD_WAIT_MS \|\| (\d+)/.exec(src('guest/cdp-proxy.cjs'))?.[1]);
  expect(cap).toBeGreaterThan(0);
  expect(hold).toBeGreaterThan(0);
  // The refusal is written within the cap plus one exec (10 s at most, ms in practice).
  expect(cap).toBeLessThan(hold);
});
