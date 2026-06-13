-- Dynamic-pool generation tracking. The seed-baker used to pick "newest
-- kortix-default-* by created_at" as THE warm gen, but comp boots the gen its
-- daemon-source content-hashes to — which diverges from newest-by-date when
-- the source reverts to an older fingerprint (git reset, branch switch) or when
-- build-churn leaves newer unused gens around. Divergence → comp's gen has no
-- warm config → silent permanent cold-boot (caught live 2026-06-13: 25s spawns).
-- Fix: track when a template was last SPAWNED FROM and bake/keep warm the gens
-- actually in use, never guess. last_used_at is bumped on every spawn.
ALTER TABLE templates ADD COLUMN IF NOT EXISTS last_used_at timestamptz;

-- Backfill: mark currently-ready templates that still have a live sandbox as
-- used-now, so the new resolver keeps them warm immediately (no cold-boot gap
-- across the deploy).
UPDATE templates SET last_used_at = now()
 WHERE state = 'ready' AND last_used_at IS NULL
   AND EXISTS (
     SELECT 1 FROM sandboxes s
      WHERE s.template_id = templates.id AND s.deleted_at IS NULL
        AND s.state IN ('running','provisioning','stopped')
   );

-- Index the dynamic-pool resolver/reaper queries (name-prefix + state + recency),
-- run every maintain tick (~2s). Partial on ready rows keeps it tiny.
CREATE INDEX IF NOT EXISTS templates_dynamic_pool_idx
  ON templates (name text_pattern_ops, last_used_at)
  WHERE state = 'ready';
