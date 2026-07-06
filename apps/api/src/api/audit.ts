// Org-facing audit log — GET /v1/audit.
//
// Read-only view over audit_events scoped to the caller's org. Gated to org
// owner/admin (platform super-admin passes too): audit rows expose member
// emails, IPs and admin actions on the org — not for every member.
//
// NULL semantics for readers: rows written before the actor/status/source
// columns existed (and rows from context-free producers like the Stripe
// webhook) have those fields NULL. Render NULL actor as system/legacy and
// treat NULL status as 'ok'. The status filter honors that — 'ok' also
// matches NULL rows (they display as ok), so filtering never hides a row the
// user sees as green. 'denied'/'error' match the literal value.
//
// Pagination is offset-based with the house envelope
// { rows, total, offset, limit, has_more } — same as every sibling list
// endpoint; the per-org count(*) rides the (org_id, created_at) index.

import { Hono } from 'hono';
import { db } from '../db/client';
import { auditEvents } from '../db/schema';
import { bauthUser } from '../auth/schema';
import { and, eq, desc, sql, gte, lte, like, or, isNull } from 'drizzle-orm';
import type { AuthCtx } from '../auth';

// Platform super-admin, or org owner/admin. NOTE: auth.role is the COARSE
// platform role ('admin' = ADMIN_TOKEN/host keys, 'org' = everyone else);
// the per-org role lives in orgRole. Same predicate as billing's
// canManageBilling. Userless pt_live_ keys (orgRole undefined) are denied —
// mint a key as an owner/admin user to read audit via the API.
export function canReadAudit(auth: AuthCtx): boolean {
  // Host-bound API keys carry role='admin' so they can drain internal command
  // queues — but they are userless machine credentials stored in host.env and
  // must NOT be able to read an org's audit log (member emails, IPs, admin
  // actions). Exclude them explicitly; real platform admins have no hostId.
  if (auth.hostId) return false;
  return auth.role === 'admin' || auth.orgRole === 'owner' || auth.orgRole === 'admin';
}

// parseInt that rejects NaN/negatives → fallback. Bare parseInt('abc') is NaN,
// and Drizzle emits no LIMIT clause for a NaN limit, dumping the whole table.
function intParam(raw: string | undefined, def: number, lo: number, hi: number): number {
  const n = parseInt(raw ?? '', 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : def;
}

export const auditRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .get('/', async (c) => {
    const auth = c.get('auth');
    if (!canReadAudit(auth)) {
      return c.json({ error: 'audit log is owner/admin only', code: 'forbidden' }, 403);
    }
    const limit  = intParam(c.req.query('limit'), 50, 1, 200);
    const offset = intParam(c.req.query('offset'), 0, 0, 2_000_000_000);
    const q      = (c.req.query('q') ?? '').trim().toLowerCase();
    const action = (c.req.query('action') ?? '').trim();
    const actor  = (c.req.query('actor') ?? '').trim();
    const status = (c.req.query('status') ?? '').trim();
    const since  = c.req.query('since');
    const until  = c.req.query('until');

    const conds = [eq(auditEvents.orgId, auth.orgId)];
    if (action) conds.push(like(auditEvents.action, `${action}%`));
    if (actor)  conds.push(eq(auditEvents.actorUserId, actor));
    // Status filter. Legacy + system rows have status NULL but render as 'ok'
    // (see the dashboard's `r.status || 'ok'`), so filtering 'ok' must ALSO
    // match NULL — otherwise a user picking 'ok' loses every green-OK row that
    // predates the column. denied/error match the value exactly.
    if (status === 'ok') {
      conds.push(or(eq(auditEvents.status, 'ok'), isNull(auditEvents.status))!);
    } else if (status === 'denied' || status === 'error') {
      conds.push(eq(auditEvents.status, status));
    }
    if (since) {
      const d = new Date(since);
      if (!Number.isNaN(d.getTime())) conds.push(gte(auditEvents.createdAt, d));
    }
    if (until) {
      const d = new Date(until);
      if (!Number.isNaN(d.getTime())) conds.push(lte(auditEvents.createdAt, d));
    }
    if (q) {
      conds.push(or(
        sql`lower(${auditEvents.action}) LIKE ${'%' + q + '%'}`,
        sql`lower(coalesce(${auditEvents.resourceId}, '')) LIKE ${'%' + q + '%'}`,
      )!);
    }
    const where = and(...conds);

    const rows = await db.select({
      id:           auditEvents.id,
      action:       auditEvents.action,
      resourceType: auditEvents.resourceType,
      resourceId:   auditEvents.resourceId,
      actorUserId:  auditEvents.actorUserId,
      actorEmail:   bauthUser.email,     // null for deleted users / non-user actors
      actorName:    bauthUser.name,
      actorType:    auditEvents.actorType,
      status:       auditEvents.status,
      source:       auditEvents.source,
      apiKeyId:     auditEvents.apiKeyId,
      ip:           auditEvents.ip,
      metadata:     auditEvents.metadata,
      createdAt:    auditEvents.createdAt,
    })
      .from(auditEvents)
      .leftJoin(bauthUser, eq(auditEvents.actorUserId, bauthUser.id))
      .where(where)
      .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
      .limit(limit)
      .offset(offset);

    const [cnt] = await db.select({ count: sql<number>`count(*)::int` })
      .from(auditEvents).where(where);
    const total = Number(cnt?.count ?? 0);

    return c.json({ rows, total, offset, limit, has_more: offset + rows.length < total });
  });
