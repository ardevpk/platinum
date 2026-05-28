-- Phase 2 of the family/H2H replica architecture (see apps/api/src/db/
-- schema.ts comments on sandboxes.snap_version and sandbox_replicas).
-- The CP bumps snap_version atomically when the source host reports an
-- S3 snap upload completed; the host-agent's warm_chunks op populates
-- sandbox_replicas rows for each family peer that has finished caching
-- the corresponding chunks. The /resume auto-migrate path joins on
-- (sandbox_id, snap_version) to pick a warm-cache target. Idempotent.

ALTER TABLE sandboxes
  ADD COLUMN IF NOT EXISTS snap_version bigint NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS sandbox_replicas (
  sandbox_id   text   NOT NULL REFERENCES sandboxes(id) ON DELETE CASCADE,
  host_id      text   NOT NULL REFERENCES hosts(id)     ON DELETE CASCADE,
  snap_version bigint NOT NULL,
  warmed_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sandbox_id, host_id)
);

CREATE INDEX IF NOT EXISTS replicas_sandbox_version_idx
  ON sandbox_replicas (sandbox_id, snap_version);
