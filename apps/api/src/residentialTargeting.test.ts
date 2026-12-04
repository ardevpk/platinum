// Residential exit targeting, the pure half (residentialTargeting.ts): what a
// request may ask for, each provider's grammar for a state, a city, an ASN and
// the mobile pool, which provider serves which combination, the refusal when
// none does, the grant going only to a provider that can serve its targeting,
// the session key, the network policy and the browser proxy that carry it, and
// how a looked-up exit is compared with it. No real provider is reached.
// The DB half (a real create, real grants) is residentialTargeting.int.test.ts.
//
// Run: cd apps/api && bun test src/residentialTargeting.test.ts
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  citySlug, describeTarget, exitInTarget, hasTargeting, massiveCity, normalizeTarget, providerTargetingProblem,
  ResidentialTargetInvalid, subdivisionOf, targetFields, targetingRefusal, targetOf, targetZone, type ResidentialTarget,
} from './residentialTargeting';
import {
  ResidentialProxyUnavailable, ResidentialTargetingUnsupported, residentialProviderUrl, residentialSessionKey,
} from './residentialProxy';
import { grantSessionKey, residentialGrantFor } from './residentialGrants';
import { normalizeNetwork, toPublicView } from './api/network';
import { checkProxy, geoLookupFor, ProxyInput, proxyView, resolveProxy, sandboxNetwork } from './browsers/proxy';
import { BrowserError } from './browsers/service';
import { launchGeo, parseLookup } from './browsers/geo';

const ENV = [
  'RESIDENTIAL_PROXY_PROVIDERS', 'RESIDENTIAL_PROXY_PROVIDER',
  'IPROYAL_PROXY_USERNAME', 'IPROYAL_PROXY_PASSWORD',
  'BRIGHTDATA_CUSTOMER_ID', 'BRIGHTDATA_ZONE', 'BRIGHTDATA_ZONE_PASSWORD',
  'MASSIVE_PROXY_USERNAME', 'MASSIVE_API_KEY',
] as const;
const ALL = {
  RESIDENTIAL_PROXY_PROVIDERS: 'iproyal,brightdata,massive',
  IPROYAL_PROXY_USERNAME: 'resiuser', IPROYAL_PROXY_PASSWORD: 'pw',
  BRIGHTDATA_CUSTOMER_ID: 'hl_1a2b3c4d', BRIGHTDATA_ZONE: 'residential_1', BRIGHTDATA_ZONE_PASSWORD: 'zpw',
  MASSIVE_PROXY_USERNAME: 'ops', MASSIVE_API_KEY: 'mk',
};
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  Object.assign(process.env, ALL);
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

/** The credential half a provider reads its options from: IPRoyal's password, the others' username. */
const opts = (url: string) => {
  const u = new URL(url);
  return u.hostname === 'geo.iproyal.com' ? decodeURIComponent(u.password) : decodeURIComponent(u.username);
};
const SESS = '0123456789abcdef';
const url = (provider: string, t: ResidentialTarget) => residentialProviderUrl(provider, { key: SESS, country: t.country, target: t });
const invalid = (input: Parameters<typeof normalizeTarget>[0]) => {
  try { normalizeTarget(input); } catch (e) { expect(e).toBeInstanceOf(ResidentialTargetInvalid); return (e as Error).message; }
  throw new Error(`accepted ${JSON.stringify(input)}`);
};

