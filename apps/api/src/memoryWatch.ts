// Self-watch on the control plane's own memory.
//
// Between 2026-08-07 and 2026-08-08 this process was OOM-killed EIGHT times,
// every one at ~15.8 GB of a 16 GB node, and nobody was told. The kernel's
// global OOM killer took the whole box with it: sshd could not fork a session
// while the box still answered ping, so recovery needed a Scaleway power-cycle.
// The first anyone knew was a customer reporting a bricked session.
//
// Three things now stand between us and that. The systemd unit carries
// MemoryMax, so the CGROUP killer takes this unit alone and systemd restarts it
// — the node survives regardless. That is containment. This file is the
// WARNING: the growth is not instant (minutes), so there is time to page a
// human while the CP is still serving, and time to see WHICH way it is
// climbing. And as of 2026-08-09 it is also the ACTOR: at `critical` it drains
// itself gracefully rather than waiting to be SIGKILLed (see maybeRecycle).
//
// WHAT DRIVES THE GROWTH — corrected 2026-08-09, measured, supersedes the
// earlier "work queueing behind a stalled database" reading:
// it is LOAD-driven and NATIVE. Watched live from 0.29 -> 5.03 GB in ~20 min
// (~4 MB/s) while heapUsed stayed FLAT at 0.57 GB; the growth sat in four
// [anon] arenas of exactly 1 GiB, re-sampled 58 s apart at the SAME addresses
// (one grew +177 MB in that window). Those are the native allocator's arenas,
// not the JS heap (that shows separately as [anon:WKFastMalloc], 211 MB).
// Idle, the same binary is flat at 0.17-0.24 GB for 15+ min.
// It is NOT the database: throughout the climb inFlight was 0-1 and
// pg_stat_activity showed ZERO application queries running — the pool reported
// a 69 s acquire against an IDLE server because the event loop was stalled, not
// because connections were scarce. Pool saturation is DOWNSTREAM of this.
//
// ALERTS on the cgroup, because that is the number the kernel kills on, and it
// counts the buffers, sockets and pending request bodies that made up the
// 15.8 GB. REPORTS the heap alongside it, because the cgroup alone cannot tell
// a leak from freed-but-unreturned pages — see readHeap().

import { capabilityLost } from './capabilityLoss';

/** Set by server.ts so the memory sample can report queue depth beside it. */
let inFlightProbe: (() => { now: number; peak: number }) | null = null;
export function registerInFlightProbe(fn: () => { now: number; peak: number }): void {
  inFlightProbe = fn;
}

const CGROUP_ROOT = '/sys/fs/cgroup';

/**
 * Thresholds are calibrated against MEASURED steady state, not a guess.
 *
 * The first cut of this file used 0.70/0.85 on the belief that the CP's working
 * set was ~283 MB. That number came from a freshly-booted process. Measured on
 * prod after ~40 minutes of serving, with a healthy database, it settles at
 * 4.2-4.3 GB and then goes FLAT (4338 → 4329 → 4316 → 4340 MB over a minute).
 * So 0.70 of a 6 GB limit sat directly on normal operation and paged for it.
 *
 * An alert that fires on healthy steady state is worse than no alert: it trains
 * people to ignore the one channel that carries real outages. Thresholds are
 * now set as a multiple of observed steady state, so the gap between "normal"
 * and "someone should look" is real. 15.8 GB — the eight OOM kills — is ~4x
 * steady state and still trips both.
 */
const WARN_FRACTION = 0.85;
/** By here it is going to be killed unless something changes. */
const CRITICAL_FRACTION = 0.93;

export type MemoryLevel = 'ok' | 'warn' | 'critical';

/**
 * Which level does this reading deserve, and is it worth saying out loud?
 *
 * Exported and pure because the alerting decision — not the reading — is what
 * has to be right. Announces only on an INCREASE in level, so a CP sitting at
 * 72% for an hour pages once rather than 120 times; dropping back to ok re-arms
 * it, so a genuine recurrence is always news. Same discipline as the alert-cron
 * re-notify gate (decideDeliveries), for the same reason.
 */
export function decideMemoryLevel(args: {
  usedBytes: number;
  limitBytes: number;
  prevLevel: MemoryLevel;
}): { level: MemoryLevel; announce: boolean } {
  const { usedBytes, limitBytes, prevLevel } = args;
  // No limit configured (limitBytes = 0 or Infinity for cgroup "max") means the
  // GLOBAL killer is what would fire — the 2026-08-08 shape exactly. There is
  // no fraction to compute, so stay quiet here and let the unit's MemoryMax be
  // the thing that is asserted; a missing limit is reported separately at boot.
  if (!Number.isFinite(limitBytes) || limitBytes <= 0) {
    return { level: 'ok', announce: false };
  }
  const frac = usedBytes / limitBytes;
  const level: MemoryLevel =
    frac >= CRITICAL_FRACTION ? 'critical' : frac >= WARN_FRACTION ? 'warn' : 'ok';
  const rank = { ok: 0, warn: 1, critical: 2 } as const;
  return { level, announce: rank[level] > rank[prevLevel] };
}

