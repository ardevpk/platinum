// An open CDP or live-view socket keeps a browser that ends on idle (a compat Kernel or Anchor
// session) in use (heldActivity.ts): it refreshes the activity time while open, records a refresh
// only once its write landed, re-asks whether the browser ends on idle on every pass, and stops
// when the socket closes. A browser made any other way, and a plumbing socket, keep the native
// contract.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  HELD_EXPIRE_MS, HELD_FENCE_CODE, HELD_FENCE_MS, HELD_STALE_MS, HELD_TOUCH_MS, heldActivity,
  type HeldDeps, type HeldOpts, type HeldSocket,
} from './heldActivity';

const sock = (sbxId: string, plumbing = false): HeldSocket => ({ readyState: 1, data: { sbxId, plumbing } });

function make(over: Partial<HeldDeps> = {}, opts: HeldOpts = {}) {
  const touched: string[] = [];
  const h = heldActivity({ endsOnIdle: async () => true, touch: async (s) => { touched.push(s); }, ...over }, opts);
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

// A clock the tests move: passes are HELD_TOUCH_MS apart in production.
let now = 1_000_000;
const realNow = Date.now;
beforeEach(() => { now = 1_000_000; Date.now = () => now; });
afterEach(() => { Date.now = realNow; });
const later = async (fn: () => Promise<void>) => { now += HELD_TOUCH_MS; await fn(); };

describe('heldActivity', () => {
  test('a pass every 15 s at most (Kernel ends a session after a minute idle)', () => {
    expect(HELD_TOUCH_MS).toBeLessThanOrEqual(15_000);
  });

  test('an open socket to an idle-ending browser is activity at open and on every pass, until it closes', async () => {
    const { h, touched } = make({ endsOnIdle: async (s) => s === 'sbx_kernel' });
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
    const { h } = make({ touch: async (s) => { tries.push(s); if (fail) throw new Error('database down'); } });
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
    const { h, touched } = make({ endsOnIdle: async () => { asked++; return false; } });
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
    const { h, touched } = make({ endsOnIdle: async () => { if (answer === 'fail') throw new Error('db blip'); return answer; } });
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
    await later(() => h.sweep());
    expect(beats.at(-1)).toEqual([]);
    h.stop();
  });

  test('a beat that hangs gives up after its timeout: the pass ends, and the next one runs', async () => {
    Date.now = realNow;
    let beats = 0;
    const h = heldActivity({ endsOnIdle: async () => true, touch: async () => {}, heartbeat: () => { beats++; return new Promise(() => {}); } }, { stepTimeoutMs: 20 });
    await h.hold(sock('sbx_1'));
    await h.sweep();
    await h.sweep();
    expect(beats).toBe(3);
    h.stop();
  });

  test('one sandbox whose row is locked does not keep the others fresh from being refreshed and beaten', async () => {
    Date.now = realNow;
    const touched: string[] = [];
    const beats: (string[] | 'all')[] = [];
    const h = heldActivity({
      endsOnIdle: async () => true,
      touch: (s) => (s === 'sbx_stuck' ? new Promise<void>(() => {}) : (touched.push(s), Promise.resolve())),
      heartbeat: async (held) => { beats.push(held); },
    }, { stepTimeoutMs: 30, concurrency: 4, coalesceMs: 5 });
    for (const id of ['sbx_stuck', 'sbx_a', 'sbx_b', 'sbx_c', 'sbx_d', 'sbx_e']) await h.hold(sock(id));
    touched.length = 0; beats.length = 0;
    const t0 = realNow();
    // Past the gap between writes, every free sandbox is refreshed on the pass despite the stuck one.
    Date.now = () => realNow() + 60_000;
    await h.sweep();
    expect(touched.sort()).toEqual(['sbx_a', 'sbx_b', 'sbx_c', 'sbx_d', 'sbx_e']);
    expect((beats.at(-1) as string[]).sort()).toEqual(['sbx_a', 'sbx_b', 'sbx_c', 'sbx_d', 'sbx_e', 'sbx_stuck']);
    expect(realNow() - t0).toBeLessThan(2_000);
    h.stop();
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

  test('a beat still pending at a graceful shutdown never lands after the row was dropped', async () => {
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
});

describe('the self-fence', () => {
  test('the fence comes well before a silent process stops protecting what it holds', () => {
    expect(HELD_FENCE_MS).toBeGreaterThan(HELD_STALE_MS);
    expect(HELD_FENCE_MS + HELD_TOUCH_MS + 3_000).toBeLessThan(HELD_EXPIRE_MS / 2);
    expect([1012, 1013]).toContain(HELD_FENCE_CODE);
  });

  test('beats failing for 2 min close the held sockets (native and plumbing ones untouched); once a beat lands, nothing more is closed', async () => {
    let failing = true;
    const closes: [string, number][] = [];
    const fences: [number, number][] = [];
    const { h } = make({
      endsOnIdle: async (s) => s.startsWith('sbx_k'),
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
    // Relaying needs no database: until the fence, the sockets keep working.
    for (let t = HELD_TOUCH_MS; t < HELD_FENCE_MS; t += HELD_TOUCH_MS) await later(() => h.sweep());
    expect(closes).toEqual([]);
    await later(() => h.sweep());
    expect(closes.sort()).toEqual([['sbx_kA', HELD_FENCE_CODE], ['sbx_kB', HELD_FENCE_CODE]]);
    expect(fences.length).toBe(1);
    expect(fences[0][0]).toBe(2);
    expect(fences[0][1]).toBeGreaterThanOrEqual(HELD_FENCE_MS);
    expect(h.held.size).toBe(0);
    expect([native.readyState, plumbing.readyState]).toEqual([1, 1]);
    expect(h.stats.fenced).toBe(2);
    // Still failing: a socket that arrives now is fenced on the next pass too.
    const kernelC = closable('sbx_kC', closes);
    await h.hold(kernelC);
    await later(() => h.sweep());
    expect(closes.at(-1)).toEqual(['sbx_kC', HELD_FENCE_CODE]);
    // The beat recovers: the next socket is held and kept, pass after pass.
    failing = false;
    const kernelD = closable('sbx_kD', closes);
    await h.hold(kernelD);
    const before = closes.length;
    for (let i = 0; i < 12; i++) await later(() => h.sweep());
    expect(closes.length).toBe(before);
    expect(kernelD.readyState).toBe(1);
    expect([...h.held.keys()]).toEqual(['sbx_kD']);
    expect(fences.length).toBe(2);
    h.stop();
  });

  test('a beat that keeps landing never fences, however long the sockets stay open', async () => {
    const closes: [string, number][] = [];
    const { h } = make({ heartbeat: async () => {} }, { coalesceMs: 0 });
    h.start();
    await h.hold(closable('sbx_k', closes));
    for (let i = 0; i < 40; i++) await later(() => h.sweep());
    expect(closes).toEqual([]);
    expect(h.held.size).toBe(1);
    h.stop();
  });
});

test('the live relay holds every CDP and live-view socket it tracks, with the awaited refresh', async () => {
  const src = await Bun.file(new URL('../../browsers/liveRelay.ts', import.meta.url)).text();
  const track = src.slice(src.indexOf('function track(ws: Ws)'), src.indexOf('function track(ws: Ws)') + 200);
  expect(track).toContain('idleEndHold.hold(ws)');
  expect(src).toContain('endsOnIdle: sandboxEndsOnIdle, touch: touchHeld, heartbeat: writeHeldBeat, dropBeat: dropHeldBeat,');
  // A fence is logged and reported (the alert key is the metric).
  const fence = src.slice(src.indexOf('onFence:'), src.indexOf('onFence:') + 500);
  expect(fence).toContain('console.warn(');
  expect(fence).toContain("captureMessage('compat held-socket beat not landing: sockets fenced'");
  const server = await Bun.file(new URL('../../server.ts', import.meta.url)).text();
  // Every API process beats from boot, and drops its beat on a graceful shutdown.
  expect(server).toContain('idleEndHold.start();');
  expect(server).toContain('await idleEndHold.drop();');
});
