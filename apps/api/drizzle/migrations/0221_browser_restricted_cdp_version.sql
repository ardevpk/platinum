-- Restricted CDP kept current in existing browsers (browsers/service.ts keepRestrictedCurrent):
-- the filter generation a restricted browser's guest was last proven to run
-- (guest/cdp-filter.cjs GENERATION), and the upgrades in place that failed in a row since.
-- A paused browser recorded current gets its CDP URL without a resume; one recorded stale is
-- not woken by a connection (api/sandboxes.ts resume as the host edge) until it is upgraded.
--
-- browsers is regional. Expand-only: restricted_cdp_version is nullable with no default (null =
-- full access, or a restricted browser set up before it was recorded, which counts as stale),
-- a catalog-only ADD COLUMN; restricted_upgrade_failures has a constant default, also
-- catalog-only on Postgres 11 and later.
--
-- Numbered 0221 behind 0220: renumber if another migration lands first.
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "restricted_cdp_version" integer;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "restricted_upgrade_failures" integer DEFAULT 0 NOT NULL;
