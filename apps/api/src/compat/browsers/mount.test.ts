// The mount: each vendor at /compat/<vendor> behind its own flag (404 when off, before any auth),
// the flags' lane default, the public spec leaving the vendor surfaces out, and server.ts wiring
// the mount to its own app.

import { afterEach, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { __setConfigValueForTest, K, REGISTRY } from '../../config';
import { FakeBackend } from './fakeBackend.fixture';
import { compatBrowserPrefixes, mountBrowserCompat, VENDORS } from './mount';
import type { VendorDeps } from './core/vendorApp';

const deps: VendorDeps = {
  authenticate: async (_r, t) => (t === 'pt_live_ok' ? { orgId: 'org_m', apiKeyId: 'k', role: 'org' } : null),
  backend: () => new FakeBackend({ orgId: 'org_m' }),
};
function app() {
  const a = new Hono();
  mountBrowserCompat(a, () => { throw new Error('the production dispatch is not used with explicit deps'); }, deps);
  return a;
}

afterEach(() => {
  __setConfigValueForTest(K.COMPAT_BROWSERBASE_ENABLED, undefined);
  __setConfigValueForTest(K.COMPAT_STEEL_ENABLED, undefined);
});

describe('mount', () => {
  test('off: the vendor\'s whole prefix is a plain 404 before any authentication', async () => {
    __setConfigValueForTest(K.COMPAT_BROWSERBASE_ENABLED, false);
    __setConfigValueForTest(K.COMPAT_STEEL_ENABLED, true);
    const a = app();
    for (const p of ['/compat/browserbase', '/compat/browserbase/v1/sessions']) {
      const r = await a.request(p, { headers: { 'x-bb-api-key': 'pt_live_ok' } });
      expect({ p, status: r.status, body: await r.json() }).toEqual({ p, status: 404, body: { error: 'no such route', code: 'not_found' } });
    }
    // The other vendor is on: its own auth answers.
    expect((await a.request('/compat/steel/v1/sessions')).status).toBe(401);
  });

  test('on: the vendor routes answer, authenticated by the vendor\'s header', async () => {
    __setConfigValueForTest(K.COMPAT_BROWSERBASE_ENABLED, true);
    __setConfigValueForTest(K.COMPAT_STEEL_ENABLED, true);
    const a = app();
    const bb = await a.request('/compat/browserbase/v1/sessions', { headers: { 'x-bb-api-key': 'pt_live_ok' } });
    expect([bb.status, await bb.json()]).toEqual([200, []]);
    const st = await a.request('/compat/steel/v1/sessions', { headers: { 'steel-api-key': 'pt_live_ok' } });
    expect([st.status, await st.json()]).toEqual([200, { sessions: [], nextCursor: null }]);
  });

  test('the flags default on for the Dev lane only', () => {
    const dev = (process.env.PT_SENTRY_ENV ?? '').trim().toLowerCase() === 'dev';
    for (const v of VENDORS) {
      expect(REGISTRY[v.flag].type).toBe('boolean');
      expect(REGISTRY[v.flag].default).toBe(dev);
    }
  });

  test('the public OpenAPI leaves every vendor surface out', () => {
    expect(compatBrowserPrefixes()).toEqual(['/compat/browserbase', '/compat/steel']);
  });

  test('server.ts mounts it on its own app and hides it from the spec', async () => {
    const src = await Bun.file(new URL('../../server.ts', import.meta.url)).text();
    expect(src).toContain('mountBrowserCompat(app, (req) => app.fetch(req));');
    expect(src).toContain('...compatBrowserPrefixes(),');
    // After authMiddleware is defined and registered for /v1/*, which the internal requests go through.
    expect(src.indexOf('mountBrowserCompat(app,')).toBeGreaterThan(src.indexOf("app.use('/v1/*', authMiddleware)"));
  });
});
