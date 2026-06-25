// HMAC-signed webhook deliveries for cluster events.
//
// Two pieces:
//   1. fireWebhook() — called from lifecycle paths. Writes a 'pending' row to
//      webhook_deliveries, attempts POST, updates the row with the result.
//      Out-of-band so it never blocks the caller.
//   2. startWebhookRetryLoop() — every RETRY_TICK_MS, scans webhook_deliveries
//      for failed-but-eligible rows and retries them with exponential backoff.
//      After MAX_ATTEMPTS, marks dead_letter so the panel shows it.
//
// History persists in the table forever (caller deletes when needed); the
// dashboard renders deliveries.

import { db } from './db/client';
import { webhooks, webhookDeliveries } from './db/schema';
import { eq, sql, inArray } from 'drizzle-orm';
import { createHmac } from 'node:crypto';
import { ulid } from 'ulid';
import { decrypt } from './secrets';

// Resolve a webhook row's HMAC signing secret: prefer the encrypted column
// (AES-256-GCM at rest), fall back to the legacy plaintext `secret` for rows
// not yet backfilled. Handles both the raw-SQL (snake_case secret_enc) and
// drizzle (camelCase secretEnc) row shapes.
function whSecret(sub: any): string {
  const enc = sub.secret_enc ?? sub.secretEnc;
  if (enc) { try { return decrypt(enc); } catch { /* fall through to legacy */ } }
  return sub.secret ?? '';
}

export type WebhookEvent =
  | 'sandbox.created' | 'sandbox.state_updated' | 'sandbox.deleted'
  | 'snapshot.created' | 'snapshot.removed'
  | 'template.state_updated'
  | 'org.usage_alert' | 'org.usage_limit_reached';

const REQUEST_TIMEOUT_MS = 5_000;
const MAX_ATTEMPTS = 5;       // initial + 4 retries
const RETRY_TICK_MS = 30_000; // every 30s scan for due retries
// Backoff schedule (seconds) — index = attempt number (0-based, so the row
// going into status=failed for the FIRST time gets BACKOFF[0]=30s).
const BACKOFF_S = [30, 120, 600, 3600, 21600]; // 30s, 2m, 10m, 1h, 6h

function sample(s: string, max = 500): string {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

// SSRF guard for webhook targets. Without it, any org user can point a webhook
// at 169.254.169.254 (cloud IMDS → IAM creds) or an internal IP and read the
// response back via GET /:id/deliveries. Block loopback / link-local / private /
// CGNAT / ULA. Resolved fresh on EVERY delivery attempt (incl. retries hours
// later) so a hostname that flips to a private IP (DNS rebind) is still caught.
export function isBlockedIp(ip: string): boolean {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const a = +m[1], b = +m[2];
    return a === 0 || a === 127 || a === 10
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127);
  }
  const l = ip.toLowerCase();
  if (l.startsWith('::ffff:')) return isBlockedIp(l.slice(7));
  return l === '::1' || l === '::' || l.startsWith('fe80') || l.startsWith('fc') || l.startsWith('fd');
}

export async function assertDeliverableUrl(url: string): Promise<void> {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error('invalid webhook url'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('webhook url must be http(s)');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  let addrs: string[];
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
    addrs = [host];
  } else {
    const { lookup } = await import('node:dns/promises');
    const res = await lookup(host, { all: true }).catch(() => [] as { address: string }[]);
    addrs = res.map((r) => r.address);
    if (!addrs.length) throw new Error(`webhook host does not resolve: ${host}`);
  }
  for (const a of addrs) {
    if (isBlockedIp(a)) throw new Error(`webhook target resolves to a blocked internal address (${a})`);
  }
}

async function deliver(
  webhookId: string, url: string, secret: string,
  event: string, body: string,
): Promise<{ ok: true; code: number; body: string } | { ok: false; code: number | null; body: string; err: string }> {
  const sig = createHmac('sha256', secret).update(body).digest('hex');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    await assertDeliverableUrl(url);   // SSRF guard — re-checked every attempt
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-pt-event': event,
        'x-pt-delivery-webhook-id': webhookId,
        'x-pt-signature': `sha256=${sig}`,
      },
      // manual: do NOT auto-follow redirects — a target that 302s to
      // 169.254.169.254 would otherwise bypass assertDeliverableUrl (which
      // only vetted the original url). A 3xx is just a non-2xx delivery.
      body, signal: ctrl.signal, redirect: 'manual',
    });
    const text = await res.text().catch(() => '');
    if (res.ok) return { ok: true, code: res.status, body: text };
    return { ok: false, code: res.status, body: text, err: `HTTP ${res.status}` };
  } catch (e: any) {
    return { ok: false, code: null, body: '', err: e?.name === 'AbortError' ? `timeout after ${REQUEST_TIMEOUT_MS}ms` : String(e?.message ?? e) };
  } finally {
    clearTimeout(timer);
  }
}

