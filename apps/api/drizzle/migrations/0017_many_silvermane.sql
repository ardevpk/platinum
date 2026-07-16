-- IF NOT EXISTS on both: api_keys.expires_at is pre-existing schema drift
-- (column was added to schema.ts without a generated migration, so some
-- environments already carry it from a manual apply); negative_since gets the
-- same guard so a partial apply / re-run can never fail the deploy migrator.
ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD COLUMN IF NOT EXISTS "negative_since" timestamp with time zone;
