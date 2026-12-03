-- Runners as compute: a hard lifetime on any sandbox, and named runner caches.
--
-- sandboxes.expires_at: set by ttl_seconds on POST /v1/sandboxes and PATCH
-- /v1/sandboxes/:id; the expiry sweep (src/sandboxTtl.ts) deletes a sandbox past
-- it. Nullable, no default: a catalog-only ADD COLUMN, null (no lifetime) for
-- every existing row. Expand-only.
--
-- runner_sticky_leases.mount_path / finished_at: a named cache's copy
-- (src/runners/apiCaches.ts) records where its VM mounts it and when
-- POST /v1/sandboxes/:id/runner/finish ended it. Nullable, no default; null on
-- every sticky-disk copy. Expand-only.
--
-- Metadata records sandboxes_expires_at_idx; the hot-table index is built
-- CONCURRENTLY outside this transaction by
-- migrations/2026-12-03-sandboxes-expires-at-index.sql.
ALTER TABLE "runner_sticky_leases" ADD COLUMN IF NOT EXISTS "mount_path" text;--> statement-breakpoint
ALTER TABLE "runner_sticky_leases" ADD COLUMN IF NOT EXISTS "finished_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "expires_at" timestamp with time zone;
