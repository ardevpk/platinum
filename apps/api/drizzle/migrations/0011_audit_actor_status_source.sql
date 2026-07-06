-- Audit-event actor attribution + outcome. Guarded (IF NOT EXISTS) like
-- 0004/0006 so the migration is a no-op on any DB where the columns were
-- pre-applied by hand — expand-only, nullable, no backfill needed.
ALTER TABLE "audit_events" ADD COLUMN IF NOT EXISTS "actor_user_id" text;--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN IF NOT EXISTS "actor_type" text;--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN IF NOT EXISTS "status" text;--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN IF NOT EXISTS "source" text;
