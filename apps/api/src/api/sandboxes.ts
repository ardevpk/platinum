// Sandbox lifecycle API.
// Reference: BUILD.md §8.2.

import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { sandboxes, templates, hosts, hostCommands, auditEvents, snapshots, volumes } from '../db/schema';
import { desc, inArray } from 'drizzle-orm';
import { mintHmacToken } from '../hmac';
import { execInvm, statFile, listDir, deletePath, mkdir, readFile, writeFile, shareRequest } from '../invmAgent';
import { tryClaim as tryWarmClaim, POOL_CONFIGS } from '../warmPool';
import { emitCreate, emitDelete } from '../billing';
import { migrateSandbox } from '../migration';
import { schedule, scheduleOnHost, allocVsockCid } from '../scheduler';
import { POOL_ORG_ID } from '../warmPool';
import { withRetry } from '../db/retry';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { eq, and, ne, sql as sqlExpr } from 'drizzle-orm';
import type { AuthCtx } from '../auth';

// CreateBody accepts BOTH DaytoNah-native fields AND the E2B SDK shape so the e2b-code-interpreter
// JS/Py clients work against our endpoint by swapping E2B_API_URL alone. E2B sends:
//   { templateID, metadata, envVars, autoPause, timeout }
// We map templateID → template, leave the rest passthrough.
const CreateBody = z.object({
  template: z.string().optional(),
  templateID: z.string().optional(),
  // All three (cpu / ram_mb / disk_gb) accept both snake & camel case AND
  // are optional — if the caller doesn't send them, the route handler falls
  // back to the TEMPLATE's defaults, not a hardcoded floor. Without this,
  // `POST {template:"kortix-computer"}` would silently get 1c/512m/2g and
  // either OOM (kortix wants 8 GiB) or skip the warm-pool path entirely
  // (the pool config is keyed on the exact 4c/8g/4g shape).
  cpu:     z.number().int().min(1).max(16).optional(),
  ram_mb:  z.number().int().min(128).max(32768).optional(),
  ramMb:   z.number().int().min(128).max(32768).optional(),
  disk_gb: z.number().int().min(1).max(100).optional(),
  diskGb:  z.number().int().min(1).max(100).optional(),
  gpus: z.number().int().min(0).max(8).default(0),
  metadata: z.record(z.unknown()).default({}),
  envVars: z.record(z.string()).default({}),
  env: z.record(z.string()).optional(),   // E2B-style key
  volume_ids: z.array(z.string()).default([]),
  ssh_keys: z.array(z.string()).default([]), // OpenSSH public keys, one per line
  // Auto-lifecycle. 0 = disabled. If the caller doesn't set these AND picks
  // type='ephemeral', the transform below fills in Daytona Cloud defaults
  // (15 / 7 / 30). Explicit caller values always win.
  auto_stop_minutes:  z.number().int().min(0).max(43200).optional(),
  auto_archive_days:  z.number().int().min(0).max(365).optional(),
  auto_delete_days:   z.number().int().min(0).max(365).optional(),
  language:           z.enum(['python', 'bash', 'node', 'sh']).optional(),
  // Region pin. Optional — if absent we inherit the template's region (if it
  // has one) else 'anywhere'. Lets the scheduler shard the fleet without the
  // caller having to know which host id to target.
  region:             z.string().min(1).max(64).optional(),
  // Lifecycle type (Daytona-style shorthand). Default 'persistent' so omitting
  // the field preserves the back-compat "stays running forever" behaviour
  // existing SDK callers depend on.
  //   persistent → auto* default to 0 (never auto-stop)
  //   ephemeral  → auto* default to (15min, 7d, 30d) unless caller overrides
  type:               z.enum(['persistent', 'ephemeral']).default('persistent'),
}).transform((b) => {
  // Resolve effective auto* based on type, but ALWAYS prefer an explicit
  // caller value (zero counts as explicit since the schema is optional).
  const ephemeralDefaults = { stop: 15, archive: 7, del: 30 };
  const persistentDefaults = { stop: 0, archive: 0, del: 0 };
  const d = b.type === 'ephemeral' ? ephemeralDefaults : persistentDefaults;
  return {
    ...b,
    template: b.template ?? b.templateID ?? 'dnah-base',
    ram_mb:  b.ram_mb  ?? b.ramMb,
    disk_gb: b.disk_gb ?? b.diskGb,
    envVars: { ...(b.env || {}), ...b.envVars },
    auto_stop_minutes: b.auto_stop_minutes ?? d.stop,
    auto_archive_days: b.auto_archive_days ?? d.archive,
    auto_delete_days:  b.auto_delete_days  ?? d.del,
  };
});

// `cmd` accepts either a string ("echo hi && ls") — which we wrap in
// sh -c — or an array (["echo","hi"]) for direct execve. Daytona/E2B both
// accept either; rejecting one form was a DX paper cut.
const ExecBody = z.object({
  cmd: z.union([z.string().min(1), z.array(z.string()).min(1)]).transform(
    (v) => Array.isArray(v) ? v : ['sh', '-c', v],
  ),
  timeout_ms: z.number().int().min(100).max(300000).default(30000),
});

