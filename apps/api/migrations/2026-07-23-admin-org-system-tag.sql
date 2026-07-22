-- Tag the real admin org with metadata.system='admin' and make that tag unique.
--
-- getAdminOrgId() used to pick the first bauth_organization row named 'admin'
-- with no ORDER BY. `name` is user-writable and has no unique constraint, so on
-- a fresh database a user-created org could take the admin identity: the
-- host-agent's api key, ADMIN_TOKEN-created resources and the admin-token audit
-- trail all land in whichever row the heap returned first. The resolver now
-- prefers this tag; this file is what puts the tag on the existing org.
--
-- This directory is NOT run by `bun run db:migrate` and NOT by
-- infra/deploy-bundle.sh. Apply it by hand. The code is correct without it
-- (it falls back to the oldest row named 'admin'), just not squat-proof.
--
-- PRE-FLIGHT. Run and read before executing anything below.
--   SELECT o.id, o.name, o.slug, o.created_at, o.metadata,
--          (SELECT count(*) FROM api_keys k WHERE k.org_id = o.id AND k.name LIKE 'host:%') AS host_keys,
--          (SELECT count(*) FROM bauth_member m WHERE m.organization_id = o.id) AS members
--     FROM bauth_organization o WHERE lower(o.name) = 'admin' ORDER BY o.created_at;
-- If more than one row comes back, or the oldest row has host_keys = 0 while
-- another has host_keys > 0: DO NOT run statement 1. Tag the correct id by hand,
-- or set PT_ADMIN_ORG_ID and skip the heuristic entirely. The row that owns the
-- host:* api_keys is the real admin org. members > 0 is NOT disqualifying
-- (migrations/bauth_cutover.sql copied the legacy org_members wholesale).
-- Run with psql -f (autocommit), on a DIRECT connection, NOT the PgBouncer
-- transaction pooler (see apps/api/src/db/client.ts): statement 2 is CONCURRENTLY.

-- 1. Tag the oldest org named 'admin'. Idempotent: a no-op once anything is tagged.
UPDATE bauth_organization
   SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"system":"admin"}'::jsonb
 WHERE id = (SELECT id FROM bauth_organization
              WHERE name = 'admin' ORDER BY created_at ASC, id ASC LIMIT 1)
   AND NOT EXISTS (SELECT 1 FROM bauth_organization WHERE metadata->>'system' = 'admin');

-- 2. Backstop: a second tagged org cannot exist, whatever writes the metadata.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS bauth_organization_system_admin_uniq
    ON bauth_organization ((metadata->>'system'))
 WHERE metadata->>'system' = 'admin';

-- 3. Verify.
--   SELECT count(*) FROM bauth_organization WHERE metadata->>'system'='admin';  -- expect exactly 1
--   SELECT indisvalid FROM pg_index WHERE indexrelid = 'bauth_organization_system_admin_uniq'::regclass;  -- expect t
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS after a FAILED attempt is a NO-OP: it
-- sees the INVALID index and returns success. If indisvalid = f:
--   DROP INDEX bauth_organization_system_admin_uniq;
-- then fix the duplicate tag and retry.
--
-- MISTAG ROLLBACK (the unique index blocks the naive fix, so clear before setting):
--   BEGIN;
--     UPDATE bauth_organization SET metadata = metadata - 'system' WHERE metadata->>'system'='admin';
--     UPDATE bauth_organization SET metadata = COALESCE(metadata,'{}'::jsonb) || '{"system":"admin"}'::jsonb
--      WHERE id = '<correct_id>';
--   COMMIT;
-- then restart every CP process: the resolved id is cached per process boot.
