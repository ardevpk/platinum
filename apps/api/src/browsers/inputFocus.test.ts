// Input focus for a browser's CDP clients (flags.browser_input_focus, config.ts browserInputFocusEnabled):
// off by default, on for one org through its override, the override a boolean and nothing else and
// patchable from the Admin UI. The guest side (the proxy putting a page in front) is
// guest/cdp-proxy.input-focus.test.ts and its e2e.

import { afterEach, expect, test } from 'bun:test';
import { K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY, __setConfigValueForTest, browserInputFocusEnabled, configValidationError } from '../config';
import { INPUT_FOCUS_ENV } from './image';

const FLAG = 'flags.browser_input_focus';
afterEach(() => { __setConfigValueForTest(FLAG, undefined); __setConfigValueForTest(K.ORG_OVERRIDES, undefined); });

test('off by default: a registered boolean flag, default false', () => {
  expect(REGISTRY[FLAG]).toMatchObject({ type: 'boolean', default: false });
  expect(browserInputFocusEnabled('org_a')).toBe(false);
  expect(browserInputFocusEnabled(null)).toBe(false);
});

test("one org's override wins over the flag either way; any other value reads as the flag", () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_kortix: { browserInputFocus: true }, org_off: { browserInputFocus: false } });
  expect(browserInputFocusEnabled('org_kortix')).toBe(true);
  expect(browserInputFocusEnabled('org_other')).toBe(false);
  __setConfigValueForTest(FLAG, true);
  expect(browserInputFocusEnabled('org_other')).toBe(true);
  expect(browserInputFocusEnabled('org_off')).toBe(false);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_kortix: { tier: 'pro' } });
  expect(browserInputFocusEnabled('org_kortix')).toBe(true);
});

test('the override is a boolean and nothing else, and patchable', () => {
  expect(configValidationError(REGISTRY[K.ORG_OVERRIDES], { org_a: { browserInputFocus: true } })).toBeNull();
  for (const v of [1, 'true', null, {}]) {
    expect(configValidationError(REGISTRY[K.ORG_OVERRIDES], { org_a: { browserInputFocus: v } })).toContain('browserInputFocus must be a boolean');
  }
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserInputFocus')).toBe(true);
});

test('the env the create sets is a PT_BROWSER_ name, so a restored guest exports it before its proxy starts', () => {
  expect(INPUT_FOCUS_ENV).toBe('PT_BROWSER_INPUT_FOCUS');
});
