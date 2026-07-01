// Auto-generate the OpenAPI 3.1 spec FROM Hono's live route table (`app.routes`),
// so it can NEVER drift from the actual routes — the whole point.
//
// - Every registered HTTP route is emitted (deduped, `:param` -> `{param}`,
//   trailing `*` -> `{path}`), so a new route can't be silently undocumented.
// - Hand-authored richness (request/response schemas, summaries) lives in
//   `overlay.json` and is merged in per-operation; a route with no overlay entry
//   still appears as a typed skeleton flagged `x-undocumented`.
// - An overlay entry whose route no longer exists is simply not emitted (and is
//   reported as `stale` by routeCoverage() so the drift test can flag it).
//
// Served live at GET /openapi.json (built once from the route table, cached).
import type { Hono } from 'hono';
import defaultOverlay from './overlay.json';

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

type Overlay = { openapi?: string; info?: unknown; servers?: unknown; security?: unknown; tags?: unknown; components?: unknown; paths?: Record<string, Record<string, unknown>> };
type LiveOp = { method: string; path: string; params: string[] };

// Hono ':id' -> '{id}', trailing '*' -> '{path}' (catch-all proxy routes).
function toOpenApiPath(honoPath: string): { path: string; params: string[] } {
  const params: string[] = [];
  const path = honoPath.split('/').map((seg) => {
    // Hono param, incl. a regex constraint `:name{re}` — keep only the name.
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

/** Deduped list of real HTTP operations the app serves (skips ALL/HEAD/OPTIONS middleware). */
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

export function generateOpenApi(app: Hono<any>, overlay: Overlay = defaultOverlay as Overlay): Record<string, unknown> {
  const ovPaths = overlay.paths ?? {};
  const paths: Record<string, Record<string, unknown>> = {};

  for (const { method, path, params } of liveOps(app)) {
    const m = method.toLowerCase();
    (paths[path] ??= {});
    const ovOp = ovPaths[path]?.[m];
    if (ovOp) {
      paths[path][m] = ovOp;                                  // hand-authored richness, verbatim
    } else {
      const secured = path.startsWith('/v1') || path.startsWith('/internal');
      paths[path][m] = {
        tags: [tagFor(path)],
        summary: `${method} ${path}`,
        operationId: operationId(method, path),
        ...(params.length ? { parameters: params.map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } })) } : {}),
        security: secured ? [{ bearerAuth: [] }] : [],
        responses: { '200': { description: 'OK' }, ...(secured ? { '401': { description: 'Unauthorized' } } : {}) },
        'x-undocumented': true,                                 // add a real definition in overlay.json
      };
    }
  }

  const sortedPaths: Record<string, Record<string, unknown>> = {};
  for (const p of Object.keys(paths).sort()) sortedPaths[p] = paths[p];

  return {
    openapi: overlay.openapi ?? '3.1.0',
    ...(overlay.info ? { info: overlay.info } : {}),
    ...(overlay.servers ? { servers: overlay.servers } : {}),
    ...(overlay.security ? { security: overlay.security } : {}),
    ...(overlay.tags ? { tags: overlay.tags } : {}),
    ...(overlay.components ? { components: overlay.components } : {}),
    paths: sortedPaths,
  };
}

/** Drift report: which live routes lack an overlay entry (skeletons), and which
 *  overlay entries no longer map to a live route (stale — should be removed). */
export function routeCoverage(app: Hono<any>, overlay: Overlay = defaultOverlay as Overlay) {
  const ovPaths = overlay.paths ?? {};
  const live = liveOps(app);
  const liveSet = new Set(live.map((o) => `${o.method.toLowerCase()} ${o.path}`));
  const undocumented = live.filter((o) => !ovPaths[o.path]?.[o.method.toLowerCase()]).map((o) => `${o.method} ${o.path}`);
  const stale: string[] = [];
  for (const [p, ops] of Object.entries(ovPaths)) {
    for (const m of Object.keys(ops)) if (!liveSet.has(`${m} ${p}`)) stale.push(`${m.toUpperCase()} ${p}`);
  }
  return { total: live.length, documented: live.length - undocumented.length, undocumented, stale };
}
