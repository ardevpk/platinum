-- Delivery receipt for host commands (at-least-once delivery).
-- picked-but-never-acked = the poll response carrying the command was lost
-- in transit; the poll query redelivers those after 3s. Without this a lost
-- response stranded the command until the visibility timeout (3 min) and the
-- spawn failed (hit live 2026-06-09 via Cloudflare dropping poll responses).
ALTER TABLE host_commands ADD COLUMN IF NOT EXISTS acked_at timestamptz;