// Insert delivery rows for every matching subscription, then attempt each.
// The row exists from t=0 so even a process crash before fetch() leaves a
// trace the retry loop will pick up.
export function fireWebhook(orgId: string, event: WebhookEvent, payload: Record<string, unknown>): void {
  (async () => {
    let subs: any[];
    try {
      subs = await db.execute(sql`
        SELECT id, url, secret, secret_enc, events FROM ${webhooks}
         WHERE org_id = ${orgId} AND enabled = true
      `) as any;
    } catch { return; }
    const matching = subs.filter(s => {
      const ev = s.events ?? [];
      return ev.length === 0 || ev.includes('*') || ev.includes(event);
    });
    if (!matching.length) return;
    const body = JSON.stringify({ event, org_id: orgId, ts: new Date().toISOString(), data: payload });
    // Deliver to all matching hooks concurrently — a slow/hung target no longer
    // delays the others' deliveries (bounded by the 20-hooks/org cap).
    await Promise.all(matching.map(async (sub) => {
      const dlvId = `whd_${ulid()}`;
      try {
        await db.insert(webhookDeliveries).values({
          id: dlvId, webhookId: sub.id, orgId, event, payload,
          status: 'pending', attempt: 0,
        });
      } catch { return; }   // FK violation = webhook deleted between SELECT and INSERT
      const r = await deliver(sub.id, sub.url, whSecret(sub), event, body);
      if (r.ok) {
        await db.update(webhookDeliveries).set({
          status: 'success', responseCode: r.code,
          responseBodySample: sample(r.body), finishedAt: new Date(),
        }).where(eq(webhookDeliveries.id, dlvId)).catch(() => {});
      } else {
        // First failure → schedule the FIRST retry. attempt remains 0; the
        // retry loop bumps it before the next try.
        const retryAt = new Date(Date.now() + BACKOFF_S[0] * 1000);
        await db.update(webhookDeliveries).set({
          status: 'failed', responseCode: r.code,
          responseBodySample: sample(r.body), errorMessage: sample(r.err, 256),
          nextRetryAt: retryAt,
        }).where(eq(webhookDeliveries.id, dlvId)).catch(() => {});
      }
    }));
  })().catch(() => {});
}

let retryStarted = false;
export function startWebhookRetryLoop(): void {
  if (retryStarted) return;
  retryStarted = true;
  console.log(`[webhooks] retry loop starting (cycle=${RETRY_TICK_MS}ms, max_attempts=${MAX_ATTEMPTS})`);
  (async () => {
    while (true) {
      try { await retryDueOnce(); } catch (e: any) { console.warn(`[webhooks] retry cycle: ${e.message}`); }
      await Bun.sleep(RETRY_TICK_MS);
    }
  })().catch((e) => console.error(`[webhooks] retry loop dead: ${e?.message}`));
}

async function retryDueOnce(): Promise<void> {
  // Pick due rows. Hard cap per cycle so a backlog doesn't pin the DB.
  const due = await db.execute(sql`
    SELECT d.id, d.webhook_id, d.org_id, d.event, d.payload, d.attempt
      FROM ${webhookDeliveries} d
     WHERE d.status = 'failed'
       AND d.next_retry_at IS NOT NULL
       AND d.next_retry_at <= now()
     ORDER BY d.next_retry_at ASC
     LIMIT 100
  `) as any[];
  if (!due.length) return;
  // Hydrate the matching webhook rows in one go.
  const ids = Array.from(new Set(due.map(d => d.webhook_id)));
  const subs = await db.select().from(webhooks).where(inArray(webhooks.id, ids));
  const subById = new Map(subs.map(s => [s.id, s]));
  for (const d of due) {
    const sub = subById.get(d.webhook_id);
    if (!sub || !sub.enabled) {
      // Subscription gone or disabled — mark dead_letter so we don't loop.
      await db.update(webhookDeliveries).set({
        status: 'dead_letter', errorMessage: sub ? 'webhook disabled' : 'webhook deleted',
        nextRetryAt: null, finishedAt: new Date(),
      }).where(eq(webhookDeliveries.id, d.id)).catch(() => {});
      continue;
    }
    const nextAttempt = (d.attempt ?? 0) + 1;
    const body = JSON.stringify({ event: d.event, org_id: d.org_id, ts: new Date().toISOString(), data: d.payload });
    const r = await deliver(sub.id, sub.url, whSecret(sub), d.event, body);
    if (r.ok) {
      await db.update(webhookDeliveries).set({
        status: 'success', attempt: nextAttempt, responseCode: r.code,
        responseBodySample: sample(r.body), errorMessage: null,
        nextRetryAt: null, finishedAt: new Date(),
      }).where(eq(webhookDeliveries.id, d.id)).catch(() => {});
      continue;
    }
    if (nextAttempt >= MAX_ATTEMPTS) {
      await db.update(webhookDeliveries).set({
        status: 'dead_letter', attempt: nextAttempt, responseCode: r.code,
        responseBodySample: sample(r.body), errorMessage: sample(r.err, 256),
        nextRetryAt: null, finishedAt: new Date(),
      }).where(eq(webhookDeliveries.id, d.id)).catch(() => {});
    } else {
      const retryAt = new Date(Date.now() + (BACKOFF_S[nextAttempt] ?? BACKOFF_S[BACKOFF_S.length - 1]) * 1000);
      await db.update(webhookDeliveries).set({
        status: 'failed', attempt: nextAttempt, responseCode: r.code,
        responseBodySample: sample(r.body), errorMessage: sample(r.err, 256),
        nextRetryAt: retryAt,
      }).where(eq(webhookDeliveries.id, d.id)).catch(() => {});
    }
  }
}
