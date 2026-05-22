// Better Auth instance for AegentCloud.
//
// Mounts at `/api/auth/*` (Better Auth convention). The legacy `/v1/auth/*`
// route tree stays for now so existing API-key callers don't break — only
// browser/session auth flips to this. After the dashboard cuts over, we
// delete the legacy email/password routes.
//
// Self-hosted, single Postgres, same DB our existing schema lives in.
// No external SaaS dependency — the Better-Auth.com dashboard is OPTIONAL
// (it's an analytics overlay; the library runs fully standalone).

import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { organization, admin, bearer } from 'better-auth/plugins';
import { ulid } from 'ulid';
import { eq } from 'drizzle-orm';
import { db } from '../db/client';
import * as schema from './schema';

const isProd = process.env.AEC_PRODUCTION === '1';

// Resolved baseURL: api.mikroos.com in prod, localhost:3000 in dev. Used by
// Better Auth to build absolute callback URLs for OAuth + to set cookie domain.
const BASE_URL = process.env.AEC_AUTH_BASE_URL
  ?? (isProd ? 'https://api.mikroos.com' : 'http://localhost:3000');

// Shared cookie domain so the dashboard at web.mikroos.com can read the
// session cookie set by api.mikroos.com. Matches the legacy AEC_COOKIE_DOMAIN.
const COOKIE_DOMAIN = process.env.AEC_COOKIE_DOMAIN || undefined;

// Cross-origin secrets the SDK needs at sign-up.
// AEC_BAUTH_SECRET must be set in prod — Better Auth uses it for JWT signing
// + state encryption. Generate with `openssl rand -hex 32`.
const SECRET = process.env.AEC_BAUTH_SECRET
  ?? (isProd
        ? (() => { throw new Error('AEC_BAUTH_SECRET unset in production'); })()
        : 'dev_bauth_secret_change_me_in_prod_please_xxxxxxxxxxxxxxxxxxxx');

// Trusted origins — browser apps that may call /api/auth/* and receive
// the session cookie. Add new dashboard hosts here.
const TRUSTED_ORIGINS = [
  'https://web.mikroos.com',
  'https://api.mikroos.com',
  'http://localhost:3000',
  'http://localhost:5173',
  ...(process.env.AEC_AUTH_TRUSTED_ORIGINS?.split(',').map(s => s.trim()).filter(Boolean) ?? []),
];

