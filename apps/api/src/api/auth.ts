// Real auth: signup / login / logout / me, plus org switch + per-user API keys.
// Browser uses an httpOnly cookie (`dnah_session=`). Programmatic clients use
// API keys minted under POST /v1/api-keys (returned plaintext once, then hashed).
//
// Signup creates a personal org; users can create additional orgs and switch
// between them. The session row carries activeOrgId so server-side calls
// always know which org context the request runs in.

import { Hono } from 'hono';
import { z } from 'zod';
import { db, sql as sqlExpr } from '../db/client';
import { users, orgs, orgMembers, userSessions, apiKeys } from '../db/schema';
import { eq, and, isNull, desc, inArray } from 'drizzle-orm';
import { ulid } from 'ulid';
import { sha256Hex, randomToken, b32 } from '../crypto';
import type { AuthCtx } from '../auth';

const SESSION_TTL_MS  = 30 * 24 * 60 * 60 * 1000;          // 30 days
const COOKIE_NAME     = 'dnah_session';
const COOKIE_OPTIONS  = (maxAgeSec: number, secure: boolean) =>
  // Secure attribute only when CP is fronted by TLS — the local dev box runs HTTP.
  `${COOKIE_NAME}=${'$$'}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}` + (secure ? '; Secure' : '');

function isProd(): boolean { return process.env.DNAH_PRODUCTION === '1'; }

async function passwordHash(pw: string): Promise<string> {
  // Bun.password supports argon2id by default — safer than rolling our own.
  // @ts-ignore — Bun-only API
  return await Bun.password.hash(pw, { algorithm: 'argon2id', timeCost: 2, memoryCost: 19 * 1024 });
}
async function passwordVerify(pw: string, h: string): Promise<boolean> {
  // @ts-ignore — Bun-only API
  return await Bun.password.verify(pw, h);
}

// Cookie domain. Set DNAH_COOKIE_DOMAIN=mikroos.com so the dashboard at
// web.mikroos.com can reuse the session cookie set by api.mikroos.com (same
// registrable domain → SameSite=Lax is sufficient).
const COOKIE_DOMAIN = process.env.DNAH_COOKIE_DOMAIN ?? '';

function buildCookie(token: string, maxAgeSec: number): string {
  let v = `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`;
  if (COOKIE_DOMAIN) v += `; Domain=${COOKIE_DOMAIN}`;
  if (isProd()) v += '; Secure';
  return v;
}

function setCookieHeader(c: any, token: string, maxAgeSec: number) {
  c.header('Set-Cookie', buildCookie(token, maxAgeSec));
}

