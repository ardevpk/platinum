// navigator.connection as the init script (stealth.cjs) leaves it, run in a realm of its own with
// no Chromium: a stand-in NetworkInformation whose getters are native accessors, as Chromium's
// are. guest.e2e.test.ts reads the same values from Chromium itself.

import { expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';

const { ptStealth } = require('./stealth.cjs') as { ptStealth: (fp: unknown, inWorker: boolean) => void };

/** navigator.connection after the script, in a page or a worker realm. Each getter is a native
 *  one (Map's size, renamed), which answers 0 for anything: what a value nobody set reads as. */
function connection(network: { rtt: number; downlink: number }, inWorker: boolean) {
  return runInNewContext(`
    globalThis.NetworkInformation = class NetworkInformation extends Map {};
    const native = {};
    for (const k of ['rtt', 'downlink', 'effectiveType']) {
      const get = Object.getOwnPropertyDescriptor(Map.prototype, 'size').get;
      Object.defineProperty(NetworkInformation.prototype, k, { get, configurable: true, enumerable: true });
      native[k] = Function.prototype.toString.call(get);
    }
    const c = new NetworkInformation();
    (${ptStealth.toString()})(${JSON.stringify({ network })}, ${inWorker});
    const text = (k) => Function.prototype.toString.call(Object.getOwnPropertyDescriptor(NetworkInformation.prototype, k).get);
    ({ rtt: c.rtt, downlink: c.downlink, effectiveType: c.effectiveType, native: text('effectiveType') === native.effectiveType });
  `, {});
}

test('navigator.connection reads as Chromium rounds it, with the effective type of its RTT, in a page and a worker', () => {
  for (const inWorker of [false, true]) {
    // The drawn table's values (fingerprint.ts RTTS, DOWNLINKS): Chromium shows RTTs in 50 ms steps.
    expect(connection({ rtt: 75, downlink: 5.65 }, inWorker)).toEqual({ rtt: 100, downlink: 5.65, effectiveType: '4g', native: true });
    expect(connection({ rtt: 150, downlink: 10 }, inWorker)).toEqual({ rtt: 150, downlink: 10, effectiveType: '4g', native: true });
    // net/nqe's thresholds: 272 ms is 3g, 1420 ms 2g, 2010 ms slow-2g; past 3 s and 10 Mbit/s, the caps.
    expect(connection({ rtt: 272, downlink: 0.4 }, inWorker)).toMatchObject({ rtt: 250, effectiveType: '3g' });
    expect(connection({ rtt: 1420, downlink: 0.075 }, inWorker)).toMatchObject({ rtt: 1400, downlink: 0.1, effectiveType: '2g' });
    expect(connection({ rtt: 4000, downlink: 25 }, inWorker)).toMatchObject({ rtt: 3000, downlink: 10, effectiveType: 'slow-2g' });
  }
});
