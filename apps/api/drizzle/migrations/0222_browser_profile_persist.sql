-- Persist profiles (browsers/persist.ts, browsers/profiles.ts): a browser created with
-- `persist: true` saves itself into its profile at every stop the API makes, and is that
-- profile's one writer until it is deleted.
--
-- browser_profiles.persist_browser_id: the browser that holds the profile's writer lease, null
-- when none. Taken with a conditional UPDATE (... WHERE persist_browser_id IS NULL), so two
-- persist creates never both hold it. browsers.profile_id: the profile the create started from;
-- persist: whether it saves back into it; last_persist_at / last_persist_error: the outcome of the
-- latest save at a stop; persist_claim / persist_claim_at: the one save-before-stop running for the
-- browser, so a pause, a delete and a sweep never save it twice at once. Expand-only: nullable
-- columns and a constant default are catalog-only ADD COLUMNs.
--
-- browser_profiles is a GLOBAL table on the pt_global publication: a subscriber must have the
-- column before the home database publishes a row carrying it, or that subscription stops with
-- "missing replicated column". infra/deploy-bundle.sh migrates subscriber regions before the home
-- node. browsers is regional.
ALTER TABLE "browser_profiles" ADD COLUMN IF NOT EXISTS "persist_browser_id" text;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "profile_id" text;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "persist" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "last_persist_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "last_persist_error" jsonb;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "persist_claim" text;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "persist_claim_at" timestamp with time zone;
