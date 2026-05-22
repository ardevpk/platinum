-- Better Auth full cutover. Dev — no backcompat support.
--
-- Migrates every legacy auth table into the bauth_* equivalents PRESERVING
-- THE SAME IDS so existing FKs in sandboxes/templates/volumes/api_keys/etc.
-- still point at valid org and user rows after the FK retargeting below.
--
-- 1) users        → bauth_user             (id passthrough, isSuperAdmin → role='admin')
--    users.password_hash  → bauth_account.password (provider='credential')
-- 2) orgs         → bauth_organization     (id passthrough, slug = derived from name+id)
-- 3) org_members  → bauth_member           (id derived)
-- 4) org_invites  → bauth_invitation
-- 5) FKs across the codebase (sandboxes/templates/volumes/api_keys/...) flip
--    from REFERENCES orgs|users → REFERENCES bauth_organization|bauth_user
-- 6) Drop legacy tables (users, user_sessions, password_resets, orgs,
--    org_members, org_invites)
--
-- Everything runs inside ONE transaction so we never leave the DB half-flipped.

BEGIN;

-- ── 0) Clear bauth_* tables created by recent test signups so we can run
--      the migration cleanly without dedupe gymnastics. Test users are
--      ephemeral.
TRUNCATE bauth_invitation, bauth_member, bauth_account, bauth_session,
         bauth_organization, bauth_user CASCADE;

-- ── 1) users → bauth_user + bauth_account ──────────────────────────────
INSERT INTO bauth_user (id, email, email_verified, name, role, banned, created_at, updated_at)
SELECT
  id,
  email,
  TRUE                                            AS email_verified,  -- legacy users were already in-use; treat as verified
  name,
  CASE WHEN is_super_admin = 1 THEN 'admin' ELSE 'user' END AS role,  -- legacy column is INT (0/1), not boolean
  FALSE                                           AS banned,
  created_at,
  created_at                                                          -- legacy users had no updated_at; mirror created_at
FROM users;

INSERT INTO bauth_account (id, user_id, account_id, provider_id, password, created_at, updated_at)
SELECT
  'acc_' || u.id,
  u.id,
  u.email,                                       -- Better Auth's credential account uses email as accountId
  'credential',
  u.password_hash,
  u.created_at,
  u.created_at
FROM users u;

-- ── 2) orgs → bauth_organization ───────────────────────────────────────
-- bauth_organization.slug must be UNIQUE. The legacy orgs table didn't have
-- one, so derive it from the name (lowercased, ascii-only) + a 6-char id
-- suffix to guarantee uniqueness even when two orgs share a name.
INSERT INTO bauth_organization (id, name, slug, created_at)
SELECT
  id,
  name,
  regexp_replace(lower(name), '[^a-z0-9]+', '-', 'g')
    || '-' || lower(substr(id, length(id) - 5)),
  created_at
FROM orgs;

-- ── 3) org_members → bauth_member ──────────────────────────────────────
INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
SELECT
  'mem_' || org_id || '_' || user_id,
  org_id,
  user_id,
  role,
  created_at
FROM org_members;

-- ── 4) org_invites → bauth_invitation (only pending — old accepted/cancelled invites are noise) ──
INSERT INTO bauth_invitation (id, organization_id, email, role, status, expires_at, inviter_id)
SELECT
  id,
  org_id,
  email,
  role,
  CASE
    WHEN accepted_at IS NOT NULL THEN 'accepted'
    WHEN expires_at < NOW()       THEN 'cancelled'
    ELSE                              'pending'
  END,
  expires_at,
  invited_by
FROM org_invites;

-- ── 5) FK retarget ─────────────────────────────────────────────────────
-- Every FK that pointed at orgs(id) now points at bauth_organization(id).
-- Same id space (we passed ids through), so existing data is valid post-flip.

-- Drop the old FKs (some have ON DELETE CASCADE/SET NULL we want to preserve
-- on the new constraints — drop + recreate is the only portable way in PG).

