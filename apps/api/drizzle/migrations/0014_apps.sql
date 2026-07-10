-- EXPERIMENTAL on-demand app deployment (flag flags.apps_enabled).
--
-- ADDITIVE ONLY: two new orchestration tables. NO changes to sandboxes/
-- templates — an app's built rootfs is a `templates` row and its live VM is a
-- `sandboxes` row, so this migration touches neither. Dropping these two tables
-- (+ the apps/ module + wiring lines + the flag) removes the feature with zero
-- residue in the core schema.

CREATE TABLE IF NOT EXISTS "apps" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id"),
  "slug" text NOT NULL,
  "name" text,
  "source" jsonb NOT NULL,
  "build_env" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "runtime_env" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "port" integer NOT NULL,
  "health_path" text DEFAULT '/' NOT NULL,
  "cpu" integer,
  "ram_mb" integer,
  "disk_gb" integer,
  "region" text,
  "current_deployment_id" text,
  "current_sandbox_id" text,
  "state" text DEFAULT 'created' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "created_by" text,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "deleted_at" timestamp with time zone
);
--> statement-breakpoint
-- Slug unique per org among LIVE apps — mirrors sandboxes_org_name_uniq.
CREATE UNIQUE INDEX IF NOT EXISTS "apps_org_slug_uniq"
  ON "apps" ("org_id", "slug") WHERE "deleted_at" IS NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "app_deployments" (
  "id" text PRIMARY KEY NOT NULL,
  "app_id" text NOT NULL REFERENCES "apps"("id") ON DELETE CASCADE,
  "org_id" text NOT NULL,
  "seq" integer NOT NULL,
  "source" jsonb NOT NULL,
  "template_id" text,
  "sandbox_id" text,
  "env_snapshot" jsonb,
  "status" text DEFAULT 'building' NOT NULL,
  "error_message" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "created_by" text
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "app_deployments_app_seq_uniq"
  ON "app_deployments" ("app_id", "seq");
