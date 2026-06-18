-- Reconcile schema drift: these 6 columns existed in schema.ts (and the drizzle
-- meta snapshot) but were never emitted into a .sql migration — they reached the
-- dev DB via `push`/hand-run SQL, so a freshly-migrated DB (e.g. the 2026-06-18
-- prod bring-up) was missing them and the host command poll 500'd on
-- "column acked_at does not exist". ADD COLUMN IF NOT EXISTS = idempotent
-- (no-op where the column already exists, e.g. the dev DB), expand-only.
ALTER TABLE "host_commands" ADD COLUMN IF NOT EXISTS "acked_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN IF NOT EXISTS "capture" text DEFAULT 'none' NOT NULL;
--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN IF NOT EXISTS "capture_condition" jsonb;
--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN IF NOT EXISTS "capture_env" jsonb;
--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN IF NOT EXISTS "last_used_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "webhooks" ADD COLUMN IF NOT EXISTS "secret_enc" jsonb;
