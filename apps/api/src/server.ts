// DaytoNah control plane — Bun + Hono entry.

import { Hono } from 'hono';
import { db, sql } from './db/client';
import { authenticate, type AuthCtx } from './auth';
import { sandboxesRoute } from './api/sandboxes';
import { hostsRoute } from './api/hosts';
import { templatesRoute } from './api/templates';
import { adminRoute } from './api/admin';
import { volumesRoute } from './api/volumes';
import { sessionsRoute } from './api/sessions';
import { gitRoute } from './api/git';
import { webhooksRoute } from './api/webhooks';
import { startPoolMaintenance } from './warmPool';
import { startReconciler } from './reconciler';
import { startBillingSampler, getOrgUsage } from './billing';

type Variables = { auth: AuthCtx };

const app = new Hono<{ Variables: Variables }>();
// Logger middleware was writing one line per request under burst load — at 600+
// req/sec that's a lot of stdout / journald write amplification. Drop it; we still
// have /metrics for visibility and audit_events for traceability.

app.get('/health', async (c) => {
  try {
    await sql`select 1`;
    return c.json({ status: 'ok', ts: new Date().toISOString() });
  } catch (e) {
    return c.json({ status: 'error', error: String(e) }, 500);
  }
});

// Auth middleware for /v1/* and /internal/*
const authMiddleware = async (c: any, next: any) => {
  const token = c.req.header('authorization')?.replace(/^Bearer\s+/i, '');
  const auth = await authenticate(token);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);
  c.set('auth', auth);
  await next();
};
app.use('/v1/*', authMiddleware);
app.use('/internal/*', authMiddleware);

app.route('/v1/sandboxes', sandboxesRoute);
app.route('/v1/sandboxes/:id/sessions', sessionsRoute);
app.route('/v1/sandboxes/:id/git', gitRoute);
app.route('/v1/templates', templatesRoute);
app.route('/v1/volumes', volumesRoute);
app.route('/v1/webhooks', webhooksRoute);

// Billing roll-up. Admin returns all-org with ?org_id=...; otherwise scoped to caller's org.
app.get('/v1/billing/usage', async (c) => {
  const auth = c.get('auth');
  const since = c.req.query('since_ms') ? parseInt(c.req.query('since_ms')!) : undefined;
  const orgId = auth.role === 'admin' && c.req.query('org_id') ? c.req.query('org_id')! : auth.orgId;
  return c.json(await getOrgUsage(orgId, since));
});

// Prometheus exposition format. No auth (typical for scrape endpoints behind a private net).
app.get('/metrics', async (c) => {
  const { hosts: hostsT, sandboxes: sbxT, hostCommands: hcT, billingEvents } = await import('./db/schema');
  const { sql: sqlExpr } = await import('drizzle-orm');
  const hRows = await db.execute(sqlExpr`
    SELECT
      (SELECT count(*)::int FROM ${hostsT} WHERE last_heartbeat > NOW() - INTERVAL '60 seconds') AS hosts_healthy,
      (SELECT count(*)::int FROM ${hostsT}) AS hosts_total,
      (SELECT count(*)::int FROM ${sbxT} WHERE state = 'running' AND deleted_at IS NULL) AS sandboxes_running,
      (SELECT count(*)::int FROM ${sbxT} WHERE state = 'stopped' AND deleted_at IS NULL) AS sandboxes_stopped,
      (SELECT count(*)::int FROM ${sbxT} WHERE state = 'archived' AND deleted_at IS NULL) AS sandboxes_archived,
      (SELECT count(*)::int FROM ${sbxT} WHERE state = 'failed-start' AND deleted_at IS NULL) AS sandboxes_failed,
      (SELECT count(*)::int FROM ${hcT} WHERE status = 'pending') AS commands_pending,
      (SELECT count(*)::int FROM ${hcT} WHERE status = 'failed') AS commands_failed,
      (SELECT COALESCE(SUM(quantity * unit_price_micros), 0)::bigint FROM ${billingEvents} WHERE ts > NOW() - INTERVAL '1 hour') AS billing_micros_last_hour
  `);
  const m = (hRows as any[])[0] ?? {};
  const lines = [
    `# HELP dnah_hosts_healthy Number of hosts heartbeating in the last 60s`,
    `# TYPE dnah_hosts_healthy gauge`,
    `dnah_hosts_healthy ${m.hosts_healthy ?? 0}`,
    `# HELP dnah_hosts_total Number of hosts ever registered`,
    `# TYPE dnah_hosts_total gauge`,
    `dnah_hosts_total ${m.hosts_total ?? 0}`,
    `# HELP dnah_sandboxes Sandbox count by state`,
    `# TYPE dnah_sandboxes gauge`,
    `dnah_sandboxes{state="running"} ${m.sandboxes_running ?? 0}`,
    `dnah_sandboxes{state="stopped"} ${m.sandboxes_stopped ?? 0}`,
    `dnah_sandboxes{state="archived"} ${m.sandboxes_archived ?? 0}`,
    `dnah_sandboxes{state="failed-start"} ${m.sandboxes_failed ?? 0}`,
    `# HELP dnah_commands Host commands by status`,
    `# TYPE dnah_commands gauge`,
    `dnah_commands{status="pending"} ${m.commands_pending ?? 0}`,
    `dnah_commands{status="failed"} ${m.commands_failed ?? 0}`,
    `# HELP dnah_billing_micros_last_hour Total billed micros across all orgs in the last hour`,
    `# TYPE dnah_billing_micros_last_hour counter`,
    `dnah_billing_micros_last_hour ${m.billing_micros_last_hour ?? 0}`,
    ``,
  ];
  return c.text(lines.join('\n'), 200, { 'content-type': 'text/plain; version=0.0.4' });
});
app.route('/internal/hosts', hostsRoute);
app.route('/internal/admin', adminRoute);

