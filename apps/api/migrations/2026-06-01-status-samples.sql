-- Public status-page samples. One row per component per 60s (status.ts
-- sampler). The (component, ts) primary key doubles as the read index for the
-- per-component 90-day uptime aggregate. Append-only; the sampler self-purges
-- rows older than 95 days. Created non-CONCURRENTLY is fine — fresh table.
CREATE TABLE IF NOT EXISTS status_samples (
  component text        NOT NULL,
  status    text        NOT NULL,
  ts        timestamptz NOT NULL,
  PRIMARY KEY (component, ts)
);
