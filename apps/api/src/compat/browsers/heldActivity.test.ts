// An open CDP or live-view socket keeps a browser that ends on idle (a compat Kernel or Anchor
// session) in use (heldActivity.ts): it refreshes the activity time while open, records a refresh
// only once its write landed, re-asks whether the browser ends on idle once its answer expires, and
// stops when the socket closes. A browser made any other way, and a plumbing socket, keep the
// native contract. The process's beat lists what it holds, runs on its own chain beside the
// refresh work, and a process whose beat stops landing fences itself.

import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import {
  HELD_BATCH, HELD_EXPIRE_MS, HELD_FENCE_CODE, HELD_FENCE_MS, HELD_STALE_MS, HELD_STEP_TIMEOUT_MS,
  HELD_TOUCH_MS, IDLE_END_CACHE_MS, heldActivity, type HeldDeps, type HeldOpts, type HeldSocket,
} from './heldActivity';
import { fencedRefusal } from '../../browsers/liveRelay';
import type { SandboxProxyWSData } from '../../sandboxProxy';

const sock = (sbxId: string, plumbing = false): HeldSocket => ({ readyState: 1, data: { sbxId, plumbing } });
const everyOne = async (ids: string[]) => new Set(ids);
const only = (pred: (s: string) => boolean) => async (ids: string[]) => new Set(ids.filter(pred));

function make(over: Partial<HeldDeps> = {}, opts: HeldOpts = {}) {
  const touched: string[] = [];
  const h = heldActivity({ endsOnIdle: everyOne, touch: async (ids) => { touched.push(...ids); return ids; }, ...over }, opts);
  return { h, touched };
}

/** A socket that records the close it is given. */
function closable(sbxId: string, closes: [string, number][], plumbing = false): HeldSocket {
  const ws: HeldSocket = {
    readyState: 1,
    data: { sbxId, plumbing },
    close: (code) => { closes.push([sbxId, code ?? 1005]); ws.readyState = 3; },
  };
  return ws;
}

// A clock the tests move: ticks are HELD_TOUCH_MS apart in production.
let now = 1_000_000;
const realNow = Date.now;
beforeEach(() => { now = 1_000_000; Date.now = () => now; });
afterEach(() => { Date.now = realNow; });
const later = async (fn: () => Promise<void>) => { now += HELD_TOUCH_MS; await fn(); };

// Minutes of virtual time, for the tests that hold a thousand sandboxes (bun's fake timers; the
// real setImmediate lets every promise chain settle between steps).
const flush = () => new Promise<void>((r) => setImmediate(r));
async function run(ms: number, step = 250) {
  for (let t = 0; t < ms; t += step) { jest.advanceTimersByTime(step); await flush(); await flush(); }
}
async function onFakeTimers(fn: () => Promise<void>) {
  Date.now = realNow;
  jest.useFakeTimers();
  try { await fn(); } finally { jest.useRealTimers(); }
}
const after = <T>(ms: number, v: T) => new Promise<T>((r) => setTimeout(() => r(v), ms));
const hang = () => new Promise<never>(() => {});