// Shell-escape a string into single-quoted bash form. Used by /files/find,
// /files/grep, /files/replace to safely interpolate user-supplied paths/patterns.
function shellq(s: string): string { return "'" + s.replace(/'/g, "'\\''") + "'"; }

// Reject path inputs that escape the intended subtree. The actual filesystem
// is jailed to the VM, so an attacker can't read host files via these — but
// `..` lets a sandbox user reach across `/workspace` into `/etc` or `/root`
// inside their own guest, which violates principle of least privilege and
// surprises SDK users. Always called on the `path=` query param of the
// /files/{find,grep,replace,watch} endpoints.
//
// Returns the sanitised path, or throws if rejected. Empty string defaults to "/".
function sanitiseGuestPath(p: string | undefined, fallback = '/'): string {
  const s = (p ?? fallback).trim();
  if (s === '') return fallback;
  // No NUL — `find` and friends won't parse it sanely.
  if (s.includes('\0')) throw new Error('path contains NUL');
  // Resolve `..` segments syntactically; ensure no segment remains as `..`.
  // (We don't normalize against an actual filesystem here, that's the guest's
  // job; we just want to refuse the literal traversal token.)
  const segs = s.split('/');
  for (const seg of segs) {
    if (seg === '..') throw new Error('path contains ..');
  }
  return s;
}

// Wrap execInvm with one retry on transport failure. The first call into a
// freshly-warm-claimed sandbox can race the invm-agent's vsock listener
// rebinding after a pause/resume or host-agent restart. Returns null when
// both attempts fail so the caller can return a structured 5xx instead of
// letting the handler throw.
async function execInvmRetry(sandboxId: string, cmd: string[], timeoutMs: number): Promise<Awaited<ReturnType<typeof execInvm>> | null> {
  try { return await execInvm(sandboxId, cmd, timeoutMs); }
  catch {
    await new Promise(r => setTimeout(r, 250));
    try { return await execInvm(sandboxId, cmd, timeoutMs); }
    catch { return null; }
  }
}

// Resets the auto-stop timer. Call from EVERY route that represents a
// user action against the guest (exec, files, sessions, git, run-code,
// terminal). Without this, an ephemeral sandbox getting steady file traffic
// would still auto-stop because exec is the only thing that bumps.
// Fire-and-forget — never blocks the response, but DO log errors. If activity
// tracking silently breaks, ephemeral sandboxes won't auto-stop on idle and
// users keep getting charged. Loud-fail in the logs is the trip-wire.
function bumpActivity(sandboxId: string): void {
  db.execute(sqlExpr`UPDATE ${sandboxes} SET last_activity_at = NOW() WHERE id = ${sandboxId}`)
    .catch((e) => console.warn(`[bumpActivity] ${sandboxId} update failed:`, e?.message ?? e));
}

// Wrap fire-and-forget promises so failures land in journalctl instead of
// disappearing into the void. Use this instead of bare `.catch(() => {})`
// — silent swallow was hiding broken audit logging + missed webhook deliveries.
function fireForget(label: string, p: Promise<unknown>): void {
  p.catch((e) => console.warn(`[${label}] failed:`, e?.message ?? e));
}

// Owner-scoped fetch — admins see everything, normal callers see only their org.
async function loadSbx(c: any) {
  const auth = c.get('auth');
  const id = c.req.param('id');
  const [sbx] = await db.select().from(sandboxes).where(and(
    eq(sandboxes.id, id),
    // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
  )).limit(1);
  return { sbx, auth, id };
}

// Hot-path TTL cache for sandbox rows. /exec, /files, /run-code all need the row
// to find internal_ip + assert state=running; under burst that's a DB roundtrip
// per request. 1 s TTL is short enough that state changes (stop/start/delete)
// surface within a second across all clients.
type CacheEntry = { row: any; expires: number };
const sbxCache = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 1000;

// Template lookup cache — templates change rarely. 5 s TTL on the lookup-by-key cuts
// ~2 ms off each /v1/sandboxes create. Keyed by the user-supplied template name OR id.
const tplCache = new Map<string, { row: any; expires: number }>();
const TPL_CACHE_TTL_MS = 5000;
async function lookupTemplate(key: string) {
  // Normalize for cache so 'Kortix-Computer' and 'kortix-computer' don't both
  // miss. ID match stays case-sensitive (ULIDs are case-sensitive); name uses
  // LOWER both sides.
  const k = (key ?? '').trim();
  const cacheKey = k.toLowerCase();
  const hit = tplCache.get(cacheKey);
  if (hit && hit.expires > Date.now()) return hit.row;
  const [row] = await db.select().from(templates)
    .where(sqlExpr`LOWER(name) = LOWER(${k}) OR id = ${k}`).limit(1);
  tplCache.set(cacheKey, { row, expires: Date.now() + TPL_CACHE_TTL_MS });
  return row;
}

async function loadSbxCached(c: any) {
  const auth = c.get('auth');
  const id = c.req.param('id');
  const key = `${auth.role === 'admin' ? '*' : auth.orgId}:${id}`;
  const hit = sbxCache.get(key);
  if (hit && hit.expires > Date.now()) return { sbx: hit.row, auth, id };
  const [sbx] = await db.select().from(sandboxes).where(and(
    eq(sandboxes.id, id),
    // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
  )).limit(1);
  sbxCache.set(key, { row: sbx, expires: Date.now() + CACHE_TTL_MS });
  // Bound the map; 10k entries is plenty for any realistic burst.
  if (sbxCache.size > 10_000) {
    for (const [k, v] of sbxCache) { if (v.expires < Date.now()) sbxCache.delete(k); if (sbxCache.size < 5_000) break; }
  }
  return { sbx, auth, id };
}

// loadRunning fetches a running, owner-checked sandbox or returns a Response (404/409).
// Also bumps the activity timer — every route that takes loadRunning is, by
// definition, a user action against the guest, so resetting last_activity_at
// here covers /files/* + /sessions + /git + /metrics + /terminal without
// each handler having to remember.
async function loadRunning(c: any): Promise<any> {
  const { sbx } = await loadSbx(c);
  if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
  if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', state: sbx.state }, 409);
  if (!sbx.internalIp) return c.json({ error: 'sandbox has no internal ip' }, 409);
  bumpActivity(sbx.id);
  return sbx;
}

export const sandboxesRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .post('/', async (c) => {
    const auth = c.get('auth');
    const raw = CreateBody.parse(await c.req.json());

    // Resolve template by name OR id (E2B SDK passes templateID, which may be either).
    const tpl = await lookupTemplate(raw.template);
    if (!tpl) return c.json({ error: 'template not found', template: raw.template }, 404);
    if (tpl.state !== 'ready') return c.json({ error: 'template not ready', state: tpl.state }, 409);
    // Org isolation: users can only spawn from their own templates or globals
    // (org_id IS NULL). Admins can spawn anything. Without this check an org
    // user who knew another org's template name could spawn from it.
    if (auth.role !== 'admin' && tpl.orgId && tpl.orgId !== auth.orgId) {
      return c.json({ error: 'template not found', template: raw.template }, 404);
    }

    // Spec defaulting: if the caller didn't send cpu/ram_mb/disk_gb, use the
    // TEMPLATE's defaults — not the schema-level fallback of 1c/512m/2g, which
    // is too small for big templates like kortix-computer (8 GiB minimum).
    // Caught a real bug: a `POST {template:"kortix-computer"}` with no specs
    // was getting a 512 MB box that 502'd the gateway 35s later because
    // kortix-master OOM'd. Now defaults to whatever the template documents.
    const body = {
      ...raw,
      cpu:     raw.cpu     ?? tpl.defaultCpu     ?? 1,
      ram_mb:  raw.ram_mb  ?? tpl.defaultRamMb   ?? 512,
      disk_gb: raw.disk_gb ?? tpl.defaultDiskGb  ?? 2,
    };
    // Refuse if the requested specs are below the template's minimums — we'd
    // rather 400 with a clear message than start something that immediately
    // OOMs / fills disk and looks like a platform bug.
    if (tpl.defaultCpu && body.cpu < tpl.defaultCpu) {
      return c.json({
        error: `cpu=${body.cpu} is below the template minimum (${tpl.defaultCpu})`,
        template: tpl.name, requested: body.cpu, minimum: tpl.defaultCpu,
      }, 400);
    }
    if (tpl.defaultRamMb && body.ram_mb < tpl.defaultRamMb) {
      return c.json({
        error: `ram_mb=${body.ram_mb} is below the template minimum (${tpl.defaultRamMb})`,
        template: tpl.name, requested: body.ram_mb, minimum: tpl.defaultRamMb,
      }, 400);
    }
    if (tpl.defaultDiskGb && body.disk_gb < tpl.defaultDiskGb) {
      return c.json({
        error: `disk_gb=${body.disk_gb} is below the template minimum (${tpl.defaultDiskGb})`,
        template: tpl.name, requested: body.disk_gb, minimum: tpl.defaultDiskGb,
      }, 400);
    }

    // Resolve effective region: caller's body wins; else inherit the template's
    // region pin; else 'anywhere' (null). Templates can be region-scoped at
    // build time so a Frankfurt-only image can't accidentally schedule onto Paris.
    const effectiveRegion = body.region ?? (tpl as any).region ?? null;

    // Everything below — cap check, warm-claim attempt, cold-boot placement +
    // INSERTs — happens inside ONE transaction with a per-org advisory lock.
    // The lock serializes concurrent same-org spawns so:
    //   - cap check + INSERT can't race past the cap (was TOCTOU before)
    //   - inflight check + INSERT same story
    //   - the host capacity claim, sandbox row, and host_commands enqueue are
    //     atomic — a crash mid-handler used to leak host capacity for ~10s
    //     until the reconciler reclaimed it.
    // Side effects (vsock writeFile, audit, webhook) run AFTER commit to keep
    // the tx short. withRetry handles 40P01 deadlocks from concurrent
    // hosts-row locking between the scheduler and other writers.
    type SpawnOutcome =
      | { kind: 'cap_exceeded';      count: number; cap: number }
      | { kind: 'inflight_exceeded'; inflight: number; cap: number }
      | { kind: 'volume_bad';        volId: string; state: string }
      | { kind: 'volume_multihost' }
      | { kind: 'no_capacity'; pinnedHostId: string | null }
      | { kind: 'warm';   claimed: NonNullable<Awaited<ReturnType<typeof tryWarmClaim>>> }
      | { kind: 'cold';   sbxId: string; placement: { hostId: string; vsockCid: number }; useRestore: boolean; vols: { id: string; backingPath: string; mountPath: string }[] };

    let outcome!: SpawnOutcome;

    await withRetry(() => db.transaction(async (tx) => {
      // Per-org spawn serialization. Released automatically on COMMIT/ROLLBACK.
      // hashtext('sbx-spawn:' || org_id) collides only across unrelated orgs;
      // collisions cost one extra tx of wait — harmless.
      if (auth.role !== 'admin') {
        await tx.execute(sqlExpr`select pg_advisory_xact_lock(hashtext(${'sbx-spawn:' + auth.orgId}))`);

        const cap = parseInt(process.env.DNAH_ORG_MAX_SANDBOXES ?? '25');
        const [{ count }] = await tx.execute(sqlExpr`
          SELECT count(*)::int AS count FROM sandboxes
           WHERE org_id = ${auth.orgId}
             AND deleted_at IS NULL
             AND state NOT IN ('archived', 'archiving', 'unarchiving', 'failed-start')
        `) as any;
        if (count >= cap) { outcome = { kind: 'cap_exceeded', count, cap }; return; }

        const inflightCap = parseInt(process.env.DNAH_ORG_MAX_INFLIGHT ?? '10');
        const [{ inflight }] = await tx.execute(sqlExpr`
          SELECT count(*)::int AS inflight FROM sandboxes
           WHERE org_id = ${auth.orgId}
             AND deleted_at IS NULL
             AND state IN ('provisioning', 'starting')
        `) as any;
        if (inflight >= inflightCap) { outcome = { kind: 'inflight_exceeded', inflight, cap: inflightCap }; return; }
      }

      // Fast path: claim a pre-booted VM from the warm pool. Skipped when the
      // user wants volumes (pool VMs have none) or GPUs (pool VMs have none).
      if (body.volume_ids.length === 0 && body.gpus === 0) {
        const claimed = await tryWarmClaim(auth.orgId, tpl.id, body.cpu, body.ram_mb, body.disk_gb, effectiveRegion, tx);
        if (claimed) {
          // Propagate user-supplied lifecycle / language / env / type to the
          // warm-claimed row. The pool VM doesn't have these — we set them now.
          await tx.execute(sqlExpr`
            UPDATE ${sandboxes}
               SET auto_stop_minutes  = ${body.auto_stop_minutes},
                   auto_archive_days  = ${body.auto_archive_days},
                   auto_delete_days   = ${body.auto_delete_days},
                   last_activity_at   = NOW(),
                   language           = ${body.language ?? null},
                   env_vars           = ${JSON.stringify(body.envVars)}::jsonb,
                   type               = ${body.type}
             WHERE id = ${claimed.id}
          `);
          outcome = { kind: 'warm', claimed };
          return;
        }
      }

      // Cold-boot path: resolve volumes (host-pin), schedule, INSERT.
      let vols: { id: string; backingPath: string; mountPath: string }[] = [];
      let pinnedHostId: string | null = null;
      if (body.volume_ids.length > 0) {
        const rows = await tx.select().from(volumes).where(
          and(
            inArray(volumes.id, body.volume_ids),
            (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(volumes.orgId, auth.orgId),
          )
        );
        const volHosts = new Set<string>();
        for (const v of rows) {
          if (v.state !== 'available') { outcome = { kind: 'volume_bad', volId: v.id, state: v.state }; return; }
          if (v.hostId) volHosts.add(v.hostId);
          vols.push({ id: v.id, backingPath: v.backingPath!, mountPath: v.mountPath ?? '/mnt/data' });
        }
        if (volHosts.size > 1) { outcome = { kind: 'volume_multihost' }; return; }
        pinnedHostId = volHosts.values().next().value ?? null;
      }

      const placement = pinnedHostId
        ? await scheduleOnHost(pinnedHostId, { cpu: body.cpu, ramMb: body.ram_mb, diskGb: body.disk_gb, gpus: body.gpus }, tx)
        : await schedule({ cpu: body.cpu, ramMb: body.ram_mb, diskGb: body.disk_gb, gpus: body.gpus, region: effectiveRegion }, tx);
      if (!placement) { outcome = { kind: 'no_capacity', pinnedHostId }; return; }

      const [hostRow] = await tx.select({ region: hosts.region }).from(hosts).where(eq(hosts.id, placement.hostId)).limit(1);
      const sbxRegion = hostRow?.region ?? null;
      const sbxId = `sbx_${ulid()}`;

      await tx.insert(sandboxes).values({
        id: sbxId,
        orgId: auth.orgId,
        templateId: tpl.id,
        hostId: placement.hostId,
        region: sbxRegion,
        type: body.type,
        state: 'provisioning',
        cpu: body.cpu,
        ramMb: body.ram_mb,
        diskGb: body.disk_gb,
        gpus: body.gpus,
        vsockCid: placement.vsockCid,
        autoStopMinutes:  body.auto_stop_minutes,
        autoArchiveDays:  body.auto_archive_days,
        autoDeleteDays:   body.auto_delete_days,
        lastActivityAt:   new Date(),
        language:         body.language ?? null,
        envVars:          body.envVars,
        // Stash ssh_keys in metadata so the post-running poller (outside tx) can inject them.
        metadata: body.ssh_keys.length ? { ...body.metadata, ssh_keys: body.ssh_keys } : body.metadata,
      });

      if (body.volume_ids.length > 0) {
        await tx.update(volumes).set({ attachedTo: sbxId, state: 'attached' })
          .where(inArray(volumes.id, body.volume_ids));
      }

      // Choose op: if a snapshot template exists for this exact config, use
      // restore_clone (~50-150ms with KSM-shared memory); else cold-boot create
      // (~1.1s). Restore-clone is skipped when volumes are attached (the
      // snapshot template doesn't carry user volumes).
      const cfg = POOL_CONFIGS.find((c) =>
        c.template === tpl.name && c.cpu === body.cpu && c.ramMb === body.ram_mb && c.diskGb === body.disk_gb
      );
      const useRestore = !!cfg && body.volume_ids.length === 0;
      await enqueueHostCommand({
        hostId: placement.hostId,
        sandboxId: sbxId,
        op: useRestore ? 'sandbox.restore_clone' : 'sandbox.create',
        payload: useRestore
          ? { sandboxId: sbxId, templateName: cfg!.snapshotName, cpu: body.cpu, ramMb: body.ram_mb }
          : { sandboxId: sbxId, cpu: body.cpu, ramMb: body.ram_mb, diskGb: body.disk_gb, gpus: body.gpus,
              vsockCid: placement.vsockCid, kernelPath: tpl.kernelPath, rootfsPath: tpl.rootfsPath,
              envVars: body.envVars, volumes: vols },
      }, tx);

      outcome = { kind: 'cold', sbxId, placement, useRestore, vols };
    }));

    // ── post-tx: surface errors as HTTP, run side effects on success ──
    if (outcome.kind === 'cap_exceeded') {
      return c.json({ error: `org sandbox cap reached (${outcome.count}/${outcome.cap}) — delete some, or ask the operator to raise DNAH_ORG_MAX_SANDBOXES`, count: outcome.count, cap: outcome.cap }, 429);
    }
    if (outcome.kind === 'inflight_exceeded') {
      return c.json({ error: `too many starts in flight (${outcome.inflight}/${outcome.cap}) — wait a few seconds, or ask the operator to raise DNAH_ORG_MAX_INFLIGHT`, inflight: outcome.inflight, cap: outcome.cap }, 429);
    }
    if (outcome.kind === 'volume_bad') {
      return c.json({ error: 'volume not available', volume_id: outcome.volId, state: outcome.state }, 409);
    }
    if (outcome.kind === 'volume_multihost') {
      return c.json({ error: 'volumes span multiple hosts; only one host_id supported per sandbox' }, 409);
    }
    if (outcome.kind === 'no_capacity') {
      fireForget('audit', audit(auth, 'sandbox.create.no_capacity', `${body.cpu}c/${body.ram_mb}m/${body.disk_gb}g${effectiveRegion ? `@${effectiveRegion}` : ''}${outcome.pinnedHostId ? `@host=${outcome.pinnedHostId}` : ''}`, c));
      return c.json({ error: 'no capacity', region: effectiveRegion, pinned_host: outcome.pinnedHostId }, 503);
    }

    if (outcome.kind === 'warm') {
      const claimed = outcome.claimed;
      // Per-template post-claim hook. The Bun runtime in kortix-master
      // doesn't survive CoW snapshot/restore — TCP accepts but the request
      // handler is frozen. Bounce the s6 service so the user gets a fresh
      // process. ~3-5 s vs ~60 s cold-boot.
      const { poolConfigForTemplate } = await import('../warmPool');
      const pcfg = poolConfigForTemplate(tpl.name);
      if (pcfg?.postClaimExec) {
        fireForget("postClaimExec", execInvm(claimed.id, pcfg.postClaimExec, 5000));
      }
      // Push env vars into the running guest. /etc/environment is K=V pairs
      // read by PAM; reject any key/value that won't round-trip safely as a
      // single line so a single envVar can't smuggle a second row.
      const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
      if (Object.keys(body.envVars).length && claimed.internalIp) {
        const lines = Object.entries(body.envVars)
          .filter(([k, v]) => ENV_KEY_RE.test(k) && !/[\n\r\x00]/.test(v))
          .map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
        await writeFile(claimed.id, '/etc/environment', new TextEncoder().encode(lines), 0o644).catch((e) => console.warn('[/etc/environment write]', claimed.id, e?.message ?? e));
      }
      if (body.ssh_keys.length && claimed.internalIp) {
        const keys = body.ssh_keys.join('\n') + '\n';
        await writeFile(claimed.id, '/root/.ssh/authorized_keys', new TextEncoder().encode(keys), 0o600).catch((e) => console.warn('[ssh-keys write]', claimed.id, e?.message ?? e));
      }
      fireForget('audit', audit(auth, 'sandbox.create.warm', claimed.id, c));
      fireForget('emitCreate', emitCreate(auth.orgId, claimed.id, body.cpu, body.ram_mb, body.disk_gb));
      fireForget('webhook.sandbox.created.warm', import('../webhookEmitter').then(({ fireWebhook }) =>
        fireWebhook(auth.orgId, 'sandbox.created', {
          sandbox_id: claimed.id, host_id: claimed.hostId, template: tpl.name,
          cpu: body.cpu, ram_mb: body.ram_mb, disk_gb: body.disk_gb, warm: true,
        })));
      return c.json({ id: claimed.id, state: claimed.state, host_id: claimed.hostId, warm: true }, 201);
    }

    // cold-boot post-tx side effects
    const { sbxId, placement, useRestore } = outcome;
    if (body.ssh_keys.length > 0) {
      (async () => {
        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
          const [s] = await db.select().from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1);
          if (s?.state === 'running' && s.internalIp) {
            const keys = body.ssh_keys.join('\n') + '\n';
            await writeFile(s.id, '/root/.ssh/authorized_keys', new TextEncoder().encode(keys), 0o600).catch((e) =>
              console.warn(`[ssh] inject failed for ${sbxId}: ${e.message}`));
            return;
          }
          if (s?.state === 'failed-start' || s?.deletedAt) return;
          await Bun.sleep(50);
        }
        console.warn(`[ssh] timeout waiting for ${sbxId} to be ready for key inject`);
      })().catch(() => {});
    }
    await audit(auth, 'sandbox.create', sbxId, c);
    fireForget('emitCreate', emitCreate(auth.orgId, sbxId, body.cpu, body.ram_mb, body.disk_gb));
    fireForget('webhook.sandbox.created.cold', import('../webhookEmitter').then(({ fireWebhook }) =>
      fireWebhook(auth.orgId, 'sandbox.created', {
        sandbox_id: sbxId, host_id: placement.hostId, template: tpl.name,
        cpu: body.cpu, ram_mb: body.ram_mb, disk_gb: body.disk_gb,
        via: useRestore ? 'restore' : 'cold-boot',
      })));
    return c.json({ id: sbxId, state: 'provisioning', host_id: placement.hostId, via: useRestore ? 'restore' : 'cold-boot' }, 201);
  })

  // GET /v1/sandboxes — list, scoped by org (admins see all if ?org_id= passed; otherwise own).
  //
  // Supports:
  //   ?state=running                — filter by lifecycle state
  //   ?limit=N  (default 50, max 200)
  //   ?offset=N (default 0)
  //   ?paginated=true               — opt-in wrapped response shape:
  //                                   { rows, total, offset, limit, has_more }
  //                                   (default returns a bare array for E2B-SDK
  //                                   compatibility)
  .get('/', async (c) => {
    const auth = c.get('auth');
    const stateFilter = c.req.query('state');
    const limit  = Math.min(Math.max(Number.parseInt(c.req.query('limit')  ?? '50') || 50, 1), 200);
    const offset = Math.max(Number.parseInt(c.req.query('offset') ?? '0') || 0, 0);
    const paginated = c.req.query('paginated') === 'true';
    // Org scoping. Default for everyone (admin or not) is the active org so
    // the dashboard's org switcher actually changes the visible list. Admins
    // can ask for cross-org explicitly via ?org_id=<id> (specific org) or
    // ?org_id=* (every org). Without one of those, they see only the active
    // org just like a regular user — otherwise switching org in the sidebar
    // is a no-op for super-admin accounts.
    // Cross-org views only for bare ADMIN_TOKEN (no session). A super-admin
    // who's logged in via the dashboard sees their active org by default;
    // running ops queries that span every org is a deliberate ADMIN_TOKEN job.
    const orgQ = c.req.query('org_id');
    const isBareAdmin = auth.role === 'admin' && !auth.sessionId;
    const adminCrossOrg = isBareAdmin && orgQ === '*';
    const adminPickedOrg = isBareAdmin && orgQ && orgQ !== '*';
    const orgId = adminPickedOrg ? orgQ! : auth.orgId;
    const where = and(
      adminCrossOrg ? sqlExpr`true` : eq(sandboxes.orgId, orgId),
      sqlExpr`deleted_at IS NULL`,
      stateFilter ? eq(sandboxes.state, stateFilter as any) : sqlExpr`true`,
      // Hide pool VMs from normal callers — they're internal. Admin sees
      // them only when explicitly asking for cross-org.
      adminCrossOrg ? sqlExpr`true` : sqlExpr`org_id != ${POOL_ORG_ID}`,
    );
    const rows = await db.select().from(sandboxes).where(where).orderBy(desc(sandboxes.createdAt)).limit(limit).offset(offset);
    // Inline-resolve template name for the UI (avoids a separate round-trip per
    // page render). Bounded to the page (≤200 rows) so a single batched select
    // is fine.
    if (rows.length) {
      const tplIds = [...new Set(rows.map(r => r.templateId).filter((v): v is string => !!v))];
      if (tplIds.length) {
        const tpls = await db.select({ id: templates.id, name: templates.name }).from(templates).where(inArray(templates.id, tplIds));
        const m = new Map(tpls.map(t => [t.id, t.name]));
        for (const r of rows as any[]) r.templateName = m.get(r.templateId) ?? null;
      }
    }
    if (!paginated) return c.json(rows);
    const [{ count }] = await db.execute(sqlExpr`SELECT count(*)::int AS count FROM sandboxes WHERE ${where}`) as any;
    return c.json({ rows, total: Number(count ?? 0), offset, limit, has_more: offset + rows.length < Number(count ?? 0) });
  })

  .get('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    // Surface templateName (same field the list endpoint adds) so SDK
    // callers don't need a second fetch to render the template column.
    if (sbx.templateId) {
      const [t] = await db.select({ name: templates.name })
        .from(templates).where(eq(templates.id, sbx.templateId)).limit(1);
      if (t) (sbx as any).templateName = t.name;
    }
    return c.json(sbx);
  })

  // ── browser terminal: WebSocket bridge between client and in-VM agent's PTY ──
  .get('/:id/terminal', async (c) => {
    // Accept token via Authorization header OR ?token= query (browsers can't set headers on WS).
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running' }, 409);
    if (!sbx.internalIp) return c.json({ error: 'sandbox no ip' }, 503);

    const upgrade = c.req.header('upgrade')?.toLowerCase();
    if (upgrade !== 'websocket') return c.json({ error: 'use websocket upgrade' }, 426);

    // @ts-ignore Bun-specific upgrade
    const upgraded = (c.env as any)?.upgrade?.(c.req.raw, { data: { sandboxId: id, ip: sbx.internalIp } });
    if (!upgraded) return c.json({ error: 'upgrade failed' }, 500);
    return upgraded;
  })

  .post('/:id/exec', async (c) => {
    const body = ExecBody.parse(await c.req.json());
    const { sbx, auth, id } = await loadSbxCached(c);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', state: sbx.state }, 409);

    // Inject sandbox.envVars in front of the user's argv. /run-code already
    // does this; /exec did not, so envVars set at create time silently
    // weren't visible to /exec callers — verified bug, surprising DX.
    // Same key validation + `env --` end-of-options sentinel as /run-code.
    const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
    const ev = (sbx as any).envVars as Record<string, string> | undefined;
    let cmdToRun = body.cmd;
    if (ev && Object.keys(ev).length) {
      const envArgs = ['env', '--'];
      for (const [k, v] of Object.entries(ev)) {
        if (!ENV_KEY_RE.test(k)) return c.json({ error: `invalid env var key: ${k}` }, 400);
        if (typeof v !== 'string')  return c.json({ error: `invalid env var value for ${k}` }, 400);
        envArgs.push(`${k}=${v}`);
      }
      cmdToRun = [...envArgs, ...body.cmd];
    }

    // Direct vsock to in-VM agent — skip the host_commands queue. p50 ~5-30ms vs 500ms queued.
    if (sbx.internalIp) {
      try {
        const result = await execInvm(sbx.id, cmdToRun, body.timeout_ms);
        // Fire-and-forget audit + activity touch — neither blocks the response.
        fireForget('audit', audit(auth, 'sandbox.exec', id, c));
        db.execute(sqlExpr`UPDATE ${sandboxes} SET last_activity_at = NOW() WHERE id = ${id}`).catch(() => {});
        return c.json({ result, error: result.ok ? undefined : result.error });
      } catch (e: any) {
        // Fall through to queued path on vsock failure (CH crash, agent restart).
      }
    }

    // Fallback: command-queue path (original v1 behavior)
    const cmdId = `cmd_${ulid()}`;
    await db.insert(hostCommands).values({
      id: cmdId,
      hostId: sbx.hostId!,
      sandboxId: id,
      op: 'sandbox.exec',
      payload: { sandboxId: id, vsockCid: sbx.vsockCid, cmd: cmdToRun, timeoutMs: body.timeout_ms },
      status: 'pending',
    });
    const deadline = Date.now() + body.timeout_ms + 5000;
    while (Date.now() < deadline) {
      const [cmd] = await db.select().from(hostCommands).where(eq(hostCommands.id, cmdId)).limit(1);
      if (cmd && (cmd.status === 'done' || cmd.status === 'failed')) {
        await audit(auth, 'sandbox.exec', id, c);
        return c.json({ result: cmd.result, error: cmd.errorMessage });
      }
      await Bun.sleep(25);
    }
    return c.json({ error: 'exec timed out (host agent not responding)' }, 504);
  })

  // ── file ops (streaming via invm-agent) ──
  // GET   /v1/sandboxes/:id/files?path=/etc/hostname        → download file
  // PUT   /v1/sandboxes/:id/files?path=/tmp/x.txt           → upload file (raw body)
  // GET   /v1/sandboxes/:id/files/stat?path=/etc/hostname   → JSON stat
  // GET   /v1/sandboxes/:id/files/list?path=/tmp            → JSON dir listing
  // DELETE /v1/sandboxes/:id/files?path=/tmp/x&recurse=true → delete
  // POST  /v1/sandboxes/:id/files/mkdir?path=/tmp/y         → mkdir -p
  .get('/:id/files', async (c) => {
    const sbx = await loadRunning(c);
    if (sbx instanceof Response) return sbx;
    const path = c.req.query('path');
    if (!path) return c.json({ error: 'path required' }, 400);
    try {
      const { size, mode, data } = await readFile(sbx.id, path);
      return new Response(data, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(size),
          'x-dnah-mode': (mode ?? 0o644).toString(8),
        },
      });
    } catch (e: any) { return c.json({ error: e.message }, 404); }
  })
  .put('/:id/files', async (c) => {
    const sbx = await loadRunning(c);
    if (sbx instanceof Response) return sbx;
    const path = c.req.query('path');
    if (!path) return c.json({ error: 'path required' }, 400);
    const mode = parseInt(c.req.query('mode') ?? '0644', 8);
    try {
      // Buffer the full body — simplest correct path for files up to a few hundred MB.
      // For multi-GB transfers the right path is chunked + shared host-disk staging,
      // tracked in GAPS.md.
      const buf = new Uint8Array(await c.req.arrayBuffer());
      await writeFile(sbx.id, path, buf, mode);
      return c.json({ ok: true, size: buf.length, mode: mode.toString(8) });
    } catch (e: any) { return c.json({ error: e.message }, 500); }
  })
  .get('/:id/files/stat', async (c) => {
    const sbx = await loadRunning(c);
    if (sbx instanceof Response) return sbx;
    const path = c.req.query('path');
    if (!path) return c.json({ error: 'path required' }, 400);
    const r = await statFile(sbx.id, path);
    if (!r.ok) return c.json({ error: r.error }, 404);
    return c.json(r);
  })
  .get('/:id/files/list', async (c) => {
    const sbx = await loadRunning(c);
    if (sbx instanceof Response) return sbx;
    let path: string;
    try { path = sanitiseGuestPath(c.req.query('path'), '/'); }
    catch (e: any) { return c.json({ error: e.message }, 400); }
    const r = await listDir(sbx.id, path);
    if (!r.ok) return c.json({ error: r.error }, 404);
    return c.json(r);
  })
  .delete('/:id/files', async (c) => {
    const sbx = await loadRunning(c);
    if (sbx instanceof Response) return sbx;
    let path: string;
    try { path = sanitiseGuestPath(c.req.query('path')); }
    catch (e: any) { return c.json({ error: e.message }, 400); }
    const recurse = c.req.query('recurse') === 'true';
    const r = await deletePath(sbx.id, path, recurse);
    if (!r.ok) return c.json({ error: r.error }, 500);
    return c.json({ ok: true });
  })
  // GET /:id/files/find?path=&pattern=&max=  — find filenames matching a glob.
  // Equivalent to Daytona's toolbox /files/search. Shell-wraps `find`; the
  // pattern is whatever `find -name` accepts.
  .get('/:id/files/find', async (c) => {
    const sbx = await loadRunning(c);
    if (sbx instanceof Response) return sbx;
    let path: string;
    try { path = sanitiseGuestPath(c.req.query('path'), '/'); }
    catch (e: any) { return c.json({ error: e.message }, 400); }
    const pattern = c.req.query('pattern') ?? '*';
    const max = Math.max(1, Math.min(parseInt(c.req.query('max') ?? '500') || 500, 5000));
    const r = await execInvmRetry(sbx.id, ['sh', '-c', `find ${shellq(path)} -name ${shellq(pattern)} 2>/dev/null | head -${max}`], 15000);
    if (!r) return c.json({ ok: false, matches: [], error: 'exec failed' }, 502);
    return c.json({ ok: r.ok, matches: (r.stdout ?? '').split('\n').filter(Boolean) });
  })

  // GET /:id/files/grep?path=&pattern=&max=  — recursive grep across files.
  // Daytona's /files/find (their grep variant). Returns one line per match
  // with file:line:content.
  .get('/:id/files/grep', async (c) => {
    const sbx = await loadRunning(c);
    if (sbx instanceof Response) return sbx;
    let path: string;
    try { path = sanitiseGuestPath(c.req.query('path'), '/'); }
    catch (e: any) { return c.json({ error: e.message }, 400); }
    const pattern = c.req.query('pattern');
    if (!pattern) return c.json({ error: 'pattern required' }, 400);
    const max = Math.max(1, Math.min(parseInt(c.req.query('max') ?? '500') || 500, 5000));
    const r = await execInvmRetry(sbx.id, ['sh', '-c', `grep -RHn -- ${shellq(pattern)} ${shellq(path)} 2>/dev/null | head -${max}`], 30000);
    if (!r) return c.json({ ok: false, lines: [], error: 'exec failed' }, 502);
    return c.json({ ok: r.ok, lines: (r.stdout ?? '').split('\n').filter(Boolean) });
  })

  // POST /:id/files/replace  { path, find, replace, glob? }  — sed -i across files.
  // Matches Daytona's /files/replace. `find`/`replace` are passed verbatim as
  // ERE patterns to `sed -E`. `glob` (default "*") restricts which files.
  .post('/:id/files/replace', async (c) => {
    const sbx = await loadRunning(c);
    if (sbx instanceof Response) return sbx;
    const b = z.object({
      path: z.string(), find: z.string().min(1), replace: z.string(),
      glob: z.string().default('*'),
    }).parse(await c.req.json());
    let path: string;
    try { path = sanitiseGuestPath(b.path, '/'); }
    catch (e: any) { return c.json({ error: e.message }, 400); }
    // Build a sed-safe expression: pick a delimiter unlikely to be in either
    // operand. Falls back to `|`.
    const delim = ['/', '#', '|', '!', '@', '%'].find(d => !b.find.includes(d) && !b.replace.includes(d)) ?? '|';
    const expr = `s${delim}${b.find}${delim}${b.replace}${delim}g`;
    const r = await execInvmRetry(sbx.id, ['sh', '-c',
      `find ${shellq(path)} -type f -name ${shellq(b.glob)} -print0 2>/dev/null | xargs -0 -r sed -i -E ${shellq(expr)} 2>&1`,
    ], 60000);
    if (!r) return c.json({ ok: false, stdout: '', stderr: '', error: 'exec failed' }, 502);
    return c.json({ ok: r.ok, stdout: r.stdout ?? '', stderr: r.stderr ?? '' });
  })

  // GET /:id/files/watch?path=&interval_ms=&max_seconds=  — Server-Sent Events
  // stream of file change events under `path`. Polled (no inotify in the guest
  // by default): every interval_ms we exec `find -newer <ref>` against a stamp
  // file and emit one SSE message per modified path. E2B parity (watchDir).
  .get('/:id/files/watch', async (c) => {
    const sbx = await loadRunning(c);
    if (sbx instanceof Response) return sbx;
    let path: string;
    try { path = sanitiseGuestPath(c.req.query('path'), '/workspace'); }
    catch (e: any) { return c.json({ error: e.message }, 400); }
    const intervalMs = Math.max(500, Math.min(parseInt(c.req.query('interval_ms') ?? '1000') || 1000, 10000));
    const maxSeconds = Math.max(5, Math.min(parseInt(c.req.query('max_seconds') ?? '300') || 300, 3600));
    const ref = `/tmp/.dnah-watch-${Math.random().toString(36).slice(2, 10)}`;
    const { streamSSE } = await import('hono/streaming');
    return streamSSE(c, async (stream) => {
      // Touch the baseline timestamp file so subsequent -newer compares are
      // bounded to events that happen during this watch session. Use the
      // retry helper because watch is one of the first ops a fresh sandbox
      // sees and the invm-agent can be cold on the first call.
      const initialTouch = await execInvmRetry(sbx.id, ['touch', ref], 5000);
      if (!initialTouch || initialTouch.exit_code !== 0) {
        await stream.writeSSE({ event: 'error', data: `failed to init watch ref: ${initialTouch?.error ?? 'unknown'}` });
        return;
      }
      const deadline = Date.now() + maxSeconds * 1000;
      let aborted = false;
      stream.onAbort(() => { aborted = true; });
      let id = 0;
      while (!aborted && Date.now() < deadline) {
        // `-printf` is GNU-only; busybox `find` (Alpine) drops the line so we
        // get nothing. Emit one path per line and use `stat -c` for type/mtime
        // separately — works on busybox AND coreutils.
        // Pipe-delimit so we don't have to count the variable-word %F output
        // ('regular file', 'directory', 'symbolic link', 'regular empty file').
        // `! -path` (instead of `-not -path`) for older busybox compatibility.
        // CAUTION: do NOT add an idempotency retry around this exec — each
        // attempt also touches ref to roll the watermark forward; a retry
        // would skip change events that landed between attempts. Single try.
        const r = await execInvm(sbx.id,
          ['sh', '-c', `find ${shellq(path)} -newer ${shellq(ref)} ! -path ${shellq(ref)} 2>/dev/null | head -500 | while IFS= read -r p; do stat -c '%Y|%F|%n' "$p" 2>/dev/null; done; touch ${shellq(ref)}`],
          Math.max(intervalMs, 5000)).catch(() => null);
        if (r?.stdout) {
          for (const line of r.stdout.split('\n')) {
            if (!line.trim()) continue;
            const [tsRaw, fileType = '', ...pathParts] = line.split('|');
            const ft = fileType.toLowerCase();
            const type = ft.includes('director') ? 'dir' : ft.includes('file') ? 'file' : ft.includes('link') ? 'link' : 'other';
            await stream.writeSSE({
              event: 'change',
              id: String(++id),
              data: JSON.stringify({ ts: parseInt(tsRaw, 10), type, path: pathParts.join('|') }),
            });
          }
        }
        await stream.writeSSE({ event: 'heartbeat', id: String(++id), data: 'ok' });
        await new Promise(res => setTimeout(res, intervalMs));
      }
      // Clean up the marker
      execInvm(sbx.id, ['rm', '-f', ref], 2000).catch(() => {});
    });
  })

  // ─── Share (virtio-fs) ─────────────────────────────────────────────────
  // loadShare mirrors loadRunning's contract but doesn't require state=running
  // — the host-side share directory exists even when the VM is stopped, so
  // staging artefacts before /start or pulling outputs after a clean shutdown
  // are valid flows. State 404s only when the sandbox is fully deleted.
  //
  // Every sandbox has a virtio-fs share between the host and the guest. The
  // host directory lives at <jailDir>/share (under the host-agent's DATA_ROOT)
  // and the guest mounts it at /mnt/dnah-share via virtio-fs. These routes
  // bypass vsock entirely — the host-agent does the file op directly against
  // the share root on disk, which is ~50× faster than framing the bytes
  // through a vsock JSON-RPC round-trip for big files.
  //
  // The sandbox doesn't need to be running for these to work — share/ is on
  // disk under the jailDir even when paused. Convenient for staging artefacts
  // before /start or pulling outputs from a stopped run before /delete.
  //
  // All paths are relative to the share root. Empty string = root.
  //
  //   GET    /:id/share/info                 → {guest_mount, share_root}
  //   GET    /:id/share/list?path=           → {entries:[…]}
  //   GET    /:id/share/stat?path=foo.txt    → {size,is_dir,…}
  //   GET    /:id/share/get?path=foo.txt     → raw bytes (octet-stream)
  //   POST   /:id/share/put?path=foo.txt     → body = raw bytes
  //   POST   /:id/share/mkdir?path=subdir    → {}
  //   DELETE /:id/share/delete?path=foo.txt  → {} (?recursive=1 to nuke a tree)
  .get('/:id/share/info', async (c) => {
    const { sbx } = await loadSbx(c);
    if (!sbx) return c.json({ error: 'sandbox not found' }, 404);
    return c.json({ guest_mount: '/mnt/dnah-share', sandbox_id: sbx.id, fs_type: 'virtio-fs' });
  })

  .get('/:id/share/list', async (c) => {
    const { sbx } = await loadSbx(c);
    if (!sbx) return c.json({ error: 'sandbox not found' }, 404);
    const r = await shareRequest({ sandboxId: sbx.id, op: 'list', method: 'GET', path: c.req.query('path') || '' });
    return new Response(r.body, { status: r.status, headers: { 'content-type': r.headers.get('content-type') || 'application/json' } });
  })

  .get('/:id/share/stat', async (c) => {
    const { sbx } = await loadSbx(c);
    if (!sbx) return c.json({ error: 'sandbox not found' }, 404);
    const r = await shareRequest({ sandboxId: sbx.id, op: 'stat', method: 'GET', path: c.req.query('path') || '' });
    return new Response(r.body, { status: r.status, headers: { 'content-type': r.headers.get('content-type') || 'application/json' } });
  })

  .get('/:id/share/get', async (c) => {
    const { sbx } = await loadSbx(c);
    if (!sbx) return c.json({ error: 'sandbox not found' }, 404);
    const r = await shareRequest({ sandboxId: sbx.id, op: 'get', method: 'GET', path: c.req.query('path') || '' });
    // Stream straight through — keeps memory flat for multi-GB downloads.
    const headers: Record<string, string> = { 'content-type': r.headers.get('content-type') || 'application/octet-stream' };
    const cl = r.headers.get('content-length'); if (cl) headers['content-length'] = cl;
    return new Response(r.body, { status: r.status, headers });
  })

  .post('/:id/share/put', async (c) => {
    const { sbx } = await loadSbx(c);
    if (!sbx) return c.json({ error: 'sandbox not found' }, 404);
    bumpActivity(sbx.id);
    const r = await shareRequest({ sandboxId: sbx.id, op: 'put', method: 'POST', path: c.req.query('path') || '', body: c.req.raw.body });
    return new Response(r.body, { status: r.status, headers: { 'content-type': r.headers.get('content-type') || 'application/json' } });
  })

  .post('/:id/share/mkdir', async (c) => {
    const { sbx } = await loadSbx(c);
    if (!sbx) return c.json({ error: 'sandbox not found' }, 404);
    bumpActivity(sbx.id);
    const r = await shareRequest({ sandboxId: sbx.id, op: 'mkdir', method: 'POST', path: c.req.query('path') || '' });
    return new Response(r.body, { status: r.status, headers: { 'content-type': r.headers.get('content-type') || 'application/json' } });
  })

  .delete('/:id/share/delete', async (c) => {
    const { sbx } = await loadSbx(c);
    if (!sbx) return c.json({ error: 'sandbox not found' }, 404);
    bumpActivity(sbx.id);
    const r = await shareRequest({ sandboxId: sbx.id, op: 'delete', method: 'DELETE',
      path: c.req.query('path') || '', recursive: c.req.query('recursive') === '1' });
    return new Response(r.body, { status: r.status, headers: { 'content-type': r.headers.get('content-type') || 'application/json' } });
  })

  // GET /:id/metrics  — per-sandbox stats. Returns allocated resources, age,
  // state, last_activity. We read live in-guest usage (CPU/RAM/disk) by exec'ing
  // a tiny script inside the sandbox via invm-agent so we don't need an extra
  // out-of-band host-agent HTTP server. Roughly matches E2B's Sandbox.getMetrics()
  // shape — { ts, cpu_count, mem_total_mb, mem_used_mb, disk_used_mb, age_s, ... }.
  .get('/:id/metrics', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    // Metrics poll = user action on this sandbox → reset the auto-stop
    // timer. Without this, a dashboard left open on the metrics panel
    // would let an ephemeral sandbox auto-stop under the user's nose.
    if (sbx.state === 'running') bumpActivity(sbx.id);

    const base = {
      ts: new Date().toISOString(),
      state: sbx.state,
      cpu_count: sbx.cpu,
      mem_total_mb: sbx.ramMb,
      disk_total_gb: sbx.diskGb,
      gpus: sbx.gpus,
      created_at: sbx.createdAt,
      started_at: sbx.startedAt,
      last_activity_at: (sbx as any).lastActivityAt,
      age_seconds: Math.round((Date.now() - new Date(sbx.createdAt).getTime()) / 1000),
    };
    if (sbx.state !== 'running' || !sbx.internalIp) return c.json(base);
    try {
      const r = await execInvm(sbx.id,
        ['sh', '-c', `awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{printf "%d %d", (t-a)/1024, t/1024}' /proc/meminfo; printf "|"; awk '{print $1}' /proc/loadavg; printf "|"; df -m / 2>/dev/null | awk 'NR==2{print $3}'`],
        5000);
      const [memPart = '', loadPart = '', diskPart = ''] = (r.stdout ?? '').split('|');
      const [memUsedMb, memTotalMb] = memPart.trim().split(/\s+/).map(Number);
      return c.json({
        ...base,
        mem_used_mb:  Number.isFinite(memUsedMb)  ? memUsedMb  : undefined,
        mem_guest_total_mb: Number.isFinite(memTotalMb) ? memTotalMb : undefined,
        load_1m:      parseFloat(loadPart.trim()) || 0,
        disk_used_mb: parseInt(diskPart.trim(), 10) || 0,
      });
    } catch { return c.json(base); }
  })

  .post('/:id/files/mkdir', async (c) => {
    const sbx = await loadRunning(c);
    if (sbx instanceof Response) return sbx;
    const path = c.req.query('path');
    if (!path) return c.json({ error: 'path required' }, 400);
    const mode = parseInt(c.req.query('mode') ?? '0755', 8);
    const r = await mkdir(sbx.id, path, mode);
    if (!r.ok) return c.json({ error: r.error }, 500);
    return c.json({ ok: true });
  })

  // ── SSH key management ──
  .post('/:id/ssh-keys', async (c) => {
    const sbx = await loadRunning(c);
    if (sbx instanceof Response) return sbx;
    const body = await c.req.json().catch(() => null) as { keys?: string[] } | null;
    if (!body?.keys || !Array.isArray(body.keys) || body.keys.length === 0) return c.json({ error: 'keys[] required' }, 400);
    const keys = body.keys.join('\n') + '\n';
    try {
      await writeFile(sbx.id, '/root/.ssh/authorized_keys', new TextEncoder().encode(keys), 0o600);
      return c.json({ ok: true, count: body.keys.length });
    } catch (e: any) { return c.json({ error: e.message }, 500); }
  })

  // ── archive / unarchive (cheap-tier storage for stopped sandboxes) ──
  .post('/:id/archive', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    if (sbx.state !== 'stopped') return c.json({ error: 'sandbox must be stopped to archive', state: sbx.state }, 409);
    await db.update(sandboxes).set({ state: 'archiving' }).where(eq(sandboxes.id, id));
    await db.insert(hostCommands).values({
      id: `cmd_${ulid()}`, hostId: sbx.hostId!, sandboxId: id, op: 'sandbox.archive',
      payload: { sandboxId: id }, status: 'pending',
    });
    await audit(auth, 'sandbox.archive', id, c);
    return c.json({ id, state: 'archiving' });
  })
  // Note: unarchive is implicit on POST /:id/start when state=archived (below).

  // ── continuous backup of *running* sandboxes (Daytona-equivalent) ──
  // Unlike archive (which freezes a stopped sandbox to cold storage), backup
  // runs while the sandbox keeps serving requests. CH pause window is tens
  // of ms; the heavy work — tar + S3 upload — happens after the resume.
  // Triggered manually here, and also automatically by the backup cron in
  // src/reconciler.ts every 60 s for sandboxes whose lastBackupAt is older
  // than backupIntervalMin.
  .post('/:id/backup', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    if (sbx.state !== 'running') return c.json({ error: 'sandbox must be running to back up', state: sbx.state }, 409);
    if ((sbx as any).backupState === 'in_progress' || (sbx as any).backupState === 'pending') {
      return c.json({ error: 'backup already in flight', backup_state: (sbx as any).backupState }, 409);
    }
    // Atomic claim — the previous "read-then-write" was a race: two clients
    // POSTing /backup at the same time could both see backupState=null on
    // their read, both write 'pending', and both queue a hostCommand. The
    // RETURNING clause tells us whether THIS request was the one that won
    // the claim; if rows is empty, someone beat us to it.
    const claim = await db.execute(sqlExpr`
      UPDATE ${sandboxes}
         SET backup_state = 'pending'
       WHERE id = ${id}
         AND state = 'running'
         AND (backup_state IS NULL OR backup_state NOT IN ('pending','in_progress'))
       RETURNING id
    `);
    if ((claim as any[]).length === 0) {
      return c.json({ error: 'backup already in flight (lost race)', backup_state: 'pending' }, 409);
    }
    await db.insert(hostCommands).values({
      id: `cmd_${ulid()}`, hostId: sbx.hostId!, sandboxId: id, op: 'sandbox.backup',
      payload: { sandboxId: id }, status: 'pending',
    });
    await audit(auth, 'sandbox.backup', id, c);
    return c.json({ id, backup_state: 'pending' });
  })

  // POST /:id/restore-from-backup — re-spawn the sandbox on a fresh host
  // from its latest backup. The control plane re-picks a host via the
  // scheduler (the original host_id is preserved as prev_host_id for the
  // panel and for unwind). Useful when the original host was lost or drained.
  .post('/:id/restore-from-backup', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    const bkKey = (sbx as any).backupS3Key as string | null;
    if (!bkKey) return c.json({ error: 'no backup on this sandbox', backup_state: (sbx as any).backupState }, 409);

    // Re-pick a host. Pure scheduler call — we don't carry preference for
    // the original host because that's exactly the host we're trying to
    // route around.
    const sched = await schedule({ cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb, gpus: sbx.gpus ?? 0 });
    if (!sched) return c.json({ error: 'no capacity' }, 503);
    const [tpl] = await db.select().from(templates).where(eq(templates.id, sbx.templateId)).limit(1);
    if (!tpl) return c.json({ error: 'template missing' }, 500);

    // The OLD VM on the previous host keeps running until h2's next heartbeat
    // (≤5s) sees the row's host_id has changed and reaps via reapStaleVM.
    // In that window, /exec/files would otherwise route to the OLD internalIp
    // — caller writes data to the about-to-die VM that the new VM never sees.
    // Clear internalIp here so callers get 409 'sandbox not running' until
    // the new host-agent posts a fresh ip.
    await db.update(sandboxes).set({
      prevHostId: sbx.hostId ?? null,
      hostId: sched.hostId,
      vsockCid: sched.vsockCid,
      internalIp: null,
      state: 'restoring',
      errorMessage: null,
    }).where(eq(sandboxes.id, id));

    await db.insert(hostCommands).values({
      id: `cmd_${ulid()}`, hostId: sched.hostId, sandboxId: id, op: 'sandbox.restore_from_backup',
      payload: {
        sandboxId: id,
        s3Key:     bkKey,
        vsockCid:  sched.vsockCid,
        cpu:       sbx.cpu,
        ramMb:     sbx.ramMb,
        gpus:      sbx.gpus ?? 0,
        kernelPath: (tpl as any).kernelPath,
      },
      status: 'pending',
    });
    await audit(auth, 'sandbox.restore_from_backup', id, c);
    return c.json({ id, state: 'restoring', host_id: sched.hostId, prev_host_id: sbx.hostId });
  })

  // ── migration (cross-host) ──
  .post('/:id/migrate', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => null)) as { target_host_id?: string; keep_stopped?: boolean } | null;
    if (!body?.target_host_id) return c.json({ error: 'target_host_id required' }, 400);
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    try {
      const r = await migrateSandbox(id, { targetHostId: body.target_host_id, keepStopped: body.keep_stopped });
      await audit(auth, 'sandbox.migrate', id, c);
      return c.json(r);
    } catch (e: any) {
      return c.json({ error: e.message }, 409);
    }
  })

  // ── stop / start lifecycle (identity preserved) ──
  .post('/:id/stop', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', state: sbx.state }, 409);
    if ((sbx.metadata as any)?.pool) return c.json({ error: 'cannot stop pool VM' }, 409);

    await db.update(sandboxes).set({ state: 'stopping' }).where(eq(sandboxes.id, id));
    await db.insert(hostCommands).values({
      id: `cmd_${ulid()}`,
      hostId: sbx.hostId!,
      sandboxId: id,
      op: 'sandbox.stop',
      payload: { sandboxId: id },
      status: 'pending',
    });
    await audit(auth, 'sandbox.stop', id, c);
    return c.json({ id, state: 'stopping' });
  })
  .post('/:id/start', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    if (sbx.state !== 'stopped' && sbx.state !== 'archived') {
      return c.json({ error: 'sandbox not stopped/archived', state: sbx.state }, 409);
    }

    // If archived, queue an unarchive first; chain start after.
    // Host selection: PREFER the original host. Cross-host unarchive via S3
    // is tempting but unsafe across heterogeneous CPUs — CH's snapshot
    // captures CPUID flags, and restoring on a host with a different
    // microarchitecture fails with `CpuidCheckCompatibility`. Verified in
    // vivo (h1 ≠ h2 microarch → unarchive→start = failed-start). Fall back
    // to the scheduler ONLY if the original host is gone/unhealthy AND
    // there's an S3 key (otherwise the .tar.zst is host-local).
    if (sbx.state === 'archived') {
      let targetHostId = sbx.hostId!;
      if (sbx.archiveS3Key && sbx.hostId) {
        const [origHost] = await db.select().from(hosts).where(eq(hosts.id, sbx.hostId)).limit(1);
        const origAlive = origHost && origHost.state === 'ready'
          && origHost.lastHeartbeat
          && (Date.now() - new Date(origHost.lastHeartbeat).getTime() < 60_000);
        if (!origAlive) {
          try {
            const sched = await schedule({ cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb, gpus: sbx.gpus ?? 0 });
            if (sched) targetHostId = sched.hostId;
          } catch { /* keep original host id and let it fail loudly */ }
        }
      }
      if (targetHostId !== sbx.hostId) {
        await db.update(sandboxes).set({ hostId: targetHostId, state: 'unarchiving' }).where(eq(sandboxes.id, id));
      } else {
        await db.update(sandboxes).set({ state: 'unarchiving' }).where(eq(sandboxes.id, id));
      }
      const unCmd = `cmd_${ulid()}`;
      await db.insert(hostCommands).values({
        id: unCmd, hostId: targetHostId, sandboxId: id, op: 'sandbox.unarchive',
        payload: { sandboxId: id, s3Key: sbx.archiveS3Key ?? undefined }, status: 'pending',
      });
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        const r = await db.execute(sqlExpr`SELECT status FROM ${hostCommands} WHERE id = ${unCmd} LIMIT 1`);
        const row = (r as any[])[0];
        if (row?.status === 'done') break;
        if (row?.status === 'failed') return c.json({ error: 'unarchive failed', commandId: unCmd }, 500);
        await Bun.sleep(50);
      }
    }

    // Re-load to pick up any host_id rebind from the unarchive branch above.
    const [fresh] = await db.select().from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
    await db.update(sandboxes).set({ state: 'starting' }).where(eq(sandboxes.id, id));
    await db.insert(hostCommands).values({
      id: `cmd_${ulid()}`,
      hostId: fresh!.hostId!,
      sandboxId: id,
      op: 'sandbox.start',
      payload: { sandboxId: id },
      status: 'pending',
    });
    await audit(auth, 'sandbox.start', id, c);
    return c.json({ id, state: 'starting', host_id: fresh!.hostId });
  })

  // ── snapshots ──
  .post('/:id/snapshot', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    // Optional secret scrub flags. Default: preserve everything (fork-faithful).
    // Pass {scrub_env: [...], clear_tmp: true, clear_ssh_keys: true} to wipe
    // before the memory image is taken — useful when publishing a snapshot as
    // a shared template. Same semantics as Daytona/E2B's prepare-snapshot
    // hook; see SECURITY.md §"Fork & snapshot secret behaviour".
    const body = await c.req.json().catch(() => ({})) as {
      scrub_env?: string[]; clear_tmp?: boolean; clear_ssh_keys?: boolean;
    };
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', state: sbx.state }, 409);

    const snapId = `snap_${ulid()}`;
    const cmdId = `cmd_${ulid()}`;
    await db.insert(hostCommands).values({
      id: cmdId,
      hostId: sbx.hostId!,
      sandboxId: id,
      op: 'sandbox.snapshot',
      payload: {
        sandboxId: id, snapshotId: snapId,
        scrubEnv: body.scrub_env && body.scrub_env.length ? body.scrub_env : undefined,
        clearTmp: body.clear_tmp === true ? true : undefined,
        clearSshKeys: body.clear_ssh_keys === true ? true : undefined,
      },
      status: 'pending',
    });

    // Synchronous-ish: poll for completion (max 60s for memory snapshot)
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const [cmd] = await db.select().from(hostCommands).where(eq(hostCommands.id, cmdId)).limit(1);
      if (cmd?.status === 'done') {
        const r = (cmd.result ?? {}) as any;
        // Sign the manifest. Host-agent reports manifestHash (sha256 over the
        // snapshot dir's bytes); CP signs (sandbox_id, snapshot_id,
        // manifest_hash, size, ts) with its Ed25519 key. Stored as a JSON
        // envelope in manifest_signature so /restore can verify before booting.
        const { sign: sigSign } = await import('../snapshotSig');
        const manifestHash = String(r.manifestHash ?? '');
        const sizeBytes = r.sizeBytes ?? 0;
        const envelope = manifestHash
          ? sigSign({
              v: 1, sandbox_id: id, snapshot_id: snapId,
              manifest_hash: manifestHash, size_bytes: sizeBytes,
              ts: Math.floor(Date.now() / 1000),
            })
          : null;
        await db.insert(snapshots).values({
          id: snapId,
          sandboxId: id,
          manifestKey: r.path ?? `local://${id}/${snapId}`,
          // Store the envelope as-is — it carries ts + manifest_hash so verify()
          // can reconstruct the canonical signed payload without us threading
          // the fields through separately.
          manifestSignature: envelope ? JSON.stringify(envelope) : 'unsigned-v1',
          sizeBytes,
          uniqueBytes: r.sizeBytes ?? 0,
        });
        await audit(auth, 'sandbox.snapshot', id, c);
        return c.json({ id: snapId, sandbox_id: id, size_bytes: sizeBytes, took_ms: r.tookMs ?? 0, signed: !!envelope });
      }
      if (cmd?.status === 'failed') return c.json({ error: 'snapshot failed', detail: cmd.errorMessage }, 500);
      await Bun.sleep(50);
    }
    return c.json({ error: 'snapshot timed out' }, 504);
  })

  .get('/:id/snapshots', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx) return c.json({ error: 'not found' }, 404);
    const rows = await db.select().from(snapshots).where(eq(snapshots.sandboxId, id)).orderBy(desc(snapshots.createdAt));
    return c.json(rows);
  })

  // DELETE /v1/sandboxes/:id/snapshots/:snapId — free a snapshot's row + on-disk blob.
  // Without this, snapshots accumulated (~256MB each for a 256MB VM) on host disk
  // forever; the dashboard had no way to clean them up.
  .delete('/:id/snapshots/:snapId', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const snapId = c.req.param('snapId');
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx) return c.json({ error: 'not found' }, 404);
    const [snap] = await db.select().from(snapshots).where(and(
      eq(snapshots.id, snapId),
      eq(snapshots.sandboxId, id),
    )).limit(1);
    if (!snap) return c.json({ error: 'snapshot not found' }, 404);
    if (sbx.hostId) {
      await db.insert(hostCommands).values({
        id: `cmd_${ulid()}`,
        hostId: sbx.hostId,
        sandboxId: id,
        op: 'snapshot.delete',
        payload: { sandboxId: id, snapshotId: snapId },
        status: 'pending',
      });
    }
    await db.delete(snapshots).where(eq(snapshots.id, snapId));
    await audit(auth, 'snapshot.delete', snapId, c);
    return c.json({ id: snapId, deleted: true });
  })

  .post('/:id/restore', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = z.object({ snapshot_id: z.string().optional() }).parse(await c.req.json().catch(() => ({})));
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);

    // Find target snapshot: latest if not specified
    let snapId = body.snapshot_id;
    if (!snapId) {
      const [latest] = await db.select().from(snapshots).where(eq(snapshots.sandboxId, id)).orderBy(desc(snapshots.createdAt)).limit(1);
      if (!latest) return c.json({ error: 'no snapshot to restore' }, 404);
      snapId = latest.id;
    }
    // Verify the snapshot's signature before booting attacker-controlled state.
    // Stored as a JSON envelope { alg, kid, sig, payload_v, manifest_hash } —
    // 'unsigned-v1' is the legacy placeholder for snapshots taken before the
    // signing wire was deployed. Policy gate via DNAH_SIG_REQUIRED.
    const [snapRow] = await db.select().from(snapshots).where(eq(snapshots.id, snapId)).limit(1);
    if (snapRow) {
      const sig = String((snapRow as any).manifestSignature ?? '');
      const { verify: sigVerify, isRequired } = await import('../snapshotSig');
      const required = isRequired();
      if (sig === 'unsigned-v1') {
        if (required) return c.json({ error: 'snapshot is unsigned and DNAH_SIG_REQUIRED=1', snapshot_id: snapId }, 409);
        console.warn(`[restore] snapshot ${snapId} has no signature (DNAH_SIG_REQUIRED=0); booting anyway`);
      } else {
        try {
          const env = JSON.parse(sig) as any;
          // Reconstruct the canonical signed payload from envelope.{ts,
          // manifest_hash} + the row's sandbox_id/snapshot_id/size — these
          // are the fields sign() hashed. Drift in any of them flips the
          // verify to false, which is the whole point.
          const v = sigVerify({
            v: 1, sandbox_id: id, snapshot_id: snapId,
            manifest_hash: env.manifest_hash, size_bytes: snapRow.sizeBytes ?? 0,
            ts: env.ts,
          }, env);
          if (!v.ok) {
            if (required) return c.json({ error: 'snapshot signature invalid', detail: v.reason, snapshot_id: snapId }, 409);
            console.warn(`[restore] snapshot ${snapId} signature invalid (${v.reason}); booting anyway`);
          }
        } catch (e: any) {
          if (required) return c.json({ error: 'snapshot signature unparseable', detail: e.message }, 409);
          console.warn(`[restore] snapshot ${snapId} signature unparseable: ${e.message}`);
        }
      }
    }

    const [tpl] = await db.select().from(templates).where(eq(templates.id, sbx.templateId)).limit(1);
    if (!tpl) return c.json({ error: 'template missing' }, 500);

    await db.update(sandboxes).set({ state: 'resuming' }).where(eq(sandboxes.id, id));
    await db.insert(hostCommands).values({
      id: `cmd_${ulid()}`,
      hostId: sbx.hostId!,
      sandboxId: id,
      op: 'sandbox.restore',
      payload: { sandboxId: id, snapshotId: snapId, vsockCid: sbx.vsockCid, kernelPath: tpl.kernelPath, rootfsPath: tpl.rootfsPath },
      status: 'pending',
    });
    await audit(auth, 'sandbox.restore', id, c);
    return c.json({ id, snapshot_id: snapId, state: 'resuming' });
  })

  .post('/:id/clone', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = z.object({ snapshot_id: z.string().optional() }).parse(await c.req.json().catch(() => ({})));
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);

    let snapId = body.snapshot_id;
    if (!snapId) {
      const [latest] = await db.select().from(snapshots).where(eq(snapshots.sandboxId, id)).orderBy(desc(snapshots.createdAt)).limit(1);
      if (!latest) return c.json({ error: 'no snapshot to clone from' }, 404);
      snapId = latest.id;
    }

    // Schedule new sandbox with same shape on same host (later: any host)
    const newId = `sbx_${ulid()}`;
    const newCid = await allocVsockCid(sbx.hostId!);
    await db.insert(sandboxes).values({
      id: newId,
      orgId: auth.orgId,
      templateId: sbx.templateId,
      hostId: sbx.hostId,
      state: 'resuming',
      cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb,
      vsockCid: newCid,
      metadata: { clonedFrom: id, snapshotId: snapId },
    });
    // Bump capacity on the host
    await db.execute(sqlExpr`UPDATE ${hosts} SET cpu_allocated = cpu_allocated + ${sbx.cpu}, ram_allocated_mb = ram_allocated_mb + ${sbx.ramMb}, disk_allocated_gb = disk_allocated_gb + ${sbx.diskGb} WHERE id = ${sbx.hostId!}`);

    const [tpl2] = await db.select().from(templates).where(eq(templates.id, sbx.templateId)).limit(1);
    await db.insert(hostCommands).values({
      id: `cmd_${ulid()}`,
      hostId: sbx.hostId!,
      sandboxId: newId,
      op: 'sandbox.clone',
      payload: { sourceSandboxId: id, sandboxId: newId, snapshotId: snapId, vsockCid: newCid,
                 kernelPath: tpl2?.kernelPath, rootfsPath: tpl2?.rootfsPath },
      status: 'pending',
    });
    await audit(auth, 'sandbox.clone', newId, c);
    return c.json({ id: newId, cloned_from: id, snapshot_id: snapId, state: 'resuming' }, 201);
  })

  // POST /:id/fork — one-shot snapshot+clone: snapshot the running sandbox, immediately
  // start a new sandbox restored from that snapshot. Cube lists "event-level snapshot
  // rollback" as "coming soon"; we ship it now. Returns when the new sandbox row exists
  // (state=resuming). Caller polls /:newId until state=running.
  .post('/:id/fork', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', state: sbx.state }, 409);

    // 1. snapshot
    const snapId = `snap_${ulid()}`;
    const snapCmdId = `cmd_${ulid()}`;
    await db.insert(hostCommands).values({
      id: snapCmdId, hostId: sbx.hostId!, sandboxId: id, op: 'sandbox.snapshot',
      payload: { sandboxId: id, snapshotId: snapId }, status: 'pending',
    });
    const deadline = Date.now() + 60_000;
    let snapResult: any = null;
    while (Date.now() < deadline) {
      const [cmd] = await db.select().from(hostCommands).where(eq(hostCommands.id, snapCmdId)).limit(1);
      if (cmd?.status === 'done') { snapResult = cmd.result ?? {}; break; }
      if (cmd?.status === 'failed') return c.json({ error: 'fork snapshot failed', detail: cmd.errorMessage }, 500);
      await Bun.sleep(25);
    }
    if (!snapResult) return c.json({ error: 'fork snapshot timed out' }, 504);
    // Sign the fork's source-snapshot manifest too — the resulting clone
    // boots from this snapshot, so the same supply-chain protection applies.
    const { sign: sigSign2 } = await import('../snapshotSig');
    const fmh = String(snapResult.manifestHash ?? '');
    const fenv = fmh ? sigSign2({
      v: 1, sandbox_id: id, snapshot_id: snapId,
      manifest_hash: fmh, size_bytes: snapResult.sizeBytes ?? 0,
      ts: Math.floor(Date.now() / 1000),
    }) : null;
    await db.insert(snapshots).values({
      id: snapId, sandboxId: id,
      manifestKey: snapResult.path ?? `local://${id}/${snapId}`,
      manifestSignature: fenv ? JSON.stringify(fenv) : 'unsigned-v1',
      sizeBytes: snapResult.sizeBytes ?? 0,
      uniqueBytes: snapResult.sizeBytes ?? 0,
    });

    // 2. clone into a new sandbox (same shape, same host for now)
    const newId = `sbx_${ulid()}`;
    const newCid = await allocVsockCid(sbx.hostId!);
    await db.insert(sandboxes).values({
      id: newId, orgId: auth.orgId, templateId: sbx.templateId, hostId: sbx.hostId,
      state: 'resuming', cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb, vsockCid: newCid,
      // Lineage as a first-class column so the panel can render the tree
      // without having to grep through metadata blobs.
      forkedFromId: id,
      language: sbx.language ?? null,
      envVars: (sbx as any).envVars ?? {},
      lastActivityAt: new Date(),
      metadata: { forkedFrom: id, snapshotId: snapId },
    });
    await db.execute(sqlExpr`UPDATE ${hosts} SET cpu_allocated = cpu_allocated + ${sbx.cpu}, ram_allocated_mb = ram_allocated_mb + ${sbx.ramMb}, disk_allocated_gb = disk_allocated_gb + ${sbx.diskGb} WHERE id = ${sbx.hostId!}`);
    const [tpl3] = await db.select().from(templates).where(eq(templates.id, sbx.templateId)).limit(1);
    await db.insert(hostCommands).values({
      id: `cmd_${ulid()}`, hostId: sbx.hostId!, sandboxId: newId, op: 'sandbox.clone',
      payload: { sourceSandboxId: id, sandboxId: newId, snapshotId: snapId, vsockCid: newCid,
                 kernelPath: tpl3?.kernelPath, rootfsPath: tpl3?.rootfsPath },
      status: 'pending',
    });
    await audit(auth, 'sandbox.fork', newId, c);
    return c.json({ id: newId, forked_from: id, snapshot_id: snapId, state: 'resuming',
                    snapshot_size_bytes: snapResult.sizeBytes ?? 0, snapshot_took_ms: snapResult.tookMs ?? 0 }, 201);
  })

  // POST /:id/run-code — code-interpreter convenience. Pipes source to `python3 -c`
  // (or `node -e`, or `bash -c`) via exec. Returns { stdout, stderr, exit_code, duration_ms }.
  // Match for Cube's pre-baked code-interpreter template — works on any template that has
  // the interpreter installed (dnah-base ships python3/bash; node optional).
  .post('/:id/run-code', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = z.object({
      code: z.string().min(1).max(1024 * 1024), // up to 1 MiB inline
      // `lang` is optional — if omitted, we use whatever the sandbox was
      // created with (Daytona parity). Default fallback is python.
      lang: z.enum(['python', 'bash', 'node', 'sh']).optional(),
      timeout_ms: z.number().int().min(100).max(300000).default(30000),
    }).parse(await c.req.json());
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', state: sbx.state }, 409);
    if (!sbx.internalIp) return c.json({ error: 'no internal ip' }, 409);

    const lang = body.lang ?? (sbx as any).language ?? 'python';
    // Inject sandbox.envVars via `env K=V ...` regardless of language so we
    // don't depend on the guest's shell sourcing /etc/environment.
    //
    // Inputs land as argv (no shell), so classic K='; rm -rf /' injection
    // does NOT apply. Two narrower issues we still defend against:
    //   1. env(1) treats leading `-` on `K=V` args as flags (e.g. `--null`,
    //      `-i`). Use the GNU `--` end-of-options sentinel so any user value
    //      is treated as positional.
    //   2. A key containing `=`, whitespace, or starting with a digit would
    //      be silently dropped or misparsed by env. Validate on insert
    //      semantics here too — reject the whole call rather than guess.
    const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
    const envArgs: string[] = [];
    const ev = (sbx as any).envVars as Record<string, string> | undefined;
    if (ev && Object.keys(ev).length) {
      envArgs.push('env', '--');
      for (const [k, v] of Object.entries(ev)) {
        if (!ENV_KEY_RE.test(k)) return c.json({ error: `invalid env var key: ${k}` }, 400);
        if (typeof v !== 'string')  return c.json({ error: `invalid env var value for ${k}` }, 400);
        envArgs.push(`${k}=${v}`);
      }
    }
    const cmd = lang === 'python' ? [...envArgs, 'python3', '-c', body.code]
              : lang === 'node'   ? [...envArgs, 'node', '-e', body.code]
              :                     [...envArgs, 'bash', '-c', body.code];
    const t0 = Date.now();
    const result = await execInvmRetry(sbx.id, cmd, body.timeout_ms);
    if (!result) {
      const duration_ms = Date.now() - t0;
      return c.json({
        stdout: '', stderr: '', exit_code: -1, duration_ms, lang,
        error: 'exec failed',
      }, 502);
    }
    const duration_ms = Date.now() - t0;
    // Bump last_activity_at — feeds the autostop reaper. Daytona's autostop
    // ignores background traffic; we count any user-driven exec / run-code.
    db.execute(sqlExpr`UPDATE ${sandboxes} SET last_activity_at = NOW() WHERE id = ${id}`).catch(() => {});
    fireForget('audit', audit(auth, 'sandbox.run_code', id, c));
    return c.json({
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      exit_code: result.exit_code ?? (result.ok ? 0 : 1),
      duration_ms,
      lang,
    });
  })

  // POST /:id/pause — alias for /stop. E2B SDK calls this; matches Cube's naming.
  .post('/:id/pause', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', state: sbx.state }, 409);
    if ((sbx.metadata as any)?.pool) return c.json({ error: 'cannot pause pool VM' }, 409);
    await db.update(sandboxes).set({ state: 'stopping' }).where(eq(sandboxes.id, id));
    await db.insert(hostCommands).values({
      id: `cmd_${ulid()}`, hostId: sbx.hostId!, sandboxId: id, op: 'sandbox.stop',
      payload: { sandboxId: id }, status: 'pending',
    });
    await audit(auth, 'sandbox.pause', id, c);
    return c.json({ id, state: 'stopping' });
  })

  // POST /:id/resume — alias for /start. E2B SDK calls this.
  .post('/:id/resume', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    if (sbx.state !== 'stopped' && sbx.state !== 'archived') {
      return c.json({ error: 'sandbox not paused/archived', state: sbx.state }, 409);
    }
    if (sbx.state === 'archived') {
      // Same cross-host logic as /start above — re-pick a host via the
      // scheduler when the archive lives in S3, fall back to the original
      // when it's local-only.
      let targetHostId = sbx.hostId!;
      if (sbx.archiveS3Key) {
        try {
          const sched = await schedule({ cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb, gpus: sbx.gpus ?? 0 });
          if (sched) targetHostId = sched.hostId;
        } catch {}
        if (targetHostId !== sbx.hostId) {
          await db.update(sandboxes).set({ hostId: targetHostId, state: 'unarchiving' }).where(eq(sandboxes.id, id));
        } else {
          await db.update(sandboxes).set({ state: 'unarchiving' }).where(eq(sandboxes.id, id));
        }
      } else {
        await db.update(sandboxes).set({ state: 'unarchiving' }).where(eq(sandboxes.id, id));
      }
      const unCmd = `cmd_${ulid()}`;
      await db.insert(hostCommands).values({
        id: unCmd, hostId: targetHostId, sandboxId: id, op: 'sandbox.unarchive',
        payload: { sandboxId: id, s3Key: sbx.archiveS3Key ?? undefined }, status: 'pending',
      });
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        const r = await db.execute(sqlExpr`SELECT status FROM ${hostCommands} WHERE id = ${unCmd} LIMIT 1`);
        const row = (r as any[])[0];
        if (row?.status === 'done') break;
        if (row?.status === 'failed') return c.json({ error: 'unarchive failed' }, 500);
        await Bun.sleep(50);
      }
    }
    const [fresh] = await db.select().from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
    await db.update(sandboxes).set({ state: 'starting' }).where(eq(sandboxes.id, id));
    await db.insert(hostCommands).values({
      id: `cmd_${ulid()}`, hostId: fresh!.hostId!, sandboxId: id, op: 'sandbox.start',
      payload: { sandboxId: id }, status: 'pending',
    });
    await audit(auth, 'sandbox.resume', id, c);
    return c.json({ id, state: 'starting', host_id: fresh!.hostId });
  })

  // POST /:id/egress-policy — per-sandbox outbound network policy. Translates to
  // nftables rules on the sandbox's TAP via the host-agent command queue. Same
  // threat coverage as CubeVS's eBPF egress filter.
  //
  // Body shape:
  //   { "mode": "allow", "cidrs": ["169.254.169.254/32", "10.0.0.0/8"] }
  //       → block those CIDRs, allow everything else (default-allow)
  //   { "mode": "deny",  "cidrs": ["1.1.1.1/32", "8.8.8.8/32"] }
  //       → only those CIDRs, block everything else (default-deny)
  //   { "mode": "deny",  "cidrs": ["0.0.0.0/0"] }  → kill all egress
  .post('/:id/egress-policy', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = z.object({
      mode: z.enum(['allow', 'deny']),
      cidrs: z.array(z.string()).default([]),
    }).parse(await c.req.json());
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', state: sbx.state }, 409);

    const cmdId = `cmd_${ulid()}`;
    await db.insert(hostCommands).values({
      id: cmdId, hostId: sbx.hostId!, sandboxId: id,
      op: 'sandbox.egress_policy',
      payload: { sandboxId: id, mode: body.mode, cidrs: body.cidrs },
      status: 'pending',
    });
    // Wait briefly for host-agent to apply — nftables ops are fast (<50 ms).
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const [cmd] = await db.select().from(hostCommands).where(eq(hostCommands.id, cmdId)).limit(1);
      if (cmd?.status === 'done') {
        // Persist on the sandbox row so callers can read it back.
        const meta = (sbx.metadata ?? {}) as any;
        meta.egress = { mode: body.mode, cidrs: body.cidrs, applied_at: new Date().toISOString() };
        await db.update(sandboxes).set({ metadata: meta }).where(eq(sandboxes.id, id));
        await audit(auth, 'sandbox.egress_policy', id, c);
        return c.json({ ok: true, mode: body.mode, cidrs: body.cidrs });
      }
      if (cmd?.status === 'failed') return c.json({ error: 'apply failed', detail: cmd.errorMessage }, 500);
      await Bun.sleep(25);
    }
    return c.json({ error: 'apply timed out' }, 504);
  })

  .post('/:id/expose', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = z.object({
      port: z.number().int().min(1).max(65535),
      // Default: HMAC-gated public link. public:true → no token required.
      public: z.boolean().default(false),
      ttl_seconds: z.number().int().positive().max(31536000).optional(),
    }).parse(await c.req.json());

    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running' }, 409);

    // Add port to exposed_ports
    const ports = sbx.exposedPorts ?? [];
    if (!ports.includes(body.port)) {
      ports.push(body.port);
      await db.update(sandboxes).set({ exposedPorts: ports }).where(eq(sandboxes.id, id));
    }

    const shortId = id.replace(/^sbx_/, '').toLowerCase();
    // Stable, host-independent URL: <port>-<sbxid>.<sbx-domain>. The CP gateway
    // (sandboxProxy.ts) looks the sandbox up by shortId and forwards to whichever
    // host currently owns it — sandboxes can migrate between hosts mid-session
    // without changing the URL, and clients only ever see one hostname pattern.
    // Falls back to <host_ip>.nip.io when DNAH_SBX_DOMAIN is unset (single-box dev).
    const sbxDomain = (process.env.DNAH_SBX_DOMAIN ?? '').toLowerCase().replace(/^\.+|\.+$/g, '');
    const edgePort = parseInt(process.env.EDGE_PORT ?? '443');
    const isStdPort = edgePort === 443 || edgePort === 80;
    const portSuffix = isStdPort ? '' : `:${edgePort}`;
    const scheme = edgePort === 80 ? 'http' : 'https';

    let token: string | undefined;
    let url: string;
    if (sbxDomain) {
      url = `${scheme}://${body.port}-${shortId}.${sbxDomain}${portSuffix}/`;
    } else {
      const publicHost = process.env.PUBLIC_HOST_IP ?? '127.0.0.1';
      url = `http://${body.port}-${shortId}.${publicHost}.nip.io${portSuffix}/`;
    }
    // Per-(sandbox,port) generation counter. Bumped on revoke so prior tokens
    // (which carry the old generation in their HMAC payload) verify-fail.
    // Re-expose on a previously-revoked port picks up at the post-revoke
    // generation, NOT 0 — otherwise the leaked old token (g=0) would silently
    // re-validate against the new exposure.
    const meta = (sbx.metadata ?? {}) as any;
    meta.exposures = meta.exposures ?? {};
    const prev = meta.exposures[String(body.port)] ?? {};
    const revokedGen = meta.revoked_generations?.[String(body.port)] ?? 0;
    const generation = Math.max(prev.generation ?? 0, revokedGen);
    if (!body.public) {
      token = await mintHmacToken(id, body.port, body.ttl_seconds ?? 86400, generation);
      url = `${url}?t=${token}`;
    }
    meta.exposures[String(body.port)] = { public: body.public, has_token: !body.public, generation };
    await db.update(sandboxes).set({ metadata: meta }).where(eq(sandboxes.id, id));

    await audit(auth, 'sandbox.expose', id, c);
    return c.json({ url, port: body.port, sandbox_id: id, token, public: body.public });
  })

  // Revoke a previously-exposed port. Removes the port from exposed_ports + removes
  // any HMAC token config. Rotates the edge-proxy HMAC secret for the org if requested
  // (?rotate=true) — that invalidates ALL outstanding tokens for that org.
  .delete('/:id/expose/:port', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const port = parseInt(c.req.param('port'));
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    const ports = (sbx.exposedPorts ?? []).filter((p: number) => p !== port);
    const meta = (sbx.metadata ?? {}) as any;
    // Bump the generation BEFORE deleting so a future re-expose carries the
    // incremented value forward — that's how we make leaked tokens 401 even
    // after the user re-exposes the same port. Stash it in a sibling
    // structure so the metadata.exposures lookup-by-port still finds it.
    meta.revoked_generations = meta.revoked_generations ?? {};
    const prevGen = meta.exposures?.[String(port)]?.generation ?? 0;
    meta.revoked_generations[String(port)] = prevGen + 1;
    if (meta.exposures) delete meta.exposures[String(port)];
    await db.update(sandboxes).set({ exposedPorts: ports, metadata: meta }).where(eq(sandboxes.id, id));
    await audit(auth, 'sandbox.unexpose', id, c);
    return c.json({ ok: true, id, port, remaining: ports });
  })

  // POST /:id/expose/revoke  { token }
  // Mark a specific HMAC token as revoked without tearing down the whole port
  // exposure. Useful when a token leaks but other clients are still using
  // their own valid tokens against the same port. Edge proxy checks the
  // token_revocations table on every request and 404s revoked ones.
  .post('/:id/expose/revoke', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = z.object({ token: z.string().min(8), reason: z.string().max(200).optional() }).parse(await c.req.json());
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    // The token's payload includes the sandbox id — verify the caller is
    // authorised to revoke a token bound to this sandbox.
    try {
      const parts = body.token.split('.');
      if (parts.length !== 2) return c.json({ error: 'malformed token' }, 400);
      const payload = JSON.parse(atob(parts[0].replace(/-/g, '+').replace(/_/g, '/').padEnd(parts[0].length + (4 - parts[0].length % 4) % 4, '=')));
      if (payload.s !== id) return c.json({ error: 'token does not belong to sandbox' }, 403);
    } catch { return c.json({ error: 'malformed token' }, 400); }
    const { tokenRevocations } = await import('../db/schema');
    await db.insert(tokenRevocations)
      .values({ token: body.token, reason: body.reason ?? null })
      .onConflictDoNothing();
    await audit(auth, 'sandbox.revoke_token', id, c);
    return c.json({ ok: true });
  })

  .delete('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      // Super-admin via SESSION (cookie / dashboard) scopes to active org —
    // a logged-in operator browsing as themselves should see what their
    // current org sees, not every org's data. ADMIN_TOKEN bearer still
    // bypasses (ops scripts / SDK need cross-org access).
    (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);

    await db.insert(hostCommands).values({
      id: `cmd_${ulid()}`,
      hostId: sbx.hostId!,
      sandboxId: id,
      op: 'sandbox.delete',
      payload: { sandboxId: id, vsockCid: sbx.vsockCid },
      status: 'pending',
    });
    await db.update(sandboxes).set({ state: 'stopping' }).where(eq(sandboxes.id, id));
    await audit(auth, 'sandbox.delete', id, c);
    fireForget('emitDelete', emitDelete(sbx.orgId, id, sbx.cpu, sbx.ramMb));
    import('../webhookEmitter').then(({ fireWebhook }) => fireWebhook(sbx.orgId, 'sandbox.deleted', {
      sandbox_id: id, host_id: sbx.hostId,
    })).catch(() => {});
    return c.json({ id, state: 'stopping' });
  })

  // Sweep all failed-start rows in the caller's org. They never had IPs
  // allocated and can't be revived, so we skip the host-agent delete cmd
  // and mark them deleted directly. Surfaced as a "Clear failed" button
  // in the dashboard so users can clean stuck pool overflow without
  // clicking through 50 individual delete confirmations.
  .post('/sweep-failed', async (c) => {
    const auth = c.get('auth');
    const where = auth.role === 'admin'
      ? sqlExpr`state = 'failed-start' AND deleted_at IS NULL`
      : sqlExpr`state = 'failed-start' AND deleted_at IS NULL AND org_id = ${auth.orgId}`;
    const r = await db.execute(sqlExpr`
      UPDATE sandboxes SET deleted_at = NOW(), state = 'deleted'
       WHERE ${where}
      RETURNING id
    `) as any;
    const ids = (Array.isArray(r) ? r : r.rows ?? []).map((x: any) => x.id);
    await audit(auth, 'sandbox.sweep_failed', `count=${ids.length}`, c);
    return c.json({ ok: true, swept: ids.length, ids });
  });

async function audit(auth: AuthCtx, action: string, resourceId: string, c: any) {
  await db.insert(auditEvents).values({
    id: `aud_${ulid()}`,
    orgId: auth.orgId,
    apiKeyId: auth.apiKeyId,
    action,
    resourceType: 'sandbox',
    resourceId,
    ip: c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'local',
  });
}
