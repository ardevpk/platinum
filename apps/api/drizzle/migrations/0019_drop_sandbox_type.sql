-- Drop the redundant sandboxes.type (persistent/ephemeral) column.
--
-- "type" was only ever a shorthand for a preset of the three lifecycle fields
-- (auto_stop_minutes / auto_archive_days / auto_delete_days). Those fields now
-- fully describe a sandbox's lifecycle on their own, so the type axis is pure
-- redundancy — and confusing (it can silently disagree with the auto_* values a
-- caller sets explicitly). Nothing queries the column (its index was never used
-- in a query) and — as of the prior deploy — no running code reads or writes it.
--
-- Expand-contract: the code that wrote this column shipped in the previous
-- release, so by the time this migration runs the still-live color no longer
-- inserts it — safe to drop. Postgres drops the partial index
-- sandboxes_type_idx automatically with the column; the explicit DROP INDEX IF
-- EXISTS is belt-and-suspenders. IF EXISTS on both makes this idempotent.
DROP INDEX IF EXISTS "sandboxes_type_idx";
ALTER TABLE "sandboxes" DROP COLUMN IF EXISTS "type";
