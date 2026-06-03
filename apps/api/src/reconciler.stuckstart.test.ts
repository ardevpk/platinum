// Fence for the stuck-starting capacity-leak fix (2026-06-03). A sandbox whose
// start/resume command FAILED was left in 'starting' forever because the
// reconciler pinged the (nonexistent) guest, got host-unreachable, and skipped
// it — observed in prod as a 7-day 1c/768m leak. A failed lifecycle cmd is now
// authoritative: reap to failed-start + release capacity without pinging. Also
// guards that resize_boot is a tracked lifecycle op (so a stuck resize is reaped
// the same way) — defense-in-depth behind the synchronous recoverable-revert.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');

test('resize_boot is a tracked lifecycle op (stuck resizes get reaped)', () => {
  expect(/LIFECYCLE_OPS_SQL = sql`\([^)]*'sandbox\.resize_boot'[^)]*\)`/.test(SRC),
    "LIFECYCLE_OPS_SQL must include 'sandbox.resize_boot'").toBe(true);
});

test('a failed start/resume cmd reaps to failed-start WITHOUT relying on ping', () => {
  // The authoritative branch must exist BEFORE the ping call in reconcileStuckTransitions.
  const i = SRC.indexOf('async function reconcileStuckTransitions');
  expect(i).toBeGreaterThan(-1);
  const seg = SRC.slice(i, i + 3000);
  const failedBranch = seg.indexOf("cmd_status !== 'done'");
  const pingCall = seg.indexOf('pingInvm(');
  expect(failedBranch, 'must branch on a non-done (failed) driving cmd').toBeGreaterThan(-1);
  expect(pingCall, 'ping must still exist for the lost-stateUpdate (done) case').toBeGreaterThan(-1);
  expect(failedBranch < pingCall, 'the failed-cmd reap must run BEFORE (and instead of) the ping gate').toBe(true);
  // It must release capacity so the leak is closed.
  const branchSeg = seg.slice(failedBranch, pingCall);
  expect(branchSeg.includes('releaseCapacity('), 'the reap must release the leaked capacity').toBe(true);
  expect(/state\s*=\s*'failed-start'/.test(branchSeg) || branchSeg.includes("state='failed-start'"), 'reap to failed-start').toBe(true);
});

test('the authoritative reap is restricted to starting/resuming (a failed STOP still pings)', () => {
  const i = SRC.indexOf('async function reconcileStuckTransitions');
  const seg = SRC.slice(i, i + 3000);
  const branch = seg.slice(seg.indexOf("cmd_status !== 'done'") - 80, seg.indexOf("cmd_status !== 'done'") + 20);
  expect(/'starting'|'resuming'/.test(branch), 'authoritative reap gated on starting/resuming, not stopping').toBe(true);
});
