// Default public↔datacenter map — the code baseline that both `regions.ts` (as
// its fallback) and `config.ts` (as the `placement.regions` REGISTRY default)
// build on. It lives in its OWN leaf module (zero imports) on purpose: config.ts
// needs this value at module-eval time to seed the default, and regions.ts needs
// it as a fallback while ALSO importing config.ts for the live value — putting the
// const here is what keeps config ↔ regions from forming an import cycle.
//
// Editing regions in production happens LIVE via app_config (K.REGIONS), not here.
// This is only the code default / safety fallback.
export interface RegionDef {
  label: string;
  datacenters: string[]; // internal DC codes (hosts.region values)
}

// Launch set. The EU datacenters pool under one public region so a caller picking
// eu-west gets any of them with automatic fallback. nl-ams (Scaleway Amsterdam,
// AMS-2) is the prod cluster's DC — callers pick `eu-west`, never the raw DC.
export const DEFAULT_REGIONS: Record<string, RegionDef> = {
  'eu-west': { label: 'EU West', datacenters: ['fr-par', 'waw-3', 'nl-ams'] },
};
