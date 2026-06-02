ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "runtime" text DEFAULT 'microvm' NOT NULL;
