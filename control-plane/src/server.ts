// DaytoNah control plane — Bun + Hono entry.

import { Hono } from 'hono';
import { logger } from 'hono/logger';
import { db, sql } from './db/client';
import { authenticate, type AuthCtx } from './auth';
import { sandboxesRoute } from './api/sandboxes';
import { hostsRoute } from './api/hosts';
import { templatesRoute } from './api/templates';
import { adminRoute } from './api/admin';
import { volumesRoute } from './api/volumes';
import { startPoolMaintenance } from './warmPool';
import { startReconciler } from './reconciler';
import { startBillingSampler, getOrgUsage } from './billing';
import { ulid } from 'ulid';

type Variables = { auth: AuthCtx };

const app = new Hono<{ Variables: Variables }>();
app.use('*', logger());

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
app.route('/v1/templates', templatesRoute);
app.route('/v1/volumes', volumesRoute);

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

// Mini panel static files
app.get('/_admin/*', async (c) => {
  const p = c.req.path.replace('/_admin/', '') || 'index.html';
  // Look in both ./mini-panel and ../mini-panel — control-plane systemd unit's
  // WorkingDirectory is control-plane/, so ../mini-panel resolves to repo root.
  for (const base of ['./mini-panel/', '../mini-panel/']) {
    const file = Bun.file(`${base}${p}`);
    if (await file.exists()) return new Response(file);
  }
  return c.notFound();
});

// WebSocket bridge for /v1/sandboxes/:id/terminal — connects to in-VM agent on :18047,
// sends {"op":"pty"} handshake then pipes raw bytes both ways.
const port = parseInt(process.env.PORT ?? '3000');
console.log(`[control-plane] starting on :${port}`);
console.log(`[control-plane] ADMIN_TOKEN = ${process.env.ADMIN_TOKEN ?? 'dev_admin_token_change_me'}`);

// Kick off background warm-pool maintenance — keeps N pre-booted VMs ready to claim.
startPoolMaintenance();

// Kick off background reconciler — heals drift (stuck provisioning, phantom running, orphan commands).
startReconciler();

// Kick off billing uptime sampler — writes 60-second uptime rows for every running non-pool sandbox.
startBillingSampler();

const server = Bun.serve({
  port,
  fetch(req, srv) {
    // For WS upgrades on terminal, handle here (Hono passthrough doesn't support upgrade well).
    const url = new URL(req.url);
    if (url.pathname.endsWith('/terminal') && url.pathname.startsWith('/v1/sandboxes/')) {
      const sandboxId = url.pathname.split('/')[3];
      const token = url.searchParams.get('token') ?? req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
      if (token !== (process.env.ADMIN_TOKEN ?? 'dev_admin_token_change_me')) {
        return new Response('unauthorized', { status: 401 });
      }
      const success = srv.upgrade(req, { data: { sandboxId } });
      if (success) return undefined as any;
      return new Response('upgrade failed', { status: 500 });
    }
    return app.fetch(req, srv);
  },
  websocket: {
    async open(ws) {
      const { sandboxId } = (ws.data as any);
      console.log(`[ws] open sandbox=${sandboxId}`);
      try {
        const { db } = await import('./db/client');
        const { sandboxes } = await import('./db/schema');
        const { eq } = await import('drizzle-orm');
        const [sbx] = await db.select().from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
        if (!sbx?.internalIp) { console.log(`[ws] no ip for ${sandboxId}`); ws.close(1011, 'no sandbox or no ip'); return; }
        console.log(`[ws] connecting to ${sbx.internalIp}:18047`);
        const wsRef = ws;
        const sock = await Bun.connect({
          hostname: sbx.internalIp,
          port: 18047,
          socket: {
            data(_sock, data) { try { wsRef.send(data); } catch (e) { console.log(`[ws] send err: ${e}`); } },
            close() { console.log(`[ws] tcp close`); try { wsRef.close(1000, 'remote closed'); } catch {} },
            error(_sock, err) { console.log(`[ws] tcp err: ${err}`); try { wsRef.close(1011, String(err)); } catch {} },
            open() { console.log(`[ws] tcp open`); },
          },
        });
        // Send handshake { op: 'pty' } in our 4-byte-len-prefixed framing
        const handshake = JSON.stringify({ op: 'pty' });
        const hb = new TextEncoder().encode(handshake);
        const hdr = new Uint8Array(4);
        new DataView(hdr.buffer).setUint32(0, hb.length, false);
        sock.write(hdr);
        sock.write(hb);
        (ws.data as any).sock = sock;
        console.log(`[ws] handshake sent`);
      } catch (e) {
        console.log(`[ws] open error: ${e}`);
        try { ws.close(1011, String(e)); } catch {}
      }
    },
    message(ws, message) {
      const sock = (ws.data as any).sock;
      if (!sock) { console.log(`[ws] msg before sock ready`); return; }
      // In PTY mode the in-VM agent expects raw bytes (after handshake reply).
      // The handshake reply is also length-prefixed JSON which we forward as-is to client.
      try {
        if (typeof message === 'string') sock.write(new TextEncoder().encode(message));
        else sock.write(message);
      } catch (e) { console.log(`[ws] write err: ${e}`); }
    },
    close(ws) {
      const sock = (ws.data as any).sock;
      try { sock?.end(); } catch {}
    },
  },
});

export default server;
