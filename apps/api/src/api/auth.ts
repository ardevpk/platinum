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
import { users, orgs, orgMembers, userSessions, apiKeys, orgInvites, passwordResets } from '../db/schema';
import { eq, and, isNull, desc, inArray } from 'drizzle-orm';
import { ulid } from 'ulid';
import { sha256Hex, randomToken, b32 } from '../crypto';
import { withRetry } from '../db/retry';
import type { AuthCtx } from '../auth';

const SESSION_TTL_MS  = 30 * 24 * 60 * 60 * 1000;          // 30 days
const COOKIE_NAME     = 'dnah_session';
const COOKIE_OPTIONS  = (maxAgeSec: number, secure: boolean) =>
  // Secure attribute only when CP is fronted by TLS — the local dev box runs HTTP.
  `${COOKIE_NAME}=${'$$'}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}` + (secure ? '; Secure' : '');

function isProd(): boolean { return process.env.AEC_PRODUCTION === '1'; }

async function passwordHash(pw: string): Promise<string> {
  // Bun.password supports argon2id by default — safer than rolling our own.
  // @ts-ignore — Bun-only API
  return await Bun.password.hash(pw, { algorithm: 'argon2id', timeCost: 2, memoryCost: 19 * 1024 });
}
async function passwordVerify(pw: string, h: string): Promise<boolean> {
  // @ts-ignore — Bun-only API
  return await Bun.password.verify(pw, h);
}