describe('the request', () => {
  test('a state is ISO 3166-2; a bare code takes the country; a state alone gives the country', () => {
    expect(normalizeTarget({ country: 'us', state: 'us-ca' })).toEqual({ country: 'us', state: 'US-CA' });
    expect(normalizeTarget({ country: 'US', state: 'NY' })).toEqual({ country: 'us', state: 'US-NY' });
    expect(normalizeTarget({ state: 'US-TX' })).toEqual({ country: 'us', state: 'US-TX' });
    expect(normalizeTarget({ country: 'au', state: 'NSW' })).toEqual({ country: 'au', state: 'AU-NSW' });
    // Outside the tables, by format: GB-ENG, JP-47.
    expect(normalizeTarget({ country: 'gb', state: 'GB-ENG' })).toEqual({ country: 'gb', state: 'GB-ENG' });
    expect(normalizeTarget({ state: 'jp-47' })).toEqual({ country: 'jp', state: 'JP-47' });
  });

  test('a state that is no subdivision, of another country, or a territory is refused with the reason', () => {
    expect(invalid({ country: 'us', state: 'US-ZZ' })).toContain('not an ISO 3166-2 subdivision of US');
    expect(invalid({ country: 'de', state: 'US-CA' })).toContain('not in country DE');
    expect(invalid({ state: 'California' })).toContain('ISO 3166-2 subdivision code such as "US-CA"');
    expect(invalid({ state: 'CA' })).toContain('ISO 3166-2');
    expect(invalid({ state: 'XX-12' })).toContain('XX is not an ISO 3166-1 country code');
    expect(invalid({ state: 'US-PR' })).toContain('ask for country PR');
    expect(invalid({ country: 'uk', city: 'London' })).toContain('use "gb"');
  });

  test('a city needs a country, is whitespace-collapsed, NFC, and only letters, digits, space and \' - .', () => {
    expect(normalizeTarget({ country: 'us', city: '  New   York ' })).toEqual({ country: 'us', city: 'New York' });
    expect(normalizeTarget({ country: 'br', city: 'São Paulo' }).city).toBe('São Paulo');
    expect(normalizeTarget({ country: 'us', city: 'Coeur d’Alene' }).city).toBe("Coeur d'Alene");
    expect(normalizeTarget({ country: 'us', city: 'Winston-Salem' }).city).toBe('Winston-Salem');
    expect(normalizeTarget({ state: 'US-CA', city: 'San Jose' })).toEqual({ country: 'us', state: 'US-CA', city: 'San Jose' });
    expect(invalid({ city: 'Paris' })).toContain('city needs a country');
    expect(invalid({ country: 'fr', city: 'Paris_1' })).toContain('letters, digits');
    expect(invalid({ country: 'fr', city: 'a-b;rm' })).toContain('letters, digits');
    expect(invalid({ country: 'fr', city: '   ' })).toContain('city is empty');
    expect(invalid({ country: 'fr', city: 'x'.repeat(65) })).toContain('at most 64');
  });

  test('an ASN is a number or "AS<number>", 1..4294967295; network is residential or mobile', () => {
    expect(normalizeTarget({ asn: 7018 })).toEqual({ country: null, asn: 7018 });
    expect(normalizeTarget({ country: 'us', asn: 'AS7922' })).toEqual({ country: 'us', asn: 7922 });
    expect(normalizeTarget({ asn: '200454' }).asn).toBe(200454);
    for (const bad of [0, -1, 1.5, 4_294_967_296, 'ASX', '12 34', 'AS']) expect(invalid({ asn: bad as any })).toContain('autonomous system number');
    expect(normalizeTarget({ network: 'mobile' })).toEqual({ country: null, network: 'mobile' });
    // Residential is the default: nothing is stored for it.
    expect(normalizeTarget({ country: 'us', network: 'residential' })).toEqual({ country: 'us' });
    expect(invalid({ network: 'satellite' as any })).toContain('"residential" or "mobile"');
  });

  test('a target with a country alone is no targeting: stored, keyed and shown exactly as before', () => {
    expect(hasTargeting(normalizeTarget({ country: 'us' }))).toBe(false);
    expect(targetFields(normalizeTarget({ country: 'us' }))).toEqual({});
    expect(targetOf({ country: 'us', bypass: [] } as any)).toEqual({ country: 'us' });
    // A stored row is read field by field: junk is not targeting.
    expect(targetOf({ country: 'us', state: 'nope', city: 5, asn: 'x', network: 'satellite' })).toEqual({ country: 'us' });
  });
});