describe('heldActivity', () => {
  test('a pass every 15 s at most (Kernel ends a session after a minute idle)', () => {
    expect(HELD_TOUCH_MS).toBeLessThanOrEqual(15_000);
  });

  test('an open socket to an idle-ending browser is activity at open and on every pass, until it closes', async () => {
    const { h, touched } = make({ endsOnIdle: only((s) => s === 'sbx_kernel') });
    const a = sock('sbx_kernel');
    await h.hold(a);
    expect(touched).toEqual(['sbx_kernel']);
    await later(() => h.sweep());
    await later(() => h.sweep());
    expect(touched).toEqual(['sbx_kernel', 'sbx_kernel', 'sbx_kernel']);
    a.readyState = 3;
    await later(() => h.sweep());
    expect([touched.length, h.held.size]).toEqual([3, 0]);
    h.stop();
  });

  test('a refresh whose write failed is not recorded: the next pass writes again at once', async () => {
    let fail = true;
    const tries: string[] = [];
    const { h } = make({ touch: async (ids) => { tries.push(...ids); if (fail) throw new Error('database down'); return ids; } });
    await h.hold(sock('sbx_1'));
    await h.sweep();
    // Both attempts were made inside one gap window: a failed write records no debounce.
    expect(tries).toEqual(['sbx_1', 'sbx_1']);
    fail = false;
    await h.sweep();
    expect(tries.length).toBe(3);
    // A write that landed is recorded: the next pass inside the gap does not write again.
    await h.sweep();
    expect(tries.length).toBe(3);
    h.stop();
  });

  test('two sockets to one browser: one refresh per pass, until the last closes', async () => {
    const { h, touched } = make();
    const a = sock('sbx_1'); const b = sock('sbx_1');
    await h.hold(a); await h.hold(b);
    touched.length = 0;
    await later(() => h.sweep());
    expect(touched).toEqual(['sbx_1']);
    a.readyState = 3; await later(() => h.sweep());
    expect(touched).toEqual(['sbx_1', 'sbx_1']);
    b.readyState = 2; await later(() => h.sweep());
    expect([touched.length, h.held.size]).toEqual([2, 0]);
    h.stop();
  });

  test('a browser that does not end on idle, and a plumbing socket (x-pt-activity: none), are never refreshed', async () => {
    let asked = 0;
    const { h, touched } = make({ endsOnIdle: async () => { asked++; return new Set(); } });
    await h.hold(sock('sbx_native'));
    await h.hold(sock('sbx_native'));
    // A socket the control plane would open for its own use (a recorder reading a browser through
    // the proxy) says it is plumbing, and is never held.
    await h.hold(sock('sbx_kernel', true));
    await h.sweep();
    expect(touched).toEqual([]);
    expect(asked).toBe(1);
    h.stop();
  });

  test('a lookup that fails holds the socket only until a lookup answers: one that says "no" drops it', async () => {
    let answer: 'fail' | boolean = 'fail';
    const { h, touched } = make({
      endsOnIdle: async (ids) => { if (answer === 'fail') throw new Error('db blip'); return answer ? new Set(ids) : new Set(); },
    });
    await h.hold(sock('sbx_native'));
    expect([touched, h.held.size]).toEqual([['sbx_native'], 1]);
    // Still failing: still held (never ended in use), and asked again next pass (nothing cached).
    await later(() => h.sweep());
    expect([touched.length, h.held.size]).toEqual([2, 1]);
    answer = false;
    await later(() => h.sweep());
    expect([touched.length, h.held.size]).toEqual([2, 0]);
    h.stop();
  });

  test('a pass costs one lookup and one refresh statement per batch, however many sandboxes are held', async () => {
    const lookups: number[] = [];
    const touches: number[] = [];
    const { h } = make({
      endsOnIdle: async (ids) => { lookups.push(ids.length); return new Set(ids); },
      touch: async (ids) => { touches.push(ids.length); return ids; },
    });
    const ids = Array.from({ length: 2_500 }, (_, i) => `sbx_${i}`);
    await Promise.all(ids.map((id) => h.hold(sock(id))));
    lookups.length = 0; touches.length = 0;
    // Past the cache: every held sandbox is asked again, and every one is due a refresh.
    now += IDLE_END_CACHE_MS + 1;
    await h.sweep();
    expect(HELD_BATCH).toBe(1_000);
    expect(lookups).toEqual([1_000, 1_000, 500]);
    expect(touches).toEqual([1_000, 1_000, 500]);
    h.stop();
  });

  test('a row another transaction holds locked is skipped, not waited for: the rest are recorded, it is written next pass', async () => {
    let locked = true;
    const tries: string[][] = [];
    const { h } = make({ touch: async (ids) => { tries.push([...ids]); return ids.filter((s) => !(locked && s === 'sbx_stuck')); } });
    for (const id of ['sbx_stuck', 'sbx_a', 'sbx_b']) await h.hold(sock(id));
    tries.length = 0;
    // Inside the gap, only the one never written is due.
    await h.sweep();
    expect(tries).toEqual([['sbx_stuck']]);
    locked = false;
    await h.sweep();
    expect(tries).toEqual([['sbx_stuck'], ['sbx_stuck']]);
    await h.sweep();
    expect(tries.length).toBe(2);
    h.stop();
  });
});

