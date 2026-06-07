// Webhook subscriptions per org. Matches the Daytona / E2B shape:
//   POST /v1/webhooks            { url, secret, events }
//   GET  /v1/webhooks            (org-scoped)
//   DELETE /v1/webhooks/:id
//
// Events fire via fireWebhook() which lives in webhookEmitter.ts and is called
// from /internal/hosts/:id/commands/complete and other state-transition paths.
// Signature: header `x-pt-signature: sha256=<hex>` of HMAC-SHA-256 over the
// JSON body with the webhook secret as the key.

import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { webhooks } from '../db/schema';
import { eq, and, sql as sqlExpr } from 'drizzle-orm';
import { orgScope } from './_helpers';
import { assertDeliverableUrl } from '../webhookEmitter';
import { encrypt } from '../secrets';
import type { AuthCtx } from '../auth';

export const webhooksRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/', async (c) => {
    const auth = c.get('auth');
    const body = z.object({
      url:    z.string().url(),
      secret: z.string().min(16, 'use a strong secret (>=16 chars)').default(() => crypto.randomUUID()),
      events: z.array(z.string()).default(['*']),
    }).parse(await c.req.json());
    // SSRF guard at create for fast feedback (delivery re-checks every attempt).
    try { await assertDeliverableUrl(body.url); }
    catch (e: any) { return c.json({ error: String(e?.message ?? e) }, 400); }
    // Cap webhooks/org: every event fans out to ALL of an org's hooks, so an
    // unbounded count is an outbound-amplification + DB-load foot-gun.
    const [{ n }] = await db.execute(sqlExpr`SELECT count(*)::int AS n FROM webhooks WHERE org_id = ${auth.orgId}`) as any;
    if (n >= 20) return c.json({ error: 'webhook limit reached (20 per org); delete one first', limit: 20 }, 409);
    const id = `wh_${ulid()}`;
    // Store the HMAC secret ENCRYPTED at rest (AES-256-GCM, key outside the DB)
    // — a DB compromise alone no longer discloses webhook signing secrets. The
    // plaintext `secret` column is left null on new rows.
    await db.insert(webhooks).values({
      id, orgId: auth.orgId, url: body.url, secretEnc: encrypt(body.secret), events: body.events,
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
      .map(({ secret: _, secretEnc: __, ...r }) => r);   // never echo the HMAC secret (plaintext or encrypted)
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
  })

  // Last N delivery attempts for one webhook so the user can see whether their
  // endpoint is up. Mirrors GitHub/Stripe's "recent deliveries" panel.
  // Filters: ?status=pending|success|failed|dead_letter, ?limit=N (max 200).
  .get('/:id/deliveries', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const limit  = Math.min(Math.max(parseInt(c.req.query('limit')  ?? '50'), 1), 200);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0'), 0);
    const status = c.req.query('status');
    const [w] = await db.select().from(webhooks).where(and(
      eq(webhooks.id, id),
      orgScope(auth, webhooks),
    )).limit(1);
    if (!w) return c.json({ error: 'webhook not found' }, 404);
    const filters = sqlExpr`webhook_id = ${id} ${status ? sqlExpr`AND status = ${status}` : sqlExpr``}`;
    const rows = await db.execute(sqlExpr`
      SELECT id, event, payload, status, attempt, response_code, response_body_sample,
             error_message, next_retry_at, created_at, finished_at
        FROM webhook_deliveries
       WHERE ${filters}
       ORDER BY created_at DESC
       LIMIT ${limit} OFFSET ${offset}
    `);
    const cnt = await db.execute(sqlExpr`SELECT count(*)::int AS count FROM webhook_deliveries WHERE ${filters}`);
    const total = Number((cnt as any[])[0]?.count ?? 0);
    return c.json({
      rows: rows as any[], total, offset, limit,
      has_more: offset + (rows as any[]).length < total,
    });
  })

  // Force a single delivery to retry NOW (skip the backoff). Useful when the
  // user fixes their endpoint and doesn't want to wait the next 6 hours for
  // the retry tick. Also unwedges dead_letter rows: bump back to failed +
  // next_retry_at=now so the loop picks it up.
  .post('/:id/deliveries/:dlvId/retry', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const dlvId = c.req.param('dlvId');
    const [w] = await db.select().from(webhooks).where(and(
      eq(webhooks.id, id),
      orgScope(auth, webhooks),
    )).limit(1);
    if (!w) return c.json({ error: 'webhook not found' }, 404);
    const r = await db.execute(sqlExpr`
      UPDATE webhook_deliveries
         SET status = 'failed', next_retry_at = now(), error_message = COALESCE(error_message, '') || ' [manual retry]'
       WHERE id = ${dlvId} AND webhook_id = ${id}
         AND status IN ('failed', 'dead_letter')
       RETURNING id, status, next_retry_at
    `);
    const row = (r as any[])[0];
    if (!row) return c.json({ error: 'delivery not found or not retryable (only failed/dead_letter)' }, 404);
    return c.json(row);
  });
