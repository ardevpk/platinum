// browsers/cdpGrant.ts without a database: the port it revokes is the browser image's CDP port,
// and only a sandbox the browsers service tagged counts as a browser's.
import { test, expect } from 'bun:test';
import { CDP_PORT, isBrowserSandbox } from './cdpGrant';
import { BROWSER_PORT } from './image';

test('the port a stop revokes is the one the browser serves CDP on', () => {
  expect(CDP_PORT).toBe(BROWSER_PORT);
});

test('a browser sandbox is one whose metadata carries the browser_id tag, and nothing else is', () => {
  expect(isBrowserSandbox({ browser_id: 'brw_01' })).toBe(true);
  expect(isBrowserSandbox({ browser_id: 'brw_01', exposures: {} })).toBe(true);
  for (const m of [null, undefined, {}, { browser_id: 1 }, { browser_id: null }, { browser_profile_id: 'bpf_1' }, 'brw_01', []]) {
    expect(isBrowserSandbox(m)).toBe(false);
  }
});