export const auth = betterAuth({
  baseURL: BASE_URL,
  secret: SECRET,
  trustedOrigins: TRUSTED_ORIGINS,

  database: drizzleAdapter(db, {
    provider: 'pg',
    schema: {
      user:         schema.bauthUser,
      session:      schema.bauthSession,
      account:      schema.bauthAccount,
      verification: schema.bauthVerification,
      organization: schema.bauthOrganization,
      member:       schema.bauthMember,
      invitation:   schema.bauthInvitation,
    },
  }),

  // Email/password — Argon2id via Better Auth's built-in (same algo class as
  // our legacy Bun.password.hash). Min length 8, no upper-case requirement
  // (NIST 800-63B says length > complexity).
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    maxPasswordLength: 256,
    // Auto-sign-in after signup — same UX as our legacy /v1/auth/signup.
    autoSignIn: true,
    // Don't require email verification before login. We'll wire it later
    // when AEC_SMTP_URL is set; until then it'd lock dev users out.
    requireEmailVerification: false,
    // Respect the same `AEC_SIGNUP_MODE=closed` gate the legacy /v1/auth/signup
    // honored, so an operator who locked down signups via env doesn't see
    // Better Auth quietly bypass the gate. Better Auth surfaces a 403 with
    // code "SIGN_UP_DISABLED" when this is true — the dashboard already hides
    // the Sign-up tab based on /v1/auth/config.signupsOpen.
    disableSignUp: ['closed', 'invite-only'].includes((process.env.AEC_SIGNUP_MODE ?? 'open').toLowerCase()),
  },

  // OAuth providers. Only enabled when the corresponding _CLIENT_ID env is set,
  // so dev/CI without secrets configured doesn't choke on missing creds.
  socialProviders: {
    ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET ? {
      google: {
        clientId:     process.env.GOOGLE_CLIENT_ID,
        clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      },
    } : {}),
    ...(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET ? {
      github: {
        clientId:     process.env.GITHUB_CLIENT_ID,
        clientSecret: process.env.GITHUB_CLIENT_SECRET,
      },
    } : {}),
  },

  // Auto-create a personal organization + owner membership the moment a user
  // signs up. Without this, fresh users have no activeOrganizationId so every
  // org-scoped route 401s and the dashboard shows "no orgs". The personal
  // org's slug derives from the email local-part (collision-safe via ulid
  // suffix). Idempotent — re-run on existing users is a no-op via member
  // table FK constraint.
  databaseHooks: {
    user: {
      create: {
        after: async (user) => {
          try {
            const slugBase = (user.email?.split('@')[0] ?? 'user').toLowerCase()
              .replace(/[^a-z0-9-]/g, '-').slice(0, 32) || 'user';
            const slug = `${slugBase}-${ulid().slice(-6).toLowerCase()}`;
            const orgId = `org_${ulid()}`;
            const orgName = user.name ? `${user.name}'s Workspace` : `${slugBase}'s Workspace`;
            await db.insert(schema.bauthOrganization).values({
              id: orgId, name: orgName, slug,
            });
            await db.insert(schema.bauthMember).values({
              id: `mem_${ulid()}`,
              organizationId: orgId,
              userId: user.id,
              role: 'owner',
            });
            // ── Legacy bridge ────────────────────────────────────────
            // sandboxes/templates/volumes/api_keys all FK to the legacy
            // `orgs` table. Until those FKs are migrated to bauth_organization,
            // mirror every bauth org into the legacy `orgs` row with the
            // SAME id so a sandbox spawned with org_id=<bauth org> still
            // satisfies the FK. Idempotent via ON CONFLICT — re-runs are no-ops.
            const { orgs, users: legacyUsers, orgMembers } = await import('../db/schema');
            await db.insert(orgs).values({ id: orgId, name: orgName })
              .onConflictDoNothing();
            // Same mirror for user — api_keys.user_id and some audit rows
            // reference legacy users(id). Same-id INSERT keeps FKs valid.
            await db.insert(legacyUsers).values({
              id: user.id,
              email: user.email,
              passwordHash: 'bauth',   // placeholder — real hash lives in bauth_account.password
              defaultOrgId: orgId,
              name: user.name ?? null,
              isSuperAdmin: false,
            }).onConflictDoNothing();
            await db.insert(orgMembers).values({
              orgId, userId: user.id, role: 'owner',
            }).onConflictDoNothing();
            // Set as active org on the next session create. Better Auth picks
            // this up via session.activeOrganizationId fallback in the org
            // plugin — but for the FIRST session right after sign-up the
            // session row is already written, so we patch it directly.
            await db.update(schema.bauthSession)
              .set({ activeOrganizationId: orgId })
              .where(eq(schema.bauthSession.userId, user.id));
          } catch (e: any) {
            console.warn('[bauth] personal-org auto-create failed:', e?.message);
          }
        },
      },
    },
  },

  // Session config — 30-day cookie, sliding refresh when half-elapsed. Same
  // posture as our legacy session.
  session: {
    expiresIn: 60 * 60 * 24 * 30,         // 30 days
    updateAge: 60 * 60 * 24,              // refresh expiresAt at most 1×/day
    cookieCache: {
      enabled: true,
      maxAge: 60 * 5,                     // 5 min in-memory cache (cuts DB hits)
    },
  },

  // Shared cookie across api.* and web.* on mikroos.com. Without Domain= the
  // dashboard at web.mikroos.com can't see the cookie set by api.mikroos.com.
  advanced: {
    cookiePrefix: 'aec',                  // cookies: aec.session_token, aec.session_data
    crossSubDomainCookies: COOKIE_DOMAIN ? {
      enabled: true,
      domain:  COOKIE_DOMAIN,             // e.g. ".mikroos.com"
    } : { enabled: false },
    defaultCookieAttributes: {
      sameSite: 'lax',
      secure:   isProd,
      httpOnly: true,
    },
  },

  plugins: [
    // Multi-org with roles. Maps 1:1 onto our legacy orgs/org_members concept,
    // but with Better Auth handling the active-org switch + invite flow.
    organization({
      allowUserToCreateOrganization: true,
      // Personal org auto-created at signup so a fresh user can spawn sandboxes
      // immediately without "create your first org" friction.
      organizationCreation: {
        afterCreate: async ({ organization, user }) => {
          // hook for analytics / audit if we ever want it. No-op for now.
        },
      },
      // Cap a free user at one extra org until billing exists. Lift later
      // via per-plan limits.
      organizationLimit: 5,
    }),

    // Super-admin role + ban/impersonate flows. Maps to our legacy
    // `users.is_super_admin` flag — same semantics via `user.role = 'admin'`.
    admin({
      defaultRole: 'user',
      adminRoles:  ['admin'],
    }),

    // Bearer-token auth (Authorization: Bearer <session-token>) so SDKs +
    // CLIs can authenticate without browser cookies. Falls through to our
    // legacy dnah_live_* API-key path for programmatic clients.
    bearer(),
  ],
});

export type Auth = typeof auth;
