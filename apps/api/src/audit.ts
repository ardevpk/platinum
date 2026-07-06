// Central audit-event writer. One funnel for every audit_events row so actor
// attribution (actor_user_id/actor_type), outcome (status) and client source
// are stamped consistently, instead of each call-site hand-rolling an INSERT.
//
// Two write paths:
//   audit(c, action, opts)    — request-scoped: reads AuthCtx from the Hono
//                               context, derives ip/source, marks the request
//                               as audited (the safety net checks that flag).
//   auditRaw(row)             — context-free: for producers with no Hono
//                               context (Stripe webhook, admin-token throttle,
//                               better-auth hooks). Caller supplies the fields.
//
// Delivery: buffered by default — rows queue in-process and flush every ~2s
// or at 100 rows as ONE multi-row INSERT, so hot paths (exec, run_code) don't
// pay a per-request INSERT. Security/admin events that today commit before
// the response keep that guarantee via { sync: true }. Audit writes must
// never fail or block a request: every path swallows errors after logging.
//
// Shutdown: server.ts's gracefulShutdown() calls stopAuditFlush() +
// flushAudit() after the in-flight drain, before sql.end() — do NOT register
// a SIGTERM listener here; it would race the pool close and drop the tail
// buffer on every blue-green deploy.

import { db } from './db/client';
import { auditEvents } from './db/schema';
import { ulid } from 'ulid';
import { clientIpFromHeaders } from './rateLimit';
import type { AuthCtx } from './auth';

export type AuditStatus = 'ok' | 'denied' | 'error';
export type ActorType = 'user' | 'api_key' | 'admin_token' | 'system';

export type AuditRow = {
  orgId: string | null;
  apiKeyId?: string | null;
  action: string;
  resourceType?: string | null;
  resourceId?: string | null;
  metadata?: Record<string, unknown>;
  ip?: string | null;
  actorUserId?: string | null;
  actorType?: ActorType | null;
  status?: AuditStatus | null;
  source?: 'web' | 'sdk' | 'cli' | null;
};

const FLUSH_INTERVAL_MS = 2_000;
const FLUSH_AT_ROWS = 100;
// Hard cap so a DB outage can't grow the buffer unboundedly — beyond this,
// oldest rows drop first (audit is best-effort by design; the alternative is
// OOMing the CP because Postgres blipped).
const BUFFER_CAP = 10_000;

type PendingRow = typeof auditEvents.$inferInsert;
let buffer: PendingRow[] = [];
let timer: ReturnType<typeof setInterval> | null = null;
let flushing = false;

function ensureTimer() {
  if (timer) return;
  timer = setInterval(() => { void flushAudit(); }, FLUSH_INTERVAL_MS);
  timer.unref?.();
}

/** Drain the buffer with one multi-row INSERT per 500 rows. Never throws. */
export async function flushAudit(): Promise<void> {
  if (flushing || buffer.length === 0) return;
  flushing = true;
  try {
    while (buffer.length > 0) {
      const batch = buffer.splice(0, 500);
      try {
        await db.insert(auditEvents).values(batch);
      } catch (e: any) {
        console.warn(`[audit] flush failed, dropping ${batch.length} rows:`, e?.message);
      }
    }
  } finally {
    flushing = false;
  }
}

/** Stop the periodic flush. Called from gracefulShutdown before the final flush. */
export function stopAuditFlush(): void {
  if (timer) { clearInterval(timer); timer = null; }
}

function enqueue(row: PendingRow) {
  if (buffer.length >= BUFFER_CAP) buffer.shift();
  buffer.push(row);
  ensureTimer();
  if (buffer.length >= FLUSH_AT_ROWS) void flushAudit();
}

function toInsert(r: AuditRow): PendingRow {
  return {
    id: `aud_${ulid()}`,
    orgId: r.orgId,
    apiKeyId: r.apiKeyId ?? null,
    action: r.action,
    resourceType: r.resourceType ?? null,
    resourceId: r.resourceId ?? null,
    metadata: r.metadata ?? {},
    ip: r.ip ?? null,
    actorUserId: r.actorUserId ?? null,
    actorType: r.actorType ?? null,
    status: r.status ?? null,
    source: r.source ?? null,
  };
}

/** Context-free write. Buffered unless sync. Never throws. */
export async function auditRaw(row: AuditRow, opts?: { sync?: boolean }): Promise<void> {
  const insert = toInsert(row);
  if (opts?.sync) {
    try { await db.insert(auditEvents).values(insert); }
    catch (e: any) { console.warn('[audit] sync write failed:', e?.message); }
    return;
  }
  enqueue(insert);
}

