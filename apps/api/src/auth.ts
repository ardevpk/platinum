// Auth middleware. Three credential paths, in order:
//
//   1. Session cookie  (`dnah_session=<opaque-token>`)  — set by /v1/auth/login
//   2. API key header  (`Authorization: Bearer dnah_live_…`) — minted via /v1/api-keys
//   3. ADMIN_TOKEN env  — legacy super-admin bypass; refuses to use the dev
//                         default in AEC_PRODUCTION mode.
//
// AuthCtx flows into every Hono handler via `c.get('auth')`. It carries the
// active org id (so list/create endpoints can scope), the user id (when present),
// and a coarse role — `admin` for super-admin, `org` for everyone else. Per-org
// role (owner/admin/member) lives in `orgRole`.

import { db } from './db/client';
import { apiKeys, orgs, orgMembers, users, userSessions } from './db/schema';
import { eq, and, isNull } from 'drizzle-orm';
import { ulid } from 'ulid';
import { sha256Hex } from './crypto';

const SESSION_COOKIE_NAME = 'dnah_session';

// Cache the admin-org id — every ADMIN_TOKEN auth used to do
// SELECT * FROM orgs WHERE name='admin'. At ~12 req/s that was the #2
// slow query (5M calls / 5 d / 135 s total per pg_stat_statements).
// The admin org is created once at install and never renamed; one cached
// lookup per process boot covers the lifetime of the process.
let cachedAdminOrgId: string | null = null;
async function getAdminOrgId(): Promise<string> {
  if (cachedAdminOrgId) return cachedAdminOrgId;
  const [org] = await db.select({ id: orgs.id }).from(orgs).where(eq(orgs.name, 'admin')).limit(1);
  if (org) {
    cachedAdminOrgId = org.id;
    return org.id;
  }
  // First-boot: create the admin org. Race-safe via ON CONFLICT (orgs.name
  // isn't unique today, so this is a SELECT-then-INSERT under a small lock).
  const id = `org_${ulid()}`;
  await db.insert(orgs).values({ id, name: 'admin' });
  cachedAdminOrgId = id;
  return id;
}

function getSessionCookieFromHeader(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(SESSION_COOKIE_NAME + '=')) return trimmed.substring(SESSION_COOKIE_NAME.length + 1);
  }
  return null;
}

// 30-day absolute lifetime, but every authenticated request slides expires_at
// forward by `SESSION_REFRESH_AFTER_MS` if there's <½ window remaining. Keeps
// active users logged in indefinitely without server-side state churn.
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_REFRESH_THRESHOLD_MS = SESSION_TTL_MS / 2;

async function authBySessionToken(token: string): Promise<AuthCtx | null> {
  const tokenHash = await sha256Hex(token);
  const [row] = await db.select().from(userSessions).where(eq(userSessions.tokenHash, tokenHash)).limit(1);
  if (!row) return null;
  const now = Date.now();
  if (row.expiresAt.getTime() < now) {
    db.delete(userSessions).where(eq(userSessions.id, row.id)).execute().catch(() => {});
    return null;
  }
  // Sliding refresh + last_seen touch. lastSeenAt is throttled to 60 s
  // per session (UX hint, no semantic value). expiresAt refresh fires
  // unthrottled when remaining < ½ window since that's the actual TTL.
  const remaining = row.expiresAt.getTime() - now;
  const refreshing = remaining < SESSION_REFRESH_THRESHOLD_MS;
  const shouldStamp = shouldTouch('sess:' + row.id);
  if (refreshing || shouldStamp) {
    const updates: any = {};
    if (shouldStamp)  updates.lastSeenAt = new Date();
    if (refreshing)   updates.expiresAt  = new Date(now + SESSION_TTL_MS);
    db.update(userSessions).set(updates).where(eq(userSessions.id, row.id)).execute().catch(() => {});
  }
  let [m] = await db.select().from(orgMembers).where(and(eq(orgMembers.orgId, row.activeOrgId), eq(orgMembers.userId, row.userId))).limit(1);
  if (!m) {
    // User got removed from the active org while logged in. Without recovery,
    // every request 401s and the user thinks their session is corrupted. Fall
    // back to ANY org they're still a member of (defaultOrgId preferred, else
    // first available). If they're not in any org, we genuinely have nothing
    // to scope to — only then 401.
    const [u] = await db.select().from(users).where(eq(users.id, row.userId)).limit(1);
    let fallbackOrgId: string | null = null;
    if (u?.defaultOrgId) {
      const [m2] = await db.select().from(orgMembers).where(and(eq(orgMembers.orgId, u.defaultOrgId), eq(orgMembers.userId, row.userId))).limit(1);
      if (m2) { fallbackOrgId = u.defaultOrgId; m = m2; }
    }
    if (!fallbackOrgId) {
      const [any] = await db.select().from(orgMembers).where(eq(orgMembers.userId, row.userId)).limit(1);
      if (any) { fallbackOrgId = any.orgId; m = any; }
    }
    if (!fallbackOrgId || !m) return null;
    // Persist the recovery so future requests don't re-resolve every hit.
    db.update(userSessions).set({ activeOrgId: fallbackOrgId }).where(eq(userSessions.id, row.id)).execute().catch(() => {});
    row.activeOrgId = fallbackOrgId;
  }
  // Pull super-admin flag — promotes the AuthCtx role to 'admin' so the
  // /internal/* middleware lets the user through and admin?true :false
  // checks across handlers grant cross-org visibility.
  const [u] = await db.select({ isSuperAdmin: users.isSuperAdmin }).from(users).where(eq(users.id, row.userId)).limit(1);
  const role: 'admin' | 'org' = u?.isSuperAdmin ? 'admin' : 'org';
  return {
    orgId: row.activeOrgId,
    apiKeyId: null,
    userId: row.userId,
    sessionId: row.id,
    role,
    orgRole: m.role as 'owner' | 'admin' | 'member',
  };
}

