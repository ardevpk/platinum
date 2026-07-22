-- Opt-in Idempotency-Key support for POST /v1/sandboxes (2026-07-22).
-- Pure expand: one new table, nothing existing is touched or rewritten, so it
-- is safe to apply BEFORE the code that reads it (and the pre-change binary is
-- unaffected by it). Rollback is DROP TABLE with no data-loss concern: rows are
-- 24h-ephemeral and swept by the reconciler.
--
-- The unique index name deliberately contains neither 'org_name' nor 'vsock':
-- the create handler's 23505 catch substring-matches both of those.
-- IF NOT EXISTS throughout so a partial apply / re-run is safe.
CREATE TABLE IF NOT EXISTS "sandbox_idempotency_keys" (
	"org_id" text NOT NULL,
	"actor_key" text NOT NULL,
	"key" text NOT NULL,
	"sandbox_id" text NOT NULL,
	"request_hash" text NOT NULL,
	"response" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "sbx_idem_org_actor_key_uniq" ON "sandbox_idempotency_keys" USING btree ("org_id","actor_key","key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sbx_idem_created_at_idx" ON "sandbox_idempotency_keys" USING btree ("created_at");
