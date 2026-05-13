// Tiny auth: API keys live as `dnah_live_<base32>` strings. Hash stored in DB.
// For v1 dev: also accept ADMIN_TOKEN env var directly.

import { db } from './db/client';
import { apiKeys, orgs } from './db/schema';
import { eq, and, isNull } from 'drizzle-orm';
import { ulid } from 'ulid';

const DEFAULT_ADMIN_TOKEN = 'dev_admin_token_change_me';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? DEFAULT_ADMIN_TOKEN;
// Fail-closed: prod must override the dev default (or every install ships
// with the same easily-guessable god mode token). DNAH_PRODUCTION=1 is the
// trip wire — set it in the systemd unit alongside the real token.
if (process.env.DNAH_PRODUCTION === '1' && ADMIN_TOKEN === DEFAULT_ADMIN_TOKEN) {
  throw new Error('refusing to start: ADMIN_TOKEN is the dev default but DNAH_PRODUCTION=1 — generate a real token (openssl rand -hex 32) and set it in the systemd unit');
}

export type AuthCtx = { orgId: string; apiKeyId: string | null; role: 'admin' | 'org' };

async function sha256(s: string) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function authenticate(token: string | undefined): Promise<AuthCtx | null> {
  if (!token) return null;
  if (token === ADMIN_TOKEN) {
    // Ensure a default admin org exists
    const [org] = await db.select().from(orgs).where(eq(orgs.name, 'admin')).limit(1);
    let orgId = org?.id;
    if (!orgId) {
      orgId = `org_${ulid()}`;
      await db.insert(orgs).values({ id: orgId, name: 'admin' });
    }
    return { orgId, apiKeyId: null, role: 'admin' };
  }
  // Real API key path
  const prefix = token.substring(0, 16);
  const [key] = await db.select().from(apiKeys).where(and(eq(apiKeys.prefix, prefix), isNull(apiKeys.revokedAt))).limit(1);
  if (!key) return null;
  const hash = await sha256(token);
  if (hash !== key.hash) return null;
  await db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, key.id));
  return { orgId: key.orgId, apiKeyId: key.id, role: 'org' };
}