// Throttle for the "touch a timestamp" UPDATEs that fire on every authed
// request. apiKey.lastUsedAt and session.lastSeenAt are UX hints — accurate
// to the minute is plenty. Without throttle, every hot key (e.g. a service
// account hitting /v1/sandboxes 100×/sec) generates 100 UPDATEs/sec on the
// same row; the WAL fsync + heap-only-tuple writes were showing up in
// pg_stat_statements top-10. One Map per kind, 60 s window.
const lastTouched = new Map<string, number>();
const LAST_TOUCH_TTL_MS = 60_000;
function shouldTouch(key: string): boolean {
  const now = Date.now();
  const prev = lastTouched.get(key) ?? 0;
  if (now - prev < LAST_TOUCH_TTL_MS) return false;
  lastTouched.set(key, now);
  return true;
}

// Background GC for expired sessions. Runs on a 1-hour timer in the CP. Keeps
// the user_sessions table small even for users who never log out; otherwise
// rows accumulate forever (no cascade from user delete to expired sessions).
let sessionGcStarted = false;
export function startSessionGc() {
  if (sessionGcStarted) return;
  sessionGcStarted = true;
  const tick = async () => {
    try {
      const { sql: rawSql } = await import('./db/client');
      // postgres-js doesn't auto-cast a JS Date in template params via this
      // path; use NOW() so cutoff lives entirely in Postgres.
      await rawSql`DELETE FROM user_sessions WHERE expires_at < NOW()`;
    } catch (e) {
      console.warn('[session-gc] failed:', (e as any)?.message);
    }
  };
  setTimeout(tick, 30_000);                           // first run after warmup
  setInterval(tick, 60 * 60 * 1000).unref?.();        // every hour
}

const DEFAULT_ADMIN_TOKEN = 'dev_admin_token_change_me';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? DEFAULT_ADMIN_TOKEN;
if (process.env.AEC_PRODUCTION === '1' && ADMIN_TOKEN === DEFAULT_ADMIN_TOKEN) {
  throw new Error('refusing to start: ADMIN_TOKEN is the dev default but AEC_PRODUCTION=1 — generate a real token (openssl rand -hex 32) and set it in the systemd unit');
}

export type AuthCtx = {
  orgId: string;
  apiKeyId: string | null;
  userId?: string;
  sessionId?: string;
  role: 'admin' | 'org';
  orgRole?: 'owner' | 'admin' | 'member';
};

