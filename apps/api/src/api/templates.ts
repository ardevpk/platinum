import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client';
import { templates, sandboxes, hostCommands, snapshots } from '../db/schema';
import { ulid } from 'ulid';
import { desc, eq, and, sql as sqlExpr } from 'drizzle-orm';
import type { AuthCtx } from '../auth';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

// Per-org limits for customer-built templates. Admins are unbounded.
// MAX_PER_ORG counts only non-deleted, non-deprecated templates owned by the org.
// MAX_SIZE_MB caps the on-disk ext4 image — keeps a single tenant from blowing up
// host disk. Admins build the cluster-wide images (dnah-base, kortix-computer)
// without these limits.
const ORG_MAX_TEMPLATES_DEFAULT = parseInt(process.env.DNAH_ORG_MAX_TEMPLATES ?? '10');
const ORG_MAX_SIZE_MB           = parseInt(process.env.DNAH_ORG_MAX_TEMPLATE_MB ?? '8192');

const CreateBody = z.object({
  name: z.string(),
  version: z.string().default('1.0.0'),
  kernelPath: z.string(),
  rootfsPath: z.string(),
  defaultCpu: z.number().int().default(1),
  defaultRamMb: z.number().int().default(512),
  defaultDiskGb: z.number().int().default(2),
  // Optional — auto-computed from rootfsPath if absent. Letting callers supply it
  // lets them assert "I know exactly what rootfs you should be registering".
  contentHash: z.string().optional(),
  // Region pin: null = anywhere. The on-disk rootfs is host-local (v1) so a
  // template registered with region='fr-par' can only be spawned on hosts in
  // fr-par. Cross-region distribution would need image push to an S3 layer
  // we can pull from anywhere — out of scope for v1.
  region: z.string().min(1).max(64).optional(),
});

// Compute SHA-256 of a file by streaming chunks. Used to fingerprint rootfs
// images so callers can verify a template is byte-identical to what they expect.
async function fileSha256(path: string): Promise<string | null> {
  try {
    const fh = await open(path, 'r');
    const hasher = createHash('sha256');
    const buf = new Uint8Array(1024 * 1024);   // 1 MiB chunks
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hasher.update(buf.subarray(0, bytesRead));
    }
    await fh.close();
    return hasher.digest('hex');
  } catch { return null; }   // file missing / unreadable — leave content_hash null
}