export function actorTypeOf(auth: AuthCtx): ActorType {
  if (auth.sessionId) return 'user';
  if (auth.apiKeyId?.startsWith('bootstrap:')) return 'system';
  if (auth.hostId) return 'system';
  if (auth.apiKeyId) return 'api_key';
  if (auth.role === 'admin') return 'admin_token';
  return 'system';
}

// Best-effort client classification. Sessions are browsers ('web'); for
// bearer callers we only claim 'cli'/'sdk' when the User-Agent says so —
// anything else stays NULL rather than guessing.
function sourceOf(auth: AuthCtx, headers: Headers): AuditRow['source'] {
  if (auth.sessionId) return 'web';
  const ua = (headers.get('user-agent') ?? '').toLowerCase();
  if (!ua) return null;
  if (/\bpt(-cli)?\/|platinum-cli/.test(ua)) return 'cli';
  if (/platinum-sdk|platinum-python|platinum-ts/.test(ua)) return 'sdk';
  return null;
}

export type AuditOpts = {
  resourceType?: string;
  resourceId?: string | null;
  status?: AuditStatus;
  metadata?: Record<string, unknown>;
  /** Commit before returning — for security/admin events that must not sit
   *  in the lossy buffer (matches the pre-helper awaited-INSERT semantics). */
  sync?: boolean;
};

/**
 * Request-scoped audit write. Reads AuthCtx from the context, stamps
 * actor/ip/source, and marks the request audited so the safety net skips it.
 * Buffered by default; pass { sync: true } to commit before the response.
 */
export async function audit(c: any, action: string, opts: AuditOpts = {}): Promise<void> {
  try {
    c.set('audited', true);
    const auth = c.get('auth') as AuthCtx | undefined;
    if (!auth) return; // public-path callers have nothing to attribute
    const headers: Headers = c.req.raw.headers;
    const metadata = { ...(opts.metadata ?? {}) };
    if (auth.impersonatedBy) metadata.impersonated_by = auth.impersonatedBy;
    await auditRaw({
      orgId: auth.orgId,
      apiKeyId: auth.apiKeyId,
      action,
      resourceType: opts.resourceType ?? null,
      resourceId: opts.resourceId ?? null,
      metadata,
      ip: clientIpFromHeaders(headers),
      actorUserId: auth.userId ?? null,
      actorType: actorTypeOf(auth),
      status: opts.status ?? 'ok',
      source: sourceOf(auth, headers),
    }, { sync: opts.sync });
  } catch (e: any) {
    console.warn('[audit] write failed:', e?.message);
  }
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Safety net: any mutating /v1/* request that completes without an audit()
 * call gets a generic `unaudited_mutation` row, so a new endpoint can't
 * silently skip auditing. Register IMMEDIATELY after authMiddleware and
 * BEFORE the spend gate — the gate's 402s must land here as 'denied'.
 * Skips: unauthenticated requests (public paths / 401s — nothing to
 * attribute, and org_id NULL rows from anonymous spam are worse than
 * nothing), redirects (the /v1/orgs 308 aliases replay onto the canonical
 * path, which audits for real), and 404/405 (path noise, not actions).
 */
export async function auditSafetyNet(c: any, next: any): Promise<void> {
  await next();
  try {
    if (!MUTATING.has(c.req.method)) return;
    if (c.get('audited')) return;
    const auth = c.get('auth') as AuthCtx | undefined;
    if (!auth) return;
    const status: number = c.res?.status ?? 0;
    if (status >= 300 && status < 400) return;
    if (status === 404 || status === 405) return;
    const path = new URL(c.req.url).pathname;
    const headers: Headers = c.req.raw.headers;
    await auditRaw({
      orgId: auth.orgId,
      apiKeyId: auth.apiKeyId,
      action: 'unaudited_mutation',
      resourceType: 'http',
      resourceId: `${c.req.method} ${path}`,
      metadata: { method: c.req.method, path, http_status: status },
      ip: clientIpFromHeaders(headers),
      actorUserId: auth.userId ?? null,
      actorType: actorTypeOf(auth),
      status: status < 400 ? 'ok' : (status === 401 || status === 402 || status === 403 ? 'denied' : 'error'),
      source: sourceOf(auth, headers),
    });
  } catch (e: any) {
    console.warn('[audit] safety net failed:', e?.message);
  }
}

// Test hooks — the buffer is module state; tests need to inspect/drain it
// without a DB. Not for production use.
export const _test = {
  bufferSize: () => buffer.length,
  drain: () => { const b = buffer; buffer = []; return b; },
  stop: stopAuditFlush,
};