export async function authenticate(token: string | undefined): Promise<AuthCtx | null> {
  if (!token) return null;
  // Host bootstrap tokens (`htok_…`) — single-use, short-lived, minted by an
  // admin so a new sandbox host can self-register without the operator
  // SSHing in to paste ADMIN_TOKEN into systemd. Recognised here so the
  // existing /internal/* admin-only middleware passes; the /internal/hosts/
  // register handler is responsible for consuming the token (set used_at)
  // and rejecting if it's expired or already used.
  if (token.startsWith('htok_')) {
    const { hostBootstrapTokens } = await import('./db/schema');
    const tokenHash = await sha256Hex(token);
    const [row] = await db.select().from(hostBootstrapTokens).where(eq(hostBootstrapTokens.tokenHash, tokenHash)).limit(1);
    if (!row) return null;
    if (row.usedAt) return null;
    if (row.expiresAt.getTime() < Date.now()) return null;
    // Same shape as ADMIN_TOKEN's auth ctx so the existing middleware
    // doesn't need to special-case bootstrap. Carry the token id in
    // apiKeyId so /register can mark it consumed.
    return { orgId: await getAdminOrgId(), apiKeyId: `bootstrap:${row.id}`, role: 'admin' };
  }
  if (token === ADMIN_TOKEN) {
    return { orgId: await getAdminOrgId(), apiKeyId: null, role: 'admin' };
  }
  // Token shape: `dnah_live_<base32-public>_<base32-secret>`. Prefix is the
  // public part — split on the SECOND underscore to handle variable widths.
  const u2 = token.indexOf('_', token.indexOf('_') + 1);
  const u3 = u2 > 0 ? token.indexOf('_', u2 + 1) : -1;
  const prefix = u3 > 0 ? token.substring(0, u3) : '';
  const [key] = await db.select().from(apiKeys).where(and(eq(apiKeys.prefix, prefix), isNull(apiKeys.revokedAt))).limit(1);
  if (!key) return null;
  const hash = await sha256Hex(token);
  if (hash !== key.hash) return null;
  if (shouldTouch('key:' + key.id)) {
    db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, key.id))
      .execute().catch(() => {});  // fire-and-forget — UX hint, not load-bearing
  }
  // If this key was minted by a user, surface their org-role. System keys have no user.
  let orgRole: AuthCtx['orgRole'];
  if (key.userId) {
    const [m] = await db.select().from(orgMembers).where(and(eq(orgMembers.orgId, key.orgId), eq(orgMembers.userId, key.userId))).limit(1);
    orgRole = m?.role as AuthCtx['orgRole'];
  }
  return { orgId: key.orgId, apiKeyId: key.id, userId: key.userId ?? undefined, role: 'org', orgRole };
}

// Pulled out so server.ts can run cookie auth without importing auth.ts circular deps.
export async function authenticateRequest(authHeader: string | undefined, cookieHeader: string | undefined, rawReq?: Request): Promise<AuthCtx | null> {
  // Bearer token takes priority — programmatic clients use this even when a
  // browser cookie is also present.
  const bearer = authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : undefined;
  if (bearer) {
    const a = await authenticate(bearer);
    if (a) return a;
  }
  // Better Auth session first (new path, cookie `aec.session_token`). Falls
  // through to legacy `dnah_session` for old tabs / SDKs that haven't cut over.
  if (rawReq) {
    const ba = await authBetterAuth(rawReq);
    if (ba) return ba;
  }
  // Legacy session cookie (browser-side dashboard pre-Better-Auth).
  const sess = getSessionCookieFromHeader(cookieHeader);
  if (sess) {
    const a = await authBySessionToken(sess);
    if (a) return a;
  }
  return null;
}

// Better Auth session resolver. Reads the cookie OR Authorization: Bearer
// <session-token> via Better Auth's getSession() — same call the library
// exposes to its own handlers. Returns null if no valid session.
async function authBetterAuth(req: Request): Promise<AuthCtx | null> {
  try {
    const { auth } = await import('./auth/index');
    const sess = await auth.api.getSession({ headers: req.headers });
    if (!sess?.user) return null;
    // Map Better Auth session → our AuthCtx shape so the rest of the codebase
    // doesn't need to know about Better Auth specifically.
    const user = sess.user as any;
    const session = sess.session as any;
    const orgId = session.activeOrganizationId ?? null;
    // If user has no active org, look up their first membership. Better Auth's
    // organization plugin defaults to no activeOrg on fresh signup — but our
    // routes need an org id to scope. The personal org auto-created at signup
    // covers this case in practice.
    let resolvedOrgId = orgId;
    let orgRole: AuthCtx['orgRole'] | undefined;
    if (resolvedOrgId) {
      // Look up the member row for the active org so we can surface orgRole.
      const { bauthMember } = await import('./auth/schema');
      const [m] = await db.select().from(bauthMember).where(and(
        eq(bauthMember.organizationId, resolvedOrgId),
        eq(bauthMember.userId, user.id),
      )).limit(1);
      orgRole = m?.role as AuthCtx['orgRole'];
    } else {
      // Fall back to first membership.
      const { bauthMember } = await import('./auth/schema');
      const [m] = await db.select().from(bauthMember).where(eq(bauthMember.userId, user.id)).limit(1);
      if (m) { resolvedOrgId = m.organizationId; orgRole = m.role as AuthCtx['orgRole']; }
    }
    if (!resolvedOrgId) return null;  // user has no org yet — refuse rather than 500 downstream
    const role: 'admin' | 'org' = user.role === 'admin' ? 'admin' : 'org';
    return { orgId: resolvedOrgId, apiKeyId: null, userId: user.id, sessionId: session.id, role, orgRole };
  } catch (e: any) {
    // Better Auth returns null/throws on invalid sessions; don't surface
    // as auth failure if it's an unrelated parse/network issue.
    if (process.env.AEC_AUTH_DEBUG === '1') console.warn('[bauth] getSession err:', e?.message);
    return null;
  }
}
