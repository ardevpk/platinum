-- Every block volume is format 2. A row inserted without vol_format is format
-- 2 too, never NULL (which read as the retired format 1). Expand-only: every
-- build already writes 2 for a block volume and NULL for a shared one.
ALTER TABLE "volumes" ALTER COLUMN "vol_format" SET DEFAULT 2;