export const templatesRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .get('/', async (c) => {
    const auth = c.get('auth');
    const limit  = Math.min(Math.max(parseInt(c.req.query('limit')  ?? '50'), 1), 200);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0'), 0);
    const paginated = c.req.query('paginated') === 'true';
    // Org users see: their own templates + global templates (org_id IS NULL).
    // Cookie-session super-admins use the same view (so dashboard org switch
    // actually changes the list); only bare ADMIN_TOKEN can opt into cross-org.
    const adminCrossOrg = auth.role === 'admin' && !auth.sessionId && c.req.query('org_id') === '*';
    const where = adminCrossOrg
      ? sqlExpr`true`
      : sqlExpr`(org_id = ${auth.orgId} OR org_id IS NULL)`;
    const rows = await db.select().from(templates).where(where).orderBy(desc(templates.createdAt)).limit(limit).offset(offset);
    if (!paginated) return c.json(rows);
    const r = await db.execute(sqlExpr`SELECT count(*)::int AS count FROM templates WHERE ${where}`);
    const total = Number((r as any[])[0]?.count ?? 0);
    return c.json({ rows, total, offset, limit, has_more: offset + rows.length < total });
  })
  .post('/', async (c) => {
    const auth = c.get('auth');
    if (auth.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const body = CreateBody.parse(await c.req.json());
    // Floating-tag rejection — same posture as Daytona. A template tagged
    // 'latest'/'lts'/'stable' is a future bug; require an explicit pinned
    // version so a rebuild today won't surprise yesterday's deployment.
    const FLOATING = new Set(['latest', 'lts', 'stable', 'main', 'master', 'edge', 'rolling']);
    if (FLOATING.has(body.version.toLowerCase())) {
      return c.json({
        error: 'floating version not allowed — pin a specific version like "1.0.0"',
        rejected: body.version,
      }, 400);
    }
    const id = `tpl_${ulid()}`;
    // Auto-compute content_hash if caller didn't supply one. If they did, verify it
    // matches the actual file — protects against accidentally registering a different
    // rootfs under the same hash.
    const actualHash = await fileSha256(body.rootfsPath);
    if (body.contentHash && actualHash && body.contentHash !== actualHash) {
      return c.json({ error: 'contentHash mismatch', expected: body.contentHash, actual: actualHash }, 400);
    }
    await db.insert(templates).values({
      id, name: body.name, version: body.version,
      kernelPath: body.kernelPath, rootfsPath: body.rootfsPath,
      defaultCpu: body.defaultCpu, defaultRamMb: body.defaultRamMb, defaultDiskGb: body.defaultDiskGb,
      state: 'ready',
      region: body.region ?? null,
      contentHash: body.contentHash ?? actualHash ?? null,
    }).onConflictDoUpdate({ target: templates.id, set: { state: 'ready' } });
    return c.json({ id, name: body.name, content_hash: body.contentHash ?? actualHash }, 201);
  })
  // Build a template from a Docker / OCI image. The control plane inserts a
  // template row with state='building', queues a host_commands entry for the
  // host-agent, and returns 202 with the template id. The host-agent runs
  // template-from-docker.sh (which already exists), then posts back state='ready'
  // (or 'failed' + buildLogs) via the standard commands/complete pipe.
  //
  //   POST /v1/templates/from-image
  //   { name, image, entrypoint?, version?, default_cpu?, default_ram_mb?, default_disk_gb?, size_mb? }
  //
  //   - image: "python:3.13-slim" or "ubuntu:22.04@sha256:..." — must be pinned.
  //   - entrypoint: optional. "sleep infinity" by default. The image's CMD/ENTRYPOINT
  //     is auto-discovered if entrypoint is omitted (see template-from-docker.sh).
  .post('/from-image', async (c) => {
    const auth = c.get('auth');
    const body = z.object({
      name:           z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/, 'lowercase + . _ - only'),
      image:          z.string().min(1).max(256),
      entrypoint:     z.string().optional(),
      version:        z.string().default('1.0.0'),
      default_cpu:    z.number().int().min(1).max(16).default(1),
      default_ram_mb: z.number().int().min(128).max(32768).default(512),
      default_disk_gb:z.number().int().min(1).max(100).default(2),
      size_mb:        z.number().int().min(128).max(20480).default(1024),
      // Region pin. If set, the build runs on a host in that region and the
      // resulting template is region-scoped (since the rootfs is host-local).
      region:         z.string().min(1).max(64).optional(),
    }).parse(await c.req.json());

    // Per-org caps for non-admin callers. Admins build the global images
    // (dnah-base, kortix-computer) and aren't bounded.
    if (auth.role !== 'admin') {
      if (body.size_mb > ORG_MAX_SIZE_MB) {
        return c.json({ error: `size_mb exceeds per-org cap of ${ORG_MAX_SIZE_MB} MB`, max_size_mb: ORG_MAX_SIZE_MB }, 400);
      }
      const r = await db.execute(sqlExpr`
        SELECT count(*)::int AS count FROM templates
         WHERE org_id = ${auth.orgId}
           AND state IN ('ready', 'building')`) as any[];
      const used = Number(r[0]?.count ?? 0);
      if (used >= ORG_MAX_TEMPLATES_DEFAULT) {
        return c.json({
          error: `org template quota reached (${used}/${ORG_MAX_TEMPLATES_DEFAULT}); delete an existing template first`,
          quota: ORG_MAX_TEMPLATES_DEFAULT, used,
        }, 429);
      }
      // Org users can't squat global names. dnah-base / kortix-computer are admin.
      const [collision] = await db.select().from(templates).where(eq(templates.name, body.name)).limit(1);
      if (collision) {
        return c.json({ error: `template name "${body.name}" already exists`, existing_id: collision.id }, 409);
      }
    }

    // Floating-tag rejection on both the version AND the image tag. Docker
    // images tagged :latest produce unreproducible builds — reject them here so
    // the user gets a clear error instead of a surprising rebuild later.
    const FLOATING = new Set(['latest', 'lts', 'stable', 'main', 'master', 'edge', 'rolling']);
    if (FLOATING.has(body.version.toLowerCase())) {
      return c.json({ error: 'pin a version like "1.0.0"', rejected: body.version }, 400);
    }
    const tagPart = body.image.includes('@sha256:') ? null : body.image.split(':')[1];
    if (tagPart && FLOATING.has(tagPart.toLowerCase())) {
      return c.json({
        error: 'image tag must be pinned (no :latest, :lts, :stable). Use an explicit version or @sha256:...',
        rejected: body.image,
      }, 400);
    }

    // Pick a host with a recent heartbeat to run the build on. Build is heavy
    // (podman pull + rootfs extract); we just need any healthy host. If the
    // caller pinned a region, only consider hosts in it — the on-disk rootfs
    // is host-local and the resulting template is region-scoped.
    const buildHost = body.region
      ? await db.execute(sqlExpr`
          SELECT id, region FROM hosts
           WHERE state = 'ready' AND region = ${body.region}
             AND last_heartbeat > NOW() - INTERVAL '60 seconds'
           ORDER BY last_heartbeat DESC LIMIT 1`)
      : await db.execute(sqlExpr`
          SELECT id, region FROM hosts
           WHERE state = 'ready'
             AND last_heartbeat > NOW() - INTERVAL '60 seconds'
           ORDER BY last_heartbeat DESC LIMIT 1`);
    const host = (buildHost as any[])[0];
    if (!host) return c.json({ error: 'no healthy host available for build', region: body.region ?? null }, 503);

    const tplId = `tpl_${ulid()}`;
    // Org-scoped templates land under org-prefixed dirs so two orgs can't
    // collide on the same template name. Admin/global templates keep the flat
    // /var/dnah/data/templates/<name>/ layout for backwards compat.
    const tplDirName = auth.role === 'admin' ? body.name : `${auth.orgId}__${body.name}`;
    const expectedRootfs = `/var/dnah/data/templates/${tplDirName}/rootfs.ext4`;
    const expectedKernel = '/var/dnah/data/templates/_kernel/vmlinux';

    await db.insert(templates).values({
      id: tplId,
      orgId: auth.role === 'admin' ? null : auth.orgId,  // admin builds = global
      name: body.name,
      version: body.version,
      // Persist the build host's region (or whatever the caller asked for —
      // they're identical here because we filtered the host pick on it).
      region: body.region ?? host.region ?? null,
      kernelPath: expectedKernel,
      rootfsPath: expectedRootfs,
      defaultCpu: body.default_cpu,
      defaultRamMb: body.default_ram_mb,
      defaultDiskGb: body.default_disk_gb,
      state: 'building',
      image: body.image,
      entrypoint: body.entrypoint ?? null,
      buildLogs: '',
    });

    await db.insert(hostCommands).values({
      id: `cmd_${ulid()}`,
      hostId: host.id,
      sandboxId: null,
      op: 'template.build_from_image',
      payload: {
        templateId: tplId,
        // templateName here = the on-disk dir name (under /var/dnah/data/templates/),
        // which is org-prefixed for non-admin builds to avoid name collisions.
        templateName: tplDirName,
        image: body.image,
        entrypoint: body.entrypoint ?? null,
        sizeMb: body.size_mb,
        rootfsPath: expectedRootfs,
      },
      status: 'pending',
    });

    return c.json({
      id: tplId,
      name: body.name,
      image: body.image,
      state: 'building',
      message: 'build queued — poll GET /v1/templates to see state=ready (or state=failed with build_logs)',
    }, 202);
  })

  // POST /v1/templates/from-spec — declarative build, Daytona / E2B parity.
  //
  // Body:
  //   {
  //     name, version?, base_image,
  //     steps: [
  //       { op: "env",      key, value },
  //       { op: "workdir",  path },
  //       { op: "user",     user },
  //       { op: "run",      cmd },                // RUN <cmd>
  //       { op: "pip",      packages: [...] },    // RUN pip install --no-cache-dir ...
  //       { op: "npm",      packages: [...] },    // RUN npm install -g ...
  //       { op: "apt",      packages: [...] },    // RUN apt-get update && apt-get install -y ...
  //       { op: "copy",     content_b64, dst, mode? }, // small inline files; large copies → use file upload
  //     ],
  //     entrypoint?, ready_cmd?,
  //     default_cpu?, default_ram_mb?, default_disk_gb?, size_mb?
  //   }
  //
  // host-agent picks up op = "template.build_from_spec", writes the Dockerfile,
  // runs `podman build`, then funnels the resulting local image through the
  // existing template-from-docker.sh script.
  .post('/from-spec', async (c) => {
    const auth = c.get('auth');
    const body = z.object({
      name:           z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/),
      version:        z.string().default('1.0.0'),
      base_image:     z.string().min(1).max(256),
      steps:          z.array(z.record(z.unknown())).default([]),
      entrypoint:     z.string().optional(),
      ready_cmd:      z.string().optional(),
      default_cpu:    z.number().int().min(1).max(16).default(1),
      default_ram_mb: z.number().int().min(128).max(32768).default(512),
      default_disk_gb:z.number().int().min(1).max(100).default(2),
      size_mb:        z.number().int().min(128).max(20480).default(1024),
      // Region pin (same semantics as /from-image).
      region:         z.string().min(1).max(64).optional(),
    }).parse(await c.req.json());

    if (auth.role !== 'admin') {
      if (body.size_mb > ORG_MAX_SIZE_MB) return c.json({ error: `size_mb exceeds per-org cap of ${ORG_MAX_SIZE_MB} MB`, max_size_mb: ORG_MAX_SIZE_MB }, 400);
      const r = await db.execute(sqlExpr`SELECT count(*)::int AS count FROM templates WHERE org_id = ${auth.orgId} AND state IN ('ready','building')`) as any[];
      const used = Number(r[0]?.count ?? 0);
      if (used >= ORG_MAX_TEMPLATES_DEFAULT) return c.json({ error: `org template quota reached (${used}/${ORG_MAX_TEMPLATES_DEFAULT})`, quota: ORG_MAX_TEMPLATES_DEFAULT, used }, 429);
      const [collision] = await db.select().from(templates).where(eq(templates.name, body.name)).limit(1);
      if (collision) return c.json({ error: `template name "${body.name}" already exists`, existing_id: collision.id }, 409);
    }

    const FLOATING = new Set(['latest', 'lts', 'stable', 'main', 'master', 'edge', 'rolling']);
    if (FLOATING.has(body.version.toLowerCase())) return c.json({ error: 'pin a version' }, 400);
    const tagPart = body.base_image.includes('@sha256:') ? null : body.base_image.split(':')[1];
    if (tagPart && FLOATING.has(tagPart.toLowerCase())) return c.json({ error: 'pin base_image tag' }, 400);

    const buildHost = body.region
      ? await db.execute(sqlExpr`
          SELECT id, region FROM hosts WHERE state='ready' AND region = ${body.region}
            AND last_heartbeat > NOW() - INTERVAL '60 seconds' ORDER BY last_heartbeat DESC LIMIT 1`)
      : await db.execute(sqlExpr`
          SELECT id, region FROM hosts WHERE state='ready' AND last_heartbeat > NOW() - INTERVAL '60 seconds'
           ORDER BY last_heartbeat DESC LIMIT 1`);
    const host = (buildHost as any[])[0];
    if (!host) return c.json({ error: 'no healthy host', region: body.region ?? null }, 503);

    const tplId = `tpl_${ulid()}`;
    const tplDirName = auth.role === 'admin' ? body.name : `${auth.orgId}__${body.name}`;
    const rootfsPath = `/var/dnah/data/templates/${tplDirName}/rootfs.ext4`;
    await db.insert(templates).values({
      id: tplId,
      orgId: auth.role === 'admin' ? null : auth.orgId,
      name: body.name, version: body.version,
      region: body.region ?? host.region ?? null,
      kernelPath: '/var/dnah/data/templates/_kernel/vmlinux',
      rootfsPath,
      defaultCpu: body.default_cpu, defaultRamMb: body.default_ram_mb, defaultDiskGb: body.default_disk_gb,
      state: 'building',
      image: body.base_image,
      entrypoint: body.entrypoint ?? null,
      readyCmd: body.ready_cmd ?? null,
      buildSpec: body as unknown,
      buildLogs: '',
    });
    await db.insert(hostCommands).values({
      id: `cmd_${ulid()}`, hostId: host.id, sandboxId: null,
      op: 'template.build_from_spec',
      payload: {
        templateId: tplId, templateName: tplDirName,
        baseImage: body.base_image, steps: body.steps,
        entrypoint: body.entrypoint ?? null, readyCmd: body.ready_cmd ?? null,
        sizeMb: body.size_mb, rootfsPath,
      },
      status: 'pending',
    });
    return c.json({
      id: tplId, name: body.name, base_image: body.base_image, steps: body.steps.length, state: 'building',
      message: 'build queued — poll GET /v1/templates for state=ready/failed',
    }, 202);
  })

  // PATCH /v1/templates/:id  — edit defaults, version, ready_cmd, entrypoint.
  // The image + rootfs are immutable (would require a rebuild). Org users can
  // only edit their own templates; admins can edit anything (including globals).
  .patch('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = z.object({
      version:        z.string().min(1).max(64).optional(),
      default_cpu:    z.number().int().min(1).max(16).optional(),
      default_ram_mb: z.number().int().min(128).max(32768).optional(),
      default_disk_gb:z.number().int().min(1).max(100).optional(),
      ready_cmd:      z.string().nullable().optional(),
      entrypoint:     z.string().nullable().optional(),
    }).parse(await c.req.json());
    const [tpl] = await db.select().from(templates).where(eq(templates.id, id)).limit(1);
    if (!tpl) return c.json({ error: 'not found' }, 404);
    if (auth.role !== 'admin' && tpl.orgId !== auth.orgId) {
      return c.json({ error: 'not yours' }, 403);
    }
    if (tpl.state === 'building') return c.json({ error: 'cannot edit while building' }, 409);
    const FLOATING = new Set(['latest', 'lts', 'stable', 'main', 'master', 'edge', 'rolling']);
    if (body.version && FLOATING.has(body.version.toLowerCase())) {
      return c.json({ error: 'pin a specific version like "1.0.0"' }, 400);
    }
    const set: Record<string, unknown> = {};
    if (body.version        !== undefined) set.version       = body.version;
    if (body.default_cpu    !== undefined) set.defaultCpu    = body.default_cpu;
    if (body.default_ram_mb !== undefined) set.defaultRamMb  = body.default_ram_mb;
    if (body.default_disk_gb!== undefined) set.defaultDiskGb = body.default_disk_gb;
    if (body.ready_cmd      !== undefined) set.readyCmd      = body.ready_cmd;
    if (body.entrypoint     !== undefined) set.entrypoint    = body.entrypoint;
    if (Object.keys(set).length === 0) return c.json({ error: 'nothing to update' }, 400);
    await db.update(templates).set(set).where(eq(templates.id, id));
    const [updated] = await db.select().from(templates).where(eq(templates.id, id)).limit(1);
    return c.json(updated);
  })

  // DELETE /v1/templates/:id  — org users can delete their own templates to free
  // up quota; admins can delete anything. Refuses if any non-deleted sandbox is
  // still bound to this template (otherwise sandboxes orphan with broken refs).
  .delete('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [tpl] = await db.select().from(templates).where(eq(templates.id, id)).limit(1);
    if (!tpl) return c.json({ error: 'not found' }, 404);
    // Admins can delete any template; non-admin can only delete their own org's.
    if (auth.role !== 'admin' && tpl.orgId !== auth.orgId) {
      return c.json({ error: 'not yours' }, 403);
    }
    // Refuse if active sandboxes still reference it.
    const r = await db.execute(sqlExpr`
      SELECT count(*)::int AS count FROM sandboxes
       WHERE template_id = ${id} AND deleted_at IS NULL`) as any[];
    const using = Number(r[0]?.count ?? 0);
    if (using > 0) {
      return c.json({ error: `template still in use by ${using} sandbox(es); delete those first`, in_use: using }, 409);
    }
    // Mark deprecated (soft delete) so historical sandboxes can still resolve
    // their templateId for billing/audit. Frees up quota.
    await db.update(templates).set({ state: 'deprecated' }).where(eq(templates.id, id));
    return c.json({ id, state: 'deprecated' });
  })

  // Promote a snapshot into a reusable template.
  // POST /v1/templates/from-snapshot { snapshot_id, name, version }
  .post('/from-snapshot', async (c) => {
    const auth = c.get('auth');
    if (auth.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const body = (await c.req.json()) as { snapshot_id: string; name: string; version?: string };
    const [snap] = await db.select().from(snapshots).where(eq(snapshots.id, body.snapshot_id)).limit(1);
    if (!snap) return c.json({ error: 'snapshot not found' }, 404);
    // The snapshot's manifest_key is the on-disk path; rootfs lives next to it.
    const tplId = `tpl_${ulid()}`;
    const rootfsPath = (snap as any).manifestKey ?? `/var/dnah/data/snapshots/${snap.sandboxId}/${snap.id}/rootfs-template.ext4`;
    const kernelPath = '/var/dnah/data/templates/_kernel/vmlinux';
    await db.insert(templates).values({
      id: tplId, name: body.name, version: body.version ?? '1.0.0',
      kernelPath, rootfsPath,
      defaultCpu: 1, defaultRamMb: 512, defaultDiskGb: 2,
      state: 'ready',
    });
    return c.json({ id: tplId, name: body.name, fromSnapshot: body.snapshot_id }, 201);
  });
