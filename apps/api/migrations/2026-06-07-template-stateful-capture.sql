-- Stateful capture (experimental, opt-in): a template can be snapshotted WARM
-- (boot -> wait for capture_condition -> snapshot the running VM) and spawned as
-- a CoW-fork of that warm image. Reuses the warm-pool snapshot machinery; a
-- stateful template is a size-0 on-demand-restore pool. Flag-gated on spawn
-- (PT_STATEFUL_TEMPLATES); cold-boot is always the fallback.
-- See docs/stateful-templates.md.
ALTER TABLE templates ADD COLUMN IF NOT EXISTS capture text NOT NULL DEFAULT 'none';
ALTER TABLE templates ADD COLUMN IF NOT EXISTS capture_condition jsonb;