ALTER TABLE api_keys        DROP CONSTRAINT IF EXISTS api_keys_org_id_orgs_id_fk;
ALTER TABLE api_keys        DROP CONSTRAINT IF EXISTS api_keys_user_id_users_id_fk;
ALTER TABLE api_keys        DROP CONSTRAINT IF EXISTS api_keys_user_id_fkey;
ALTER TABLE audit_events    DROP CONSTRAINT IF EXISTS audit_events_org_id_orgs_id_fk;
ALTER TABLE billing_events  DROP CONSTRAINT IF EXISTS billing_events_org_id_orgs_id_fk;
ALTER TABLE sandboxes       DROP CONSTRAINT IF EXISTS sandboxes_org_id_orgs_id_fk;
ALTER TABLE templates       DROP CONSTRAINT IF EXISTS templates_org_id_orgs_id_fk;
ALTER TABLE volumes         DROP CONSTRAINT IF EXISTS volumes_org_id_orgs_id_fk;
ALTER TABLE webhooks        DROP CONSTRAINT IF EXISTS webhooks_org_id_orgs_id_fk;

-- Recreate pointing at bauth_organization / bauth_user.
ALTER TABLE api_keys        ADD CONSTRAINT api_keys_org_id_fk        FOREIGN KEY (org_id)  REFERENCES bauth_organization(id);
ALTER TABLE api_keys        ADD CONSTRAINT api_keys_user_id_fk       FOREIGN KEY (user_id) REFERENCES bauth_user(id) ON DELETE SET NULL;
ALTER TABLE audit_events    ADD CONSTRAINT audit_events_org_id_fk    FOREIGN KEY (org_id)  REFERENCES bauth_organization(id);
ALTER TABLE billing_events  ADD CONSTRAINT billing_events_org_id_fk  FOREIGN KEY (org_id)  REFERENCES bauth_organization(id);
ALTER TABLE sandboxes       ADD CONSTRAINT sandboxes_org_id_fk       FOREIGN KEY (org_id)  REFERENCES bauth_organization(id);
ALTER TABLE templates       ADD CONSTRAINT templates_org_id_fk       FOREIGN KEY (org_id)  REFERENCES bauth_organization(id);
ALTER TABLE volumes         ADD CONSTRAINT volumes_org_id_fk         FOREIGN KEY (org_id)  REFERENCES bauth_organization(id);
ALTER TABLE webhooks        ADD CONSTRAINT webhooks_org_id_fk        FOREIGN KEY (org_id)  REFERENCES bauth_organization(id);

-- ── 6) Drop legacy auth tables ─────────────────────────────────────────
-- CASCADE so the back-references from password_resets/user_sessions/
-- org_invites/org_members onto users + orgs go away with them. Nothing
-- in the production runtime reads from these tables anymore (the legacy
-- code paths are deleted in the matching CP change).
DROP TABLE IF EXISTS password_resets  CASCADE;
DROP TABLE IF EXISTS user_sessions    CASCADE;
DROP TABLE IF EXISTS org_invites      CASCADE;
DROP TABLE IF EXISTS org_members      CASCADE;
DROP TABLE IF EXISTS users            CASCADE;
DROP TABLE IF EXISTS orgs             CASCADE;

COMMIT;

-- Post-migration sanity. Run separately so they don't roll back the cutover
-- if something here surprises (count is informational, not load-bearing).
SELECT 'bauth_user='         || count(*) FROM bauth_user;
SELECT 'bauth_organization=' || count(*) FROM bauth_organization;
SELECT 'bauth_member='       || count(*) FROM bauth_member;
SELECT 'bauth_account='      || count(*) FROM bauth_account;
SELECT 'sandboxes_live='     || count(*) FROM sandboxes WHERE deleted_at IS NULL;
SELECT 'api_keys_live='      || count(*) FROM api_keys WHERE revoked_at IS NULL;
