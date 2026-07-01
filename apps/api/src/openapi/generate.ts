// Auto-generate the OpenAPI 3.1 spec ENTIRELY from Hono's live route table
// (app.routes). Nothing is hand-authored — no overlay — so it can never drift.
// Written at deploy/build (scripts/gen-openapi.ts -> apps/api/openapi.json); the
// server also warms + writes it once at boot. NOT computed per request.
//
// Scope: documents every route (path, method, path params, auth) but NOT request/
// response body schemas — those aren't wired to the routes today (routes validate
// with inline zod `.parse()`, not @hono/zod-openapi). Adding body schemas would
// require migrating routes to @hono/zod-openapi (a separate, larger change).
import type { Hono } from 'hono';

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

const INFO = {
  title: 'Platinum API',
  version: '0.1.0',
  description: 'Sandbox cloud for AI agents — Cloud Hypervisor microVMs on bare metal. E2B-SDK drop-in compatible.',
};
const SERVERS = [
  { url: process.env.PT_API_URL || 'https://api.platinum.dev', description: 'Production' },
  { url: 'http://127.0.0.1:3000', description: 'Local' },
];

type LiveOp = { method: string; path: string; params: string[] };

// Hono ':id' -> '{id}' (incl. a regex constraint `:name{re}` -> {name}); '*' -> '{path}'.
function toOpenApiPath(honoPath: string): { path: string; params: string[] } {
  const params: string[] = [];
  const path = honoPath.split('/').map((seg) => {
    if (seg.startsWith(':')) { const name = seg.slice(1).split('{')[0].replace(/[?*]/g, ''); params.push(name); return `{${name}}`; }
    if (seg === '*') { params.push('path'); return '{path}'; }
    return seg;
  }).join('/');
  return { path: path || '/', params };
}

// Static assets / docs / well-known are served by the same Hono app but aren't API
// operations — keep them out of the client-facing spec.
function isApiRoute(path: string): boolean {
  if (/\.(sh|png|jpe?g|ico|txt|md|css|js|map|woff2?|svg)$/i.test(path)) return false;
  if (/^\/(docs|\.well-known|_admin|dashboard|assets|static|public)(\/|$)/.test(path)) return false;
  return true;
}

function tagFor(path: string): string {
  if (path.startsWith('/internal')) return 'internal';
  const m = path.match(/^\/v1\/([a-zA-Z0-9_-]+)/);
  return m ? m[1] : 'ops';
}

function operationId(method: string, path: string): string {
  const words = path.replace(/[{}]/g, '').split('/').filter(Boolean);
  const camel = words.map((w, i) => (i === 0 ? w : w.charAt(0).toUpperCase() + w.slice(1))).join('').replace(/[^a-zA-Z0-9]/g, '');
  const base = camel || 'root';
  return method.toLowerCase() + base.charAt(0).toUpperCase() + base.slice(1);
}

/** Deduped list of real HTTP operations the app serves (skips ALL/HEAD/OPTIONS + non-API static routes). */
export function liveOps(app: Hono<any>): LiveOp[] {
  const seen = new Set<string>();
  const out: LiveOp[] = [];
  for (const r of (app as any).routes as Array<{ method: string; path: string }>) {
    const method = r.method.toUpperCase();
    if (!HTTP_METHODS.has(method)) continue;
    const { path, params } = toOpenApiPath(r.path);
    if (!isApiRoute(path)) continue;
    const key = `${method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ method, path, params });
  }
  return out;
}

export function generateOpenApi(app: Hono<any>): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const { method, path, params } of liveOps(app)) {
    const m = method.toLowerCase();
    const secured = path.startsWith('/v1') || path.startsWith('/internal');
    (paths[path] ??= {})[m] = {
      tags: [tagFor(path)],
      summary: `${method} ${path}`,
      operationId: operationId(method, path),
      ...(params.length ? { parameters: params.map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } })) } : {}),
      ...(secured ? { security: [{ bearerAuth: [] }] } : {}),
      responses: { '200': { description: 'OK' }, ...(secured ? { '401': { description: 'Unauthorized' } } : {}) },
    };
  }
  const sortedPaths: Record<string, Record<string, unknown>> = {};
  for (const p of Object.keys(paths).sort()) sortedPaths[p] = paths[p];
  return {
    openapi: '3.1.0',
    info: INFO,
    servers: SERVERS,
    security: [{ bearerAuth: [] }],
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    paths: sortedPaths,
  };
}

/** Every operation the app serves (for tests / diagnostics). */
export function routeCoverage(app: Hono<any>) {
  const live = liveOps(app);
  return { total: live.length, operations: live.map((o) => `${o.method} ${o.path}`).sort() };
}
