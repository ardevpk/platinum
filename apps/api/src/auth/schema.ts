// Better Auth schema (Drizzle PG). Hand-rolled (not CLI-generated) so it
// lives in our source tree alongside the rest of the schema and Drizzle
// migrations stay one source of truth.
//
// Table set:
//   bauth_user                        — Better Auth core
//   bauth_session                     — Better Auth core (httpOnly cookie)
//   bauth_account                     — Better Auth core (per-provider creds)
//   bauth_verification                — Better Auth core (email verify, password reset codes)
//   bauth_organization                — organization plugin
//   bauth_member                      — organization plugin (user ↔ org with role)
//   bauth_invitation                  — organization plugin (pending invites)
//
// Naming: prefixed `bauth_` so it can coexist with our existing `users`/`orgs`/
// `user_sessions`/`org_*` legacy tables during the migration. New routes read
// from these; the legacy tables are kept only so that `api_keys.user_id` FKs
// don't break until we cut over the API-key plugin (next phase).

import { pgTable, text, jsonb, timestamp, boolean, index, customType } from 'drizzle-orm/pg-core';

// Postgres bytea ↔ Node Buffer. Drizzle pg-core has no native bytea type, so
// map it: raw bytes on disk/wire (no base64 33% inflation), Buffer in JS.
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() { return 'bytea'; },
});

// ── Better Auth core ────────────────────────────────────────────────────
export const bauthUser = pgTable('bauth_user', {
  id:            text('id').primaryKey(),
  email:         text('email').notNull().unique('bauth_user_email_key'),
  emailVerified: boolean('email_verified').notNull().default(false),
  name:          text('name'),
  image:         text('image'),
  // admin plugin fields
  role:          text('role'),       // 'admin' | 'user' | null
  banned:        boolean('banned').notNull().default(false),
  banReason:     text('ban_reason'),
  banExpires:    timestamp('ban_expires', { withTimezone: true }),
  createdAt:     timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:     timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  emailIdx: index('bauth_user_email_idx').on(t.email),
}));

// Uploaded profile pictures live OUT of bauth_user on purpose. Better Auth's
// session cookie cache (src/auth/index.ts) serialises the whole bauth_user row
// — name, image, etc. — into the signed `pt.session_data` cookie. A data-URL
// avatar stored on bauth_user.image (~30 KB) blew that cookie past Node's
// ~16 KB header limit → HPE_HEADER_OVERFLOW → 500s on sign-in and dropped
// sessions. So the bytes live here, and bauth_user.image only ever holds a
// SHORT reference: our `/v1/auth/users/:id/avatar?v=…` URL for uploads, or the
// provider's https URL for OAuth logins. One row per user; cascades on delete.
export const bauthUserAvatar = pgTable('bauth_user_avatar', {
  userId:      text('user_id').primaryKey().references(() => bauthUser.id, { onDelete: 'cascade' }),
  contentType: text('content_type').notNull(),       // e.g. image/jpeg
  data:        bytea('data').notNull(),               // raw image bytes
  updatedAt:   timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const bauthSession = pgTable('bauth_session', {
  id:                     text('id').primaryKey(),
  userId:                 text('user_id').notNull().references(() => bauthUser.id, { onDelete: 'cascade' }),
  token:                  text('token').notNull().unique('bauth_session_token_key'),
  expiresAt:              timestamp('expires_at', { withTimezone: true }).notNull(),
  ipAddress:              text('ip_address'),
  userAgent:              text('user_agent'),
  // organization plugin — session's currently active org. Switched via
  // POST /api/auth/organization/set-active.
  activeOrganizationId:   text('active_organization_id'),
  // admin plugin — `impersonatedBy` is the admin user id when this session
  // is an admin "view as" of another account. null normally.
  impersonatedBy:         text('impersonated_by'),
  createdAt:              timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:              timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  userIdx:  index('bauth_session_user_idx').on(t.userId),
  tokenIdx: index('bauth_session_token_idx').on(t.token),
}));

export const bauthAccount = pgTable('bauth_account', {
  id:                     text('id').primaryKey(),
  userId:                 text('user_id').notNull().references(() => bauthUser.id, { onDelete: 'cascade' }),
  accountId:              text('account_id').notNull(),
  providerId:             text('provider_id').notNull(),
  // OAuth fields (null for email/password accounts)
  accessToken:            text('access_token'),
  refreshToken:           text('refresh_token'),
  idToken:                text('id_token'),
  accessTokenExpiresAt:   timestamp('access_token_expires_at', { withTimezone: true }),
  refreshTokenExpiresAt:  timestamp('refresh_token_expires_at', { withTimezone: true }),
  scope:                  text('scope'),
  // Email/password account stores the argon2id hash here.
  password:               text('password'),
  createdAt:              timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:              timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  userIdx:     index('bauth_account_user_idx').on(t.userId),
  providerIdx: index('bauth_account_provider_idx').on(t.providerId, t.accountId),
}));

export const bauthVerification = pgTable('bauth_verification', {
  id:         text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value:      text('value').notNull(),
  expiresAt:  timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt:  timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:  timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  identifierIdx: index('bauth_verification_identifier_idx').on(t.identifier),
}));

// ── organization plugin ─────────────────────────────────────────────────
export const bauthOrganization = pgTable('bauth_organization', {
  id:        text('id').primaryKey(),
  name:      text('name').notNull(),
  slug:      text('slug').notNull().unique('bauth_organization_slug_key'),
  logo:      text('logo'),
  metadata:  jsonb('metadata').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const bauthMember = pgTable('bauth_member', {
  id:             text('id').primaryKey(),
  organizationId: text('organization_id').notNull().references(() => bauthOrganization.id, { onDelete: 'cascade' }),
  userId:         text('user_id').notNull().references(() => bauthUser.id, { onDelete: 'cascade' }),
  role:           text('role').notNull().default('member'),  // 'owner' | 'admin' | 'member'
  createdAt:      timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orgUserIdx: index('bauth_member_org_user_idx').on(t.organizationId, t.userId),
}));

export const bauthInvitation = pgTable('bauth_invitation', {
  id:             text('id').primaryKey(),
  organizationId: text('organization_id').notNull().references(() => bauthOrganization.id, { onDelete: 'cascade' }),
  email:          text('email').notNull(),
  role:           text('role'),
  status:         text('status').notNull().default('pending'), // 'pending' | 'accepted' | 'rejected' | 'cancelled'
  expiresAt:      timestamp('expires_at', { withTimezone: true }).notNull(),
  inviterId:      text('inviter_id').notNull().references(() => bauthUser.id, { onDelete: 'cascade' }),
}, (t) => ({
  emailIdx: index('bauth_invitation_email_idx').on(t.email),
}));