// Mini panel static files. Two layers of admin posture here:
//
//   1. ENABLE_ADMIN_PANEL=false turns the panel route off entirely. Production
//      hosts should set this — operators connect via the API + the dnah CLI,
//      not via a browser UI on a public host.
//
//   2. ADMIN_PANEL_ALLOW is a comma-separated list of CIDRs / IPs allowed to
//      reach /_admin/. Default empty = allow any (dev convenience). Setting it
//      to e.g. "127.0.0.1,10.0.0.0/8" forces operators to SSH-tunnel or VPN in.
//
// Either gate denies BEFORE any HTML is served so we don't leak the panel's
// existence to drive-by scans.
const PANEL_ENABLED = process.env.ENABLE_ADMIN_PANEL !== 'false';
const PANEL_ALLOW = (process.env.ADMIN_PANEL_ALLOW ?? '').split(',').map(s => s.trim()).filter(Boolean);
// In production, an empty allowlist is fail-closed: a drive-by GET /_admin/
// must NOT return HTML just because the operator forgot to set ENABLE_ADMIN_PANEL=false.
// Set ADMIN_PANEL_ALLOW=<ip|cidr,...> to explicitly opt in (or front the route with Caddy basic-auth).
const PANEL_FAIL_CLOSED_IN_PROD =
  process.env.DNAH_PRODUCTION === '1' && PANEL_ALLOW.length === 0;