describe('the registry beat', () => {
  test('a process beats the sandboxes it holds, within a second for a newly held one, and [] when it holds none', async () => {
    const beats: (string[] | 'all')[] = [];
    const { h } = make({ heartbeat: async (held) => { beats.push(held); } });
    h.start();
    await Promise.resolve();
    expect(beats).toEqual([[]]);
    now += 1_000;
    const a = sock('sbx_1');
    await h.hold(a);
    expect(beats.at(-1)).toEqual(['sbx_1']);
    a.readyState = 3;
    await later(() => h.tick());
    expect(beats.at(-1)).toEqual([]);
    h.stop();
  });

  test('a beat that hangs gives up after its timeout: the tick ends, and the next one runs', async () => {
    Date.now = realNow;
    let beats = 0;
    const h = heldActivity({ endsOnIdle: everyOne, touch: async (ids) => ids, heartbeat: () => { beats++; return new Promise(() => {}); } }, { stepTimeoutMs: 20 });
    await h.hold(sock('sbx_1'));
    await h.tick();
    await h.tick();
    expect(beats).toBe(3);
    h.stop();
  });

  test('1,000 held and a slow but working database (2.9 s a statement): a beat lands every 15 s and nothing is fenced', async () => {
    // One id per statement too: a refresh pass then takes 1,000 statements of 2.9 s (48 min);
    // the beat does not wait for it.
    for (const batch of [HELD_BATCH, 1]) {
      await onFakeTimers(async () => {
        const landed: number[] = [];
        const closes: [string, number][] = [];
        const fences: number[] = [];
        let touches = 0;
        const h = heldActivity({
          endsOnIdle: (ids) => after(2_900, new Set(ids)),
          touch: (ids) => { touches++; return after(2_900, ids); },
          heartbeat: () => after(2_900, undefined).then(() => { landed.push(Date.now()); }),
          onFence: (n) => { fences.push(n); },
        }, { batch });
        h.start();
        const holds = Array.from({ length: 1_000 }, (_, i) => h.hold(closable(`sbx_k${i}`, closes)));
        // 100 ms steps: a 2.9 s answer and its 3 s timeout never fall in the same step.
        await run(10_000, 100);
        await Promise.all(holds);
        landed.length = 0;
        await run(10 * 60_000, 100);
        const gaps = landed.slice(1).map((t, i) => t - landed[i]);
        expect(landed.length).toBeGreaterThanOrEqual(39);
        expect(Math.max(...gaps)).toBeLessThanOrEqual(HELD_TOUCH_MS);
        expect([fences, closes.length, h.held.size]).toEqual([[], 0, 1_000]);
        expect(touches).toBeGreaterThan(batch === 1 ? 150 : 30);
        h.stop();
      });
    }
  });

  test('1,000 held and a database that hangs every statement: the fence fires within 2 min + one beat interval, and the passes stop asking', async () => {
    await onFakeTimers(async () => {
      let down = false;
      const calls = { lookup: 0, touch: 0 };
      const fences: [number, number, number][] = [];
      const closes: [string, number][] = [];
      const h = heldActivity({
        endsOnIdle: (ids) => { calls.lookup++; return down ? hang() : Promise.resolve(new Set(ids)); },
        touch: (ids) => { calls.touch++; return down ? hang() : Promise.resolve(ids); },
        heartbeat: () => (down ? hang() : Promise.resolve()),
        onFence: (n, since) => { fences.push([n, since, Date.now()]); },
      });
      h.start();
      const holds = Array.from({ length: 1_000 }, (_, i) => h.hold(closable(`sbx_k${i}`, closes)));
      await run(2_000);
      await Promise.all(holds);
      await run(HELD_TOUCH_MS);
      down = true;
      const t0 = Date.now();
      const asked = calls.lookup + calls.touch;
      const bound = HELD_FENCE_MS + HELD_TOUCH_MS + HELD_STEP_TIMEOUT_MS;
      await run(bound);
      expect(fences.length).toBe(1);
      const [closed, since, at] = fences[0];
      expect(closed).toBe(1_000);
      expect(since).toBeLessThanOrEqual(bound);
      expect(at - t0).toBeLessThanOrEqual(bound);
      expect(closes.length).toBe(1_000);
      expect(closes.every(([, code]) => code === HELD_FENCE_CODE)).toBe(true);
      // Only the pass under way when the beat first failed asked: the rest waited out nothing.
      expect(calls.lookup + calls.touch - asked).toBeLessThanOrEqual(1);
      expect(h.stats.quietPasses).toBeGreaterThanOrEqual(6);
      h.stop();
    });
  });
});

