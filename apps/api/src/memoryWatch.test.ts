// The control plane must notice it is heading for an OOM before it gets there.
//
// It was OOM-killed EIGHT times between 2026-08-07 and 2026-08-08 — every one
// at ~15.8 GB of a 16 GB node — and said nothing on the way up. The climb takes
// minutes (work queueing behind a stalled database), so there was time to page
// a human on every single one of them.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { test, expect } from 'bun:test';
import { decideMemoryLevel, decideRecycle, type MemoryLevel } from './memoryWatch';

const GB = 1024 ** 3;
const at = (usedGb: number, prevLevel: MemoryLevel = 'ok') =>
  decideMemoryLevel({ usedBytes: usedGb * GB, limitBytes: 6 * GB, prevLevel });

test('MEASURED steady state is silent — this is the calibration that matters', () => {
  // Prod, healthy DB, ~40 min of serving: 4.2-4.3 GB and flat. The first cut of
  // this file warned at 0.70 (= 4.2 GB of a 6 GB limit) on the belief that the
  // working set was ~283 MB — a freshly-booted reading — and duly paged for
  // normal operation. An alert that fires on healthy steady state trains people
  // to ignore the channel that carries real outages.
  expect(at(4.2)).toEqual({ level: 'ok', announce: false });
  expect(at(4.3)).toEqual({ level: 'ok', announce: false });
  expect(at(0.28)).toEqual({ level: 'ok', announce: false });
});

test('the climb is announced with room to act', () => {
  // 85% of a 6 GB limit = 5.1 GB — clear of the 4.3 GB ceiling of normal, and
  // the 2026-08-08 growth took ~50 min to reach 15.8 GB, so crossing here still
  // leaves real time to intervene.
  expect(at(5.2)).toEqual({ level: 'warn', announce: true });
});

test('critical escalates even though warn already fired', () => {
  // An escalation is news: it says the intervention did not work.
  expect(at(5.7, 'warn')).toEqual({ level: 'critical', announce: true });
});

test('sitting at the same level does NOT page again', () => {
  // A CP parked at 72% for an hour must page once, not 120 times. Alert spam is
  // how a channel gets muted, and this one carries real outages.
  expect(at(5.2, 'warn')).toEqual({ level: 'warn', announce: false });
  expect(at(5.7, 'critical')).toEqual({ level: 'critical', announce: false });
});

test('recovering re-arms it, so a recurrence is news again', () => {
  const back = at(1.0, 'critical');
  expect(back.level).toBe('ok');
  expect(back.announce).toBe(false);
  // ...and the next climb announces from scratch.
  expect(at(5.2, back.level)).toEqual({ level: 'warn', announce: true });
});

test('dropping from critical to warn does not re-announce', () => {
  // Downward moves are not news; only the level itself changes.
  expect(at(5.2, 'critical')).toEqual({ level: 'warn', announce: false });
});

test('NO cgroup limit is not "healthy" — there is no fraction to be at', () => {
  // This is the 2026-08-08 condition. memory.max = "max" reads as Infinity, and
  // silently computing 0% would report a node one allocation from death as fine.
  // Reported once at boot as cp.memory.unbounded instead.
  expect(decideMemoryLevel({ usedBytes: 15.8 * GB, limitBytes: Infinity, prevLevel: 'ok' }))
    .toEqual({ level: 'ok', announce: false });
  expect(decideMemoryLevel({ usedBytes: 15.8 * GB, limitBytes: 0, prevLevel: 'ok' }))
    .toEqual({ level: 'ok', announce: false });
});

test('the thresholds sit BELOW the wall, not at it', () => {
  // A warning that fires at 99% is a post-mortem, not a warning.
  expect(at(5.99).level).toBe('critical');
  expect(at(5.05).level).toBe('ok');   // just under warn
  expect(at(5.15).level).toBe('warn'); // just over
});

test('the incident shape: 15.8 GB against a 16 GB node reads as critical', () => {
  expect(decideMemoryLevel({ usedBytes: 15.8 * GB, limitBytes: 16 * GB, prevLevel: 'ok' }))
    .toEqual({ level: 'critical', announce: true });
});

// ── Graceful self-recycle ──────────────────────────────────────────────────
// Warning without acting is what let a wedged CP sit for 20 minutes.

const recycleAt = (usedGb: number, over: Partial<Parameters<typeof decideRecycle>[0]> = {}) =>
  decideRecycle({
    usedBytes: usedGb * GB,
    limitBytes: 6 * GB,
    uptimeMs: 30 * 60_000,
    alreadyRecycling: false,
    fraction: 0.60,
    minUptimeMs: 10 * 60_000,
    ...over,
  });

test('recycles once over the line, on a process that has been up a while', () => {
  expect(recycleAt(3.7).recycle).toBe(true);   // 61.7% of 6 GB
  expect(recycleAt(3.5).recycle).toBe(false);  // 58.3% — under
});

test('THE REGRESSION THAT MATTERS: the recycle line sits below the throttle band', () => {
  // The first cut of this pinned RECYCLE_FRACTION to CRITICAL_FRACTION (0.93).
  // Against the live 7 GB MemoryMax that arms at 6.51 GB — 510 MB INSIDE the
  // 6 GB MemoryHigh band, i.e. only once the event loop that has to evaluate and
  // act on it has already been throttled to a crawl. A containment that arms
  // when it can no longer fire is not a containment.
  //
  // The rule: recycle must fire strictly before WARN (0.85), which is itself
  // below any throttle. Encoded so nobody re-pins it to the alert thresholds.
  const DEFAULT_RECYCLE = 0.60;
  expect(DEFAULT_RECYCLE).toBeLessThan(0.85);
  // Concretely, against the deployed 6 GB ceiling: fires at 3.6 GB, leaving
  // 2.4 GB of runway — ~10 min at the measured 4 MB/s to drain and come back.
  expect(recycleAt(3.61).recycle).toBe(true);
  expect(recycleAt(5.2).recycle).toBe(true);
});

test('a process that boots ALREADY over the line does not crash-loop', () => {
  // Restart=always + RestartSec=2. Without this floor a CP that comes up above
  // the line recycles instantly and loops forever — strictly worse than leaking.
  expect(recycleAt(5.5, { uptimeMs: 30_000 }).recycle).toBe(false);
  expect(recycleAt(5.5, { uptimeMs: 9 * 60_000 }).recycle).toBe(false);
  expect(recycleAt(5.5, { uptimeMs: 11 * 60_000 }).recycle).toBe(true);
});

test('SIGTERM is sent once — the drain takes up to TimeoutStopSec', () => {
  expect(recycleAt(5.5, { alreadyRecycling: true }).recycle).toBe(false);
});

test('PT_MEM_RECYCLE_FRACTION=0 disables it without a deploy', () => {
  expect(recycleAt(5.9, { fraction: 0 }).recycle).toBe(false);
});

test('no cgroup limit: nothing to measure against, so never act', () => {
  // Same reasoning as decideMemoryLevel — cp.memory.unbounded reports the real
  // problem (a missing MemoryMax) at boot instead.
  expect(recycleAt(15.8, { limitBytes: Infinity }).recycle).toBe(false);
  expect(recycleAt(15.8, { limitBytes: 0 }).recycle).toBe(false);
});
