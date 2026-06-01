-- billing_events(sandbox_id, ts) index for per-sandbox usage roll-ups.
--
-- GET /v1/sandboxes/:id/usage and GET /v1/billing/usage?group=sandbox aggregate
-- billing_events filtered by sandbox_id over a time window. The only prior
-- index was (org_id, ts), so the per-sandbox query filtered sandbox_id in a
-- heap recheck. This index serves the single-sandbox lookup directly and the
-- group-by-sandbox scan well. (sandbox_id is null only for org-level rows like
-- host spend, a tiny fraction — a plain index keeps the schema.ts declaration
-- and the live index identical, no drift.)
--
-- CONCURRENTLY so it does not lock the (hot, append-only) billing_events table.
-- Reverse with: DROP INDEX CONCURRENTLY bill_sbx_ts_idx;
CREATE INDEX CONCURRENTLY IF NOT EXISTS bill_sbx_ts_idx
  ON billing_events (sandbox_id, ts);
