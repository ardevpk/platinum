// Shared API helpers — extract the patterns repeated across every
// resource handler so they stop drifting.
//
// Before this file existed:
//   - the "bare ADMIN_TOKEN bypasses org isolation, but session-scoped
//     super-admins do NOT" check appeared 41 times (`(auth.role === 'admin'
//     && !auth.sessionId) ? sqlExpr\`true\` : eq(table.orgId, auth.orgId)`)
//   - the "load by id + 404 if missing" snippet appeared 35+ times in
//     sandboxes.ts alone
//
// Centralising these:
//   1. shrinks the codebase (~150 LOC across handlers)
//   2. makes the security boundary explicit (one place to audit org-scope)
//   3. lets us change the policy in one diff if it shifts

import type { Context } from 'hono';
import { eq, and, sql as sqlExpr } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import type { AuthCtx } from '../auth';

/**
 * The "is this caller allowed to see cross-org data?" predicate.
 *
 * Returns `sqlExpr\`true\`` for bare ADMIN_TOKEN (no session) — that's
 * the ops-script / SDK super-admin path. Session-scoped super-admins
 * (logged into the dashboard) get scoped to their active org so the
 * org-switcher actually changes the visible data.
 *
 * Usage:
 *   const [row] = await db.select().from(volumes).where(and(
 *     eq(volumes.id, id),
 *     orgScope(auth, volumes),
 *   )).limit(1);
 */
export function orgScope(auth: AuthCtx, table: { orgId: any }): SQL {
  return (auth.role === 'admin' && !auth.sessionId)
    ? sqlExpr`true`
    : eq(table.orgId, auth.orgId);
}

/**
 * Load a sandbox by id with org-scope, or return a 404 Response.
 *
 * Use this in the first line of any sandbox sub-resource handler:
 *
 *   const sbx = await requireSandbox(c, c.req.param('id'));
 *   if (sbx instanceof Response) return sbx;
 *   // ... use sbx.hostId, sbx.state, etc.
 *
 * Optional `requireState` short-circuits if the sandbox isn't in the
 * required state (returns 409 with state info). Useful for /exec which
 * needs running, /start which needs stopped, etc.
 */
export async function requireSandbox(
  c: Context,
  id: string,
  opts?: { requireState?: string | string[]; allowDeleted?: boolean },
): Promise<typeof sandboxes.$inferSelect | Response> {
  const auth = c.get('auth') as AuthCtx;
  const [sbx] = await db.select().from(sandboxes).where(and(
    eq(sandboxes.id, id),
    orgScope(auth, sandboxes),
  )).limit(1);
  if (!sbx) return c.json({ error: 'not found' }, 404);
  if (!opts?.allowDeleted && sbx.deletedAt) return c.json({ error: 'not found' }, 404);
  if (opts?.requireState) {
    const allowed = Array.isArray(opts.requireState) ? opts.requireState : [opts.requireState];
    if (!allowed.includes(sbx.state)) {
      return c.json({
        error: `sandbox not in required state`,
        state: sbx.state,
        required: allowed,
      }, 409);
    }
  }
  return sbx;
}
