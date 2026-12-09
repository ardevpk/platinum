// Who gets the warm web cache (image.ts WEB_CACHE_SEED, WEB_CACHE_INSTALL): flags.browser_web_cache,
// off by default, and limits.org_overrides[org].browserWebCache, true or false for one org either way.
// The operator writes the override through PATCH /internal/admin/org-overrides/:orgId, which only takes
// fields in ORG_OVERRIDE_PATCH_FIELDS and validates booleans. The create carries it to the guest as
// WEB_CACHE_ENV, and the warm pool's key holds it, so a pooled browser filled without it is never handed
// to a create that has it (nor the other way round).
//
// Run: cd apps/api && bun test src/browsers/webCacheFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { __setConfigValueForTest, browserWebCacheEnabled, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from '../config';
import { WEB_CACHE_ENV } from './image';
import { poolClass, type PoolBucket } from './warmPool';

afterEach(() => {
  __setConfigValueForTest(K.BROWSER_WEB_CACHE, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default, for every org', () => {
  expect(REGISTRY[K.BROWSER_WEB_CACHE]?.default).toBe(false);
  expect(browserWebCacheEnabled('org_a')).toBe(false);
});

test('an org override turns it on for one org while the flag is off, and off for one while it is on', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserWebCache: true }, org_b: { browserWebCache: false } });
  expect(browserWebCacheEnabled('org_a')).toBe(true);
  expect(browserWebCacheEnabled('org_b')).toBe(false);
  expect(browserWebCacheEnabled('org_c')).toBe(false);
  __setConfigValueForTest(K.BROWSER_WEB_CACHE, true);
  expect(browserWebCacheEnabled('org_a')).toBe(true);
  expect(browserWebCacheEnabled('org_b')).toBe(false);
  expect(browserWebCacheEnabled('org_c')).toBe(true);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserWebCache')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { browserWebCache: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { browserWebCache: 1 } })).toContain('browserWebCache must be a boolean');
});

test('the create puts the env name the guest reads, only for an org that has it', () => {
  expect(WEB_CACHE_ENV).toBe('PT_BROWSER_WEB_CACHE');
  const service = readFileSync(join(import.meta.dir, 'service.ts'), 'utf8');
  expect(service).toContain('...(browserWebCacheEnabled(auth.orgId) ? { [WEB_CACHE_ENV]: \'1\' } : {}),');
});

test('the warm pool key changes with the grant, and stays what it was without it', () => {
  const bucket: PoolBucket = { kind: 'headless', country: null };
  const off = poolClass('org_a', bucket, 'tpl_x', 'eu-west');
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserWebCache: true } });
  const on = poolClass('org_a', bucket, 'tpl_x', 'eu-west');
  expect(on).not.toBe(off);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserWebCache: false } });
  expect(poolClass('org_a', bucket, 'tpl_x', 'eu-west')).toBe(off);
});
