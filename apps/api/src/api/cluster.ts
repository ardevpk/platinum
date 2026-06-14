// Cluster admin — super-admin-only routes for managing the host fleet from
// the dashboard. Before this lived, adding a host meant:
//   ssh root@new-box, edit /etc/systemd/.../platinum-host-agent.service,
//   paste ADMIN_TOKEN, systemctl daemon-reload && start.
//
// Now: mint a one-time bootstrap token, run `curl /install.sh | sudo bash
// -s -- <TOKEN>` on the new box, host self-registers + appears in the
// dashboard.

import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { eq, sql, desc } from 'drizzle-orm';
import { db } from '../db/client';
import { hosts, hostBootstrapTokens, sandboxes } from '../db/schema';
import { sha256Hex } from '../crypto';
import { migrateSandbox, migrationCompatReason } from '../migration';
import type { AuthCtx } from '../auth';

// Bootstrap token TTLs. Default was 1h; bumped to 24h after a real user
// case where Scaleway Elastic Metal provisioning took ~45 min, the 1h
// token expired before the host was even SSH-reachable, and the user had
// to mint a new one. 24h covers realistic "I'll set up this host later
// today" flows without weakening single-use security (token still spent
// by the FIRST /register call). MAX bumped to 7d for fleet-rollout scripts.
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;          // 24h default
const TOKEN_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;  // 7d ceiling

function b32(n: number): string {
  // base32-ish — alphanumeric, URL-safe, 5 bits/char. Crypto-random.
  const buf = new Uint8Array(n);
  crypto.getRandomValues(buf);
  return Array.from(buf, b => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[b & 31]).join('');
}

function requireAdmin(c: any) {
  const auth = c.get('auth') as AuthCtx | undefined;
  if (!auth || auth.role !== 'admin') {
    return c.json({ error: 'super-admin only' }, 403);
  }
  return null;
}

