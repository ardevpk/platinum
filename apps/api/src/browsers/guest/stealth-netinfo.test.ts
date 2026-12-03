// navigator.connection as the init script (stealth.cjs) leaves it, run in a realm of its own with
// no Chromium: a stand-in NetworkInformation whose getters are native accessors, as Chromium's
// are, and a location whose host picks the site's multiplier. guest.e2e.test.ts reads the same
// values from Chromium itself.

import { expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { fingerprintFor, siteFigures } from '../fingerprint';

const { ptStealth } = require('./stealth.cjs') as { ptStealth: (fp: unknown, inWorker: boolean) => void };

type Net = { rtt: number; downlink: number; effectiveType: string; sites: [number, number][] };

/** The script's navigator.connection on a site (`host`; '' for a blob worker or about:blank), in a
 *  page or a worker. Each getter is a native one (Map's size, renamed), which answers 0. `page` runs
 *  after the script, as the site's own code; it may replace builtins before the reads. */
function connection(network: Net, host: string, inWorker: boolean, page = '') {
  return runInNewContext(`
    globalThis.NetworkInformation = class NetworkInformation extends Map {};
    for (const k of ['rtt', 'downlink', 'effectiveType']) {
      Object.defineProperty(NetworkInformation.prototype, k, { get: Object.getOwnPropertyDescriptor(Map.prototype, 'size').get, configurable: true, enumerable: true });
    }
    // A worker's location is never read: before the worker's own script, reading it hangs Chromium.
    Object.defineProperty(globalThis, 'location', { get: () => { if (${inWorker}) throw new Error('read a worker location'); return { hostname: ${JSON.stringify(host)} }; } });
    const c = new NetworkInformation();
    // The engine's own toString, for the test's bookkeeping: the script replaces the realm's.
    const RA = Reflect.apply, FTS = Function.prototype.toString;
    (${ptStealth.toString()})(${JSON.stringify({ network })}, ${inWorker});
    const seen = [], called = [];
    ${page}
    const read = { rtt: c.rtt, downlink: c.downlink, effectiveType: c.effectiveType };
    ({ ...read, seen, called });
  `, {});
}

const net = (rtt: number, downlink: number, salt = 7, effectiveType = '4g'): Net => ({ rtt, downlink, effectiveType, sites: siteFigures(rtt, downlink, salt) });
const HOSTS = Array.from({ length: 40 }, (_, i) => `site${i}.example`);

test('navigator.connection reads as Chromium shows it: rounded, after a per-site multiplier in a page', () => {
  for (const inWorker of [false, true]) {
    // No host (about:blank; any worker): Chromium's multiplier is 1, only the rounding is left.
    // Chromium never shows a 75 ms RTT: its steps are 50 ms.
    expect(connection(net(75, 5.65), '', inWorker)).toMatchObject({ rtt: 100, downlink: 5.65, effectiveType: '4g' });
    // The caps: 3 s and 10 Mbit/s (each on its own: Chromium never pairs a slow-2g RTT with a fast downlink).
    expect(connection(net(4000, 0.04, 7, 'slow-2g'), '', inWorker)).toMatchObject({ rtt: 3000, downlink: 0.05, effectiveType: 'slow-2g' });
    expect(connection(net(100, 25), '', inWorker)).toMatchObject({ rtt: 100, downlink: 10 });
  }
  expect(connection(net(75, 5.65), 'site3.example', true)).toMatchObject({ rtt: 100, downlink: 5.65, effectiveType: '4g' });
  // A page on a site: 0.90 to 1.10 by host and salt, then rounded. The same site reads the same each time.
  const on = (n: Net) => HOSTS.map((h) => connection(n, h, false));
  expect([...new Set(on(net(75, 5.65)).map((r) => r.rtt))].sort()).toEqual([100, 50]);
  const downs = on(net(100, 5.65)).map((r) => r.downlink);
  expect(Math.min(...downs)).toBeGreaterThanOrEqual(5.1);
  expect(Math.max(...downs)).toBeLessThanOrEqual(6.2);
  expect(new Set(downs).size).toBeGreaterThan(3);
  for (const d of downs) expect(Math.round(d * 20) / 20).toBe(d);
  // 100 ms stays 100 under any multiplier, as in Chromium (90 to 110 rounds to 100).
  expect(new Set(on(net(100, 10)).map((r) => r.rtt))).toEqual(new Set([100]));
  expect(connection(net(75, 5.65), 'site3.example', false)).toEqual(connection(net(75, 5.65), 'site3.example', false));
  // Another browser's salt moves a site's figures, as another machine's would.
  const a = HOSTS.map((h) => connection(net(75, 5.65, 1), h, false).downlink).join();
  const b = HOSTS.map((h) => connection(net(75, 5.65, 12), h, false).downlink).join();
  expect(a).not.toBe(b);
});

test('a page that replaces call, apply and the Math and string builtins reads the same figures and is handed nothing', () => {
  const quiet = connection(net(75, 5.65), 'site5.example', false);
  const spied = connection(net(75, 5.65), 'site5.example', false, `
    const saved = [[Function.prototype, 'call'], [Reflect, 'apply'], [Math, 'round'], [Math, 'min'], [String.prototype, 'charCodeAt']]
      .map(([o, k]) => [o, k, o[k]]);
    for (const [o, k, f] of saved) {
      // call records whom it calls: a call on Chromium's own getter is the script's, handed to the page.
      o[k] = k === 'call' ? function (...a) { called.push(RA(FTS, this, [])); return RA(f, this, a); } : function (...a) { seen.push(k); return RA(f, this, a); };
    }
  `);
  expect([spied.rtt, spied.downlink, spied.effectiveType]).toEqual([quiet.rtt, quiet.downlink, quiet.effectiveType]);
  expect(spied.seen).toEqual([]);
  expect(spied.called.filter((t: string) => t.includes('[native code]'))).toEqual([]);
});

test('the effective type comes with the fingerprint, from its RTT', () => {
  const fp = fingerprintFor('netinfo', { country: 'US' });
  expect(connection(fp.network, 'example.com', false).effectiveType).toBe(fp.network.effectiveType);
});
