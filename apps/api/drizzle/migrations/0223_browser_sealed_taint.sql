-- A browser created from a sealed profile (exportable: false) is marked, and never unmarked:
-- browsers.sealed_at. Such a browser saves only into sealed profiles (browsers/profiles.ts
-- saveProfile), so a sealed profile's state can no longer be copied into an exportable profile
-- and downloaded from there. Expand-only: a nullable column with no default is a catalog-only ADD.
-- browsers is regional.
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "sealed_at" timestamp with time zone;
