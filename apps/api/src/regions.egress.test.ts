// The country a region's sandboxes appear to be in with no proxy (RegionDef egress_country).
//
// A browser with no proxy that names no place presents this country's languages and timezone
// (browsers/service.ts), so they agree with the address a page sees. The code default names one
// per launch region; the live map (app_config placement.regions) may name its own, and a live map
// set only for another field (api_origin, as Production's is) must not lose the default.

import { test, expect, beforeEach, mock } from 'bun:test';

let regionMap: Record<string, any> | null = null;

const realConfig = await import('./config');
mock.module('./config', () => ({
  ...realConfig,
  cfgJson: (key: string) => (key === realConfig.K.REGIONS ? regionMap : (realConfig.cfgJson as any)(key)),
}));
const { egressCountryForRegion } = await import('./regions');
const { DEFAULT_REGIONS } = await import('./regionsDefault');

beforeEach(() => { regionMap = null; });

test('the code default names the egress country of each launch region', () => {
  expect(DEFAULT_REGIONS['eu-west'].egress_country).toBe('FR');
  expect(DEFAULT_REGIONS['us-east'].egress_country).toBe('US');
  expect(egressCountryForRegion('eu-west')).toBe('FR');
  expect(egressCountryForRegion('us-east')).toBe('US');
  // Every default region names one, so a region added to the code without it is caught here.
  for (const [key, def] of Object.entries(DEFAULT_REGIONS)) expect(def.egress_country, key).toMatch(/^[A-Z]{2}$/);
});

test('the live map wins, in any case', () => {
  regionMap = { 'eu-west': { label: 'EU West', datacenters: ['eu-west', 'nl-ams'], egress_country: 'nl' } };
  expect(egressCountryForRegion('eu-west')).toBe('NL');
});

test('a live map that names no egress country keeps the code default for the same key', () => {
  regionMap = {
    'eu-west': { label: 'EU West', datacenters: ['eu-west', 'fr-par', 'nl-ams'], api_origin: 'https://api.platinum.dev' },
    'us-east': { label: 'US East', datacenters: ['us-east'], egress_country: '   ' },
  };
  expect(egressCountryForRegion('eu-west')).toBe('FR');
  expect(egressCountryForRegion('us-east')).toBe('US');
});

test('a region with neither, an unknown region, no region, or a malformed value has none', () => {
  regionMap = {
    lab: { label: 'Lab', datacenters: ['lab'] },
    odd: { label: 'Odd', datacenters: ['odd'], egress_country: 'USA' },
    num: { label: 'Num', datacenters: ['num'], egress_country: 33 },
  };
  expect(egressCountryForRegion('lab')).toBeNull();
  expect(egressCountryForRegion('odd')).toBeNull();
  expect(egressCountryForRegion('num')).toBeNull();
  expect(egressCountryForRegion('nowhere')).toBeNull();
  expect(egressCountryForRegion(null)).toBeNull();
  expect(egressCountryForRegion(undefined)).toBeNull();
  expect(egressCountryForRegion('')).toBeNull();
  // Keys every object has are not regions.
  expect(egressCountryForRegion('constructor')).toBeNull();
  expect(egressCountryForRegion('__proto__')).toBeNull();
});