describe('coalesced beats', () => {
  test('a burst of newly held sandboxes costs one beat, not one each (a beat carries up to 5,000 ids)', async () => {
    Date.now = realNow;
    const beats: (string[] | 'all')[] = [];
    const { h } = make({ heartbeat: async (held) => { beats.push(held); } }, { coalesceMs: 200 });
    h.start();
    await Promise.resolve();
    const ids = Array.from({ length: 50 }, (_, i) => `sbx_${i}`);
    await Promise.all(ids.map((id) => h.hold(sock(id))));
    expect(beats.length).toBe(2);
    expect((beats[1] as string[]).sort()).toEqual([...ids].sort());
    h.stop();
  });

  test('beats asked for one after another are at least the window apart, and each carries the new sandbox', async () => {
    Date.now = realNow;
    const at: number[] = [];
    const beats: (string[] | 'all')[] = [];
    const { h } = make({ heartbeat: async (held) => { at.push(realNow()); beats.push(held); } }, { coalesceMs: 150 });
    h.start();
    await Promise.resolve();
    await h.hold(sock('sbx_a'));
    await h.hold(sock('sbx_b'));
    expect(beats.length).toBe(3);
    expect(beats[2]).toEqual(['sbx_a', 'sbx_b']);
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(145);
    expect(at[2] - at[1]).toBeGreaterThanOrEqual(145);
    h.stop();
  });
});

describe('a graceful shutdown', () => {
  test('a beat still pending at a graceful shutdown is never sent after the row was retired', async () => {
    Date.now = realNow;
    const events: string[] = [];
    const { h } = make({
      heartbeat: async () => { events.push('beat'); },
      dropBeat: async () => { events.push('drop'); },
    }, { coalesceMs: 100 });
    h.start();
    await Promise.resolve();
    const pending = h.hold(sock('sbx_a'));
    await h.drop();
    await pending;
    expect(events).toEqual(['beat', 'drop']);
  });

  test('a beat already sent when the shutdown starts is waited for before the row is retired', async () => {
    Date.now = realNow;
    const events: string[] = [];
    const { h } = make({
      heartbeat: () => { events.push('sent'); return after(50, undefined).then(() => { events.push('committed'); }); },
      dropBeat: async () => { events.push('retired'); },
    }, { stepTimeoutMs: 500 });
    h.start();
    await h.drop();
    expect(events).toEqual(['sent', 'committed', 'retired']);
  });

  test('a beat that never answers delays the shutdown by one step timeout at most, then the row is retired', async () => {
    Date.now = realNow;
    const events: string[] = [];
    const { h } = make({
      heartbeat: () => { events.push('sent'); return hang(); },
      dropBeat: async () => { events.push('retired'); },
    }, { stepTimeoutMs: 60 });
    h.start();
    const t0 = realNow();
    await h.drop();
    expect(events).toEqual(['sent', 'retired']);
    expect(realNow() - t0).toBeLessThan(500);
  });
});

