// Fires HMAC-signed webhook deliveries for cluster events.
// Called from lifecycle paths (commands/complete, /v1/sandboxes POST, etc.).
//
// Best-effort, fire-and-forget — never blocks the caller's response.

import { db } from './db/client';
import { webhooks } from './db/schema';
import { eq, and, sql } from 'drizzle-orm';
import { createHmac } from 'node:crypto';

export type WebhookEvent =
  | 'sandbox.created' | 'sandbox.state_updated' | 'sandbox.deleted'
  | 'snapshot.created' | 'snapshot.removed'
  | 'template.state_updated';

export function fireWebhook(orgId: string, event: WebhookEvent, payload: Record<string, unknown>): void {
  // Don't await — webhooks are out of band.
  (async () => {
    let rows: any[];
    try {
      rows = await db.execute(sql`
        SELECT id, url, secret, events FROM webhooks
         WHERE org_id = ${orgId}
           AND enabled = 'true'
      `) as any;
    } catch { return; }
    if (!rows.length) return;
    const body = JSON.stringify({
      event, org_id: orgId, ts: new Date().toISOString(), data: payload,
    });
    for (const wh of rows) {
      const events = wh.events ?? [];
      if (events.length && !events.includes('*') && !events.includes(event)) continue;
      const sig = createHmac('sha256', wh.secret).update(body).digest('hex');
      // 5 s timeout per delivery. Don't retry — webhook receivers should be idempotent.
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      fetch(wh.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-dnah-event': event,
          'x-dnah-delivery-id': crypto.randomUUID(),
          'x-dnah-signature': `sha256=${sig}`,
        },
        body, signal: ctrl.signal,
      }).catch(() => {}).finally(() => clearTimeout(timer));
    }
  })().catch(() => {});
}
