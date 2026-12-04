// The host's lookup of a managed browser's exit (exitLookup.ts): which restores ask the host for
// it, and how the exit check takes its answer.

import { expect, test } from 'bun:test';
import { EXIT_LOOKUP_URL, EXIT_PROBE_KEY, exitProbeAsk, firstFromHost, hostAnswered } from './exitLookup';

const residential = { residential: { country: 'us', bypass: ['registry.npmjs.org'] } };
const BROWSER = { browser_id: 'brw_01JZ0000000000000000000000' };

test('only a browser with a managed proxy asks its host to look its exit up, and for the exit check\'s own lookup', () => {
  expect(exitProbeAsk(BROWSER, residential)).toEqual({ [EXIT_PROBE_KEY]: { url: 'https://ipinfo.io/json' } });
  expect(EXIT_PROBE_KEY).toBe('exitProbe'); // host-agent main.go sandbox.restore_clone reads this key
  // A browser with no residential proxy (bare, or a custom proxy, which its guest forwarder carries).
  expect(exitProbeAsk(BROWSER, null)).toEqual({});
  expect(exitProbeAsk(BROWSER, { residential: undefined })).toEqual({});
  // A sandbox with the residential proxy that no browser made: its traffic is its own, and so is any lookup.
  expect(exitProbeAsk({ name: 'x' }, residential)).toEqual({});
  expect(exitProbeAsk(null, residential)).toEqual({});
  expect(exitProbeAsk({ browser_id: 42 }, residential)).toEqual({});
});

test('the exit check takes the host\'s lookup once, only when the far end answered it', async () => {
  const guest: string[] = [];
  const run = async (url: string, timeoutMs?: number): Promise<unknown> => { guest.push(`${url}@${timeoutMs ?? '-'}`); return { ok: true, status: 0, body: null }; };
  const fromHost = { ok: true, status: 200, body: { ip: '203.0.113.9', country: 'US', timezone: 'America/Chicago' }, tookMs: 1180 };

  const r = firstFromHost(fromHost, run);
  expect(await r(EXIT_LOOKUP_URL, 15_000)).toBe(fromHost);
  expect(guest).toEqual([]);
  // Anything else is the guest's: the exit check, and the lookup asked again (a re-ask, or the
  // lookup of the exit a country mismatch moved to), which the host's answer no longer speaks for.
  await r('https://www.cloudflare.com/cdn-cgi/trace', 9_000);
  await r(EXIT_LOOKUP_URL, 8_000);
  expect(guest).toEqual(['https://www.cloudflare.com/cdn-cgi/trace@9000', `${EXIT_LOOKUP_URL}@8000`]);

  // A host lookup that got no HTTP answer (no grant, the exit did not connect, a dropped grant),
  // or none at all: the guest asks, so a dead exit is still decided by the guest's own requests.
  for (const none of [null, undefined, { ok: false, error: 'the residential exit did not connect' }, { ok: true, status: 0, body: null }, { why: 'the host made no lookup' }]) {
    guest.length = 0;
    await firstFromHost(none, run)(EXIT_LOOKUP_URL);
    expect(guest).toEqual([`${EXIT_LOOKUP_URL}@-`]);
  }
  // An HTTP answer that named nothing (ipinfo.io refusing a residential address) still proves the
  // exit carries traffic, exactly as the guest's would.
  expect(hostAnswered({ ok: true, status: 403, body: null })).toBe(true);
});
