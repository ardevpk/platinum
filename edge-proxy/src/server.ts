// DaytoNah edge proxy — Bun.serve.
// Routes  http(s)://<port>-<sbx_short_id>.<host_ip>.nip.io  →  internal VM ip:port
// Source of truth: Postgres `sandboxes` table (internalIp + exposedPorts).
//
// Hot path: parse Host → cache lookup (1s TTL) → fetch upstream → stream response.
// WebSocket upgrade: forward to upstream as plain HTTP upgrade.

import postgres from 'postgres';

const PORT = parseInt(process.env.EDGE_PORT ?? '8080');
const DB = postgres(process.env.DATABASE_URL ?? 'postgres://daytonah_admin:devpass_change_me@127.0.0.1:5432/daytonah');
const CACHE_TTL_MS = 1000;

type Route = { internalIp: string; ports: number[]; orgId: string; deleted: boolean };
const cache = new Map<string, { route: Route | null; until: number }>();

async function lookup(shortId: string): Promise<Route | null> {
  const now = Date.now();
  const c = cache.get(shortId);
  if (c && c.until > now) return c.route;

  // Match: sbx_<SHORTID> case-insensitive
  const fullPattern = `sbx_${shortId}`;
  const rows = await DB`
    SELECT internal_ip, exposed_ports, org_id, deleted_at
      FROM sandboxes
     WHERE lower(id) = lower(${fullPattern})
     LIMIT 1
  `;
  let route: Route | null = null;
  if (rows[0]) {
    route = {
      internalIp: rows[0].internal_ip,
      ports: rows[0].exposed_ports ?? [],
      orgId: rows[0].org_id,
      deleted: !!rows[0].deleted_at,
    };
  }
  cache.set(shortId, { route, until: now + CACHE_TTL_MS });
  return route;
}

function parseHost(host: string): { port: number; shortId: string } | null {
  // Expected: `<port>-<shortid>.<rest>` where rest contains the IP+nip.io OR a real domain.
  // Accept also CamelCase by lowercasing.
  const first = host.toLowerCase().split('.')[0] ?? '';
  const m = first.match(/^(\d+)-([a-z0-9]+)$/);
  if (!m) return null;
  const port = parseInt(m[1]);
  if (port < 1 || port > 65535) return null;
  return { port, shortId: m[2] };
}

async function notFound(reason: string): Promise<Response> {
  // Constant-time-ish; same body, same headers.
  return new Response(`<!doctype html><meta charset=utf-8><title>404</title>
<body style="font-family:ui-monospace,monospace;background:#0a0a0a;color:#999;padding:40px">
  <h1 style="color:#fff">404</h1>
  <p>This sandbox URL is not active.</p>
  <p style="color:#666;font-size:12px">${reason}</p>
</body>`, {
    status: 404,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

const server = Bun.serve({
  port: PORT,
  async fetch(req, srv) {
    const start = performance.now();
    const url = new URL(req.url);
    const host = req.headers.get('host') ?? '';
    const parsed = parseHost(host);
    if (!parsed) return notFound('host-format');

    const route = await lookup(parsed.shortId);
    if (!route || route.deleted) return notFound('no-such-sandbox');
    if (!route.internalIp) return notFound('not-running');
    if (!route.ports.includes(parsed.port)) return notFound('port-not-exposed');

    const upstream = `http://${route.internalIp}:${parsed.port}${url.pathname}${url.search}`;

    // WebSocket upgrade?
    if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      // Bun.serve doesn't yet support transparent WS reverse-proxy out of the box;
      // do a TCP-tunnel via HTTP CONNECT-style is complex. For v1, return 501 and TODO.
      return new Response('WebSocket proxy not yet implemented', { status: 501 });
    }

    // Forward HTTP request
    const fwHeaders = new Headers(req.headers);
    fwHeaders.set('host', `${parsed.port}-${parsed.shortId}.dnah.local`);
    fwHeaders.set('x-forwarded-for', srv.requestIP(req)?.address ?? '');
    fwHeaders.set('x-forwarded-host', host);
    fwHeaders.set('x-forwarded-proto', 'http');

    try {
      const resp = await fetch(upstream, {
        method: req.method,
        headers: fwHeaders,
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : req.body,
        // @ts-ignore — Bun-specific
        verbose: false,
      });
      const dur = (performance.now() - start).toFixed(1);
      console.log(`[edge] ${req.method} ${host}${url.pathname} → ${route.internalIp}:${parsed.port} ${resp.status} ${dur}ms`);
      // Pass through response headers + body (streaming)
      return new Response(resp.body, { status: resp.status, headers: resp.headers });
    } catch (e: any) {
      console.log(`[edge] ${req.method} ${host} ERR ${e.message}`);
      return new Response(`Upstream error: ${e.message}`, { status: 502 });
    }
  },
});

console.log(`[edge-proxy] listening on :${server.port}`);
