-- Runners as compute: sandbox hard lifetime, named runner caches, and OIDC
-- trusts. One migration for the two feature parts below; expand-only.
--
-- OIDC trusts (oidc/service.ts): which CI identity tokens may be exchanged at
-- POST /v1/auth/oidc/exchange for a short-lived API key of an organization,
-- and the api_keys column that ties each minted key to its trust.
--
-- oidc_trusts is GLOBAL (db/ownership.ts) beside api_keys: every read and write
-- goes through dbGlobal; add it to the pt_global publication as for
-- browser_signing_keys (docs/multi-region-db.md).
--
-- api_keys.oidc_trust_id is nullable with no default: a catalog-only ADD COLUMN,
-- null for every existing key. The index is partial, so it holds only OIDC keys.
-- Expand-only.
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
CREATE TABLE IF NOT EXISTS "oidc_trusts" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"issuer" text NOT NULL,
	"audience" text NOT NULL,
	"subject_pattern" text NOT NULL,
	"claims" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"scopes" jsonb NOT NULL,
	"ttl_seconds" integer NOT NULL,
	"name" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "oidc_trust_id" text;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "oidc_trusts" ADD CONSTRAINT "oidc_trusts_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "oidc_trusts_issuer_idx" ON "oidc_trusts" USING btree ("issuer");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "oidc_trusts_org_idx" ON "oidc_trusts" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "api_keys_oidc_trust_id_idx" ON "api_keys" USING btree ("oidc_trust_id") WHERE "api_keys"."oidc_trust_id" is not null;--> statement-breakpoint
ALTER TABLE "runner_sticky_leases" ADD COLUMN IF NOT EXISTS "mount_path" text;--> statement-breakpoint
ALTER TABLE "runner_sticky_leases" ADD COLUMN IF NOT EXISTS "finished_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "expires_at" timestamp with time zone;
