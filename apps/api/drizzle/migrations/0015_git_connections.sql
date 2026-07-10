-- EXPERIMENTAL apps — reusable git provider connections (PAT + GitHub App
-- installations), per org. ADDITIVE: one new table, no changes to existing
-- schema. Drop it with the apps feature.

CREATE TABLE IF NOT EXISTS "git_connections" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"provider" text DEFAULT 'github' NOT NULL,
	"kind" text NOT NULL,
	"name" text,
	"account_login" text,
	"token_enc" jsonb,
	"installation_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "git_connections" ADD CONSTRAINT "git_connections_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "git_connections_org_idx" ON "git_connections" USING btree ("org_id");
