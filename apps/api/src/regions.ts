// Public regions → internal datacenters. The top of the placement hierarchy:
//   public region (eu-west)  →  datacenters (fr-par, waw-3)  →  families (per-DC
//   CPU-compat groups)  →  hosts.
//
// Why this exists: we were leaking raw datacenter codes (fr-par, waw-3) as the
// "region" a caller picks, with NO grouping — so a template pinned to a full DC
// 503'd instead of falling back to a sibling DC in the same region (QA #6). A
// public region maps to one-or-more datacenters; the scheduler places on ANY of
// them with capacity, so a single DC running hot is invisible to users.
//
// This registry is the ONLY place the public↔datacenter mapping lives. Adding a
// datacenter = add its code to a region's `datacenters` (a guard test asserts
// every live host's DC is mapped to some public region, so a new DC can never
// be silently orphaned from placement). Capacity fallback is structural: a
// region IS a set of DCs.

export interface RegionDef {
  label: string;
  datacenters: string[]; // internal DC codes (hosts.region values)
}

// Launch set. The EU datacenters pool under one public region so a caller picking
// eu-west gets any of them with automatic fallback. nl-ams (Scaleway Amsterdam,
// AMS-2) is the prod cluster's DC — callers pick `eu-west`, never the raw DC. Add
// us-east / etc. here as datacenters come online.
export const REGIONS: Record<string, RegionDef> = {
  'eu-west': { label: 'EU West', datacenters: ['fr-par', 'waw-3', 'nl-ams'] },
};

// Every internal DC code that belongs to some public region.
export const KNOWN_DATACENTERS = [...new Set(Object.values(REGIONS).flatMap((r) => r.datacenters))];

export const isPublicRegion = (s: string): boolean => Object.prototype.hasOwnProperty.call(REGIONS, s);
export const isKnownDatacenter = (s: string): boolean => KNOWN_DATACENTERS.includes(s);

// Resolve a requested region to the set of datacenter codes to place on:
//   public region        → its datacenters (fallback across them)
//   raw DC code (legacy)  → [that DC]            (existing template/sandbox pins)
//   null / empty / unknown→ null                 (anywhere — fail-open placement)
export function resolveRegionToDatacenters(input: string | null | undefined): string[] | null {
  if (!input) return null;
  if (REGIONS[input]) return REGIONS[input].datacenters;
  if (isKnownDatacenter(input)) return [input];
  return null;
}

// Reverse map for API display: the public region a datacenter belongs to.
// Falls back to the DC code itself for an unmapped DC (never throws / hides it).
export function publicRegionForDatacenter(dc: string | null | undefined): string | null {
  if (!dc) return null;
  for (const [pub, def] of Object.entries(REGIONS)) if (def.datacenters.includes(dc)) return pub;
  return dc;
}

// Accept a caller-supplied region (public or legacy DC) and normalize it to the
// PUBLIC region for scheduling/inheritance — so a template pinned to a DC gets
// fallback across its whole region. Unknown → null (anywhere). Used at create.
export function normalizeToPublicRegion(input: string | null | undefined): string | null {
  if (!input) return null;
  if (REGIONS[input]) return input;
  if (isKnownDatacenter(input)) return publicRegionForDatacenter(input);
  return null;
}

export const listRegions = () =>
  Object.entries(REGIONS).map(([key, d]) => ({ key, label: d.label, datacenters: d.datacenters }));
