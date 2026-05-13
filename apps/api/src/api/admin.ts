// Mini-panel admin endpoints.
//   /internal/admin/<entity>       returns an HTML fragment (legacy htmx callers)
//   /internal/admin/<entity>.json  returns JSON (the React panel uses these)

import { Hono } from 'hono';
import { html } from 'hono/html';
import { db } from '../db/client';
import { hosts, sandboxes, templates, auditEvents, hostCommands } from '../db/schema';
import { desc, sql, and, isNull } from 'drizzle-orm';
import type { AuthCtx } from '../auth';

// db.execute(sql`SELECT *`) returns rows with raw snake_case column names. The
// React panel expects camelCase (matches drizzle's .select() shape). camelize
// any rows that came from raw execute() before we json() them.
function toCamel(s: string): string { return s.replace(/_([a-z])/g, (_, c) => c.toUpperCase()); }
function camelize<T extends Record<string, any>>(row: T): any {
  const out: any = {};
  for (const k of Object.keys(row)) out[toCamel(k)] = row[k];
  return out;
}
function camelizeAll(rows: any[]): any[] { return rows.map(camelize); }

const ageOf = (d: Date | null) => d ? Math.round((Date.now() - new Date(d).getTime()) / 1000) : -1;
const stateColor = (s: string) => {
  if (s === 'running' || s === 'ready') return 'ok';
  if (s === 'lost' || s.startsWith('failed')) return 'err';
  if (s.endsWith('ing')) return 'warn';
  return '';
};

