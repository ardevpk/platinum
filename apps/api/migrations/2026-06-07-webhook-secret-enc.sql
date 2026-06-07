-- Encrypt webhook HMAC signing secrets at rest (secrets.ts AES-256-GCM, key
-- outside the DB) — a DB compromise alone no longer discloses them. Adds the
-- encrypted column and relaxes the legacy plaintext NOT NULL so new rows store
-- only secret_enc. Backfill of existing rows (encrypt plaintext -> secret_enc,
-- null the plaintext) needs the app key, so it runs via
-- scripts/_backfill-webhook-enc.ts after deploy — not in this SQL.
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS secret_enc jsonb;
ALTER TABLE webhooks ALTER COLUMN secret DROP NOT NULL;
