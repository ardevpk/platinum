-- One saved browser profile per (org, external_id): the caller's own id for a profile, which
-- drizzle migration 0221_browser_profile_external_id added (apps/api/src/browsers/schema.ts,
-- browsers/profiles.ts createProfile). A create that names an external_id already there answers
-- that profile; this index is what makes two such creates at once converge on one row.
--
-- browser_profiles exists (src/db/lint-migrations.ts): CONCURRENTLY, so this lives here, applied
-- by psql outside any transaction after db:migrate, after dropping an INVALID copy an
-- interrupted build would leave. No row has an external_id before 0221, so the build cannot
-- collide. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('browser_profiles_org_external_uniq')
   AND NOT i.indisvalid
\gexec
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS browser_profiles_org_external_uniq
    ON browser_profiles (org_id, external_id)
 WHERE external_id IS NOT NULL;