describe('the self-fence', () => {
  test('the fence comes well before a silent process stops protecting what it holds', () => {
    expect(HELD_FENCE_MS).toBeGreaterThan(HELD_STALE_MS);
    expect(HELD_FENCE_MS + HELD_TOUCH_MS + HELD_STEP_TIMEOUT_MS).toBeLessThan(HELD_EXPIRE_MS / 2);
    expect([1012, 1013]).toContain(HELD_FENCE_CODE);
  });

  test('beats failing for 2 min close the held sockets (native and plumbing ones untouched); once a beat lands, nothing more is closed', async () => {
    let failing = false;
    const closes: [string, number][] = [];
    const fences: [number, number][] = [];
    const { h } = make({
      endsOnIdle: only((s) => s.startsWith('sbx_k')),
      heartbeat: async () => { if (failing) throw new Error('pgbouncer unreachable'); },
      onFence: (closed, since) => { fences.push([closed, since]); },
    }, { coalesceMs: 0 });
    h.start();
    const kernelA = closable('sbx_kA', closes);
    const kernelB = closable('sbx_kB', closes);
    const native = closable('sbx_native', closes);
    const plumbing = closable('sbx_kA', closes, true);
    for (const ws of [kernelA, kernelB, native, plumbing]) await h.hold(ws);
    expect([...h.held.keys()].sort()).toEqual(['sbx_kA', 'sbx_kB']);
    failing = true;
    // Relaying needs no database: until the fence, the sockets keep working.
    for (let t = HELD_TOUCH_MS; t < HELD_FENCE_MS; t += HELD_TOUCH_MS) await later(() => h.tick());
    expect(closes).toEqual([]);
    await later(() => h.tick());
    expect(closes.sort()).toEqual([['sbx_kA', HELD_FENCE_CODE], ['sbx_kB', HELD_FENCE_CODE]]);
    expect(fences.length).toBe(1);
    expect(fences[0][0]).toBe(2);
    expect(fences[0][1]).toBeGreaterThanOrEqual(HELD_FENCE_MS);
    expect(h.held.size).toBe(0);
    expect([native.readyState, plumbing.readyState]).toEqual([1, 1]);
    expect(h.stats.fenced).toBe(2);
    // Still failing: a socket that arrives now is fenced on the next tick too.
    const kernelC = closable('sbx_kC', closes);
    await h.hold(kernelC);
    await later(() => h.tick());
    expect(closes.at(-1)).toEqual(['sbx_kC', HELD_FENCE_CODE]);
    // The beat recovers: the next socket is held and kept, tick after tick.
    failing = false;
    const kernelD = closable('sbx_kD', closes);
    await h.hold(kernelD);
    const before = closes.length;
    for (let i = 0; i < 12; i++) await later(() => h.tick());
    expect(closes.length).toBe(before);
    expect(kernelD.readyState).toBe(1);
    expect([...h.held.keys()]).toEqual(['sbx_kD']);
    expect(fences.length).toBe(2);
    h.stop();
  });

  test('a native browser\'s socket opened while its lookup cannot answer is held as unknown, so fenced with the rest', async () => {
    let lookups: 'fail' | 'ok' = 'ok';
    let failing = false;
    const closes: [string, number][] = [];
    const { h } = make({
      endsOnIdle: async (ids) => { if (lookups === 'fail') throw new Error('db down'); return new Set(ids.filter((s) => s.startsWith('sbx_k'))); },
      heartbeat: async () => { if (failing) throw new Error('db down'); },
    }, { coalesceMs: 0 });
    h.start();
    lookups = 'fail';
    const native = closable('sbx_native', closes);
    await h.hold(native);
    expect(h.held.has('sbx_native')).toBe(true);
    failing = true;
    for (let t = 0; t < HELD_FENCE_MS; t += HELD_TOUCH_MS) await later(() => h.tick());
    expect(closes).toEqual([['sbx_native', HELD_FENCE_CODE]]);
    h.stop();
  });

  test('a beat that keeps landing never fences, however long the sockets stay open', async () => {
    const closes: [string, number][] = [];
    const { h } = make({ heartbeat: async () => {} }, { coalesceMs: 0 });
    h.start();
    await h.hold(closable('sbx_k', closes));
    for (let i = 0; i < 40; i++) await later(() => h.tick());
    expect(closes).toEqual([]);
    expect(h.held.size).toBe(1);
    h.stop();
  });

  test('a process that never beat (a script that imports the relay) is never fenced', () => {
    const { h } = make({ heartbeat: async () => {} });
    now += 60 * 60_000;
    expect(h.fenced()).toBe(false);
    expect(h.refuses('sbx_k')).toBe(false);
  });

  test('fenced, a new CDP or live connection is refused with 503 unless its browser is known not to end on idle', async () => {
    let failing = false;
    const { h } = make({
      endsOnIdle: only((s) => s.startsWith('sbx_k')),
      heartbeat: async () => { if (failing) throw new Error('db down'); },
    }, { coalesceMs: 0 });
    h.start();
    await h.hold(sock('sbx_native'));
    const data = (sbxId: string, plumbing = false) => ({ sbxId, plumbing }) as unknown as SandboxProxyWSData;
    expect(fencedRefusal(data('sbx_k1'), h)).toBeNull();
    failing = true;
    for (let t = 0; t < HELD_FENCE_MS; t += HELD_TOUCH_MS) await later(() => h.tick());
    expect(h.fenced()).toBe(true);
    const r = fencedRefusal(data('sbx_k1'), h)!;
    expect(r.status).toBe(503);
    expect(r.headers.get('retry-after')).toBe('1');
    expect(((await r.json()) as { error: string }).error).toBe('control_plane_fenced');
    // Never answered: it may be a Kernel or Anchor session, so refused too.
    expect(fencedRefusal(data('sbx_unknown'), h)?.status).toBe(503);
    // Known not to end on idle, or plumbing: never refused.
    expect(fencedRefusal(data('sbx_native'), h)).toBeNull();
    expect(fencedRefusal(data('sbx_k1', true), h)).toBeNull();
    failing = false;
    await later(() => h.tick());
    expect(fencedRefusal(data('sbx_k1'), h)).toBeNull();
    expect(h.stats.refused).toBe(2);
    h.stop();
  });
});

