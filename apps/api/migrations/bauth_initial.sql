-- Better Auth initial schema. Idempotent (CREATE TABLE IF NOT EXISTS).
-- Run once per environment after upgrading. The legacy users/orgs tables
-- stay around so api_keys/sandboxes FK references don't break during
-- cutover; they'll be dropped in a follow-up migration once the dashboard
-- has fully switched over.

CREATE TABLE IF NOT EXISTS bauth_user (
  id              text PRIMARY KEY,
  email           text NOT NULL UNIQUE,
  email_verified  boolean NOT NULL DEFAULT false,
  name            text,
  image           text,
  role            text,
  banned          boolean NOT NULL DEFAULT false,
  ban_reason      text,
  ban_expires     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bauth_user_email_idx ON bauth_user(email);

CREATE TABLE IF NOT EXISTS bauth_session (
  id                       text PRIMARY KEY,
  user_id                  text NOT NULL REFERENCES bauth_user(id) ON DELETE CASCADE,
  token                    text NOT NULL UNIQUE,
  expires_at               timestamptz NOT NULL,
  ip_address               text,
  user_agent               text,
  active_organization_id   text,
  impersonated_by          text,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bauth_session_user_idx  ON bauth_session(user_id);
CREATE INDEX IF NOT EXISTS bauth_session_token_idx ON bauth_session(token);

CREATE TABLE IF NOT EXISTS bauth_account (
  id                            text PRIMARY KEY,
  user_id                       text NOT NULL REFERENCES bauth_user(id) ON DELETE CASCADE,
  account_id                    text NOT NULL,
  provider_id                   text NOT NULL,
  access_token                  text,
  refresh_token                 text,
  id_token                      text,
  access_token_expires_at       timestamptz,
  refresh_token_expires_at      timestamptz,
  scope                         text,
  password                      text,
  created_at                    timestamptz NOT NULL DEFAULT now(),
  updated_at                    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bauth_account_user_idx     ON bauth_account(user_id);
CREATE INDEX IF NOT EXISTS bauth_account_provider_idx ON bauth_account(provider_id, account_id);

CREATE TABLE IF NOT EXISTS bauth_verification (
  id          text PRIMARY KEY,
  identifier  text NOT NULL,
  value       text NOT NULL,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bauth_verification_identifier_idx ON bauth_verification(identifier);

CREATE TABLE IF NOT EXISTS bauth_organization (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  slug        text NOT NULL UNIQUE,
  logo        text,
  metadata    jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS bauth_member (
  id               text PRIMARY KEY,
  organization_id  text NOT NULL REFERENCES bauth_organization(id) ON DELETE CASCADE,
  user_id          text NOT NULL REFERENCES bauth_user(id) ON DELETE CASCADE,
  role             text NOT NULL DEFAULT 'member',
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bauth_member_org_user_idx ON bauth_member(organization_id, user_id);

CREATE TABLE IF NOT EXISTS bauth_invitation (
  id               text PRIMARY KEY,
  organization_id  text NOT NULL REFERENCES bauth_organization(id) ON DELETE CASCADE,
  email            text NOT NULL,
  role             text,
  status           text NOT NULL DEFAULT 'pending',
  expires_at       timestamptz NOT NULL,
  inviter_id       text NOT NULL REFERENCES bauth_user(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS bauth_invitation_email_idx ON bauth_invitation(email);
