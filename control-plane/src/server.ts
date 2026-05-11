// DaytoNah control plane — Bun + Hono entry.

import { Hono } from 'hono';
import { logger } from 'hono/logger';
import { db, sql } from './db/client';
import { authenticate, type AuthCtx } from './auth';
import { sandboxesRoute } from './api/sandboxes';
import { hostsRoute } from './api/hosts';
import { templatesRoute } from './api/templates';
import { adminRoute } from './api/admin';
import { ulid } from 'ulid';

type Variables = { auth: AuthCtx };

const app = new Hono<{ Variables: Variables }>();
app.use('*', logger());

app.get('/health', async (c) => {
  try {
    await sql`select 1`;
    return c.json({ status: 'ok', ts: new Date().toISOString() });
  } catch (e) {
    return c.json({ status: 'error', error: String(e) }, 500);
  }
});

// Auth middleware for /v1/* and /internal/*
const authMiddleware = async (c: any, next: any) => {
  const token = c.req.header('authorization')?.replace(/^Bearer\s+/i, '');
  const auth = await authenticate(token);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);
  c.set('auth', auth);
  await next();
};
app.use('/v1/*', authMiddleware);
app.use('/internal/*', authMiddleware);

app.route('/v1/sandboxes', sandboxesRoute);
app.route('/v1/templates', templatesRoute);
app.route('/internal/hosts', hostsRoute);
app.route('/internal/admin', adminRoute);

// Mini panel static files
app.get('/_admin/*', async (c) => {
  const p = c.req.path.replace('/_admin/', '') || 'index.html';
  const file = Bun.file(`./mini-panel/${p}`);
  if (!(await file.exists())) return c.notFound();
  return new Response(file);
});

// Auto-bootstrap: ensure at least one org + admin api key exists for dev.
const port = parseInt(process.env.PORT ?? '3000');
console.log(`[control-plane] starting on :${port}`);
console.log(`[control-plane] ADMIN_TOKEN = ${process.env.ADMIN_TOKEN ?? 'dev_admin_token_change_me'}`);

export default { port, fetch: app.fetch };
