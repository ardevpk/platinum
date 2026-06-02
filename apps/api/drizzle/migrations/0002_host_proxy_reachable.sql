ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "proxy_reachable" boolean;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "proxy_checked_at" timestamp with time zone;
