-- Per-template builder env for stateful capture. Lets a capture=stateful
-- template bake project-specific state (e.g. a cloned repo) into its warm
-- snapshot: the capture builder boots with these env vars, the in-guest
-- daemon does its one-time setup, captureCondition gates the snapshot.
ALTER TABLE templates ADD COLUMN IF NOT EXISTS capture_env jsonb;