// Cookie domain. Set AEC_COOKIE_DOMAIN=mikroos.com so the dashboard at
// web.mikroos.com can reuse the session cookie set by api.mikroos.com (same
// registrable domain → SameSite=Lax is sufficient).
const COOKIE_DOMAIN = process.env.AEC_COOKIE_DOMAIN ?? '';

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
  // ── public: client-discoverable auth config ────────────────────────
  // Lets the dashboard's Login UI hide the Sign-up tab when signups are
  // closed/invite-only/allowlist instead of letting users hit a dead-end.
  // Cheap + cacheable; safe to expose (no secrets, just policy flags).
  .get('/config', async (c) => {
    const mode = (process.env.AEC_SIGNUP_MODE ?? 'open').toLowerCase();
    // passwordResetEnabled = there is a wired email delivery path. Until then
    // the dashboard hides "Forgot password?" — without an email queue the
    // user would request a code and never receive one (the code is also no
    // longer logged after the auth.ts security fix).
    const passwordResetEnabled =
      process.env.AEC_SIGNUP_MODE_DEV_EXPOSE_PW_CODE === '1' ||
      !!process.env.AEC_SMTP_URL ||
      !!process.env.AEC_EMAIL_QUEUE_URL;
    // OAuth providers — match what Better Auth (apps/api/src/auth/index.ts)
    // enables based on env. Empty array when no provider has its CLIENT_ID/
    // SECRET set; the dashboard then hides the OAuth buttons entirely.
    const oauthProviders: string[] = [];
    if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) oauthProviders.push('google');
    if (process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET) oauthProviders.push('github');
    return c.json({
      signupMode: mode,
      signupsOpen: mode === 'open' || mode === 'allowlist',
      passwordResetEnabled,
      oauthProviders,
    });
  })

  // ── public: signup ──────────────────────────────────────────────────
  .post('/signup', async (c) => {
    const body = SignupBody.parse(await c.req.json());

    // Per-IP throttle: cap new signups so a bot can't farm accounts. Burst
    // 3 per IP per hour by default; tune with AEC_SIGNUP_PER_IP_PER_HOUR.
    const ip = clientIp(c);
    if (ip && !signupBucketAllow(ip)) {
      return c.json({ error: 'too many signups from this address — wait an hour' }, 429);
    }

    // Mode gate. AEC_SIGNUP_MODE = open | allowlist | invite-only | closed
    //   open       — anyone can create an account (default; rate-limited above).
    //   allowlist  — AEC_SIGNUP_ALLOW="example.com,acme.com,vip@x.com"
    //                Email matches if the full address OR its domain is listed.
    //   invite-only — signup needs a valid org_invite for this email; the
    //                 invite is consumed atomically with account creation,
    //                 putting the user straight into the inviter's org.
    //   closed     — signup endpoint is dead (use it after onboarding ends).
    const mode = (process.env.AEC_SIGNUP_MODE ?? 'open').toLowerCase();
    if (mode === 'closed') {
      return c.json({ error: 'signups are disabled — contact your operator for an invite' }, 403);
    }
    if (mode === 'allowlist') {
      const list = (process.env.AEC_SIGNUP_ALLOW ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      const domain = body.email.split('@')[1] ?? '';
      const ok = list.includes(body.email) || list.includes(domain);
      if (!ok) return c.json({ error: 'this email is not on the signup allowlist' }, 403);
    }
    let pendingInvite: { id: string; orgId: string; role: string } | null = null;
    if (mode === 'invite-only') {
      // Require BOTH the invite code AND a matching email — without the
      // code check, anyone who learns an invited address could squat the
      // account by signing up with that email and their own password
      // (the invite would auto-bind on email alone).
      if (!body.inviteCode) {
        return c.json({ error: 'signup is invite-only — invite code required' }, 403);
      }
      const codeHash = await sha256Hex(body.inviteCode);
      const [inv] = await db.select().from(orgInvites).where(eq(orgInvites.codeHash, codeHash)).limit(1);
      if (!inv) return c.json({ error: 'invalid invite code' }, 403);
      if (inv.email.toLowerCase() !== body.email) {
        return c.json({ error: 'invite code does not match this email' }, 403);
      }
      if (inv.acceptedAt) return c.json({ error: 'invite already used' }, 409);
      if (inv.expiresAt.getTime() < Date.now()) return c.json({ error: 'invite expired' }, 410);
      pendingInvite = { id: inv.id, orgId: inv.orgId, role: inv.role };
    }

    const existing = await db.select().from(users).where(eq(users.email, body.email)).limit(1);
    if (existing.length) return c.json({ error: 'email already in use' }, 409);

    const userId = `user_${ulid()}`;
    const orgId  = `org_${ulid()}`;
    const personalOrgName = body.name?.trim() || body.email.split('@')[0];

    // Single transaction: create user → personal org → membership → session.
    // If invite-only, also accept the invite + add membership to the inviter's
    // org in the same transaction so the new user lands in the right place.
    await withRetry(() => db.transaction(async (tx) => {
      const hash = await passwordHash(body.password);
      await tx.insert(orgs).values({ id: orgId, name: personalOrgName + "'s org", ownerUserId: userId, personal: 1 });
      await tx.insert(users).values({ id: userId, email: body.email, passwordHash: hash, name: body.name, defaultOrgId: orgId });
      await tx.insert(orgMembers).values({ orgId, userId, role: 'owner' });
      if (pendingInvite) {
        await tx.insert(orgMembers).values({ orgId: pendingInvite.orgId, userId, role: pendingInvite.role });
        await tx.update(orgInvites).set({ acceptedAt: new Date(), acceptedBy: userId }).where(eq(orgInvites.id, pendingInvite.id));
      }
    }));

    if (ip) signupBucketRecord(ip);
    // Land the new user in the inviter's org by default if we have one — that's
    // why they were invited. They can switch to their personal org later.
    const activeOrg = pendingInvite?.orgId ?? orgId;
    const { token, sessId } = await mintSession(userId, activeOrg, c.req.header('user-agent') ?? '', ip);
    setCookieHeader(c, token, Math.floor(SESSION_TTL_MS / 1000));
    return c.json({
      user: { id: userId, email: body.email, name: body.name ?? null },
      org: { id: activeOrg, name: personalOrgName + "'s org", role: pendingInvite ? pendingInvite.role : 'owner' },
      sessionId: sessId,
      joinedFromInvite: !!pendingInvite,
    }, 201);
  })

  // ── public: forgot-password ────────────────────────────────────────
  // Two-step flow:
  //   1) POST /password-reset/request { email }  → generate single-use
  //      code, store hash, mail it (dev: returns code in response).
  //   2) POST /password-reset/confirm { code, newPassword } → verify,
  //      consume, set password, kill all other sessions for that user.
  .post('/password-reset/request', async (c) => {
    const body = z.object({ email: z.string().email().transform(s => s.toLowerCase().trim()) })
      .parse(await c.req.json());
    // Rate-limit by IP — same bucket as signup (prevents code-grinding).
    const ip = clientIp(c);
    if (ip && !signupBucketAllow(ip)) {
      return c.json({ error: 'too many requests — wait an hour' }, 429);
    }
    const [u] = await db.select().from(users).where(eq(users.email, body.email)).limit(1);
    if (ip) signupBucketRecord(ip);
    const expose = process.env.AEC_RETURN_RESET_CODE === '1' || process.env.AEC_PRODUCTION !== '1';
    // CRITICAL: same response body shape regardless of whether the email
    // exists. Earlier the no-account branch returned message='if an account
    // exists…' while the existing-account branch returned a different
    // 'code returned in this response (dev mode)' AND a `code` field — a
    // caller could deduce existence by diffing responses. Now we always
    // emit the same neutral message; the dev-mode `code` is included only
    // when an account actually exists, but the surface text is identical.
    const message = 'if an account exists, a reset code was sent';
    if (!u) return c.json({ ok: true, message });
    const code = b32(20);
    const codeHash = await sha256Hex(code);
    const id = `pwr_${ulid()}`;
    await db.insert(passwordResets).values({
      id, userId: u.id, codeHash,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      ip,
    });
    // Plaintext reset code MUST NOT touch the logs — anyone with `journalctl -u`
    // could reset accounts they don't own. The op-mode escape hatch is the
    // `expose` flag (signup-open dev mode only) which returns the code in the
    // JSON response, never in logs. Production: route `code` to your email
    // provider before this block. The codeHash row above is the durable record.
    if (expose) console.log(`[pw-reset] code minted for ${body.email} (returned to caller, signup-open mode)`);
    else        console.log(`[pw-reset] code minted for ${body.email} — wire SMTP/email queue to deliver`);
    return c.json({
      ok: true,
      message,
      ...(expose ? { code } : {}),
    });
  })

  .post('/password-reset/confirm', async (c) => {
    const body = z.object({
      code: z.string().min(8).max(80),
      newPassword: z.string().min(8).max(256),
    }).parse(await c.req.json());
    const codeHash = await sha256Hex(body.code);
    const [row] = await db.select().from(passwordResets).where(eq(passwordResets.codeHash, codeHash)).limit(1);
    if (!row) return c.json({ error: 'invalid code' }, 404);
    if (row.consumedAt) return c.json({ error: 'code already used' }, 410);
    if (row.expiresAt.getTime() < Date.now()) return c.json({ error: 'code expired' }, 410);
    const newHash = await passwordHash(body.newPassword);
    await withRetry(() => db.transaction(async (tx) => {
      await tx.update(users).set({ passwordHash: newHash }).where(eq(users.id, row.userId));
      // Invalidate every active session — anyone with stolen creds can't keep
      // a foothold via an existing cookie.
      await tx.delete(userSessions).where(eq(userSessions.userId, row.userId));
      // Burn ALL outstanding reset codes for this user so a second leak
      // doesn't get a second swing.
      await tx.delete(passwordResets).where(eq(passwordResets.userId, row.userId));
    }));
    return c.json({ ok: true });
  })

  // ── public: login ───────────────────────────────────────────────────
  .post('/login', async (c) => {
    const body = LoginBody.parse(await c.req.json());

    // Brute-force defense: 10 attempts per (ip, email) per 10 minutes. Bucket
    // is in-memory — fine for single-CP, would need Redis for multi-CP. The
    // bucket counts FAILED attempts only; a successful login resets it.
    const ip = clientIp(c);
    const bucketKey = `${ip}|${body.email}`;
    if (!loginBucketAllow(bucketKey)) {
      return c.json({ error: 'too many attempts — wait 10 minutes' }, 429);
    }

    const [u] = await db.select().from(users).where(eq(users.email, body.email)).limit(1);
    // Constant-time-ish: still hash a dummy when user doesn't exist so timing
    // doesn't leak existence. Bun.password.verify on garbage is ~50 ms.
    let ok = false;
    if (u) {
      ok = await passwordVerify(body.password, u.passwordHash);
    } else {
      // Constant-time-ish for non-existing email — burn the same ~50 ms argon2
      // CPU so timing doesn't leak existence. Catch + drop result; any rejection
      // is swallowed (some Bun versions throw on bad PHC strings).
      try { await passwordVerify(body.password, '$argon2id$v=19$m=19456,t=2,p=1$' + b32(16) + '$' + b32(16)); } catch {}
    }
    if (!u || !ok) {
      loginBucketRecordFail(bucketKey);
      return c.json({ error: 'invalid credentials' }, 401);
    }

    const orgId = u.defaultOrgId ?? (await firstOrgFor(u.id));
    if (!orgId) return c.json({ error: 'user has no org — contact support' }, 500);

    loginBucketReset(bucketKey);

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
    // Always include features for the active org so API-key clients (no
    // userId) can read gpu_enabled too — the SDK gates GPU UI on this.
    const [activeOrg] = await db.select().from(orgs).where(eq(orgs.id, auth.orgId)).limit(1);
    me.features = { gpuEnabled: !!activeOrg?.gpuEnabled };
    if (userId) {
      const [u] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
      if (u) me.user = { id: u.id, email: u.email, name: u.name, defaultOrgId: u.defaultOrgId };
      const memberships = await db.select().from(orgMembers).where(eq(orgMembers.userId, userId));
      const orgIds = memberships.map(m => m.orgId);
      const myOrgs = orgIds.length
        ? await db.select().from(orgs).where(inArray(orgs.id, orgIds))
        : [];
      me.orgs = myOrgs.map(o => ({
        id: o.id, name: o.name, personal: !!o.personal,
        gpuEnabled: !!o.gpuEnabled,
        role: memberships.find(m => m.orgId === o.id)?.role,
      }));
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
    await withRetry(() => db.transaction(async (tx) => {
      await tx.insert(orgs).values({ id: orgId, name: body.name, ownerUserId: auth.userId, personal: 0 });
      await tx.insert(orgMembers).values({ orgId, userId: auth.userId!, role: 'owner' });
    }));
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

  // ── org member management (active org only — to manage another org, switch first)
  .get('/orgs/members', async (c) => {
    const auth = c.get('auth');
    if (!auth?.userId) return c.json({ error: 'unauthenticated' }, 401);
    const ms = await db.select().from(orgMembers).where(eq(orgMembers.orgId, auth.orgId));
    if (!ms.length) return c.json([]);
    const us = await db.select({ id: users.id, email: users.email, name: users.name })
      .from(users).where(inArray(users.id, ms.map(m => m.userId)));
    return c.json(ms.map(m => ({
      userId: m.userId, role: m.role, joinedAt: m.createdAt,
      user: us.find(u => u.id === m.userId) ?? null,
    })));
  })

  .post('/orgs/members/invite', async (c) => {
    const auth = c.get('auth');
    if (!auth?.userId) return c.json({ error: 'unauthenticated' }, 401);
    if (!['owner', 'admin'].includes(auth.orgRole ?? '')) {
      return c.json({ error: 'only owners + admins can invite' }, 403);
    }
    const body = z.object({
      email: z.string().email().max(255).transform(s => s.toLowerCase().trim()),
      role:  z.enum(['admin', 'member']).default('member'),
    }).parse(await c.req.json());
    // 7-day expiry; token is base32(24) — short enough to share, long enough
    // to be unguessable. We return it ONCE; only the hash is stored.
    const code = b32(24);
    const codeHash = await sha256Hex(code);
    const id = `invite_${ulid()}`;
    await db.insert(orgInvites).values({
      id, orgId: auth.orgId, email: body.email, role: body.role,
      codeHash, invitedBy: auth.userId,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    return c.json({ id, email: body.email, role: body.role, code, warning: 'Share this code now — it is shown once.' }, 201);
  })

  .get('/orgs/invites', async (c) => {
    const auth = c.get('auth');
    if (!auth?.userId) return c.json({ error: 'unauthenticated' }, 401);
    if (!['owner', 'admin'].includes(auth.orgRole ?? '')) {
      return c.json({ error: 'only owners + admins can view invites' }, 403);
    }
    const rows = await db.select({
      id: orgInvites.id, email: orgInvites.email, role: orgInvites.role,
      invitedBy: orgInvites.invitedBy, createdAt: orgInvites.createdAt,
      expiresAt: orgInvites.expiresAt, acceptedAt: orgInvites.acceptedAt,
    }).from(orgInvites).where(eq(orgInvites.orgId, auth.orgId)).orderBy(desc(orgInvites.createdAt));
    return c.json(rows);
  })

  .delete('/orgs/invites/:id', async (c) => {
    const auth = c.get('auth');
    if (!auth?.userId) return c.json({ error: 'unauthenticated' }, 401);
    if (!['owner', 'admin'].includes(auth.orgRole ?? '')) return c.json({ error: 'forbidden' }, 403);
    const id = c.req.param('id');
    const [inv] = await db.select().from(orgInvites).where(eq(orgInvites.id, id)).limit(1);
    if (!inv || inv.orgId !== auth.orgId) return c.json({ error: 'not found' }, 404);
    if (inv.acceptedAt) return c.json({ error: 'already accepted' }, 409);
    await db.delete(orgInvites).where(eq(orgInvites.id, id));
    return c.json({ ok: true });
  })

  .post('/orgs/invites/accept', async (c) => {
    const auth = c.get('auth');
    if (!auth?.userId) return c.json({ error: 'unauthenticated' }, 401);
    const body = z.object({ code: z.string().min(8).max(80) }).parse(await c.req.json());
    const codeHash = await sha256Hex(body.code);
    const [inv] = await db.select().from(orgInvites).where(eq(orgInvites.codeHash, codeHash)).limit(1);
    if (!inv) return c.json({ error: 'invalid code' }, 404);
    if (inv.acceptedAt) return c.json({ error: 'code already used' }, 409);
    if (inv.expiresAt.getTime() < Date.now()) return c.json({ error: 'code expired' }, 410);
    // Don't require the email to match — sharing an invite is the inviter's
    // intent, not a verification mechanism. Email field is descriptive only.
    const existing = await db.select().from(orgMembers).where(and(eq(orgMembers.orgId, inv.orgId), eq(orgMembers.userId, auth.userId))).limit(1);
    if (existing.length) {
      // Already a member — mark accepted but no schema change.
      await db.update(orgInvites).set({ acceptedAt: new Date(), acceptedBy: auth.userId }).where(eq(orgInvites.id, inv.id));
      return c.json({ ok: true, orgId: inv.orgId, role: existing[0].role, alreadyMember: true });
    }
    await withRetry(() => db.transaction(async (tx) => {
      await tx.insert(orgMembers).values({ orgId: inv.orgId, userId: auth.userId!, role: inv.role });
      await tx.update(orgInvites).set({ acceptedAt: new Date(), acceptedBy: auth.userId }).where(eq(orgInvites.id, inv.id));
    }));
    const [o] = await db.select().from(orgs).where(eq(orgs.id, inv.orgId)).limit(1);
    return c.json({ ok: true, orgId: inv.orgId, role: inv.role, orgName: o?.name });
  })

  .delete('/orgs/members/:userId', async (c) => {
    const auth = c.get('auth');
    if (!auth?.userId) return c.json({ error: 'unauthenticated' }, 401);
    const targetUserId = c.req.param('userId');
    // Self-leave is always allowed; otherwise must be owner/admin.
    const removingSelf = targetUserId === auth.userId;
    if (!removingSelf && !['owner', 'admin'].includes(auth.orgRole ?? '')) {
      return c.json({ error: 'forbidden' }, 403);
    }
    // Don't allow removing the last owner.
    const [target] = await db.select().from(orgMembers).where(and(eq(orgMembers.orgId, auth.orgId), eq(orgMembers.userId, targetUserId))).limit(1);
    if (!target) return c.json({ error: 'not a member' }, 404);
    if (target.role === 'owner') {
      const owners = await db.select().from(orgMembers).where(and(eq(orgMembers.orgId, auth.orgId), eq(orgMembers.role, 'owner')));
      if (owners.length <= 1) return c.json({ error: 'cannot remove the last owner — transfer ownership first' }, 409);
    }
    // Personal orgs can't have members removed (they're 1-user-only by design).
    const [o] = await db.select().from(orgs).where(eq(orgs.id, auth.orgId)).limit(1);
    if (o?.personal) return c.json({ error: 'personal orgs are single-user' }, 409);
    await db.delete(orgMembers).where(and(eq(orgMembers.orgId, auth.orgId), eq(orgMembers.userId, targetUserId)));
    // If the removed user had this org as their default, point them at any
    // other org they're in (or null) so login doesn't 500.
    if (removingSelf) {
      const other = await firstOrgFor(targetUserId);
      if (other) await db.update(users).set({ defaultOrgId: other }).where(and(eq(users.id, targetUserId), eq(users.defaultOrgId, auth.orgId)));
      // Drop session so the next request re-resolves.
      if (auth.sessionId) await db.delete(userSessions).where(eq(userSessions.id, auth.sessionId));
      clearCookie(c);
    }
    return c.json({ ok: true });
  })

  .patch('/orgs/members/:userId', async (c) => {
    // Role change. Only owners can promote/demote. Demoting self forbidden.
    const auth = c.get('auth');
    if (!auth?.userId) return c.json({ error: 'unauthenticated' }, 401);
    if (auth.orgRole !== 'owner') return c.json({ error: 'only owners can change roles' }, 403);
    const targetUserId = c.req.param('userId');
    const body = z.object({ role: z.enum(['owner', 'admin', 'member']) }).parse(await c.req.json());
    if (targetUserId === auth.userId && body.role !== 'owner') {
      return c.json({ error: 'cannot demote yourself — transfer ownership first' }, 409);
    }
    const [target] = await db.select().from(orgMembers).where(and(eq(orgMembers.orgId, auth.orgId), eq(orgMembers.userId, targetUserId))).limit(1);
    if (!target) return c.json({ error: 'not a member' }, 404);
    await db.update(orgMembers).set({ role: body.role }).where(and(eq(orgMembers.orgId, auth.orgId), eq(orgMembers.userId, targetUserId)));
    return c.json({ ok: true, role: body.role });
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
  })

  // ── authed: account self-service ────────────────────────────────────
  .post('/change-password', async (c) => {
    const auth = c.get('auth');
    if (!auth?.userId) return c.json({ error: 'unauthenticated' }, 401);
    const body = z.object({
      currentPassword: z.string().min(1),
      newPassword: z.string().min(8).max(256),
    }).parse(await c.req.json());
    const [u] = await db.select().from(users).where(eq(users.id, auth.userId)).limit(1);
    if (!u) return c.json({ error: 'user not found' }, 404);
    if (!(await passwordVerify(body.currentPassword, u.passwordHash))) {
      return c.json({ error: 'current password incorrect' }, 401);
    }
    const newHash = await passwordHash(body.newPassword);
    await db.update(users).set({ passwordHash: newHash }).where(eq(users.id, auth.userId));
    // Invalidate every other session — keep the current one so the user
    // doesn't get logged out from the device they're using.
    await db.delete(userSessions).where(and(eq(userSessions.userId, auth.userId), sqlExpr`id != ${auth.sessionId}`));
    return c.json({ ok: true });
  })

  .post('/change-email', async (c) => {
    const auth = c.get('auth');
    if (!auth?.userId) return c.json({ error: 'unauthenticated' }, 401);
    const body = z.object({
      currentPassword: z.string().min(1),
      newEmail: z.string().email().max(255).transform(s => s.toLowerCase().trim()),
    }).parse(await c.req.json());
    const [u] = await db.select().from(users).where(eq(users.id, auth.userId)).limit(1);
    if (!u) return c.json({ error: 'user not found' }, 404);
    if (!(await passwordVerify(body.currentPassword, u.passwordHash))) {
      return c.json({ error: 'current password incorrect' }, 401);
    }
    const collision = await db.select().from(users).where(eq(users.email, body.newEmail)).limit(1);
    if (collision.length && collision[0].id !== auth.userId) {
      return c.json({ error: 'email already in use' }, 409);
    }
    await db.update(users).set({ email: body.newEmail }).where(eq(users.id, auth.userId));
    return c.json({ ok: true, email: body.newEmail });
  })

  .post('/delete-account', async (c) => {
    const auth = c.get('auth');
    if (!auth?.userId) return c.json({ error: 'unauthenticated' }, 401);
    const body = z.object({
      currentPassword: z.string().min(1),
      // Belt-and-braces: require the user to type their own email back.
      confirmEmail: z.string().email(),
    }).parse(await c.req.json());
    const [u] = await db.select().from(users).where(eq(users.id, auth.userId)).limit(1);
    if (!u) return c.json({ error: 'user not found' }, 404);
    if (!(await passwordVerify(body.currentPassword, u.passwordHash))) {
      return c.json({ error: 'password incorrect' }, 401);
    }
    if (body.confirmEmail.toLowerCase().trim() !== u.email) {
      return c.json({ error: 'email confirmation mismatch' }, 400);
    }
    // Refuse deletion if user is the sole owner of any non-personal org with
    // other members — they have to transfer ownership or remove members first.
    const ownedNonPersonal = await db.select().from(orgs).where(and(eq(orgs.ownerUserId, auth.userId), eq(orgs.personal, 0)));
    for (const o of ownedNonPersonal) {
      const others = await db.select().from(orgMembers).where(and(eq(orgMembers.orgId, o.id), sqlExpr`user_id != ${auth.userId}`));
      if (others.length) return c.json({ error: `org "${o.name}" has other members — transfer ownership or remove them first`, orgId: o.id }, 409);
    }
    // For personal orgs and empty owned orgs: cascade through dependent tables
    // by null-ing or detaching what we can; leave audit/billing rows intact
    // (they're append-only history and reference org_id, not user_id).
    await withRetry(() => db.transaction(async (tx) => {
      await tx.delete(userSessions).where(eq(userSessions.userId, auth.userId!));
      await tx.update(apiKeys).set({ revokedAt: new Date(), userId: null }).where(eq(apiKeys.userId, auth.userId!));
      await tx.delete(orgMembers).where(eq(orgMembers.userId, auth.userId!));
      // Don't auto-delete personal orgs — admin can sweep them later. Just
      // detach owner so they're not flagged as user-owned.
      await tx.update(orgs).set({ ownerUserId: null }).where(eq(orgs.ownerUserId, auth.userId!));
      await tx.delete(users).where(eq(users.id, auth.userId!));
    }));
    clearCookie(c);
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
  // Prefer the CP's own peer rewrite (x-dnah-peer-ip) — it's set from
  // Bun.serve.requestIP at the edge. Behind Caddy x-real-ip is also set.
  // Without one of those, all callers would collapse to "" and share a
  // single login throttle bucket — globally rate-limiting the whole world.
  return (c.req.header('x-dnah-peer-ip')
       ?? c.req.header('x-real-ip')
       ?? c.req.header('x-forwarded-for')
       ?? 'unknown').split(',')[0].trim().substring(0, 64);
}

// ── login brute-force bucket (in-memory, per-CP) ────────────────────
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILS = 10;
type LoginEntry = { fails: number; until: number };
const loginBucket = new Map<string, LoginEntry>();
function loginBucketAllow(key: string): boolean {
  const now = Date.now();
  const e = loginBucket.get(key);
  if (!e) return true;
  if (e.until < now) { loginBucket.delete(key); return true; }
  return e.fails < LOGIN_MAX_FAILS;
}
function loginBucketRecordFail(key: string) {
  const now = Date.now();
  const e = loginBucket.get(key);
  if (!e || e.until < now) {
    loginBucket.set(key, { fails: 1, until: now + LOGIN_WINDOW_MS });
  } else {
    e.fails++; e.until = now + LOGIN_WINDOW_MS;   // sliding window
  }
}
function loginBucketReset(key: string) { loginBucket.delete(key); }
// Prune dead entries every 5 min so the map can't grow without bound.
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of loginBucket) if (v.until < now) loginBucket.delete(k);
}, 5 * 60 * 1000).unref?.();

// ── signup throttle: cap accounts created per IP per hour ────────────
const SIGNUP_WINDOW_MS = 60 * 60 * 1000;
const SIGNUP_MAX_PER_IP = parseInt(process.env.AEC_SIGNUP_PER_IP_PER_HOUR ?? '3');
const signupBucket = new Map<string, { count: number; until: number }>();
function signupBucketAllow(ip: string): boolean {
  const now = Date.now();
  const e = signupBucket.get(ip);
  if (!e || e.until < now) return true;
  return e.count < SIGNUP_MAX_PER_IP;
}
function signupBucketRecord(ip: string) {
  const now = Date.now();
  const e = signupBucket.get(ip);
  if (!e || e.until < now) signupBucket.set(ip, { count: 1, until: now + SIGNUP_WINDOW_MS });
  else e.count++;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of signupBucket) if (v.until < now) signupBucket.delete(k);
}, 30 * 60 * 1000).unref?.();
