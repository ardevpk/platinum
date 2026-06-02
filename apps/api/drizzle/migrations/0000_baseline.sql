CREATE TABLE IF NOT EXISTS "api_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"user_id" text,
	"prefix" text NOT NULL,
	"hash" text NOT NULL,
	"scopes" jsonb NOT NULL,
	"name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "api_keys_prefix_unique" UNIQUE("prefix")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "audit_events" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text,
	"api_key_id" text,
	"action" text NOT NULL,
	"resource_type" text,
	"resource_id" text,
	"metadata" jsonb DEFAULT '{}'::jsonb,
	"ip" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "billing_events" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"sandbox_id" text,
	"event_type" text NOT NULL,
	"size_class" text,
	"storage_tier" text,
	"quantity" bigint NOT NULL,
	"unit_price_micros" bigint NOT NULL,
	"ts" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cloud_providers" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"default_region" text,
	"secrets_enc" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "host_bootstrap_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"label" text,
	"region" text,
	"created_by" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"used_by_host_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "host_bootstrap_tokens_token_hash_key" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "host_commands" (
	"id" text PRIMARY KEY NOT NULL,
	"host_id" text NOT NULL,
	"sandbox_id" text,
	"op" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"result" jsonb,
	"error_message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"picked_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"visibility_timeout_s" integer DEFAULT 1800 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "host_events" (
	"id" text PRIMARY KEY NOT NULL,
	"ts" timestamp with time zone DEFAULT now() NOT NULL,
	"host_id" text NOT NULL,
	"sandbox_id" text,
	"kind" text NOT NULL,
	"severity" text NOT NULL,
	"message" text NOT NULL,
	"context" jsonb
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hosts" (
	"id" text PRIMARY KEY NOT NULL,
	"region" text NOT NULL,
	"zone" text NOT NULL,
	"public_ip" text NOT NULL,
	"internal_ip" text,
	"state" text NOT NULL,
	"cpu_total" integer NOT NULL,
	"ram_total_mb" integer NOT NULL,
	"disk_total_gb" integer NOT NULL,
	"cpu_allocated" integer DEFAULT 0 NOT NULL,
	"ram_allocated_mb" integer DEFAULT 0 NOT NULL,
	"disk_allocated_gb" integer DEFAULT 0 NOT NULL,
	"last_heartbeat" timestamp with time zone NOT NULL,
	"agent_version" text,
	"metadata" jsonb DEFAULT '{}'::jsonb,
	"gpu_total" integer DEFAULT 0 NOT NULL,
	"gpu_allocated" integer DEFAULT 0 NOT NULL,
	"provider" text DEFAULT '' NOT NULL,
	"provider_instance_id" text DEFAULT '' NOT NULL,
	"provider_region" text DEFAULT '' NOT NULL,
	"provider_id" text,
	"price_per_hour_cents" integer DEFAULT 0 NOT NULL,
	"lifetime_cost_cents" integer DEFAULT 0 NOT NULL,
	"provider_sku" text DEFAULT '' NOT NULL,
	"family" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "sandbox_replicas" (
	"sandbox_id" text NOT NULL,
	"host_id" text NOT NULL,
	"snap_version" bigint NOT NULL,
	"warmed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sandbox_replicas_pkey" PRIMARY KEY("sandbox_id","host_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "sandboxes" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"template_id" text NOT NULL,
	"host_id" text,
	"region" text,
	"type" text DEFAULT 'persistent' NOT NULL,
	"state" text NOT NULL,
	"cpu" integer NOT NULL,
	"ram_mb" integer NOT NULL,
	"disk_gb" integer NOT NULL,
	"gpus" integer DEFAULT 0 NOT NULL,
	"vsock_cid" integer,
	"internal_ip" text,
	"exposed_ports" jsonb DEFAULT '[]'::jsonb,
	"metadata" jsonb DEFAULT '{}'::jsonb,
	"error_message" text,
	"auto_stop_minutes" integer DEFAULT 0,
	"auto_archive_days" integer DEFAULT 0,
	"auto_delete_days" integer DEFAULT 0,
	"last_activity_at" timestamp with time zone,
	"language" text,
	"env_vars" jsonb DEFAULT '{}'::jsonb,
	"forked_from_id" text,
	"archive_s3_bucket" text,
	"archive_s3_key" text,
	"archive_s3_etag" text,
	"archived_size_bytes" bigint,
	"backup_state" text DEFAULT 'none',
	"last_backup_at" timestamp with time zone,
	"backup_s3_bucket" text,
	"backup_s3_key" text,
	"backup_s3_etag" text,
	"backup_size_bytes" bigint,
	"backup_interval_min" integer DEFAULT 60,
	"prev_host_id" text,
	"snap_refs_bucket" text,
	"snap_refs_rootfs_key" text,
	"snap_refs_rootfs_size" bigint,
	"snap_refs_mem_key" text,
	"snap_refs_mem_size" bigint,
	"snap_refs_sidecar_key" text,
	"snap_refs_uploaded_at" timestamp with time zone,
	"snap_version" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "snapshots" (
	"id" text PRIMARY KEY NOT NULL,
	"sandbox_id" text NOT NULL,
	"manifest_key" text NOT NULL,
	"manifest_signature" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"unique_bytes" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "status_samples" (
	"component" text NOT NULL,
	"status" text NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	CONSTRAINT "status_samples_pkey" PRIMARY KEY("component","ts")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "templates" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text,
	"name" text NOT NULL,
	"version" text NOT NULL,
	"region" text,
	"kernel_path" text NOT NULL,
	"rootfs_path" text NOT NULL,
	"default_cpu" integer NOT NULL,
	"default_ram_mb" integer NOT NULL,
	"default_disk_gb" integer NOT NULL,
	"state" text NOT NULL,
	"content_hash" text,
	"image" text,
	"entrypoint" text,
	"ready_cmd" text,
	"build_logs" text,
	"build_spec" jsonb,
	"host_id" text,
	"manifest_s3_key" text,
	"manifest_sha256" text,
	"chunk_size" integer,
	"total_size_bytes" bigint,
	"chunk_count" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "token_revocations" (
	"token" text PRIMARY KEY NOT NULL,
	"revoked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reason" text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "volumes" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"host_id" text,
	"size_gb" integer NOT NULL,
	"backing_type" text DEFAULT 'local_nvme' NOT NULL,
	"backing_path" text,
	"state" text NOT NULL,
	"attached_to" text,
	"attached_device_path" text,
	"attached_at" timestamp with time zone,
	"mount_path" text DEFAULT '/mnt/data',
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "webhook_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"webhook_id" text NOT NULL,
	"org_id" text NOT NULL,
	"event" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"response_code" integer,
	"response_body_sample" text,
	"error_message" text,
	"next_retry_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "webhooks" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"url" text NOT NULL,
	"secret" text NOT NULL,
	"events" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "bauth_account" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "bauth_invitation" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"email" text NOT NULL,
	"role" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"inviter_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "bauth_member" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "bauth_organization" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"logo" text,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bauth_organization_slug_key" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "bauth_session" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"token" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"active_organization_id" text,
	"impersonated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bauth_session_token_key" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "bauth_user" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"name" text,
	"image" text,
	"role" text,
	"banned" boolean DEFAULT false NOT NULL,
	"ban_reason" text,
	"ban_expires" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bauth_user_email_key" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "bauth_verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_user_id_bauth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."bauth_user"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "billing_events" ADD CONSTRAINT "billing_events_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "host_commands" ADD CONSTRAINT "host_commands_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "hosts" ADD CONSTRAINT "hosts_provider_id_cloud_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."cloud_providers"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "sandbox_replicas" ADD CONSTRAINT "sandbox_replicas_sandbox_id_sandboxes_id_fk" FOREIGN KEY ("sandbox_id") REFERENCES "public"."sandboxes"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "sandbox_replicas" ADD CONSTRAINT "sandbox_replicas_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_template_id_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."templates"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "snapshots" ADD CONSTRAINT "snapshots_sandbox_id_sandboxes_id_fk" FOREIGN KEY ("sandbox_id") REFERENCES "public"."sandboxes"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "templates" ADD CONSTRAINT "templates_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "templates" ADD CONSTRAINT "templates_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volumes" ADD CONSTRAINT "volumes_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volumes" ADD CONSTRAINT "volumes_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volumes" ADD CONSTRAINT "volumes_attached_to_sandboxes_id_fk" FOREIGN KEY ("attached_to") REFERENCES "public"."sandboxes"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_webhook_id_webhooks_id_fk" FOREIGN KEY ("webhook_id") REFERENCES "public"."webhooks"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "bauth_account" ADD CONSTRAINT "bauth_account_user_id_bauth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."bauth_user"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "bauth_invitation" ADD CONSTRAINT "bauth_invitation_organization_id_bauth_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."bauth_organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "bauth_invitation" ADD CONSTRAINT "bauth_invitation_inviter_id_bauth_user_id_fk" FOREIGN KEY ("inviter_id") REFERENCES "public"."bauth_user"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "bauth_member" ADD CONSTRAINT "bauth_member_organization_id_bauth_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."bauth_organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "bauth_member" ADD CONSTRAINT "bauth_member_user_id_bauth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."bauth_user"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "bauth_session" ADD CONSTRAINT "bauth_session_user_id_bauth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."bauth_user"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_org_time_idx" ON "audit_events" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_created_idx" ON "audit_events" USING btree ("created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bill_org_ts_idx" ON "billing_events" USING btree ("org_id","ts");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bill_sbx_ts_idx" ON "billing_events" USING btree ("sandbox_id","ts");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_ts_idx" ON "billing_events" USING btree ("ts" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_providers_kind_name_idx" ON "cloud_providers" USING btree ("kind","name");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "host_bootstrap_tokens_unused_idx" ON "host_bootstrap_tokens" USING btree ("expires_at") WHERE "host_bootstrap_tokens"."used_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cmd_host_status_idx" ON "host_commands" USING btree ("host_id","status","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "host_cmd_created_idx" ON "host_commands" USING btree ("created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "host_commands_sbx_idx" ON "host_commands" USING btree ("sandbox_id") WHERE "host_commands"."sandbox_id" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "host_events_host_time_idx" ON "host_events" USING btree ("host_id","ts");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "host_events_sbx_time_idx" ON "host_events" USING btree ("sandbox_id","ts");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "host_events_kind_time_idx" ON "host_events" USING btree ("kind","ts");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hosts_state_idx" ON "hosts" USING btree ("state","region");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hosts_provider_idx" ON "hosts" USING btree ("provider","provider_instance_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hosts_family_idx" ON "hosts" USING btree ("family","state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "replicas_sandbox_version_idx" ON "sandbox_replicas" USING btree ("sandbox_id","snap_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sbx_org_state_idx" ON "sandboxes" USING btree ("org_id","state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sbx_host_state_idx" ON "sandboxes" USING btree ("host_id","state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sbx_forked_from_idx" ON "sandboxes" USING btree ("forked_from_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sbx_template_id_idx" ON "sandboxes" USING btree ("template_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sbx_backup_due_idx" ON "sandboxes" USING btree ("backup_state","last_backup_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sandboxes_created_idx" ON "sandboxes" USING btree ("created_at" DESC NULLS FIRST) WHERE "sandboxes"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sandboxes_region_idx" ON "sandboxes" USING btree ("region") WHERE "sandboxes"."region" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sandboxes_type_idx" ON "sandboxes" USING btree ("type") WHERE "sandboxes"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "sandboxes_host_vsock_cid_uniq" ON "sandboxes" USING btree ("host_id","vsock_cid") WHERE "sandboxes"."deleted_at" is null and "sandboxes"."vsock_cid" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "snapshots_sandbox_idx" ON "snapshots" USING btree ("sandbox_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "templates_host_id_idx" ON "templates" USING btree ("host_id") WHERE "templates"."host_id" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "templates_region_idx" ON "templates" USING btree ("region") WHERE "templates"."region" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "webhook_deliveries_retry_idx" ON "webhook_deliveries" USING btree ("status","next_retry_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "webhook_deliveries_hook_idx" ON "webhook_deliveries" USING btree ("webhook_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bauth_account_user_idx" ON "bauth_account" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bauth_account_provider_idx" ON "bauth_account" USING btree ("provider_id","account_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bauth_invitation_email_idx" ON "bauth_invitation" USING btree ("email");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bauth_member_org_user_idx" ON "bauth_member" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bauth_session_user_idx" ON "bauth_session" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bauth_session_token_idx" ON "bauth_session" USING btree ("token");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bauth_user_email_idx" ON "bauth_user" USING btree ("email");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bauth_verification_identifier_idx" ON "bauth_verification" USING btree ("identifier");