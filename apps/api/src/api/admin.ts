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

  // Pagination shape across the admin list endpoints:
  //   ?limit=N (default 50, max 500)  ?offset=N (default 0)
  // Response: { rows: [...], total, offset, limit, has_more }
  // Search via ?q=<substring> on the obvious string columns.
  .get('/sandboxes.json', async (c) => {
    const includePool = c.req.query('include_pool') === 'true';
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const stateFilter = c.req.query('state');
    const limit  = Math.min(Math.max(parseInt(c.req.query('limit')  ?? '50'), 1), 500);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0'), 0);
    // Build the WHERE in one place so total/rows agree.
    const filters = sql`
       deleted_at IS NULL
       ${includePool ? sql`` : sql`AND org_id != 'org_pool_warm_internal'`}
       ${stateFilter ? sql`AND state = ${stateFilter}` : sql``}
       ${q ? sql`AND (lower(id) LIKE ${'%' + q + '%'} OR lower(coalesce(template_id, '')) LIKE ${'%' + q + '%'} OR lower(coalesce(internal_ip, '')) LIKE ${'%' + q + '%'} OR lower(coalesce(org_id, '')) LIKE ${'%' + q + '%'})` : sql``}`;
    const rows = await db.execute(sql`SELECT * FROM sandboxes WHERE ${filters} ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`);
    const cnt  = await db.execute(sql`SELECT count(*)::int AS count FROM sandboxes WHERE ${filters}`);
    const total = Number((cnt as any[])[0]?.count ?? 0);
    return c.json({ rows: camelizeAll(rows as any[]), total, offset, limit, has_more: offset + (rows as any[]).length < total });
  })

  .get('/templates.json', async (c) => {
    const limit  = Math.min(Math.max(parseInt(c.req.query('limit')  ?? '50'), 1), 500);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0'), 0);
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const filters = sql`true ${q ? sql`AND (lower(name) LIKE ${'%' + q + '%'} OR lower(coalesce(base_image,'')) LIKE ${'%' + q + '%'})` : sql``}`;
    const rows = await db.execute(sql`SELECT * FROM templates WHERE ${filters} ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`);
    const cnt  = await db.execute(sql`SELECT count(*)::int AS count FROM templates WHERE ${filters}`);
    const total = Number((cnt as any[])[0]?.count ?? 0);
    return c.json({ rows: camelizeAll(rows as any[]), total, offset, limit, has_more: offset + (rows as any[]).length < total });
  })

  .get('/audit.json', async (c) => {
    const limit  = Math.min(Math.max(parseInt(c.req.query('limit')  ?? '50'), 1), 500);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0'), 0);
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const filters = sql`true ${q ? sql`AND (lower(action) LIKE ${'%' + q + '%'} OR lower(coalesce(resource_id,'')) LIKE ${'%' + q + '%'} OR lower(coalesce(org_id,'')) LIKE ${'%' + q + '%'} OR lower(coalesce(ip,'')) LIKE ${'%' + q + '%'})` : sql``}`;
    const rows = await db.execute(sql`SELECT * FROM audit_events WHERE ${filters} ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`);
    const cnt  = await db.execute(sql`SELECT count(*)::int AS count FROM audit_events WHERE ${filters}`);
    const total = Number((cnt as any[])[0]?.count ?? 0);
    return c.json({ rows: camelizeAll(rows as any[]), total, offset, limit, has_more: offset + (rows as any[]).length < total });
  })

  .get('/commands.json', async (c) => {
    const limit  = Math.min(Math.max(parseInt(c.req.query('limit')  ?? '50'), 1), 500);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0'), 0);
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const statusFilter = c.req.query('status');   // pending/in_progress/done/failed
    const filters = sql`true
      ${statusFilter ? sql`AND status = ${statusFilter}` : sql``}
      ${q ? sql`AND (lower(op) LIKE ${'%' + q + '%'} OR lower(coalesce(sandbox_id,'')) LIKE ${'%' + q + '%'} OR lower(coalesce(host_id,'')) LIKE ${'%' + q + '%'} OR lower(coalesce(error_message,'')) LIKE ${'%' + q + '%'})` : sql``}`;
    const rows = await db.execute(sql`SELECT * FROM host_commands WHERE ${filters} ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`);
    const cnt  = await db.execute(sql`SELECT count(*)::int AS count FROM host_commands WHERE ${filters}`);
    const total = Number((cnt as any[])[0]?.count ?? 0);
    return c.json({ rows: camelizeAll(rows as any[]), total, offset, limit, has_more: offset + (rows as any[]).length < total });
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

  // Capacity dashboard — cluster aggregates + per-host utilization + recent
  // "no capacity" rejections + a 24-h trend of created sandboxes. The
  // recommendation field is what the operator looks at first: 🟢 / 🟡 / 🔴 +
  // a short reason. Designed for a polled-every-5-s admin tab.
  .get('/capacity.json', async (c) => {
    const [hostRows, statsRows, noCapRows, hourlyRows, poolRows] = await Promise.all([
      // Live hosts only — `lost` ones haven't heart-beated for >5 min and
      // shouldn't count toward capacity.
      db.execute(sql`
        SELECT id, region, zone, state, public_ip, last_heartbeat, agent_version,
               cpu_total, cpu_allocated, ram_total_mb, ram_allocated_mb,
               disk_total_gb, disk_allocated_gb
          FROM hosts
         WHERE state != 'lost'
         ORDER BY ram_allocated_mb::float / NULLIF(ram_total_mb, 0) DESC NULLS LAST
      `),
      db.execute(sql`
        SELECT state, count(*)::int AS n
          FROM sandboxes
         WHERE deleted_at IS NULL
           AND org_id != 'org_pool_warm_internal'
         GROUP BY state
      `),
      // No-capacity rejections in the last hour — emitted by /v1/sandboxes
      // when the scheduler returns no placement.
      db.execute(sql`
        SELECT created_at, org_id, resource_id, ip
          FROM audit_events
         WHERE action = 'sandbox.create.no_capacity'
           AND created_at > NOW() - INTERVAL '1 hour'
         ORDER BY created_at DESC
         LIMIT 50
      `),
      // Hourly histogram of created sandboxes — last 24 h, includes the
      // current bucket. Excludes pool VMs (which would dwarf real activity).
      db.execute(sql`
        SELECT date_trunc('hour', created_at) AS hour, count(*)::int AS n
          FROM sandboxes
         WHERE org_id != 'org_pool_warm_internal'
           AND created_at > NOW() - INTERVAL '24 hours'
         GROUP BY 1
         ORDER BY 1
      `),
      // Warm-pool fill rate.
      db.execute(sql`
        SELECT count(*)::int AS n
          FROM sandboxes
         WHERE org_id = 'org_pool_warm_internal'
           AND deleted_at IS NULL
           AND state = 'running'
      `),
    ]);

    const hosts = hostRows as any[];
    const cpu_total          = hosts.reduce((a, h) => a + (h.cpu_total ?? 0), 0);
    const cpu_allocated      = hosts.reduce((a, h) => a + (h.cpu_allocated ?? 0), 0);
    const ram_total_mb       = hosts.reduce((a, h) => a + (h.ram_total_mb ?? 0), 0);
    const ram_allocated_mb   = hosts.reduce((a, h) => a + (h.ram_allocated_mb ?? 0), 0);
    const disk_total_gb      = hosts.reduce((a, h) => a + (h.disk_total_gb ?? 0), 0);
    const disk_allocated_gb  = hosts.reduce((a, h) => a + (h.disk_allocated_gb ?? 0), 0);
    const hosts_ready        = hosts.filter(h => h.state === 'ready').length;

    const stats: Record<string, number> = {};
    for (const r of statsRows as any[]) stats[r.state] = r.n;
    const running_sbx = stats.running ?? 0;

    const cpu_pct = cpu_total ? Math.round(100 * cpu_allocated / cpu_total) : 0;
    const ram_pct = ram_total_mb ? Math.round(100 * ram_allocated_mb / ram_total_mb) : 0;

    // Headroom: how many more "standard" 256MB-1c sandboxes fit cluster-wide
    // and per-host. Standard size is operator-tunable via env var.
    const std_ram_mb = parseInt(process.env.DNAH_STD_SANDBOX_RAM_MB ?? '256');
    const std_cpu    = parseInt(process.env.DNAH_STD_SANDBOX_CPU   ?? '1');
    const ramFree    = ram_total_mb - ram_allocated_mb;
    const cpuFree    = cpu_total - cpu_allocated;
    const headroom_std = Math.min(
      std_ram_mb > 0 ? Math.floor(ramFree / std_ram_mb) : 0,
      std_cpu    > 0 ? Math.floor(cpuFree / std_cpu)    : 0,
    );

    // Recommendation logic. Tunable thresholds, but a 50k-star repo isn't
    // going to want this configured — defaults match what operators expect.
    const noCapLastHour = (noCapRows as any[]).length;
    const noCapLast5Min = (noCapRows as any[]).filter(r =>
      Date.now() - new Date(r.created_at).getTime() < 5 * 60 * 1000).length;
    const busiestRamPct = hosts.reduce((m, h) => Math.max(m,
      h.ram_total_mb ? Math.round(100 * h.ram_allocated_mb / h.ram_total_mb) : 0), 0);
    let action: 'ok' | 'consider' | 'buy_now' = 'ok';
    let reason = 'cluster has room';
    if (noCapLast5Min > 0 || ram_pct > 90 || (hosts_ready > 0 && hosts.every(h =>
        h.ram_total_mb && (100 * h.ram_allocated_mb / h.ram_total_mb) > 85))) {
      action = 'buy_now';
      reason = noCapLast5Min > 0
        ? `${noCapLast5Min} schedule rejection(s) in the last 5 min`
        : `cluster RAM at ${ram_pct}% allocated, every host above 85%`;
    } else if (ram_pct > 70 || busiestRamPct > 80 || noCapLastHour > 0) {
      action = 'consider';
      reason = noCapLastHour > 0
        ? `${noCapLastHour} schedule rejection(s) in the last hour`
        : `busiest host at ${busiestRamPct}%, cluster at ${ram_pct}% RAM`;
    }

    return c.json({
      now: new Date().toISOString(),
      cluster: {
        hosts_total:        hosts.length,
        hosts_ready,
        cpu_total, cpu_allocated, cpu_pct,
        ram_total_mb, ram_allocated_mb, ram_pct,
        disk_total_gb, disk_allocated_gb,
        running_sbx,
        warm_pool_current:  (poolRows as any[])[0]?.n ?? 0,
        headroom_std,
        std_ram_mb, std_cpu,
      },
      hosts: camelizeAll(hosts),
      recent_no_capacity: camelizeAll(noCapRows as any[]),
      hourly_created: (hourlyRows as any[]).map(r => ({ hour: r.hour, n: r.n })),
      recommendation: { action, reason },
    });
  })

  // Stuck / hung host-commands — anything `pending` or `in_progress` for too
  // long is usually a sign of a host-agent hiccup. Two minutes is the
  // poll interval × a couple of failed attempts. Operator can clear by hand.
  .get('/stuck.json', async (c) => {
    const rows = await db.execute(sql`
      SELECT * FROM host_commands
       WHERE status IN ('pending', 'in_progress')
         AND created_at < NOW() - INTERVAL '2 minutes'
       ORDER BY created_at ASC
       LIMIT 100
    `);
    return c.json(camelizeAll(rows as any[]));
  })

  // Top orgs by recent activity — most-active first. Useful for tracing
  // a sudden capacity spike back to one tenant.
  .get('/top-orgs.json', async (c) => {
    const rows = await db.execute(sql`
      SELECT s.org_id,
             COUNT(*)            FILTER (WHERE s.deleted_at IS NULL AND s.state = 'running') ::int AS running,
             COUNT(*)            FILTER (WHERE s.created_at > NOW() - INTERVAL '1 hour')      ::int AS created_1h,
             COUNT(*)            FILTER (WHERE s.created_at > NOW() - INTERVAL '24 hours')    ::int AS created_24h,
             COALESCE(SUM(CASE WHEN s.state = 'running' THEN s.ram_mb ELSE 0 END), 0)         ::bigint AS ram_mb_live
        FROM sandboxes s
       WHERE s.org_id != 'org_pool_warm_internal'
       GROUP BY s.org_id
       ORDER BY running DESC, created_24h DESC
       LIMIT 25
    `);
    return c.json(camelizeAll(rows as any[]));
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
