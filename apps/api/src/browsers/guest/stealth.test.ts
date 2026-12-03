// The init script (stealth.cjs) as the CDP proxy builds it from a fingerprint, run in a realm of
// its own with no Chromium: a stand-in Navigator or WorkerNavigator whose platform is a native
// accessor, as Chromium's is. guest.e2e.test.ts runs the same script in Chromium itself.

import { expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { fingerprintFor, type Platform } from '../fingerprint';

const { scriptFor } = require('./stealth.cjs') as { scriptFor: (fp: unknown, inWorker: boolean) => string };

/** A fresh realm with `navigator` of the class a page (Navigator) or a worker (WorkerNavigator)
 *  has. Its platform getter is a native one (Map's size, renamed): no prototype, length 0, and a
 *  TypeError for a receiver it does not own, as Chromium's own accessors. The script runs before
 *  anything reads it, as the proxy sends it. */
function realm(inWorker: boolean, script: string) {
  const cls = inWorker ? 'WorkerNavigator' : 'Navigator';
  return runInNewContext(`
    const get = Object.getOwnPropertyDescriptor(Map.prototype, 'size').get;
    Object.defineProperty(get, 'name', { value: 'get platform' });
    // A global's property, as a Web IDL interface is (a class declaration would not be one).
    globalThis.${cls} = class ${cls} extends Map {};
    Object.defineProperty(${cls}.prototype, 'platform', { get, configurable: true, enumerable: true });
    const navigator = new ${cls}();
    const native = Function.prototype.toString.call(get);
    ${script}
    const d = Object.getOwnPropertyDescriptor(${cls}.prototype, 'platform');
    const thrown = (f) => { try { f(); return 'no error'; } catch (e) { return e.constructor.name; } };
    ({
      platform: navigator.platform, native, text: Function.prototype.toString.call(d.get), replaced: d.get !== get,
      name: d.get.name, length: d.get.length, prototype: 'prototype' in d.get, enumerable: d.enumerable, configurable: d.configurable,
      setter: d.set, offReceiver: thrown(() => d.get.call({})), onPrototype: thrown(() => ${cls}.prototype.platform),
    });
  `, {});
}

for (const platform of ['windows', 'mac'] satisfies Platform[]) {
  test(`navigator.platform is the ${platform} fingerprint's in a page and in a worker, and reads as native`, () => {
    const fp = fingerprintFor(`stealth-${platform}`, { country: 'US', platform });
    for (const inWorker of [false, true]) {
      const r = realm(inWorker, scriptFor(fp, inWorker));
      expect(r.platform).toBe(fp.navigatorPlatform);
      expect(r.replaced).toBe(true);
      // Its source text is the native getter's, and so is everything else a page can read of it.
      expect(r.text).toBe(r.native);
      expect([r.name, r.length, r.prototype, r.enumerable, r.configurable, r.setter])
        .toEqual(['get platform', 0, false, true, true, undefined]);
      // A wrong receiver gets the native getter's own TypeError.
      expect([r.offReceiver, r.onPrototype]).toEqual(['TypeError', 'TypeError']);
    }
  });
}

test('a Linux fingerprint, or one without a platform, leaves the native getter in place', () => {
  // Linux is the guest's own: Chromium answers "Linux x86_64" itself, in every renderer and worker.
  const linux = fingerprintFor('stealth-linux', { country: 'US', platform: 'linux' });
  const older = { ...fingerprintFor('stealth-none', { country: 'US', platform: 'windows' }), navigatorPlatform: undefined };
  for (const fp of [linux, older]) {
    for (const inWorker of [false, true]) {
      const r = realm(inWorker, scriptFor(fp, inWorker));
      expect(r.replaced).toBe(false);
      expect(r.platform).toBe(0);
    }
  }
});

test('the script carries the platform the CDP proxy also sets with Emulation.setUserAgentOverride', () => {
  for (const [platform, value] of [['windows', 'Win32'], ['mac', 'MacIntel']] as const) {
    const fp = fingerprintFor('stealth-arg', { country: 'US', platform });
    expect(fp.navigatorPlatform).toBe(value);
    for (const inWorker of [false, true]) {
      expect(scriptFor(fp, inWorker)).toContain(`"platform":"${value}"`);
      expect(scriptFor(fp, inWorker)).toEndWith(`, ${inWorker});`);
    }
  }
});
