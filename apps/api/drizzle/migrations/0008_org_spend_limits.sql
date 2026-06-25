ALTER TABLE "credit_accounts" ADD COLUMN "usage_limit_micros" bigint;--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD COLUMN "usage_alert_micros" bigint;--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD COLUMN "period_start" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD COLUMN "alerted_mask" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD COLUMN "alert_notified" boolean DEFAULT false NOT NULL;