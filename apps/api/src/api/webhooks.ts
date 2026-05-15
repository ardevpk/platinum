// Webhook subscriptions per org. Matches the Daytona / E2B shape:
//   POST /v1/webhooks            { url, secret, events }
//   GET  /v1/webhooks            (org-scoped)
//   DELETE /v1/webhooks/:id
//
// Events fire via fireWebhook() which lives in webhookEmitter.ts and is called
// from /internal/hosts/:id/commands/complete and other state-transition paths.
// Signature: header `x-dnah-signature: sha256=<hex>` of HMAC-SHA-256 over the
// JSON body with the webhook secret as the key.

import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { webhooks } from '../db/schema';
import { eq, and, sql as sqlExpr } from 'drizzle-orm';
import type { AuthCtx } from '../auth';

export const webhooksRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/', async (c) => {
    const auth = c.get('auth');
    const body = z.object({
      url:    z.string().url(),
      secret: z.string().min(16, 'use a strong secret (>=16 chars)').default(() => crypto.randomUUID()),
      events: z.array(z.string()).default(['*']),
    }).parse(await c.req.json());
    const id = `wh_${ulid()}`;
    await db.insert(webhooks).values({
      id, orgId: auth.orgId, url: body.url, secret: body.secret, events: body.events,
    });
    return c.json({ id, url: body.url, events: body.events, secret_returned_once: body.secret }, 201);
  })

  .get('/', async (c) => {
    const auth = c.get('auth');
    const limit  = Math.min(Math.max(parseInt(c.req.query('limit')  ?? '50'), 1), 200);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0'), 0);
    const paginated = c.req.query('paginated') === 'true';
    const where = (auth.role === 'admin' && c.req.query('org_id') === '*') ? sqlExpr`true` : eq(webhooks.orgId, auth.orgId);
    const rows = (await db.select().from(webhooks).where(where).limit(limit).offset(offset))
      .map(({ secret: _, ...r }) => r);   // never echo the HMAC secret
    if (!paginated) return c.json(rows);
    const r = await db.execute(sqlExpr`SELECT count(*)::int AS count FROM webhooks WHERE ${where}`);
    const total = Number((r as any[])[0]?.count ?? 0);
    return c.json({ rows, total, offset, limit, has_more: offset + rows.length < total });
  })

  .delete('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    await db.delete(webhooks).where(and(
      eq(webhooks.id, id),
      (auth.role === 'admin' && c.req.query('org_id') === '*') ? sqlExpr`true` : eq(webhooks.orgId, auth.orgId),
    ));
    return c.json({ ok: true });
  });