/**
 * GRACEFUL SELF-RECYCLE — the difference between a 2-second blip and a
 * 20-minute outage.
 *
 * THE FAILURE THIS EXISTS FOR (2026-08-09, measured on prod): the unit carried
 * MemoryHigh=6G alongside MemoryMax=7G. memory.high does not kill — it THROTTLES
 * the cgroup to force reclaim. This process leaks ANONYMOUS memory and the unit
 * sets MemorySwapMax=0, so there is nothing reclaimable and the reclaim can never
 * succeed. The kernel therefore stalled the process forever in the band between
 * the two limits: memory.events showed high=428418 throttle events and
 * oom_kill=0, /health answered 000, and the process NEVER died — so
 * Restart=always never fired. It took a manual `systemctl restart` to recover,
 * ~20 minutes after it stopped serving. Being OOM-killed would have been the
 * GOOD outcome.
 *
 * Recycling on our own terms is better than either. server.ts already traps
 * SIGTERM and drains properly (503 + Retry-After, finish in-flight, close WS
 * with 1012, exit), and systemd brings us back in RestartSec. So at `critical`
 * we send ourselves SIGTERM instead of waiting to be SIGKILLed mid-request.
 *
 * DELIBERATELY PINNED TO THE EXISTING CRITICAL THRESHOLD rather than a new
 * number. By `critical` this process is going to be killed anyway; exiting
 * cleanly is strictly better and needs no re-calibration argument. Even if the
 * leak diagnosis above turns out to be wrong, the worst case of this function is
 * "drained at 93% instead of SIGKILLed at 100%" — it can never be worse than
 * today.
 *
 * TWO GUARDS, both of which matter:
 *  - minUptimeMs: a process that boots ALREADY over the line would recycle
 *    instantly and crash-loop, which is far worse than the leak. Refusing to act
 *    for the first N minutes bounds recycles to at most one per N minutes, so
 *    the worst case degrades to the ordinary restart cadence rather than a loop.
 *  - alreadyRecycling: SIGTERM is sent once. The drain takes up to
 *    TimeoutStopSec; sampling again mid-drain must not fire a second one.
 *
 * Set PT_MEM_RECYCLE_FRACTION=0 to disable entirely without a deploy.
 */
export function decideRecycle(args: {
  usedBytes: number;
  limitBytes: number;
  uptimeMs: number;
  alreadyRecycling: boolean;
  fraction: number;
  minUptimeMs: number;
}): { recycle: boolean; reason: string } {
  const { usedBytes, limitBytes, uptimeMs, alreadyRecycling, fraction, minUptimeMs } = args;
  if (alreadyRecycling) return { recycle: false, reason: 'already draining' };
  if (!(fraction > 0)) return { recycle: false, reason: 'disabled (PT_MEM_RECYCLE_FRACTION=0)' };
  // No ceiling means the GLOBAL killer is what fires. Recycling here would be
  // guesswork against an unknown wall, and cp.memory.unbounded already reports
  // the real problem (a missing MemoryMax) at boot.
  if (!Number.isFinite(limitBytes) || limitBytes <= 0) {
    return { recycle: false, reason: 'no cgroup limit to measure against' };
  }
  if (uptimeMs < minUptimeMs) {
    return { recycle: false, reason: `uptime ${Math.round(uptimeMs / 1000)}s below the ${Math.round(minUptimeMs / 1000)}s floor` };
  }
  if (usedBytes / limitBytes < fraction) return { recycle: false, reason: 'below the recycle line' };
  return { recycle: true, reason: `${Math.round((usedBytes / limitBytes) * 100)}% of the cgroup limit` };
}

// MUST sit strictly BELOW MemoryHigh (or below ~0.6 of MemoryMax when MemoryHigh
// is unset). Pinning this to CRITICAL_FRACTION was wrong: against the live 7 GB
// limit that arms at 6.51 GB, which is 510 MB INSIDE the 6 GB throttle band — so
// the very loop that has to evaluate and act on it has already been throttled.
// A containment that only arms once it can no longer fire is not a containment.
const RECYCLE_FRACTION = Number(process.env.PT_MEM_RECYCLE_FRACTION ?? 0.60);
const RECYCLE_MIN_UPTIME_MS = Math.max(0, Number(process.env.PT_MEM_RECYCLE_MIN_UPTIME_MS ?? 10 * 60_000));

