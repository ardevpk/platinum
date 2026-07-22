-- Build-progress heartbeat (2026-07-22). ADDITIVE: two nullable columns on
-- templates, no changes to existing rows. The host-agent streams build output
-- incrementally; each chunk stamps build_last_output_at (drives the panel's
-- "last output Ns ago" alive/investigate signal) and derives a coarse build_phase
-- (pulling / apt / pip / npm / baking / boot-test). NULL until the first chunk;
-- only read while state='building'. IF NOT EXISTS so a partial apply / re-run is safe.
ALTER TABLE "templates" ADD COLUMN IF NOT EXISTS "build_last_output_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN IF NOT EXISTS "build_phase" text;
