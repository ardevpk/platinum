// An open CDP or live-view socket keeps a browser that ends on idle (a compat Kernel or Anchor
// session) in use (heldActivity.ts): it refreshes the activity time while open, records a refresh
// only once its write landed, re-asks whether the browser ends on idle on every pass, and stops
// when the socket closes. A browser made any other way, and a plumbing socket, keep the native
// contract.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { HELD_TOUCH_MS, heldActivity, type HeldDeps, type HeldSocket } from './heldActivity';

const sock = (sbxId: string, plumbing = false): HeldSocket => ({ readyState: 1, data: { sbxId, plumbing } });

function make(over: Partial<HeldDeps> = {}) {
  const touched: string[] = [];
  const h = heldActivity({ endsOnIdle: async () => true, touch: async (s) => { touched.push(s); }, ...over });
  return { h, touched };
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

test('the live relay holds every CDP and live-view socket it tracks, with the awaited refresh', async () => {
  const src = await Bun.file(new URL('../../browsers/liveRelay.ts', import.meta.url)).text();
  const track = src.slice(src.indexOf('function track(ws: Ws)'), src.indexOf('function track(ws: Ws)') + 200);
  expect(track).toContain('idleEndHold.hold(ws)');
  expect(src).toContain('heldActivity({ endsOnIdle: sandboxEndsOnIdle, touch: touchHeld })');
});