export const clusterRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  // Fleet spend roll-up. Per-host cumulative cost ($) since the host was
  // registered, plus a fleet total. Sampled every 60s by billing.sampleHostSpend
  // — no live AWS/Scaleway billing-API scraping needed. Hosts with price=0
  // (on-prem) report 0.00 and are skipped from the rate calc.
  .get('/spend', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const rows = await db.execute(sql`
      SELECT id, provider, provider_sku, provider_region, state,
             price_per_hour_cents,
             lifetime_cost_cents,
             extract(epoch from now() - created_at)::bigint AS uptime_s
        FROM ${hosts}
       ORDER BY lifetime_cost_cents DESC NULLS LAST, created_at
    `) as any[];
    let totalCents = 0;
    let rateCentsPerHour = 0;
    const per: any[] = [];
    for (const r of rows) {
      const c2 = Number(r.lifetime_cost_cents ?? 0);
      const pph = Number(r.price_per_hour_cents ?? 0);
      totalCents += c2;
      if (r.state !== 'lost' && r.state !== 'gone') rateCentsPerHour += pph;
      per.push({
        id: r.id, provider: r.provider, sku: r.provider_sku,
        region: r.provider_region, state: r.state,
        price_per_hour_usd: pph / 100,
        lifetime_cost_usd: c2 / 100,
        uptime_hours: Number(r.uptime_s ?? 0) / 3600,
      });
    }
    return c.json({
      hosts: per,
      total_lifetime_usd: totalCents / 100,
      current_burn_rate_usd_per_hour: rateCentsPerHour / 100,
      current_burn_rate_usd_per_day: (rateCentsPerHour / 100) * 24,
    });
  })

  // ── Hosts CRUD (admin only) ──────────────────────────────────────────
  .get('/hosts', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    // Joined with sandbox count + live freshness so the panel shows
    // everything an operator needs without N round-trips.
    const rows = await db.execute(sql`
      SELECT h.*,
             (SELECT count(*)::int FROM ${sandboxes} s
                WHERE s.host_id = h.id AND s.deleted_at IS NULL AND s.state <> 'deleted') AS sandbox_count,
             extract(epoch from now() - h.last_heartbeat)::int AS hb_age_s
        FROM ${hosts} h
       ORDER BY h.region, h.zone, h.created_at
    `);
    return c.json(rows as any[]);
  })

  .post('/hosts/:id/state', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const body = z.object({ state: z.enum(['ready', 'draining', 'quarantined']) }).parse(await c.req.json());
    const r = await db.update(hosts).set({ state: body.state }).where(eq(hosts.id, c.req.param('id'))).returning({ id: hosts.id, state: hosts.state });
    if (!r[0]) return c.json({ error: 'host not found' }, 404);
    return c.json(r[0]);
  })

  // Drain a host: set it 'draining' (blocks NEW placements) AND migrate every
  // running sandbox off it onto a migration-compatible peer. This is the real
  // "evacuate for maintenance" button — POST /hosts/:id/state only stops new
  // work, it never moves the live VMs. Compatibility uses the SAME predicate as
  // the migrate gate (migrationCompatReason) so drain never tries a hop the gate
  // would refuse. Targets are the least-loaded compatible 'ready' host with a
  // fresh heartbeat; ?target_host_id pins a specific destination. dry_run
  // returns the plan without moving anything.
  //
  // Migrations run SEQUENTIALLY — each is stop→transfer→start, and firing them
  // in parallel would stampede one target. Slower for a full host but safe; the
  // non-destructive rollback in migrateSandbox means a single failure leaves
  // that sandbox running on the source and the drain reports it, rather than
  // bricking it.
  .post('/hosts/:id/drain', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const body = z.object({
      target_host_id: z.string().optional(),
      dry_run: z.boolean().optional(),
      keep_stopped: z.boolean().optional(),
    }).parse(await c.req.json().catch(() => ({})));

    const [host] = await db.select().from(hosts).where(eq(hosts.id, id)).limit(1);
    if (!host) return c.json({ error: 'host not found' }, 404);

    // Candidate targets: ready, fresh heartbeat, not this host, migration-compatible.
    const all = await db.select().from(hosts);
    const FRESH_MS = 30_000;
    const cpuPct = (h: any) => Number((h.metadata as any)?.cpu_used_pct ?? 0);
    let candidates = all
      .filter((h) => h.id !== id && h.state === 'ready'
        && Date.now() - new Date(h.lastHeartbeat as any).getTime() < FRESH_MS
        && migrationCompatReason(host, h) === null)
      .sort((a, b) => cpuPct(a) - cpuPct(b));
    if (body.target_host_id) {
      candidates = candidates.filter((h) => h.id === body.target_host_id);
      if (!candidates.length) {
        const reason = migrationCompatReason(host, all.find((h) => h.id === body.target_host_id) ?? { id: body.target_host_id, family: null, region: null, metadata: null });
        return c.json({ error: `target ${body.target_host_id} is not an eligible drain destination`, reason }, 409);
      }
    }

    // Running sandboxes on this host (skip pool VMs — managed separately).
    const running = await db.select().from(sandboxes).where(sql`
      ${sandboxes.hostId} = ${id} AND ${sandboxes.deletedAt} IS NULL AND ${sandboxes.state} = 'running'
    `);
    const movable = running.filter((s) => !(s.metadata as any)?.pool);

    // Always flip to draining first so nothing new lands mid-evacuation (unless
    // dry_run — a plan shouldn't mutate state).
    if (!body.dry_run) {
      await db.update(hosts).set({ state: 'draining' }).where(eq(hosts.id, id));
    }

    if (!candidates.length) {
      return c.json({
        host: id, drained: false,
        error: 'no migration-compatible ready target host exists for this host',
        compat_note: migrationCompatReason(host, all.find((h) => h.id !== id && h.state === 'ready') ?? { id: '?', family: null, region: null, metadata: null }),
        running: movable.length, moved: [], failed: movable.map((s) => ({ id: s.id, error: 'no compatible target' })),
        state: body.dry_run ? host.state : 'draining',
      }, movable.length ? 409 : 200);
    }

    if (body.dry_run) {
      // Round-robin assign for the plan preview (least-loaded first).
      const plan = movable.map((s, i) => ({ id: s.id, to: candidates[i % candidates.length].id }));
      return c.json({ host: id, dry_run: true, candidates: candidates.map((h) => h.id), running: movable.length, plan });
    }

    const moved: any[] = [];
    const failed: any[] = [];
    for (const s of movable) {
      // Re-pick least-loaded compatible each iteration isn't worth a fresh
      // heartbeat read; rotate through candidates so we spread the load.
      let placed = false;
      for (let k = 0; k < candidates.length; k++) {
        const tgt = candidates[(moved.length + k) % candidates.length];
        try {
          const r = await migrateSandbox(s.id, { targetHostId: tgt.id, keepStopped: body.keep_stopped });
          moved.push({ id: s.id, to: tgt.id, finalState: r.finalState });
          placed = true;
          break;
        } catch (e: any) {
          // try the next candidate; record only if all fail
          if (k === candidates.length - 1) failed.push({ id: s.id, error: e.message });
        }
      }
      if (!placed && !failed.find((f) => f.id === s.id)) failed.push({ id: s.id, error: 'no candidate accepted the migration' });
    }
    return c.json({
      host: id, drained: failed.length === 0, state: 'draining',
      running: movable.length, moved, failed,
    }, failed.length ? 207 : 200);
  })

  // Admin-editable host pricing. Lets ops set the real $/h cost when a host
  // joined without provider metadata (legacy on-prem boxes, or a cloud host
  // whose provision script didn't carry SKU pricing). Used by the billing
  // sampler to accrue lifetime_cost_cents.
  // SKU is purely informational; price is the source of truth for spend.
  .patch('/hosts/:id/pricing', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const body = z.object({
      // price_per_hour_cents — integer USD cents. 0 = unknown/on-prem,
      // billing sampler skips. Cap at 100 USD/h ($876k/yr) for sanity.
      pricePerHourCents: z.number().int().min(0).max(10_000).optional(),
      // SKU label as the provider names it ("g4dn.metal", "L4-1-24G").
      providerSku:       z.string().max(120).optional(),
      // Whether to reset lifetime_cost_cents to 0 (useful after switching
      // pricing tiers — start the meter fresh from this point).
      resetLifetime:     z.boolean().optional(),
    }).parse(await c.req.json());
    const updates: any = {};
    if (body.pricePerHourCents !== undefined) updates.pricePerHourCents = body.pricePerHourCents;
    if (body.providerSku       !== undefined) updates.providerSku       = body.providerSku;
    if (body.resetLifetime) updates.lifetimeCostCents = 0;
    if (Object.keys(updates).length === 0) return c.json({ error: 'no fields to update' }, 400);
    const r = await db.update(hosts).set(updates).where(eq(hosts.id, c.req.param('id'))).returning({
      id: hosts.id, pricePerHourCents: hosts.pricePerHourCents,
      providerSku: hosts.providerSku, lifetimeCostCents: hosts.lifetimeCostCents,
    });
    if (!r[0]) return c.json({ error: 'host not found' }, 404);
    return c.json(r[0]);
  })

  // Hard-remove a host from the registry. Refuses if any live sandbox OR
  // any live volume still references the host — operator must drain those
  // first. host_commands cascade away (queue, not audit). Without the
  // volume check we'd 500 on the FK (volumes.host_id has no cascade — the
  // backing files are host-local and shouldn't be orphaned by a host
  // removal).
  .delete('/hosts/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const [{ n: sbxN }] = await db.execute(sql`
      SELECT count(*)::int AS n FROM ${sandboxes}
       WHERE host_id = ${id} AND deleted_at IS NULL AND state <> 'deleted'
    `) as any;
    if (Number(sbxN) > 0) {
      return c.json({ error: `host still has ${sbxN} sandbox(es); drain + delete first`, sandbox_count: Number(sbxN) }, 409);
    }
    const [{ n: volN }] = await db.execute(sql`
      SELECT count(*)::int AS n FROM volumes
       WHERE host_id = ${id} AND deleted_at IS NULL
    `) as any;
    if (Number(volN) > 0) {
      return c.json({ error: `host still has ${volN} volume(s); delete or migrate them first`, volume_count: Number(volN) }, 409);
    }
    try {
      const r = await db.delete(hosts).where(eq(hosts.id, id)).returning({ id: hosts.id });
      if (!r[0]) return c.json({ error: 'host not found' }, 404);
      return c.json({ ok: true, id });
    } catch (e: any) {
      // FK violation from a table we didn't account for — surface the
      // actual reason instead of a generic 500.
      return c.json({ error: 'host has other dependencies', detail: String(e?.message ?? e) }, 409);
    }
  })

  // ── Bootstrap tokens (admin only) ────────────────────────────────────
  .post('/hosts/bootstrap-tokens', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const body = z.object({
      label:        z.string().min(1).max(120).optional(),
      region:       z.string().min(1).max(64).optional(),
      ttl_seconds:  z.number().int().min(60).max(TOKEN_MAX_TTL_MS / 1000).optional(),
    }).parse(await c.req.json().catch(() => ({})));
    const id = `htok_${ulid()}`;
    // 16 bytes of entropy → 26 base32 chars. Prefix lets log scrapers spot
    // a leaked token by shape alone, the same pattern as `pt_live_…` keys.
    const secret = `htok_${b32(16)}`;
    const tokenHash = await sha256Hex(secret);
    const ttlMs = (body.ttl_seconds ?? TOKEN_TTL_MS / 1000) * 1000;
    const expiresAt = new Date(Date.now() + ttlMs);
    const auth = c.get('auth');
    await db.insert(hostBootstrapTokens).values({
      id, tokenHash,
      label: body.label ?? null,
      region: body.region ?? null,
      createdBy: auth.userId ?? 'admin-token',
      expiresAt,
    });
    // Build the install command the operator copy-pastes onto the new box.
    // Single curl + bash, token + control plane URL as args so the script
    // never has to ship an embedded secret. Region/zone go as positional
    // args (sudo strips env vars by default — see install.sh comment).
    const apiUrl = process.env.PT_PUBLIC_API_URL ?? `https://${c.req.header('host') ?? 'api.platinum.dev'}`;
    const rgnSuffix = body.region
      ? ` ${body.region} ${body.region}` // zone defaults to region name (e.g. waw-3 → waw-3 if no separate zone in scaleway's flat naming)
      : '';
    const installCmd = `curl -fsSL ${apiUrl}/install.sh | sudo bash -s -- ${secret} ${apiUrl}${rgnSuffix}`;
    return c.json({
      id, expires_at: expiresAt.toISOString(),
      label: body.label ?? null, region: body.region ?? null,
      // ONLY chance to see plaintext — same posture as POST /v1/auth/api-keys.
      token_returned_once: secret,
      install_command: installCmd,
    }, 201);
  })

  .get('/hosts/bootstrap-tokens', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const rows = await db.select({
      id: hostBootstrapTokens.id,
      label: hostBootstrapTokens.label,
      region: hostBootstrapTokens.region,
      createdBy: hostBootstrapTokens.createdBy,
      expiresAt: hostBootstrapTokens.expiresAt,
      usedAt: hostBootstrapTokens.usedAt,
      usedByHostId: hostBootstrapTokens.usedByHostId,
      createdAt: hostBootstrapTokens.createdAt,
    }).from(hostBootstrapTokens).orderBy(desc(hostBootstrapTokens.createdAt)).limit(100);
    return c.json(rows);
  })

  .delete('/hosts/bootstrap-tokens/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const r = await db.delete(hostBootstrapTokens).where(eq(hostBootstrapTokens.id, c.req.param('id'))).returning({ id: hostBootstrapTokens.id });
    if (!r[0]) return c.json({ error: 'token not found' }, 404);
    return c.json({ ok: true });
  })

  // ── Scaleway integration: design-stage stub ──────────────────────────
  // Hidden by default so the dashboard doesn't surface a button that always
  // 501s. Set PT_SCALEWAY_PREVIEW=1 to expose the planned-shape JSON for
  // SDK wiring; see docs/SCALEWAY-INTEGRATION.md for the build-out plan.
  .post('/hosts/providers/scaleway/provision', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    if (process.env.PT_SCALEWAY_PREVIEW !== '1') {
      return c.json({ error: 'scaleway provisioning not enabled — use the bootstrap-token flow (curl /install.sh)' }, 404);
    }
    return c.json({
      error: 'not yet implemented — design ready, see docs/SCALEWAY-INTEGRATION.md',
      planned_shape: {
        zone:          'fr-par-2 | nl-ams-1 | pl-waw-1',
        commercial_type: 'EM-B112X-SSD | EM-B130E-NVMe-64G | EM-A115X-SSD | …',
        scaleway_api_key: '(SCW_SECRET_KEY — encrypted at rest)',
        scaleway_project_id: 'optional, default project',
        label:         'optional',
      },
      flow: [
        '1. CP encrypts SCW_SECRET_KEY with PT_SIG_PRIVATE_KEY-derived KEK + stores per-org',
        '2. POST baremetal/v1/zones/<zone>/servers with cloud-init user_data',
        '3. user_data calls /install.sh with a freshly-minted bootstrap token',
        '4. CP polls /servers/{id} until status=ready (~3-8 min for bare metal)',
        '5. host self-registers via the bootstrap token',
        '6. dashboard surfaces the new host within 5s',
      ],
    }, 501);
  });
