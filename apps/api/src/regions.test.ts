// Region registry invariants. The model is public region → datacenters; these
// guard the resolution logic AND that no live datacenter is orphaned from a
// public region (an orphaned DC's hosts can't be reached via the public region
// API — exactly the leak/fallback gap this replaced). Run: `bun test src/regions.test.ts`.
import { test, expect } from 'bun:test';
import {
  resolveRegionToDatacenters, listRegions,
  normalizeToPublicRegion, publicRegionForDatacenter, isPublicRegion, isKnownDatacenter,
} from './regions';
import { DEFAULT_REGIONS } from './regionsDefault';

// The datacenters live hosts report TODAY (hosts.region): fr-par = the EU dev
// box, nl-ams = the prod cluster. If a new DC is added it MUST be mapped into a
// public region here, or public-region placement skips it.
const LIVE_DATACENTERS = ['fr-par', 'nl-ams'];

test('every public region maps to ≥1 datacenter', () => {
  for (const { key, datacenters } of listRegions()) {
    expect(datacenters.length, `region ${key} has no datacenters`).toBeGreaterThan(0);
  }
});

test('every live datacenter is mapped to a public region (none orphaned)', () => {
  for (const dc of LIVE_DATACENTERS) {
    expect(isKnownDatacenter(dc), `datacenter ${dc} is not in any public region — placement would skip it`).toBe(true);
    expect(isPublicRegion(publicRegionForDatacenter(dc)!), `${dc} maps to a non-region`).toBe(true);
  }
});

test('resolveRegionToDatacenters: public → its DCs, legacy DC → [dc], unknown/empty → null', () => {
  expect(resolveRegionToDatacenters('eu-west')).toEqual(DEFAULT_REGIONS['eu-west'].datacenters);
  expect(resolveRegionToDatacenters('fr-par')).toEqual(['fr-par']);   // legacy raw DC pin
  expect(resolveRegionToDatacenters('us-moon')).toBeNull();           // unknown → anywhere
  expect(resolveRegionToDatacenters('')).toBeNull();
  expect(resolveRegionToDatacenters(null)).toBeNull();
});

test('a public region pools >1 DC so capacity falls back (the QA #6 fix)', () => {
  // eu-west must include both EU DCs, so a sandbox pinned to one full DC still
  // places on the sibling instead of 503ing.
  const dcs = resolveRegionToDatacenters('eu-west')!;
  expect(dcs).toContain('fr-par');
  expect(dcs).toContain('nl-ams');
  expect(dcs.length).toBeGreaterThan(1);
});

test('normalizeToPublicRegion lifts a legacy DC pin to its public region (enables fallback)', () => {
  expect(normalizeToPublicRegion('nl-ams')).toBe('eu-west'); // template pinned to a DC → whole region
  expect(normalizeToPublicRegion('eu-west')).toBe('eu-west');
  expect(normalizeToPublicRegion('nope')).toBeNull();
});

test('us-east is a ready-to-arm preset: known region, resolves to itself, self-tag matches', () => {
  expect(isPublicRegion('us-east')).toBe(true);              // valid create param
  expect(resolveRegionToDatacenters('us-east')).toEqual(['us-east']);
  // A host that registers with the region preset directly (installer default)
  // must place: the preset key is in its own datacenter list.
  expect(resolveRegionToDatacenters('eu-west')).toContain('eu-west');
  expect(publicRegionForDatacenter('eu-west')).toBe('eu-west');
});