/** Read a cgroup v2 file as a number. `max` (no limit) reads as Infinity. */
async function readCgroupNumber(relPath: string): Promise<number | null> {
  try {
    const text = (await Bun.file(`${CGROUP_ROOT}/${relPath}`).text()).trim();
    if (text === 'max') return Infinity;
    const n = Number(text);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/**
 * This process's own cgroup path, from /proc/self/cgroup.
 *
 * Resolved at read time rather than assumed: the unit is templated by colour
 * (platinum-control-plane@blue/@green), so a hardcoded path would silently
 * measure nothing on whichever colour was not hardcoded — the classic shape of
 * a monitor that reports healthy because it is looking at the wrong thing.
 */
async function ownCgroupPath(): Promise<string | null> {
  try {
    const text = await Bun.file('/proc/self/cgroup').text();
    // cgroup v2: a single line "0::/system.slice/....service"
    const line = text.split('\n').find((l) => l.startsWith('0::'));
    return line ? line.slice(3).trim().replace(/^\//, '') : null;
  } catch {
    return null;
  }
}

export async function readOwnMemory(): Promise<{ usedBytes: number; limitBytes: number } | null> {
  const cg = await ownCgroupPath();
  if (!cg) return null;
  const [used, limit] = await Promise.all([
    readCgroupNumber(`${cg}/memory.current`),
    readCgroupNumber(`${cg}/memory.max`),
  ]);
  if (used === null || limit === null) return null;
  return { usedBytes: used, limitBytes: limit };
}

/**
 * Is the memory LIVE OBJECTS, or heap the runtime simply has not given back?
 *
 * These need opposite responses and we could not tell them apart. Measured on
 * prod, the CP climbs ~0.7 MB per request to a ~4.2 GB plateau; none of the
 * in-process caches explain that (rateLimit is bounded at 200k buckets with LRU
 * eviction; the proxy caches are keyed by sandbox — thousands of small entries).
 *
 * The cgroup counts RESIDENT PAGES, which includes heap the collector has freed
 * but the allocator has not returned to the kernel. So:
 *
 *   heapUsed ≈ rss   → live objects are genuinely retained: a real leak, hunt it
 *   heapUsed << rss  → freed-but-unreturned pages: the ceiling contains it and
 *                      the fix is allocation rate, not object lifetime
 *
 * One cheap call, reported on every sample. Without it, any conclusion about
 * "the CP leaks" is a guess — and the last guess (a 283 MB working set, taken
 * from a freshly-booted process) is what miscalibrated this file's thresholds.
 */
export function readHeap(): { heapUsed: number; heapTotal: number; external: number } {
  try {
    const m = process.memoryUsage();
    return { heapUsed: m.heapUsed ?? 0, heapTotal: m.heapTotal ?? 0, external: (m as any).external ?? 0 };
  } catch {
    return { heapUsed: 0, heapTotal: 0, external: 0 };
  }
}

const gb = (b: number) => (b / 1024 ** 3).toFixed(2) + ' GB';

let started = false;
let prevLevel: MemoryLevel = 'ok';
/** Latched once we have sent ourselves SIGTERM, so the drain is never re-triggered. */
let recycling = false;

/** Test-only: reset the announce + recycle latches. */
export function __resetMemoryWatch(): void { prevLevel = 'ok'; recycling = false; }

export function startMemoryWatch(): void {
  if (started) return;
  started = true;
  (async () => {
    const first = await readOwnMemory();
    if (!first) {
      // Not fatal — a dev box or a container without cgroup v2. Say so once
      // rather than looping silently, so "no memory alerts" is never mistaken
      // for "memory is fine".
      console.log('[mem] cgroup v2 memory accounting unavailable — self-watch disabled');
      return;
    }
    if (!Number.isFinite(first.limitBytes)) {
      // THE 2026-08-08 CONDITION, stated at boot. Without MemoryMax this
      // process can reach the node's limit and take sshd down with it, which
      // is what made a 13-minute outage need a power-cycle to end.
      capabilityLost(
        'cp.memory.unbounded',
        `this control plane has NO cgroup memory limit (memory.max = max), so if it grows it will ` +
          `exhaust the NODE and the kernel's global OOM killer will fire — taking sshd and caddy ` +
          `with it, which is how 2026-08-08 needed a power-cycle to recover. Set MemoryMax on ` +
          `platinum-control-plane@.service.`,
        { usedBytes: first.usedBytes },
      );
    } else {
      const h0 = readHeap();
      console.log(`[mem] self-watch on: ${gb(first.usedBytes)} rss of ${gb(first.limitBytes)} limit ` +
        `(heapUsed ${gb(h0.heapUsed)}, heapTotal ${gb(h0.heapTotal)})`);
    }
    while (true) {
      await Bun.sleep(30_000);
      const m = await readOwnMemory();
      if (!m) continue;
      const { level, announce } = decideMemoryLevel({ ...m, prevLevel });
      const heap = readHeap();
      // Sampled on every tick, not just on alert: the SHAPE of the divergence
      // over time is the evidence, and it is worthless if only captured once
      // things are already bad.
      // Queue depth beside memory, on the same line: the growth and the reason
      // for it are the same event, and correlating them after the fact across
      // two log streams is how the cause stayed unidentified for eight OOMs.
      const q = inFlightProbe?.() ?? { now: -1, peak: -1 };
      console.log(`[mem] rss=${gb(m.usedBytes)} heapUsed=${gb(heap.heapUsed)} ` +
        `heapTotal=${gb(heap.heapTotal)} external=${gb(heap.external)} ` +
        `inFlight=${q.now} peak=${q.peak} level=${level}`);
      if (announce) {
        capabilityLost(
          'cp.memory.pressure',
          `control plane memory at ${gb(m.usedBytes)} of its ${gb(m.limitBytes)} cgroup limit ` +
            `(${Math.round((m.usedBytes / m.limitBytes) * 100)}%), heapUsed ${gb(heap.heapUsed)}. ` +
            `At 'critical' this process drains itself and systemd restarts it; the node is not at ` +
            `risk. TRIAGE, in this order — (1) heapUsed vs rss on the [mem] lines: if heapUsed stays ` +
            `FLAT while rss climbs, the growth is NATIVE (allocator arenas), not JS objects, and no ` +
            `amount of JS-side queue bounding will fix it; (2) 'inFlight' on the same line: the ` +
            `2026-08-09 climb ran at inFlight=0-1 against a database with ZERO queries in ` +
            `pg_stat_activity, so a [pool:req]/[pool:ctl] SATURATED alert alongside this is a ` +
            `CONSEQUENCE of the stalled event loop, not the cause; (3) request volume — the growth is ` +
            `load-driven and stops dead when traffic drops. Do NOT start from the DB pool: that ` +
            `reading cost a full night of triage on 2026-08-08.`,
          { usedBytes: m.usedBytes, limitBytes: m.limitBytes, level,
            heapUsed: heap.heapUsed, heapTotal: heap.heapTotal, external: heap.external,
            inFlight: q.now, inFlightPeak: q.peak,
            // heapUsed close to rss = live objects (a real leak). heapUsed far
            // below rss = native memory the JS heap cannot see (the 2026-08-09
            // shape: 0.57 GB heap under a 5 GB rss).
            heapFractionOfRss: m.usedBytes ? +(heap.heapUsed / m.usedBytes).toFixed(3) : 0 },
        );
      }
      prevLevel = level;

      // ACT, don't just narrate. See decideRecycle for why this is pinned to
      // 'critical' and why the uptime floor is load-bearing.
      const r = decideRecycle({
        usedBytes: m.usedBytes,
        limitBytes: m.limitBytes,
        uptimeMs: process.uptime() * 1000,
        alreadyRecycling: recycling,
        fraction: RECYCLE_FRACTION,
        minUptimeMs: RECYCLE_MIN_UPTIME_MS,
      });
      if (r.recycle) {
        recycling = true;
        capabilityLost(
          'cp.memory.recycle',
          `control plane draining itself at ${gb(m.usedBytes)} (${r.reason}) rather than waiting to ` +
            `be killed. SIGTERM -> graceful drain (503 + Retry-After, in-flight finished, WS closed ` +
            `1012) -> systemd restart. This is containment for the native memory growth, NOT a fix: ` +
            `if you are seeing it repeatedly the leak is still there and the recycle cadence tells ` +
            `you how fast.`,
          { usedBytes: m.usedBytes, limitBytes: m.limitBytes,
            heapUsed: heap.heapUsed, uptimeSec: Math.round(process.uptime()) },
        );
        console.warn(`[mem] RECYCLING: ${gb(m.usedBytes)} of ${gb(m.limitBytes)} (${r.reason}) — sending self SIGTERM for a graceful drain`);
        // The same signal systemd would send. server.ts's handler owns the
        // drain; we do not call process.exit() here, or in-flight requests die.
        process.kill(process.pid, 'SIGTERM');
      }
    }
  })();
}
