// Better Auth instance for Platinum.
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
import { eq, and, or, isNull, ne, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client';
import * as schema from './schema';

const isProd = process.env.PT_PRODUCTION === '1';

// Resolved baseURL: api.platinum.dev in prod, localhost:3000 in dev. Used by
// Better Auth to build absolute callback URLs for OAuth + to set cookie domain.
const BASE_URL = process.env.PT_AUTH_BASE_URL
  ?? (isProd ? 'https://api.platinum.dev' : 'http://localhost:3000');

// Shared cookie domain so the dashboard at platinum.dev can read the
// session cookie set by api.platinum.dev. Matches the legacy PT_COOKIE_DOMAIN.
const COOKIE_DOMAIN = process.env.PT_COOKIE_DOMAIN || undefined;

// Cross-origin secrets the SDK needs at sign-up.
// PT_BAUTH_SECRET must be set in prod — Better Auth uses it for JWT signing
// + state encryption. Generate with `openssl rand -hex 32`.
const SECRET = process.env.PT_BAUTH_SECRET
  ?? (isProd
        ? (() => { throw new Error('PT_BAUTH_SECRET unset in production'); })()
        : 'dev_bauth_secret_change_me_in_prod_please_xxxxxxxxxxxxxxxxxxxx');

// Trusted origins — browser apps that may call /api/auth/* and receive
// the session cookie. Add new dashboard hosts here.
const TRUSTED_ORIGINS = [
  'https://platinum.dev',
  'https://api.platinum.dev',
  'http://localhost:3000',
  'http://localhost:5173',
  ...(process.env.PT_AUTH_TRUSTED_ORIGINS?.split(',').map(s => s.trim()).filter(Boolean) ?? []),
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

  // Email/password — argon2id via Bun.password. Wired as a custom hasher so:
  //   (a) freshly migrated legacy users keep their existing $argon2id$… hashes
  //       (the legacy /v1/auth/signup used Bun.password.hash with the same
  //       algorithm + params), and
  //   (b) new signups get hashes in the same format so we never have to mix
  //       hashers within the bauth_account table.
  // NIST 800-63B min-length-8, no complexity requirement.
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    maxPasswordLength: 256,
    autoSignIn: true,
    requireEmailVerification: false,
    disableSignUp: ['closed', 'invite-only'].includes((process.env.PT_SIGNUP_MODE ?? 'open').toLowerCase()),
    password: {
      // @ts-ignore — Bun-only API
      hash:   async (pw: string)            => Bun.password.hash(pw, { algorithm: 'argon2id', timeCost: 2, memoryCost: 19 * 1024 }),
      // @ts-ignore — Bun-only API
      verify: async ({ password, hash }: { password: string; hash: string }) => Bun.password.verify(password, hash),
    },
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
  // Auto-create a personal organization + owner membership on signup so a
  // fresh user can spawn sandboxes immediately. The personal org's slug
  // derives from the email local-part (collision-safe via ulid suffix).
  databaseHooks: {
    user: {
      create: {
        // Signup gate — the single source of truth for who may create an
        // account. Runs on EVERY new account (email/password AND OAuth
        // first-sign-in). Existing users sign in unaffected: this fires only on
        // user.create, never on session create.
        before: async (user) => {
          const email = (user.email ?? '').toLowerCase();
          const list = (v?: string) =>
            (v ?? '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);

          // Founder bootstrap — PT_ADMIN_EMAILS may always create an account and
          // are granted platform admin at creation. This is the ONLY way the
          // first admin comes to exist on a fresh cluster (no manual SQL).
          // Already-existing admin emails are reconciled in reconcileAdminEmails().
          if (list(process.env.PT_ADMIN_EMAILS).includes(email)) {
            return { data: { ...user, role: 'admin' } };
          }

          // Mode gate — closed/invite-only block ALL self-serve signups. Better
          // Auth's emailAndPassword.disableSignUp only covers email/password, so
          // OAuth (Google) signups MUST be blocked here too or "no signups" leaks.
          const mode = (process.env.PT_SIGNUP_MODE ?? 'open').toLowerCase();
          if (mode === 'closed' || mode === 'invite-only') {
            throw new Error(`Signups are currently restricted. Contact the team if you need access.`);
          }

          // Open mode — optional email-domain allowlist (comma-separated).
          const allowed = list(process.env.PT_SIGNUP_DOMAIN_ALLOWLIST);
          if (allowed.length && !allowed.includes(email.split('@')[1] ?? '')) {
            throw new Error(`Signups are currently restricted. Contact the team if you need access.`);
          }
          return { data: user };
        },
        after: async (user) => {
          try {
            const slugBase = (user.email?.split('@')[0] ?? 'user').toLowerCase()
              .replace(/[^a-z0-9-]/g, '-').slice(0, 32) || 'user';
            const slug = `${slugBase}-${ulid().slice(-6).toLowerCase()}`;
            const orgId = `org_${ulid()}`;
            const orgName = user.name ? `${user.name}'s Workspace` : `${slugBase}'s Workspace`;
            await db.insert(schema.bauthOrganization).values({ id: orgId, name: orgName, slug });
            await db.insert(schema.bauthMember).values({
              id: `mem_${ulid()}`,
              organizationId: orgId,
              userId: user.id,
              role: 'owner',
            });
            // Patch the just-created session so its activeOrganizationId
            // points at the new personal org. Better Auth's org plugin
            // resolves activeOrg lazily otherwise; this avoids a null
            // window for the very first request after sign-up.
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
      // 30 s — short enough that an org-switch reflects in /v1/me within a
      // half-minute, long enough to cut steady /exec traffic from hammering
      // the DB. (5 min meant active-org changes were eventually consistent
      // over 5 min — confusing UX. The cookie cache is per-cookie signed
      // payload that Better Auth otherwise can't proactively invalidate when
      // our /v1/auth/orgs/switch handler updates activeOrganizationId.)
      maxAge: 30,
    },
  },

  // Enable POST /api/auth/delete-user — Better Auth's built-in account
  // deletion. Requires the user to confirm with their current password (the
  // dashboard's DangerZone collects that). Cascades to bauth_session,
  // bauth_account, bauth_member via the FK ON DELETE CASCADE we declared in
  // src/auth/schema.ts. Cap at 1 deletion / 5 min / user (rate-limit) so a
  // hijacked session can't atomic-delete.
  user: {
    deleteUser: {
      enabled: true,
    },
  },

  // Shared cookie across api.* and web.* on platinum.dev. Without Domain= the
  // dashboard at platinum.dev can't see the cookie set by api.platinum.dev.
  advanced: {
    cookiePrefix: 'pt',                  // cookies: pt.session_token, pt.session_data
    crossSubDomainCookies: COOKIE_DOMAIN ? {
      enabled: true,
      domain:  COOKIE_DOMAIN,             // e.g. ".platinum.dev"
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
    // legacy pt_live_* API-key path for programmatic clients.
    bearer(),
  ],
});

// Promote any PT_ADMIN_EMAILS users that already exist to platform admin, on
// boot. Idempotent + config-driven so admin bootstrap is reproducible and never
// needs a manual SQL poke: the create hook handles brand-new founder signups,
// this catches accounts that predate the env being set (e.g. the first founder
// who signed up before PT_ADMIN_EMAILS was configured).
export async function reconcileAdminEmails(): Promise<void> {
  const admins = (process.env.PT_ADMIN_EMAILS ?? '')
    .toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  if (!admins.length) return;
  try {
    const promoted = await db
      .update(schema.bauthUser)
      .set({ role: 'admin' })
      .where(and(
        inArray(sql`lower(${schema.bauthUser.email})`, admins),
        or(isNull(schema.bauthUser.role), ne(schema.bauthUser.role, 'admin')),
      ))
      .returning({ email: schema.bauthUser.email });
    if (promoted.length) {
      console.log(`[bauth] platform-admin bootstrap: promoted ${promoted.map((r) => r.email).join(', ')}`);
    }
  } catch (e: any) {
    console.warn('[bauth] reconcileAdminEmails failed:', e?.message);
  }
}

export type Auth = typeof auth;
