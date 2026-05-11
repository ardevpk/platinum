// Mini-panel admin endpoints — return HTML fragments for htmx swap.

import { Hono } from 'hono';
import { html } from 'hono/html';
import { db } from '../db/client';
import { hosts, sandboxes, templates, auditEvents, hostCommands } from '../db/schema';
import { desc, sql } from 'drizzle-orm';
import type { AuthCtx } from '../auth';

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
        <td>${s.cpu}c/${(s.ramMb/1024).toFixed(1)}G</td>
        <td class="font-mono text-xs">${s.internalIp ?? ''}</td>
        <td>${ageOf(s.createdAt)}s</td>
        <td><button class="text-xs px-1 bg-red-800 hover:bg-red-700 rounded"
          onclick="dnahAction('sandbox-delete', '${s.id}')">del</button></td>
      </tr>`)}</tbody></table>`);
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
  });