function clearCookie(c: any) {
  let v = `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  if (COOKIE_DOMAIN) v += `; Domain=${COOKIE_DOMAIN}`;
  if (isProd()) v += '; Secure';
  c.header('Set-Cookie', v);
}

// Cookie/session helpers live in ../auth.ts to avoid a circular import.

const SignupBody = z.object({
  email: z.string().email().max(255).transform(s => s.toLowerCase().trim()),
  password: z.string().min(8).max(256),
  name: z.string().max(120).optional(),
  // Optional: join an existing org via invite code (not yet implemented; signup
  // flow always creates a personal org for now).
  inviteCode: z.string().max(64).optional(),
});

const LoginBody = z.object({
  email: z.string().email().transform(s => s.toLowerCase().trim()),
  password: z.string().min(1).max(256),
});

const CreateOrgBody = z.object({
  name: z.string().min(2).max(80),
});

const SwitchOrgBody = z.object({
  orgId: z.string().min(1),
});

const CreateApiKeyBody = z.object({
  name: z.string().min(1).max(120),
  scopes: z.array(z.string()).default(['*']),
});

export const authRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  // ── public: signup ──────────────────────────────────────────────────
  .post('/signup', async (c) => {
    const body = SignupBody.parse(await c.req.json());

    const existing = await db.select().from(users).where(eq(users.email, body.email)).limit(1);
    if (existing.length) return c.json({ error: 'email already in use' }, 409);

    const userId = `user_${ulid()}`;
    const orgId  = `org_${ulid()}`;
    const personalOrgName = body.name?.trim() || body.email.split('@')[0];

    // Single transaction: create user → personal org → membership → session.
    // Drizzle's tx helper isn't always available depending on driver; use a
    // raw SQL transaction.
    await db.transaction(async (tx) => {
      const hash = await passwordHash(body.password);
      await tx.insert(orgs).values({ id: orgId, name: personalOrgName + "'s org", ownerUserId: userId, personal: 1 });
      await tx.insert(users).values({ id: userId, email: body.email, passwordHash: hash, name: body.name, defaultOrgId: orgId });
      await tx.insert(orgMembers).values({ orgId, userId, role: 'owner' });
    });

    const { token, sessId } = await mintSession(userId, orgId, c.req.header('user-agent') ?? '', clientIp(c));
    setCookieHeader(c, token, Math.floor(SESSION_TTL_MS / 1000));
    return c.json({ user: { id: userId, email: body.email, name: body.name ?? null }, org: { id: orgId, name: personalOrgName + "'s org", role: 'owner' }, sessionId: sessId }, 201);
  })

  // ── public: login ───────────────────────────────────────────────────
  .post('/login', async (c) => {
    const body = LoginBody.parse(await c.req.json());

    const [u] = await db.select().from(users).where(eq(users.email, body.email)).limit(1);
    // Constant-time-ish: still hash a dummy when user doesn't exist so timing
    // doesn't leak existence. Bun.password.verify on garbage is ~50 ms.
    const ok = u
      ? await passwordVerify(body.password, u.passwordHash)
      : (await passwordVerify(body.password, '$argon2id$v=19$m=19456,t=2,p=1$' + b32(16) + '$' + b32(16)).catch(() => false), false);
    if (!u || !ok) return c.json({ error: 'invalid credentials' }, 401);

    const orgId = u.defaultOrgId ?? (await firstOrgFor(u.id));
    if (!orgId) return c.json({ error: 'user has no org — contact support' }, 500);

    const { token, sessId } = await mintSession(u.id, orgId, c.req.header('user-agent') ?? '', clientIp(c));
    setCookieHeader(c, token, Math.floor(SESSION_TTL_MS / 1000));
    return c.json({ user: { id: u.id, email: u.email, name: u.name }, sessionId: sessId, activeOrgId: orgId });
  })

  // ── authed: logout ──────────────────────────────────────────────────
  .post('/logout', async (c) => {
    const auth = c.get('auth');
    if (auth?.sessionId) {
      await db.delete(userSessions).where(eq(userSessions.id, auth.sessionId));
    }
    clearCookie(c);
    return c.json({ ok: true });
  })

  // ── authed: who am I ────────────────────────────────────────────────
  .get('/me', async (c) => {
    const auth = c.get('auth');
    if (!auth) return c.json({ error: 'unauthenticated' }, 401);
    const userId = auth.userId;
    const me: any = { orgId: auth.orgId, role: auth.role };
    if (userId) {
      const [u] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
      if (u) me.user = { id: u.id, email: u.email, name: u.name, defaultOrgId: u.defaultOrgId };
      const memberships = await db.select().from(orgMembers).where(eq(orgMembers.userId, userId));
      const orgIds = memberships.map(m => m.orgId);
      const myOrgs = orgIds.length
        ? await db.select().from(orgs).where(inArray(orgs.id, orgIds))
        : [];
      me.orgs = myOrgs.map(o => ({ id: o.id, name: o.name, personal: !!o.personal, role: memberships.find(m => m.orgId === o.id)?.role }));
      me.activeOrgId = auth.orgId;
      me.orgRole = auth.orgRole;
    }
    return c.json(me);
  })

  // ── authed: list / create / switch orgs ─────────────────────────────
  .get('/orgs', async (c) => {
    const auth = c.get('auth');
    if (!auth?.userId) return c.json({ error: 'unauthenticated' }, 401);
    const memberships = await db.select().from(orgMembers).where(eq(orgMembers.userId, auth.userId));
    const orgIds = memberships.map(m => m.orgId);
    if (!orgIds.length) return c.json([]);
    const rows = await db.select().from(orgs).where(inArray(orgs.id, orgIds));
    return c.json(rows.map(o => ({ id: o.id, name: o.name, personal: !!o.personal, role: memberships.find(m => m.orgId === o.id)?.role })));
  })

  .post('/orgs', async (c) => {
    const auth = c.get('auth');
    if (!auth?.userId) return c.json({ error: 'unauthenticated' }, 401);
    const body = CreateOrgBody.parse(await c.req.json());
    const orgId = `org_${ulid()}`;
    await db.transaction(async (tx) => {
      await tx.insert(orgs).values({ id: orgId, name: body.name, ownerUserId: auth.userId, personal: 0 });
      await tx.insert(orgMembers).values({ orgId, userId: auth.userId!, role: 'owner' });
    });
    return c.json({ id: orgId, name: body.name, role: 'owner', personal: false }, 201);
  })

  .post('/orgs/switch', async (c) => {
    const auth = c.get('auth');
    if (!auth?.userId || !auth?.sessionId) return c.json({ error: 'unauthenticated' }, 401);
    const body = SwitchOrgBody.parse(await c.req.json());
    const [m] = await db.select().from(orgMembers).where(and(eq(orgMembers.userId, auth.userId), eq(orgMembers.orgId, body.orgId))).limit(1);
    if (!m) return c.json({ error: 'not a member of that org' }, 403);
    await db.update(userSessions).set({ activeOrgId: body.orgId }).where(eq(userSessions.id, auth.sessionId));
    return c.json({ ok: true, activeOrgId: body.orgId, role: m.role });
  })

  // ── authed: API keys (per-user) ─────────────────────────────────────
  .get('/api-keys', async (c) => {
    const auth = c.get('auth');
    if (!auth?.userId) return c.json({ error: 'unauthenticated' }, 401);
    // List keys this user owns in any of their orgs. Don't ever return the
    // hash or the plaintext token.
    const rows = await db.select({
      id: apiKeys.id, orgId: apiKeys.orgId, prefix: apiKeys.prefix, name: apiKeys.name,
      scopes: apiKeys.scopes, createdAt: apiKeys.createdAt, lastUsedAt: apiKeys.lastUsedAt,
      revokedAt: apiKeys.revokedAt,
    }).from(apiKeys).where(eq(apiKeys.userId, auth.userId)).orderBy(desc(apiKeys.createdAt));
    return c.json(rows);
  })

  .post('/api-keys', async (c) => {
    const auth = c.get('auth');
    if (!auth?.userId) return c.json({ error: 'unauthenticated' }, 401);
    const body = CreateApiKeyBody.parse(await c.req.json());
    // Token is a public prefix (for lookup) + a long random secret (for verify).
    const prefix = 'dnah_live_' + b32(8);          // 8 base32 chars after the prefix
    const secret = b32(40);
    const token  = `${prefix}_${secret}`;
    const id     = `key_${ulid()}`;
    const hash   = await sha256Hex(token);
    await db.insert(apiKeys).values({
      id, orgId: auth.orgId, userId: auth.userId, prefix,
      hash, scopes: body.scopes, name: body.name,
    });
    return c.json({ id, token, prefix, name: body.name, orgId: auth.orgId, scopes: body.scopes, warning: 'Store this token now — it will not be shown again.' }, 201);
  })

  .delete('/api-keys/:id', async (c) => {
    const auth = c.get('auth');
    if (!auth?.userId) return c.json({ error: 'unauthenticated' }, 401);
    const id = c.req.param('id');
    const [k] = await db.select().from(apiKeys).where(eq(apiKeys.id, id)).limit(1);
    if (!k || k.userId !== auth.userId) return c.json({ error: 'not found' }, 404);
    await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, id));
    return c.json({ ok: true });
  });

// ── helpers ──────────────────────────────────────────────────────────
async function mintSession(userId: string, activeOrgId: string, ua: string, ip: string): Promise<{ token: string; sessId: string }> {
  const token = randomToken(48);
  const tokenHash = await sha256Hex(token);
  const sessId = `sess_${ulid()}`;
  await db.insert(userSessions).values({
    id: sessId, tokenHash, userId, activeOrgId,
    expiresAt: new Date(Date.now() + SESSION_TTL_MS),
    userAgent: ua.substring(0, 240), ip,
  });
  return { token, sessId };
}

async function firstOrgFor(userId: string): Promise<string | null> {
  const [m] = await db.select().from(orgMembers).where(eq(orgMembers.userId, userId)).limit(1);
  return m?.orgId ?? null;
}

function clientIp(c: any): string {
  return (c.req.header('x-real-ip') ?? c.req.header('x-forwarded-for') ?? '').split(',')[0].trim().substring(0, 64);
}