export const adminRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .get('/hosts', async (c) => {
    const rows = await db.select().from(hosts).orderBy(hosts.region, hosts.zone);
    return c.html(html`<table class="w-full text-sm">
      <thead><tr class="text-left text-zinc-500"><th>ID</th><th>Region</th><th>State</th><th>CPU</th><th>RAM</th><th>Disk</th><th>HB</th><th>Agent</th></tr></thead>
      <tbody>${rows.map(h => html`<tr class="border-t border-zinc-800">
        <td class="font-mono text-xs">${h.id.slice(0,16)}</td>
        <td>${h.region}/${h.zone}</td>
        <td class="${stateColor(h.state)}">${h.state}</td>
        <td>${h.cpuAllocated}/${h.cpuTotal}</td>
        <td>${(h.ramAllocatedMb/1024).toFixed(1)}/${(h.ramTotalMb/1024).toFixed(1)}G</td>
        <td>${h.diskAllocatedGb}/${h.diskTotalGb}G</td>
        <td>${ageOf(h.lastHeartbeat)}s</td>
        <td class="text-xs">${h.agentVersion ?? ''}</td>
      </tr>`)}</tbody></table>`);
  })

  .get('/sandboxes', async (c) => {
    const rows = await db.select().from(sandboxes).orderBy(desc(sandboxes.createdAt)).limit(200);
    return c.html(html`<table class="w-full text-sm">
      <thead><tr class="text-left text-zinc-500"><th>ID</th><th>Org</th><th>Tpl</th><th>Host</th><th>State</th><th>Spec</th><th>IP</th><th>Age</th><th>Actions</th></tr></thead>
      <tbody>${rows.map(s => html`<tr class="border-t border-zinc-800">
        <td class="font-mono text-xs">${s.id.slice(0,18)}</td>
        <td class="text-xs">${s.orgId.slice(0,10)}</td>
        <td class="text-xs">${s.templateId.slice(0,10)}</td>
        <td class="text-xs">${s.hostId?.slice(0,10) ?? '—'}</td>
        <td class="${stateColor(s.state)}">${s.state}</td>
        <td>${s.cpu}c/${(s.ramMb/1024).toFixed(1)}G${s.gpus ? `/${s.gpus}gpu` : ''}</td>
        <td class="font-mono text-xs">${s.internalIp ?? ''}</td>
        <td>${ageOf(s.createdAt)}s</td>
        <td class="space-x-1">
          ${s.state === 'running' ? html`
            <button class="text-xs px-1 bg-amber-700 hover:bg-amber-600 rounded" onclick="dnahAction('sandbox-stop','${s.id}')">stop</button>
            <button class="text-xs px-1 bg-blue-700 hover:bg-blue-600 rounded" onclick="dnahAction('sandbox-snapshot','${s.id}')">snap</button>
            <button class="text-xs px-1 bg-cyan-700 hover:bg-cyan-600 rounded" onclick="dnahMigrate('${s.id}','${s.hostId ?? ''}')">migr</button>
          ` : ''}
          ${s.state === 'stopped' ? html`
            <button class="text-xs px-1 bg-green-700 hover:bg-green-600 rounded" onclick="dnahAction('sandbox-start','${s.id}')">start</button>
            <button class="text-xs px-1 bg-purple-700 hover:bg-purple-600 rounded" onclick="dnahAction('sandbox-archive','${s.id}')">arch</button>
          ` : ''}
          ${s.state === 'archived' ? html`
            <button class="text-xs px-1 bg-green-700 hover:bg-green-600 rounded" onclick="dnahAction('sandbox-start','${s.id}')">unarch+start</button>
          ` : ''}
          <button class="text-xs px-1 bg-red-800 hover:bg-red-700 rounded" onclick="dnahAction('sandbox-delete','${s.id}')">del</button>
        </td>
      </tr>`)}</tbody></table>`);
  })

  .get('/billing', async (c) => {
    const r = await db.execute(sql`
      SELECT org_id,
             SUM(CASE WHEN event_type = 'sandbox.uptime' AND size_class = 'cpu'    THEN quantity ELSE 0 END)::bigint AS cpu_seconds,
             SUM(CASE WHEN event_type = 'sandbox.uptime' AND size_class = 'ram_mb' THEN quantity ELSE 0 END)::bigint AS ram_mb_seconds,
             SUM(quantity * unit_price_micros)::bigint AS micros_total
      FROM billing_events
      WHERE ts > NOW() - INTERVAL '24 hours'
      GROUP BY org_id ORDER BY micros_total DESC NULLS LAST
    `);
    const rows = r as any[];
    return c.html(html`
      <h2 class="text-sm text-zinc-500 mb-2">Last 24h, all orgs</h2>
      <table class="w-full text-sm">
      <thead><tr class="text-left text-zinc-500"><th>Org</th><th>CPU·sec</th><th>RAM·MB·sec</th><th>USD</th></tr></thead>
      <tbody>${rows.map((b: any) => html`<tr class="border-t border-zinc-800">
        <td class="font-mono text-xs">${b.org_id?.slice(0,18) ?? ''}</td>
        <td>${Number(b.cpu_seconds ?? 0).toLocaleString()}</td>
        <td>${Number(b.ram_mb_seconds ?? 0).toLocaleString()}</td>
        <td>$${(Number(b.micros_total ?? 0) / 1_000_000).toFixed(6)}</td>
      </tr>`)}</tbody></table>
    `);
  })

  .get('/templates', async (c) => {
    const rows = await db.select().from(templates).orderBy(desc(templates.createdAt));
    return c.html(html`<table class="w-full text-sm">
      <thead><tr class="text-left text-zinc-500"><th>ID</th><th>Name</th><th>Version</th><th>State</th><th>Defaults</th></tr></thead>
      <tbody>${rows.map(t => html`<tr class="border-t border-zinc-800">
        <td class="font-mono text-xs">${t.id.slice(0,16)}</td>
        <td>${t.name}</td>
        <td>${t.version}</td>
        <td class="${stateColor(t.state)}">${t.state}</td>
        <td>${t.defaultCpu}c/${(t.defaultRamMb/1024).toFixed(1)}G/${t.defaultDiskGb}G</td>
      </tr>`)}</tbody></table>`);
  })

  .get('/audit', async (c) => {
    const rows = await db.select().from(auditEvents).orderBy(desc(auditEvents.createdAt)).limit(100);
    return c.html(html`<table class="w-full text-xs">
      <thead><tr class="text-left text-zinc-500"><th>When</th><th>Action</th><th>Resource</th><th>Org</th><th>IP</th></tr></thead>
      <tbody>${rows.map(e => html`<tr class="border-t border-zinc-800">
        <td>${new Date(e.createdAt).toISOString().slice(11,19)}</td>
        <td class="font-mono">${e.action}</td>
        <td class="font-mono">${e.resourceId ?? ''}</td>
        <td class="font-mono">${e.orgId?.slice(0,10) ?? ''}</td>
        <td>${e.ip ?? ''}</td>
      </tr>`)}</tbody></table>`);
  })

  .get('/commands', async (c) => {
    const rows = await db.select().from(hostCommands).orderBy(desc(hostCommands.createdAt)).limit(50);
    return c.html(html`<table class="w-full text-xs">
      <thead><tr class="text-left text-zinc-500"><th>When</th><th>Op</th><th>Sandbox</th><th>Host</th><th>Status</th><th>Err</th></tr></thead>
      <tbody>${rows.map(r => html`<tr class="border-t border-zinc-800">
        <td>${new Date(r.createdAt).toISOString().slice(11,19)}</td>
        <td class="font-mono">${r.op}</td>
        <td class="font-mono">${r.sandboxId?.slice(0,16) ?? ''}</td>
        <td class="font-mono">${r.hostId.slice(0,10)}</td>
        <td class="${stateColor(r.status)}">${r.status}</td>
        <td class="text-red-400">${r.errorMessage ?? ''}</td>
      </tr>`)}</tbody></table>`);
  })

  // ── JSON endpoints — what the React panel consumes ─────────────────────────

  .get('/hosts.json', async (c) => c.json(await db.select().from(hosts).orderBy(hosts.region, hosts.zone)))

  .get('/sandboxes.json', async (c) => {
    // Exclude warm-pool internal VMs by default — they're noisy and not actionable
    // from the panel. Add ?include_pool=true to see them.
    const includePool = c.req.query('include_pool') === 'true';
    const rows = await db.execute(sql`
      SELECT * FROM sandboxes
       WHERE deleted_at IS NULL
         ${includePool ? sql`` : sql`AND org_id != 'org_pool_warm_internal'`}
       ORDER BY created_at DESC
       LIMIT 200
    `);
    return c.json(camelizeAll(rows as any[]));
  })

  .get('/templates.json', async (c) => c.json(await db.select().from(templates).orderBy(desc(templates.createdAt))))

  .get('/audit.json', async (c) => {
    // Smaller default LIMIT — 200 was forcing a heap sort over the whole table on a
    // panel with `every 5 s` polling. 50 fills the visible window cleanly.
    const rows = await db.execute(sql`
      SELECT * FROM audit_events ORDER BY created_at DESC LIMIT 50`);
    return c.json(camelizeAll(rows as any[]));
  })

  .get('/commands.json', async (c) => {
    const rows = await db.execute(sql`
      SELECT * FROM host_commands ORDER BY created_at DESC LIMIT 100`);
    return c.json(camelizeAll(rows as any[]));
  })

  .get('/billing.json', async (c) => {
    // Restrict aggregate window to 1 h by default (was 24 h — full-table scan over
    // every billing sample on a long-running cluster). Override with ?hours=24.
    const hours = Math.max(1, Math.min(168, parseInt(c.req.query('hours') ?? '1') || 1));
    const r = await db.execute(sql`
      SELECT org_id,
             SUM(CASE WHEN event_type = 'sandbox.uptime' AND size_class = 'cpu'    THEN quantity ELSE 0 END)::bigint AS cpu_seconds,
             SUM(CASE WHEN event_type = 'sandbox.uptime' AND size_class = 'ram_mb' THEN quantity ELSE 0 END)::bigint AS ram_mb_seconds,
             SUM(quantity * unit_price_micros)::bigint AS micros_total
      FROM billing_events
      WHERE ts > NOW() - (${hours} || ' hours')::INTERVAL
      GROUP BY org_id ORDER BY micros_total DESC NULLS LAST
    `);
    return c.json(camelizeAll(r as any[]));
  })

  // Cluster overview — one fetch returns everything the dashboard needs.
  // Sandbox list excludes warm-pool VMs (they're not actionable from the panel).
  // Cluster-wide stats DO include pool VMs so the dashboard tiles tell the truth.
  .get('/overview.json', async (c) => {
    const [hostRows, sbxRows, statsRows, tplRows, cmdRows] = await Promise.all([
      // Hide lost hosts (no heartbeat for >5 min, marked by the reconciler).
      // The dashboard should show the live cluster, not historical dev runs.
      // Opt-in via ?include_lost=true if anyone really wants to audit the graveyard.
      (c.req.query('include_lost') === 'true'
        ? db.execute(sql`SELECT * FROM hosts ORDER BY last_heartbeat DESC NULLS LAST, region, zone`)
        : db.execute(sql`SELECT * FROM hosts WHERE state != 'lost' ORDER BY last_heartbeat DESC NULLS LAST, region, zone`)),
      db.execute(sql`
        SELECT * FROM sandboxes
         WHERE deleted_at IS NULL
           AND org_id != 'org_pool_warm_internal'
         ORDER BY created_at DESC LIMIT 200`),
      db.execute(sql`
        SELECT state, count(*)::int AS n FROM sandboxes
         WHERE deleted_at IS NULL
         GROUP BY state`),
      db.execute(sql`SELECT * FROM templates ORDER BY created_at DESC LIMIT 50`),
      db.execute(sql`SELECT * FROM host_commands ORDER BY created_at DESC LIMIT 50`),
    ]);
    const stats: Record<string, number> = {};
    for (const r of statsRows as any[]) stats[r.state] = r.n;
    return c.json({
      hosts:     camelizeAll(hostRows as any[]),
      sandboxes: camelizeAll(sbxRows as any[]),
      templates: camelizeAll(tplRows as any[]),
      commands:  camelizeAll(cmdRows as any[]),
      stats,
      now: new Date().toISOString(),
    });
  });
