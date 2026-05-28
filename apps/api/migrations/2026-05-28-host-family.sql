-- Add the snapshot-compatibility `family` anchor to hosts and the
-- companion index. Idempotent: re-runnable on a DB that already has
-- the column. See apps/api/src/db/schema.ts for the field's intent
-- (anchor for cross-host migration compatibility; CP refuses cross-
-- family migration up front instead of letting CH /restore fail at
-- VCPU init with CpuidCheckCompatibility 130 s into the operation).

ALTER TABLE hosts ADD COLUMN IF NOT EXISTS family text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS hosts_family_idx ON hosts (family, state);
