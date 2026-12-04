// A sandbox's hard lifetime: `ttl_seconds` on POST /v1/sandboxes and PATCH
// /v1/sandboxes/:id, stored as sandboxes.expires_at. Past it the sandbox is
// DELETED (not stopped): its compute, disk and billing end, whatever its state.
//
//   create   expires_at = the create's start + ttl_seconds (stampExpiry, once
//            the sandbox exists: every create path, cold boot, restore or a warm
//            claim, ends with an id). A replay keeps the first stamp.
//   PATCH    expires_at = now + ttl_seconds (setExpiry): a new lifetime from
//            now, so a caller extends (or shortens) what is left, never past
//            TTL_MAX_S from the moment it asks.
//   sweep    the region leader deletes every live sandbox past its expires_at
//            through DELETE /v1/sandboxes/:id, in-process, as the org's owner
//            (reapExpiredSandboxes): the same delete the owner would send, so
//            billing, volumes, secrets and audit close the way they always do.
//            A delete the route refuses (a live child, a transition in flight)
//            is tried again next pass.
//
// The column is nullable: a sandbox that never set ttl_seconds has no lifetime.

import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from './db/client';
import { auditRaw } from './audit';
import type { AuthCtx } from './auth';
import { readTextCapped } from './jsonBodyCap';
import { servedHere } from './crossRegionProxy';
import { normalizeToPublicRegion } from './regions';

export const TTL_MIN_S = 60;
/** One day: the longest lifetime one create or PATCH sets. */
export const TTL_MAX_S = 86_400;
export const ttlSecondsSchema = z.number().int().min(TTL_MIN_S).max(TTL_MAX_S);
/** How often the leader looks for expired sandboxes. */
export const TTL_SWEEP_MS = 30_000;
/** Deletes per pass; the next pass takes the rest. */
const TTL_BATCH = 200;
/** Deletes in flight at once within a pass. */
const TTL_CONCURRENCY = 8;

/** Why a ttl_seconds value is refused, or null. Absent (undefined) is no lifetime and never refused. */
export function ttlRefusal(v: unknown): string | null {
  if (v === undefined) return null;
  return ttlSecondsSchema.safeParse(v).success ? null : `ttl_seconds must be an integer from ${TTL_MIN_S} to ${TTL_MAX_S}`;
}

/** expires_at for a lifetime of `ttlSeconds` starting at `fromMs`. */
export const expiresAtFor = (ttlSeconds: number, fromMs = Date.now()) => new Date(fromMs + ttlSeconds * 1000);

/**
 * The create's stamp: expires_at on the new sandbox, only when it has none (a
 * replayed create keeps its first). Returns the stored value, null when the row
 * is gone or deleted. Throws on a database failure: the caller decides.
 */
export async function stampExpiry(orgId: string, sandboxId: string, at: Date): Promise<Date | null> {
  const rows = await db.execute(sql`
    UPDATE sandboxes SET expires_at = COALESCE(expires_at, ${at.toISOString()}::timestamptz)
     WHERE id = ${sandboxId} AND org_id = ${orgId} AND deleted_at IS NULL
    RETURNING expires_at`) as unknown as Array<{ expires_at: Date | string | null }>;
  const v = rows[0]?.expires_at;
  return v == null ? null : new Date(v);
}

/** PATCH: a new lifetime of `ttlSeconds` from now (the database's clock, the sweep's). Null when the row is gone. */
export async function setExpiry(orgId: string, sandboxId: string, ttlSeconds: number): Promise<Date | null> {
  const rows = await db.execute(sql`
    UPDATE sandboxes SET expires_at = now() + make_interval(secs => ${ttlSeconds})
     WHERE id = ${sandboxId} AND org_id = ${orgId} AND deleted_at IS NULL
    RETURNING expires_at`) as unknown as Array<{ expires_at: Date | string | null }>;
  const v = rows[0]?.expires_at;
  return v == null ? null : new Date(v);
}

/** The wire form of expires_at. */
export const expiresAtJson = (v: Date | string | null | undefined): string | null => (v == null ? null : new Date(v).toISOString());

// ── the create ──────────────────────────────────────────────────────────────

/** The create's own body cap (api/sandboxes.ts SPAWN_BODY_MAX). */
const CREATE_BODY_MAX = 1024 * 1024;
/** Attempts at stamping expires_at before the create fails closed. */
const STAMP_ATTEMPTS = 3;

/** Delete a sandbox whose lifetime could not be stamped. Best effort. */
async function failClosed(auth: AuthCtx, id: string): Promise<void> {
  try {
    const { internalRequest } = await import('./compat/core/dispatch');
    await internalRequest(auth, 'DELETE', `/${id}`);
  } catch (e: any) {
    console.error(`[ttl] ${id}: could not delete after its lifetime failed to stamp: ${e?.message ?? e}`);
  }
}

/**
 * POST /v1/sandboxes around the create itself (`inner`). A body without
 * `ttl_seconds` passes through untouched. With one, it is checked, the create
 * runs unchanged, and on a created sandbox expires_at is stamped (a replay
 * keeps its first) and answered; a sandbox whose stamp does not land is
 * deleted and the create answers 503 ttl_unavailable.
 */
