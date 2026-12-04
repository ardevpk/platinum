// An open CDP or live-view socket keeps a browser that ends on idle (a compat Kernel or Anchor
// session) in use (heldActivity.ts): it refreshes the activity time while open, and stops when it
// closes. A browser made any other way, and a plumbing socket, keep the native contract.

import { describe, expect, test } from 'bun:test';
import { heldActivity, type HeldSocket } from './heldActivity';

const sock = (sbxId: string, plumbing = false): HeldSocket => ({ readyState: 1, data: { sbxId, plumbing } });

describe('heldActivity', () => {
  test('an open socket to an idle-ending browser is activity at open and on every refresh, until it closes', async () => {
    const touched: string[] = [];
    const h = heldActivity({ endsOnIdle: async (s) => s === 'sbx_kernel', touch: (s) => touched.push(s) });
    const a = sock('sbx_kernel');
    await h.hold(a);
    expect(touched).toEqual(['sbx_kernel']);
    h.sweep(); h.sweep();
    expect(touched).toEqual(['sbx_kernel', 'sbx_kernel', 'sbx_kernel']);
    a.readyState = 3;
    h.sweep();
    expect(touched.length).toBe(3);
    expect(h.held.size).toBe(0);
    h.stop();
  });

  test('two sockets to one browser: one refresh per pass, until the last closes', async () => {
    const touched: string[] = [];
    const h = heldActivity({ endsOnIdle: async () => true, touch: (s) => touched.push(s) });
    const a = sock('sbx_1'); const b = sock('sbx_1');
    await h.hold(a); await h.hold(b);
    touched.length = 0;
    h.sweep();
    expect(touched).toEqual(['sbx_1']);
    a.readyState = 3; h.sweep();
    expect(touched).toEqual(['sbx_1', 'sbx_1']);
    b.readyState = 2; h.sweep();
    expect(touched).toEqual(['sbx_1', 'sbx_1']);
    h.stop();
  });

  test('a browser that does not end on idle, and a plumbing socket, are never refreshed', async () => {
    const touched: string[] = [];
    let asked = 0;
    const h = heldActivity({ endsOnIdle: async () => { asked++; return false; }, touch: (s) => touched.push(s) });
    await h.hold(sock('sbx_native'));
    await h.hold(sock('sbx_native'));
    await h.hold(sock('sbx_kernel', true));
    h.sweep();
    expect(touched).toEqual([]);
    // Whether a browser ends on idle is read once and remembered.
    expect(asked).toBe(1);
    h.stop();
  });

  test('a database that does not answer counts the socket: never ended in use', async () => {
    const touched: string[] = [];
    const h = heldActivity({ endsOnIdle: async () => { throw new Error('db down'); }, touch: (s) => touched.push(s) });
    await h.hold(sock('sbx_x'));
    expect(touched).toEqual(['sbx_x']);
    h.stop();
  });
});

test('the live relay holds every CDP and live-view socket it tracks', async () => {
  const src = await Bun.file(new URL('../../browsers/liveRelay.ts', import.meta.url)).text();
  const track = src.slice(src.indexOf('function track(ws: Ws)'), src.indexOf('function track(ws: Ws)') + 200);
  expect(track).toContain('idleEndHold.hold(ws)');
  expect(src).toContain('heldActivity({ endsOnIdle: sandboxEndsOnIdle, touch: touchActivity })');
});
