ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "created_by" text;--> statement-breakpoint
ALTER TABLE "billing_events" ADD COLUMN IF NOT EXISTS "user_id" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bill_user_ts_idx" ON "billing_events" USING btree ("user_id","ts");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "user_spend_limits" (
	"org_id" text NOT NULL,
	"user_id" text NOT NULL,
	"usage_limit_micros" bigint,
	"period_start" timestamp with time zone,
	"alerted_mask" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_spend_limits_org_id_user_id_pk" PRIMARY KEY("org_id","user_id")
);--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "user_spend_limits" ADD CONSTRAINT "user_spend_limits_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_spend_limits_org_idx" ON "user_spend_limits" USING btree ("org_id");