export async function withTtlCreate(c: any, inner: () => Promise<Response>): Promise<Response> {
  const auth = c.get('auth') as AuthCtx;
  if (Object.keys((c.req as any).bodyCache).length === 0) {
    (c.req as any).bodyCache.text = readTextCapped(c.req.raw, CREATE_BODY_MAX);
  }
  let json: unknown;
  try { json = await c.req.json(); } catch { return inner(); }   // the create answers a bad or oversized body its own way
  if (!json || typeof json !== 'object' || Array.isArray(json)) return inner();
  const body = json as Record<string, unknown>;
  if (body.ttl_seconds === undefined) return inner();
  // A create for a region another control plane serves is forwarded as sent
  // (regionalCreate.ts): that region's create runs this wrapper and stamps its own row.
  const asked = typeof body.region === 'string' ? normalizeToPublicRegion(body.region) : null;
  if (asked && !servedHere(asked)) return inner();
  const ttlBad = ttlRefusal(body.ttl_seconds);
  if (ttlBad) return c.json({ error: ttlBad, code: 'invalid_ttl', max: TTL_MAX_S }, 400);

  const t0 = Date.now();
  const res = await inner();
  let out: any = null;
  if (res.status < 300) { try { out = await res.clone().json(); } catch { out = null; } }
  const id = typeof out?.id === 'string' ? out.id as string : null;
  if (!id) return res;
  const ttlSeconds = body.ttl_seconds as number;
  let expiresAt: Date | null = null;
  let stamped = false;
  for (let i = 0; i < STAMP_ATTEMPTS; i++) {
    try { expiresAt = await stampExpiry(auth.orgId, id, expiresAtFor(ttlSeconds, t0)); stamped = true; break; }
    catch (e: any) {
      console.warn(`[ttl] ${id}: stamping expires_at failed (attempt ${i + 1}): ${e?.message ?? e}`);
      if (i + 1 < STAMP_ATTEMPTS) await Bun.sleep(200 * (i + 1));
    }
  }
  // No row here (a create another region answered, or one already deleted): its own answer stands.
  if (stamped && !expiresAt && typeof out.expires_at === 'string') expiresAt = new Date(out.expires_at);
  if (!stamped && !out.replayed) {
    // A sandbox that asked for a lifetime never outlives it: one whose stamp did not land is removed.
    await failClosed(auth, id);
    return c.json({ error: 'the sandbox was created but its lifetime could not be recorded, so it was deleted; retry', code: 'ttl_unavailable', sandbox_id: id }, 503);
  }
  const headers = new Headers(res.headers);
  headers.delete('content-length');
  headers.set('content-type', 'application/json');
  return new Response(JSON.stringify({ ...out, expires_at: expiresAtJson(expiresAt) }), { status: res.status, headers });
}

// ── the sweep ───────────────────────────────────────────────────────────────

/** The org itself, its owner: the delete it would send. */
const ownerOf = (orgId: string): AuthCtx => ({ orgId, apiKeyId: null, role: 'org', orgRole: 'owner', scopes: ['*'] } as AuthCtx);

type Deleter = (auth: AuthCtx, sandboxId: string) => Promise<{ status: number; body: any }>;
/** DELETE /v1/sandboxes/:id in-process (compat/core/dispatch.ts). Loaded lazily: the dispatcher mounts the whole sandbox route. */
const routeDelete: Deleter = async (auth, id) => {
  const { internalRequest } = await import('./compat/core/dispatch');
  return internalRequest<any>(auth, 'DELETE', `/${id}`);
};
/** Test seam: the delete the sweep sends. */
export const __ttlTest: { deleter: Deleter } = { deleter: routeDelete };

export type TtlPass = { deleted: string[]; refused: Array<{ id: string; status: number; code?: string }>; skipped?: true };
let inFlight = false;

/** One pass: delete live sandboxes past expires_at, oldest expiry first. */
export async function reapExpiredSandboxes(limit = TTL_BATCH): Promise<TtlPass> {
  if (inFlight) return { deleted: [], refused: [], skipped: true };
  inFlight = true;
  try {
    const rows = await db.execute(sql`
      SELECT id, org_id, expires_at FROM sandboxes
       WHERE expires_at IS NOT NULL AND deleted_at IS NULL AND expires_at <= now() AND state <> 'deleted'
       ORDER BY expires_at, id
       LIMIT ${limit}`) as unknown as Array<{ id: string; org_id: string; expires_at: Date | string }>;
    const out: TtlPass = { deleted: [], refused: [] };
    let next = 0;
    const worker = async () => {
      while (next < rows.length) {
        const r = rows[next++]!;
        try {
          const res = await __ttlTest.deleter(ownerOf(r.org_id), r.id);
          if (res.status < 300 || res.status === 404) {
            out.deleted.push(r.id);
            void auditRaw({
              orgId: r.org_id, action: 'sandbox.expired_delete', resourceType: 'sandbox', resourceId: r.id,
              actorType: 'system', status: 'ok', metadata: { expires_at: expiresAtJson(r.expires_at) },
            });
          } else {
            out.refused.push({ id: r.id, status: res.status, code: res.body?.code });
          }
        } catch (e: any) {
          out.refused.push({ id: r.id, status: 0, code: String(e?.message ?? e).slice(0, 120) });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(TTL_CONCURRENCY, rows.length) }, worker));
    if (out.deleted.length || out.refused.length) {
      console.log(`[ttl] expired sandboxes: deleted ${out.deleted.length}, refused ${out.refused.length}`
        + (out.refused.length ? ` (${out.refused.slice(0, 5).map((x) => `${x.id} ${x.status}${x.code ? ` ${x.code}` : ''}`).join(', ')})` : ''));
    }
    return out;
  } finally {
    inFlight = false;
  }
}

let started = false;
/** Region leader only (sandboxes are regional), every TTL_SWEEP_MS; a pass still running makes the next one a no-op. */
export function startSandboxExpirySweep(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  setInterval(() => {
    if (!isLeader()) return;
    reapExpiredSandboxes().catch((e: any) => console.warn(`[ttl] expiry sweep failed: ${e?.message ?? e}`));
  }, TTL_SWEEP_MS).unref?.();
}