test('the live relay holds every CDP and live-view socket it tracks, and a fenced process refuses new ones on both upgrade paths', async () => {
  const src = await Bun.file(new URL('../../browsers/liveRelay.ts', import.meta.url)).text();
  const track = src.slice(src.indexOf('function track(ws: Ws)'), src.indexOf('function track(ws: Ws)') + 200);
  expect(track).toContain('idleEndHold.hold(ws)');
  expect(src).toContain('endsOnIdle: sandboxesEndingOnIdle, touch: touchHeld, heartbeat: writeHeldBeat, dropBeat: dropHeldBeat,');
  // A fence is logged and reported (the alert key is the metric).
  const fence = src.slice(src.indexOf('onFence:'), src.indexOf('onFence:') + 500);
  expect(fence).toContain('console.warn(');
  expect(fence).toContain("captureMessage('compat held-socket beat not landing: sockets fenced'");
  // tagCdpSocket answers the refusal before it tags anything.
  const tag = src.slice(src.indexOf('export async function tagCdpSocket'), src.indexOf('export async function tagCdpSocket') + 600);
  expect(tag.indexOf('fencedRefusal(data)')).toBeGreaterThan(0);
  expect(tag.indexOf('fencedRefusal(data)')).toBeLessThan(tag.indexOf('if (link) {'));
  const server = await Bun.file(new URL('../../server.ts', import.meta.url)).text();
  expect(server.split('const fenced = await tagCdpSocket(').length - 1).toBe(2);
  expect(server.split('if (fenced) { r.data.release?.(); return fenced; }').length - 1).toBe(2);
  expect(server).not.toMatch(/\n\s*await tagCdpSocket\(/);
  // Every API process beats from boot, and retires its beat on a graceful shutdown.
  expect(server).toContain('idleEndHold.start();');
  expect(server).toContain('await idleEndHold.drop();');
  // The beat goes through the pool reserved for timer loops, never behind request traffic.
  const held = await Bun.file(new URL('./heldActivity.ts', import.meta.url)).text();
  const write = held.slice(held.indexOf('export async function writeHeldBeat'), held.indexOf('export async function dropHeldBeat'));
  expect(write).toContain('dbControl.execute(');
  expect(write).toContain("WHERE (region_state.value ->> 'gone') IS NULL");
});