// clientIp resolves the *trusted* source IP for IP-allowlist checks.
//
// Direct connections to :3000 (bypassing Caddy) use the TCP peer address as
// reported by Bun.serve.requestIP — that can't be spoofed by the client. We
// only honour X-Real-IP / X-Forwarded-For when the peer is a known trusted
// upstream (loopback — the Caddy in front). Otherwise an external attacker
// hitting :3000 directly with no proxy headers would have been treated as
// 127.0.0.1 (which is in any sane allowlist) — that loophole is closed here.
// The Bun.serve.fetch handler stamps the peer address on `x-dnah-peer-ip` so
// every handler sees the same trustworthy value (header is stripped from
// any inbound request — see below).
const TRUSTED_PROXY_IPS = new Set(['127.0.0.1', '::1']);
// Bun.serve.requestIP() returns IPv4-mapped IPv6 ("::ffff:127.0.0.1") for
// v4 sockets when the listener is dual-stack. Normalise back to v4 so a
// loopback peer matches both TRUSTED_PROXY_IPS and any operator-set
// ADMIN_PANEL_ALLOW=127.0.0.1.
function normalizeIp(ip: string): string {
  if (ip.startsWith('::ffff:')) return ip.slice('::ffff:'.length);
  return ip;
}
function clientIp(c: any): string {
  const peer = normalizeIp((c.req.header('x-dnah-peer-ip') ?? '').trim());
  if (peer && TRUSTED_PROXY_IPS.has(peer)) {
    const fwd = (c.req.header('x-real-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0] ?? '').trim();
    if (fwd) return normalizeIp(fwd);
  }
  return peer || '127.0.0.1';
}

function ipAllowed(ip: string): boolean {
  if (PANEL_ALLOW.length === 0) return true;
  if (PANEL_ALLOW.includes(ip)) return true;
  // Very small CIDR matcher — only IPv4, enough for the common allowlist shapes.
  for (const e of PANEL_ALLOW) {
    if (!e.includes('/')) continue;
    const [base, bitsStr] = e.split('/');
    const bits = parseInt(bitsStr, 10);
    if (!Number.isFinite(bits) || bits < 0 || bits > 32) continue;
    const ipN = ipToInt(ip), baseN = ipToInt(base);
    if (ipN === null || baseN === null) continue;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    if ((ipN & mask) === (baseN & mask)) return true;
  }
  return false;
}
function ipToInt(ip: string): number | null {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isFinite(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

// Root — content-negotiated. Browsers (Accept: text/html) get a tiny landing
// page that points at /openapi.json, /llms.txt, /health, the GitHub repo and
// the admin panel. Programmatic callers (curl, fetch, Accept: application/json)
// get a JSON manifest with the same links. Either way you don't see a bare 404.
app.get('/', (c) => {
  const wantsJson = (c.req.header('accept') ?? '').includes('application/json');
  const manifest = {
    name: 'DaytoNah',
    description: 'Hardware-isolated sandboxes for AI agents — microVM per sandbox, 14 ms warm-start.',
    version: '0.1',
    routes: {
      health:   '/health',
      openapi:  '/openapi.json',
      llms:     '/llms.txt',
      metrics:  '/metrics',
      admin:    '/_admin/',
      sandboxes: '/v1/sandboxes',
    },
    docs:   'https://github.com/kubet/daytonah',
  };
  if (wantsJson) return c.json(manifest);
  return c.html(`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>DaytoNah</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.55 ui-sans-serif,system-ui,-apple-system,sans-serif; max-width: 640px; margin: 4rem auto; padding: 0 1.25rem; }
  h1 { font-size: 1.75rem; margin: 0 0 .25rem; letter-spacing: -.01em; }
  p.tag { color: #666; margin: 0 0 2rem; }
  ul { list-style: none; padding: 0; }
  li { padding: .35rem 0; }
  code { font: 13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace; background: rgba(127,127,127,.12); padding: .12em .4em; border-radius: 4px; }
  a { color: #06f; text-decoration: none; }
  a:hover { text-decoration: underline; }
  footer { margin-top: 3rem; color: #888; font-size: 13px; }
</style></head><body>
<h1>DaytoNah</h1>
<p class="tag">Hardware-isolated sandboxes for AI agents — microVM per sandbox, 14 ms warm-start.</p>
<ul>
  <li>Health check &nbsp;·&nbsp; <a href="/health"><code>GET /health</code></a></li>
  <li>API spec &nbsp;·&nbsp; <a href="/openapi.json"><code>GET /openapi.json</code></a></li>
  <li>LLM context &nbsp;·&nbsp; <a href="/llms.txt"><code>GET /llms.txt</code></a></li>
  <li>Prometheus &nbsp;·&nbsp; <a href="/metrics"><code>GET /metrics</code></a></li>
  <li>Admin panel &nbsp;·&nbsp; <a href="/_admin/"><code>GET /_admin/</code></a> &nbsp;<small>(IP-allowlisted)</small></li>
  <li>Source &nbsp;·&nbsp; <a href="https://github.com/kubet/daytonah">github.com/kubet/daytonah</a></li>
</ul>
<footer>Need an API key? <code>POST /v1/sandboxes</code> with <code>Authorization: Bearer …</code>.</footer>
</body></html>`);
});

// LLM context — single file with every endpoint + example. Inspired by
// Daytona's llms.txt + Anthropic's llms.txt convention. No auth — the file
// describes the API surface, not secrets. Cached by clients normally; we let
// the browser cache it for 5 min.
app.get('/llms.txt', async (c) => {
  // Lookup is tolerant of two cwds: bun run from `apps/api/` (production
  // systemd unit) → `../web/`, or bun run from repo root → `./apps/web/`.
  for (const base of ['../web/', './apps/web/']) {
    const file = Bun.file(`${base}llms.txt`);
    if (await file.exists()) return new Response(file, {
      headers: { 'cache-control': 'public, max-age=300', 'content-type': 'text/plain; charset=utf-8' },
    });
  }
  return c.notFound();
});

// OpenAPI 3.1 spec — let users generate clients with openapi-generator, Postman,
// curl-vsplugin, etc. Same place Daytona puts theirs (/docs/openapi.json).
app.get('/openapi.json', async (c) => {
  for (const base of ['./', './apps/api/']) {
    const file = Bun.file(`${base}openapi.json`);
    if (await file.exists()) return new Response(file, {
      headers: { 'cache-control': 'public, max-age=300', 'content-type': 'application/json' },
    });
  }
  return c.notFound();
});

if (PANEL_ENABLED) {
  app.get('/_admin/*', async (c) => {
    if (PANEL_FAIL_CLOSED_IN_PROD) return c.notFound();
    if (!ipAllowed(clientIp(c))) return c.notFound();   // pretend the route doesn't exist
    const p = c.req.path.replace('/_admin/', '') || 'index.html';
    for (const base of ['../web/', './apps/web/']) {
      const file = Bun.file(`${base}${p}`);
      if (await file.exists()) {
        const isHtml = p.endsWith('.html') || p === '' || !p.includes('.');
        return new Response(file, {
          headers: isHtml ? {
            // Force browsers to revalidate every time so a panel update isn't masked
            // by a stale cached HTML/JS sitting in the user's tab.
            'cache-control': 'no-store, no-cache, must-revalidate',
            'pragma': 'no-cache',
          } : {},
        });
      }
    }
    return c.notFound();
  });
}

// WebSocket bridge for /v1/sandboxes/:id/terminal — connects to in-VM agent on :18047,
// sends {"op":"pty"} handshake then pipes raw bytes both ways.
const port = parseInt(process.env.PORT ?? '3000');
console.log(`[control-plane] listening on :${port}`);

startPoolMaintenance();
startReconciler();
startBillingSampler();

const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? 'dev_admin_token_change_me';

const server = Bun.serve({
  port,
  // Default is 10 s — that was killing the panel's audit / billing requests while
  // they waited on a Postgres connection during reconciler churn. 60 s gives the
  // pool room to recover under a hot panel.
  idleTimeout: 60,
  fetch(req, srv) {
    const url = new URL(req.url);
    // Stamp the *real* TCP peer IP on the request and strip any client-supplied
    // value of the same header. clientIp() trusts this header inside handlers.
    const peerIP = srv.requestIP(req)?.address ?? '';
    const headers = new Headers(req.headers);
    headers.delete('x-dnah-peer-ip');
    if (peerIP) headers.set('x-dnah-peer-ip', peerIP);
    const reqWithPeer = new Request(req, { headers });
    // WS upgrades for terminal — Hono passthrough doesn't handle upgrade cleanly.
    if (url.pathname.endsWith('/terminal') && url.pathname.startsWith('/v1/sandboxes/')) {
      const sandboxId = url.pathname.split('/')[3];
      const token = url.searchParams.get('token') ?? req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
      if (token !== ADMIN_TOKEN) return new Response('unauthorized', { status: 401 });
      const ok = srv.upgrade(req, { data: { sandboxId } });
      return ok ? (undefined as any) : new Response('upgrade failed', { status: 500 });
    }
    return app.fetch(reqWithPeer, srv);
  },
  websocket: {
    async open(ws) {
      const { sandboxId } = (ws.data as any);
      // Buffer keystrokes that arrive before the in-VM TCP socket is ready.
      // Without this, the user types as soon as they see "connected" (WS handshake
      // done) but our Bun.connect to 10.42.x.x is still in-flight — keystrokes
      // get dropped silently. Buffer & flush on socket open.
      (ws.data as any).pendingWrites = [];
      try {
        const { db } = await import('./db/client');
        const { sandboxes } = await import('./db/schema');
        const { eq } = await import('drizzle-orm');
        const [sbx] = await db.select().from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
        if (!sbx?.internalIp) { ws.close(1011, 'no sandbox or no ip'); return; }
        const wsRef = ws;
        const sock = await Bun.connect({
          hostname: sbx.internalIp,
          port: 18047,
          socket: {
            data(_sock, data) { try { wsRef.send(data); } catch {} },
            close() { try { wsRef.close(1000, 'remote closed'); } catch {} },
            error(_sock, err) { try { wsRef.close(1011, String(err)); } catch {} },
            open() {},
          },
        });
        // 4-byte-len-prefixed JSON handshake → invm-agent enters PTY mode.
        const hb = new TextEncoder().encode(JSON.stringify({ op: 'pty' }));
        const hdr = new Uint8Array(4); new DataView(hdr.buffer).setUint32(0, hb.length, false);
        sock.write(hdr); sock.write(hb);
        (ws.data as any).sock = sock;
        // Drain any keystrokes that came in while we were connecting.
        const pending = (ws.data as any).pendingWrites as Uint8Array[];
        for (const b of pending) sock.write(b);
        (ws.data as any).pendingWrites = null;
      } catch (e) {
        try { ws.close(1011, String(e)); } catch {}
      }
    },
    message(ws, message) {
      const bytes = typeof message === 'string'
        ? new TextEncoder().encode(message)
        : (message instanceof ArrayBuffer ? new Uint8Array(message) : new Uint8Array(message as any));
      const sock = (ws.data as any).sock;
      if (sock) {
        try { sock.write(bytes); } catch {}
      } else {
        // Connect not finished yet — queue.
        const pending = (ws.data as any).pendingWrites as Uint8Array[] | null;
        if (pending) pending.push(bytes);
      }
    },
    close(ws) {
      try { (ws.data as any).sock?.end(); } catch {}
    },
  },
});

export default server;