describe('each provider\'s grammar', () => {
  test('iproyal: _country-us_state-<name>_city-<slug> in the password, before the session', () => {
    expect(opts(url('iproyal', { country: 'us', state: 'US-NY' }))).toBe('pw_country-us_state-newyork_session-01234567_lifetime-7d');
    expect(opts(url('iproyal', { country: 'us', state: 'US-DC' }))).toBe('pw_country-us_state-districtofcolumbia_session-01234567_lifetime-7d');
    expect(opts(url('iproyal', { country: 'de', city: 'Frankfurt am Main' }))).toBe('pw_country-de_city-frankfurtammain_session-01234567_lifetime-7d');
    expect(opts(url('iproyal', { country: 'br', city: 'São Paulo' }))).toBe('pw_country-br_city-saopaulo_session-01234567_lifetime-7d');
    // The country alone: byte for byte what it was before targeting.
    expect(opts(url('iproyal', { country: 'us' }))).toBe('pw_country-us_session-01234567_lifetime-7d');
    expect(opts(residentialProviderUrl('iproyal', { key: SESS, country: 'us' }))).toBe('pw_country-us_session-01234567_lifetime-7d');
  });

  test('brightdata: -country-us-state-ny-city-<slug>-asn-<n> in the username, before the session', () => {
    const base = 'brd-customer-hl_1a2b3c4d-zone-residential_1';
    expect(opts(url('brightdata', { country: 'us', state: 'US-NY', city: 'New York' })))
      .toBe(`${base}-country-us-state-ny-city-newyork-session-glob_${SESS}`);
    expect(opts(url('brightdata', { country: 'gb', state: 'GB-ENG' }))).toBe(`${base}-country-gb-state-eng-session-glob_${SESS}`);
    expect(opts(url('brightdata', { country: 'us', asn: 7922 }))).toBe(`${base}-country-us-asn-7922-session-glob_${SESS}`);
    expect(opts(url('brightdata', { country: null, asn: 200454 }))).toBe(`${base}-asn-200454-session-glob_${SESS}`);
    expect(opts(url('brightdata', { country: 'us' }))).toBe(`${base}-country-us-session-glob_${SESS}`);
  });

  test('massive: -country-US-subdivision-NY-city-<encoded>-asn-<n>-type-mobile in the username, before the session', () => {
    const tail = `-session-${SESS}-sessionttl-1440-sessionmode-flex`;
    expect(opts(url('massive', { country: 'us', state: 'US-NY', city: 'New York', network: 'mobile' })))
      .toBe(`ops-country-US-subdivision-NY-city-New%20York-type-mobile${tail}`);
    expect(opts(url('massive', { country: 'us', asn: 7018 }))).toBe(`ops-country-US-asn-7018${tail}`);
    expect(opts(url('massive', { country: null, network: 'mobile' }))).toBe(`ops-type-mobile${tail}`);
    expect(opts(url('massive', { country: 'us' }))).toBe(`ops-country-US${tail}`);
    // The URL carries the encoded name encoded once more, which the host decodes back to %20.
    expect(new URL(url('massive', { country: 'us', city: 'New York' })).username).toContain('New%2520York');
  });

  test('massive city: GeoNames case kept, lowercase capitalized, every non-alphanumeric percent-encoded (a `-` too)', () => {
    expect(massiveCity('new york')).toBe('New%20York');
    expect(massiveCity('Frankfurt am Main')).toBe('Frankfurt%20am%20Main');
    expect(massiveCity('winston-salem')).toBe('Winston%2DSalem');
    expect(massiveCity("coeur d'alene")).toBe('Coeur%20D%27alene');
    expect(massiveCity('São Paulo')).toBe('S%C3%A3o%20Paulo');
    expect(citySlug("Coeur d'Alene")).toBe('coeurdalene');
  });

  test('what each provider cannot serve, from its own docs', () => {
    const no = (p: string, t: ResidentialTarget) => providerTargetingProblem(p, t);
    expect(no('iproyal', { country: 'us', network: 'mobile' })).toBe('no mobile pool');
    expect(no('iproyal', { country: 'us', asn: 7018 })).toBe('no ASN targeting');
    expect(no('iproyal', { country: 'gb', state: 'GB-ENG' })).toBe('states in the US only');
    expect(no('iproyal', { country: 'us', state: 'US-CA', city: 'Los Angeles' })).toBe('a city or a US state, not both');
    expect(no('brightdata', { country: 'us', network: 'mobile' })).toBe('no mobile pool on a residential zone');
    expect(no('brightdata', { country: 'us', city: 'Austin', asn: 7018 })).toBe('an ASN, or a state or city, not both');
    expect(no('massive', { country: 'us', asn: 200454 })).toBe('ASNs up to 65536');
    for (const p of ['iproyal', 'brightdata', 'massive']) expect(no(p, { country: 'us' })).toBeNull();
    expect(no('massive', { country: 'us', state: 'US-CA', city: 'Los Angeles', asn: 7018, network: 'mobile' })).toBeNull();
    // A provider this file does not know serves the country only.
    expect(no('someday', { country: 'us', city: 'Austin' })).toBe('no targeting beyond the country');
    expect(no('someday', { country: 'us' })).toBeNull();
  });

  test('a provider never hands out a URL without a filter it was asked for: it refuses, naming no credential', () => {
    for (const [p, t] of [['iproyal', { country: 'us', network: 'mobile' }], ['brightdata', { country: 'us', network: 'mobile' }],
      ['massive', { country: 'us', asn: 100_000 }]] as const) {
      let err: unknown;
      try { url(p, t as ResidentialTarget); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(ResidentialTargetingUnsupported);
      expect(err).toBeInstanceOf(ResidentialProxyUnavailable);
      expect((err as ResidentialTargetingUnsupported).code).toBe('residential_targeting_unsupported');
      for (const secret of ['pw', 'zpw', 'mk']) expect((err as Error).message).not.toContain(`:${secret}`);
    }
  });
});

describe('the deployment', () => {
  test('a combination is refused only when NO configured provider serves it, naming each one\'s reason', () => {
    const mobile: ResidentialTarget = { country: 'us', network: 'mobile' };
    expect(targetingRefusal(['iproyal', 'brightdata', 'massive'], mobile)).toBeNull();
    expect(targetingRefusal(['iproyal', 'brightdata'], mobile)).toBe(
      'no residential provider on this deployment can target country US, the mobile pool (iproyal: no mobile pool; brightdata: no mobile pool on a residential zone)');
    expect(targetingRefusal(['iproyal'], { country: 'us', state: 'US-CA', city: 'Los Angeles' }))
      .toBe('no residential provider on this deployment can target state US-CA, city "Los Angeles" (iproyal: a city or a US state, not both)');
    // No targeting, or nothing configured (residential_proxy_unavailable says that): no refusal here.
    expect(targetingRefusal(['iproyal'], { country: 'us' })).toBeNull();
    expect(targetingRefusal([], mobile)).toBeNull();
    expect(describeTarget({ country: 'us', state: 'US-CA', city: 'San Jose', asn: 7018, network: 'mobile' }))
      .toBe('state US-CA, city "San Jose", ASN 7018, the mobile pool');
  });

  test('a grant goes only to a provider that serves its targeting, whatever the order and health', () => {
    const r = { id: 'sbx_t1', orgId: 'org_t', metadata: {} };
    // iproyal is first in order and healthy; the mobile pool is Massive's alone.
    const g = residentialGrantFor(r, { country: 'us', network: 'mobile' }, () => true, null, { now: 0 });
    expect('provider' in g && g.provider).toBe('massive');
    expect('url' in g && opts(g.url)).toContain('-country-US-type-mobile-session-');
    // A city: iproyal serves it, first in order.
    const c = residentialGrantFor(r, { country: 'us', city: 'Austin' }, () => true, null, { now: 0 });
    expect('provider' in c && c.provider).toBe('iproyal');
    expect('url' in c && opts(c.url)).toContain('_country-us_city-austin_session-');
    // A session recorded on a provider that cannot serve it is placed afresh on one that can.
    const moved = residentialGrantFor(r, { country: 'us', asn: 7018 }, () => true, { provider: 'iproyal', movedAt: null }, { now: 0 });
    expect('provider' in moved && moved.provider).toBe('brightdata');
    // Massive down: a mobile session does not fail over to a provider without a mobile pool.
    const down = residentialGrantFor(r, { country: 'us', network: 'mobile' }, { healthy: (n) => n !== 'massive', down: (n) => n === 'massive' },
      { provider: 'massive', movedAt: null }, { now: 0 });
    expect('provider' in down && down.provider).toBe('massive');
  });

  test('targeting no configured provider serves is a refusal at the grant, not a URL without it', () => {
    process.env.RESIDENTIAL_PROXY_PROVIDERS = 'iproyal,brightdata';
    const g = residentialGrantFor({ id: 'sbx_t2', orgId: 'org_t', metadata: {} }, { country: 'us', network: 'mobile' }, () => true, null, { now: 0 });
    expect(g).toEqual({ refused: 'residential_targeting_unsupported', provider: 'iproyal' });
  });

  test('a bare country still works as the grant\'s target (the older callers)', () => {
    const g = residentialGrantFor({ id: 'sbx_t3', orgId: 'org_t', metadata: {} }, 'de', () => true, null, { now: 0 });
    expect('url' in g && opts(g.url)).toBe(`pw_country-de_session-${residentialSessionKey('sbx_t3', { country: 'de' }).slice(0, 8)}_lifetime-7d`);
  });

  test('the session key: unchanged without targeting; another state, city, ASN or pool is another session', () => {
    const r = { id: 'sbx_k', orgId: 'org_k', metadata: { browser_id: 'brw_k', browser_profile_id: 'bpf_k' } };
    const plain = residentialSessionKey('sbx_k', { country: 'us', profile: { orgId: 'org_k', profileId: 'bpf_k' } });
    expect(grantSessionKey(r, { country: 'us' })).toBe(plain);
    const keys = new Set([
      plain,
      grantSessionKey(r, { country: 'us', state: 'US-CA' }),
      grantSessionKey(r, { country: 'us', city: 'Austin' }),
      grantSessionKey(r, { country: 'us', asn: 7018 }),
      grantSessionKey(r, { country: 'us', network: 'mobile' }),
    ]);
    expect(keys.size).toBe(5);
    for (const k of keys) expect(k).toMatch(/^[0-9a-f]{16}$/);
    // The city is keyed by its slug: "new york" and "New York" are one session.
    expect(grantSessionKey(r, { country: 'us', city: 'new york' })).toBe(grantSessionKey(r, { country: 'us', city: 'New York' }));
  });
});

describe('network.residential_proxy', () => {
  test('targeting is stored with the policy and read back; a country alone is stored exactly as before', () => {
    const p = normalizeNetwork({ network: { residential_proxy: { state: 'US-CA', city: 'Los Angeles', network: 'mobile' } } })!;
    expect(p.residential).toMatchObject({ country: 'us', state: 'US-CA', city: 'Los Angeles', network: 'mobile' });
    expect(toPublicView(p).residential_proxy).toEqual({ country: 'us', state: 'US-CA', city: 'Los Angeles', network: 'mobile', bypass: [] });
    const plain = normalizeNetwork({ network: { residential_proxy: { country: 'de' } } })!;
    expect(Object.keys(plain.residential!).sort()).toEqual(['bypass', 'country']);
    expect(toPublicView(plain).residential_proxy).toEqual({ country: 'de', bypass: [] });
  });

  test('a malformed field is network_policy_invalid; a combination nothing serves is residential_targeting_unsupported', () => {
    expect(() => normalizeNetwork({ network: { residential_proxy: { country: 'us', state: 'US-ZZ' } } })).toThrow('residential_proxy.state US-ZZ');
    process.env.RESIDENTIAL_PROXY_PROVIDERS = 'iproyal';
    let err: any;
    try { normalizeNetwork({ network: { residential_proxy: { country: 'us', asn: 7018 } } }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ResidentialProxyUnavailable);
    expect(err.code).toBe('residential_targeting_unsupported');
    expect(err.message).toBe('residential_proxy: no residential provider on this deployment can target country US, ASN 7018 (iproyal: no ASN targeting)');
  });
});

describe('a managed browser proxy', () => {
  const parse = (v: unknown) => ProxyInput.parse(v);
  const code = (f: () => unknown) => { try { f(); } catch (e) { return [(e as BrowserError).status, (e as BrowserError).code, (e as Error).message]; } return null; };

  test('takes state, city, asn and network; resolves them; the sandbox create carries them', () => {
    const p = resolveProxy(parse({ type: 'managed', state: 'US-CA', city: 'Los Angeles', asn: 'AS7018', network: 'mobile' }));
    expect(p).toEqual({ type: 'managed', country: 'US', target: { state: 'US-CA', city: 'Los Angeles', asn: 7018, network: 'mobile' } });
    expect(sandboxNetwork(p)).toEqual({ network: { residential_proxy: { country: 'us', state: 'US-CA', city: 'Los Angeles', asn: 7018, network: 'mobile' } } });
    // No targeting: exactly as before.
    expect(resolveProxy(parse({ type: 'managed', country: 'US' }))).toEqual({ type: 'managed', country: 'US' });
    expect(sandboxNetwork(resolveProxy(parse({ type: 'managed', country: 'US' })))).toEqual({ network: { residential_proxy: { country: 'us' } } });
    expect(sandboxNetwork(resolveProxy(parse({ type: 'managed', network: 'residential' })))).toEqual({ network: { residential_proxy: true } });
    expect(() => parse({ type: 'managed', zip: '10001' })).toThrow();
  });

  test('a malformed field is 400 proxy_invalid; a combination nothing serves is 400 residential_targeting_unsupported', () => {
    expect(code(() => checkProxy(parse({ type: 'managed', country: 'US', state: 'US-XX' })))).toEqual(
      [400, 'proxy_invalid', expect.stringContaining('state US-XX is not an ISO 3166-2 subdivision of US')]);
    expect(code(() => checkProxy(parse({ type: 'managed', city: 'Paris' })))).toEqual([400, 'proxy_invalid', expect.stringContaining('city needs a country')]);
    process.env.RESIDENTIAL_PROXY_PROVIDERS = 'iproyal,brightdata';
    expect(code(() => checkProxy(parse({ type: 'managed', country: 'US', network: 'mobile' })))).toEqual([400, 'residential_targeting_unsupported',
      'proxy: no residential provider on this deployment can target country US, the mobile pool (iproyal: no mobile pool; brightdata: no mobile pool on a residential zone)']);
    expect(code(() => checkProxy(parse({ type: 'managed', country: 'US', city: 'Austin' })))).toBeNull();
    // Nothing configured: the create's own residential_proxy_unavailable answers, as before.
    for (const k of ENV) delete process.env[k];
    expect(code(() => checkProxy(parse({ type: 'managed', country: 'US', network: 'mobile' })))).toBeNull();
  });

  test('reads show what was asked and where the lookup placed the exit, only for a targeted proxy', () => {
    const t = resolveProxy(parse({ type: 'managed', country: 'US', state: 'US-CA', city: 'Los Angeles' }));
    const geo = launchGeo('US', { country: 'US', timezone: 'America/Los_Angeles' });
    expect(proxyView(t, { exitIp: '198.51.100.9', geo, place: { city: 'Los Angeles', region: 'California' } })).toEqual({
      type: 'managed', server: null, authenticated: false, exit_ip: '198.51.100.9', country: 'US', timezone: 'America/Los_Angeles', locale: 'en-US',
      state: 'US-CA', city: 'Los Angeles', asn: null, network: 'residential', exit_city: 'Los Angeles', exit_region: 'California', exit_in_target: true,
    });
    expect(proxyView(t, { exitIp: '198.51.100.9', geo, place: { city: 'Fresno', region: 'California' } }).exit_in_target).toBe(false);
    expect(proxyView(t, { exitIp: null, geo, place: null }).exit_in_target).toBeNull();
    // No targeting: the view has exactly its old keys.
    expect(Object.keys(proxyView(resolveProxy(parse({ type: 'managed', country: 'US' }))))).toEqual(
      ['type', 'server', 'authenticated', 'exit_ip', 'country', 'timezone', 'locale']);
  });

  test('a targeted state sets the zone when the lookup gives none in the country', () => {
    const ca = resolveProxy(parse({ type: 'managed', state: 'US-CA' }));
    expect(launchGeo(ca.country, geoLookupFor(ca, null)).timezone).toBe('America/Los_Angeles');
    // The lookup's own zone in the country wins: it knows where the exit is.
    expect(launchGeo(ca.country, geoLookupFor(ca, { country: 'US', timezone: 'America/Denver' })).timezone).toBe('America/Denver');
    // A lookup elsewhere, or with no zone: the state's.
    expect(launchGeo(ca.country, geoLookupFor(ca, { country: 'PT', timezone: 'Europe/Lisbon' })).timezone).toBe('America/Los_Angeles');
    // No state: the lookup unchanged.
    const us = resolveProxy(parse({ type: 'managed', country: 'US' }));
    expect(geoLookupFor(us, null)).toBeNull();
    expect(targetZone({ state: 'AU-WA' })).toBe('Australia/Perth');
    expect(targetZone({ state: 'GB-ENG' })).toBeNull();
    expect(subdivisionOf('CA-QC')).toEqual({ name: 'Quebec', zone: 'America/Toronto' });
  });
});

describe('the exit', () => {
  test('the lookup\'s city and region are read when it gives them, and left out when not', () => {
    expect(parseLookup({ ip: '1.2.3.4', country: 'US', timezone: 'America/Chicago', city: 'Austin', region: 'Texas' }))
      .toEqual({ ip: '1.2.3.4', country: 'US', timezone: 'America/Chicago', city: 'Austin', region: 'Texas' });
    expect(parseLookup({ ip: '1.2.3.4', country: 'US' })).toEqual({ ip: '1.2.3.4', country: 'US', timezone: null });
    expect(parseLookup({ ip: '1.2.3.4', country: 'US', city: 'x\u0000y', region: 'r'.repeat(101) })).toEqual({ ip: '1.2.3.4', country: 'US', timezone: null });
  });

  test('matched best effort: a city by its normalized name (either a prefix of the other), a state by its name or code', () => {
    const la: ResidentialTarget = { country: 'us', state: 'US-CA', city: 'Los Angeles' };
    expect(exitInTarget(la, { city: 'Los Angeles', region: 'California' })).toBe(true);
    expect(exitInTarget({ country: 'us', city: 'New York' }, { city: 'New York City', region: 'New York' })).toBe(true);
    expect(exitInTarget({ country: 'br', city: 'São Paulo' }, { city: 'Sao Paulo', region: 'Sao Paulo' })).toBe(true);
    expect(exitInTarget(la, { city: 'Los Angeles', region: 'Nevada' })).toBe(false);
    expect(exitInTarget(la, { city: 'Fresno', region: null })).toBe(false);
    expect(exitInTarget(la, { city: 'Los Angeles', region: null })).toBeNull();
    expect(exitInTarget({ country: 'us', state: 'US-TX' }, { city: null, region: 'TX' })).toBe(true);
    // A state the tables do not name: unknown, not a mismatch.
    expect(exitInTarget({ country: 'gb', state: 'GB-ENG' }, { city: 'London', region: 'England' })).toBeNull();
    // Nothing beyond the country asked: null.
    expect(exitInTarget({ country: 'us', asn: 7018 }, { city: 'Austin', region: 'Texas' })).toBeNull();
  });
});
