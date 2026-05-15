// Volume API — persistent volumes attached to sandboxes.
// v1: local NVMe sparse file per volume, single-attach.
// Survives sandbox stop/start because the file lives at /var/dnah/data/volumes/<id>.ext4
// and is referenced by the sandbox's host_commands payload at create time.

import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { volumes, hostCommands, hosts, auditEvents, sandboxes } from '../db/schema';
import { eq, and, sql as sqlExpr, desc } from 'drizzle-orm';
import type { AuthCtx } from '../auth';

const CreateBody = z.object({
  size_gb: z.number().int().min(1).max(500).default(1),
  mount_path: z.string().default('/mnt/data'),
});

export const volumesRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .post('/', async (c) => {
    const auth = c.get('auth');
    const body = CreateBody.parse(await c.req.json());
    const id = `vol_${ulid()}`;
    // For simplicity: pick the first ready host with capacity (real impl: scheduler-style)
    const [host] = await db.select().from(hosts)
      .where(and(eq(hosts.state, 'ready'), sqlExpr`extract(epoch from now() - last_heartbeat) < 30`))
      .limit(1);
    if (!host) return c.json({ error: 'no host' }, 503);

    await db.insert(volumes).values({
      id, orgId: auth.orgId, hostId: host.id,
      sizeGb: body.size_gb, mountPath: body.mount_path,
      state: 'pending',
    });

    // Enqueue allocation command
    const cmdId = `cmd_${ulid()}`;
    await db.insert(hostCommands).values({
      id: cmdId, hostId: host.id, sandboxId: null,
      op: 'volume.create',
      payload: { volumeId: id, sizeGb: body.size_gb },
      status: 'pending',
    });

    // Wait for completion (≤30s for sparse file alloc — should be near-instant)
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const [cmd] = await db.select().from(hostCommands).where(eq(hostCommands.id, cmdId)).limit(1);
      if (cmd?.status === 'done') {
        const r = (cmd.result ?? {}) as any;
        await db.update(volumes).set({ state: 'available', backingPath: r.path }).where(eq(volumes.id, id));
        await audit(auth, 'volume.create', id, c);
        return c.json({ id, size_gb: body.size_gb, state: 'available', mount_path: body.mount_path, host_id: host.id });
      }
      if (cmd?.status === 'failed') return c.json({ error: 'volume create failed', detail: cmd.errorMessage }, 500);
      await Bun.sleep(50);
    }
    return c.json({ error: 'volume create timed out' }, 504);
  })

  .get('/', async (c) => {
    const auth = c.get('auth');
    const includeDeleted = c.req.query('include_deleted') === 'true';
    // Scope: cookie-session super-admins see only the active org (consistent
    // with sandboxes/templates); bare ADMIN_TOKEN can opt into cross-org.
    const orgScope = (auth.role === 'admin' && !auth.sessionId)
      ? sqlExpr`true`
      : eq(volumes.orgId, auth.orgId);
    const where = includeDeleted ? orgScope : and(orgScope, sqlExpr`deleted_at IS NULL`)!;
    const rows = await db.select().from(volumes).where(where).orderBy(desc(volumes.createdAt)).limit(200);
    return c.json(rows);
  })

  .get('/:id', async (c) => {
    const auth = c.get('auth');
    const [v] = await db.select().from(volumes).where(and(
      eq(volumes.id, c.req.param('id')),
      (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(volumes.orgId, auth.orgId),
    )).limit(1);
    if (!v) return c.json({ error: 'not found' }, 404);
    return c.json(v);
  })

  // Daytona-parity endpoints. v1 uses static attach: volumes are bound to a
  // sandbox at sandbox-create time via POST /v1/sandboxes {volume_ids:[…]}.
  // Hot-attach to a running VM requires CH virtio-blk add-disk + guest-side
  // mount (the host-agent volume.create command path). Until that lands,
  // these return 409 with the workflow so SDK callers don't see a bare 404.
  .post('/:id/attach', async (c) => {
    const auth = c.get('auth');
    const [v] = await db.select().from(volumes).where(and(
      eq(volumes.id, c.req.param('id')),
      (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(volumes.orgId, auth.orgId),
    )).limit(1);
    if (!v) return c.json({ error: 'volume not found' }, 404);
    return c.json({
      error: 'hot-attach not supported in v1',
      workflow: 'pass volume_ids:["' + v.id + '"] to POST /v1/sandboxes when creating a sandbox; the volume mounts at /mnt/data and persists across sandbox stop/start. Hot-attach to a running sandbox is on the roadmap.',
    }, 409);
  })

  .post('/:id/detach', async (c) => {
    const auth = c.get('auth');
    const [v] = await db.select().from(volumes).where(and(
      eq(volumes.id, c.req.param('id')),
      (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(volumes.orgId, auth.orgId),
    )).limit(1);
    if (!v) return c.json({ error: 'volume not found' }, 404);
    if (!v.attachedTo) return c.json({ error: 'not attached', volume_id: v.id }, 409);
    return c.json({
      error: 'hot-detach not supported in v1',
      workflow: 'delete the parent sandbox to detach the volume — DELETE /v1/sandboxes/' + v.attachedTo + '. The volume row keeps living and can be re-attached to a new sandbox at create time.',
      attached_to: v.attachedTo,
    }, 409);
  })

  .delete('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [v] = await db.select().from(volumes).where(and(
      eq(volumes.id, id),
      (auth.role === 'admin' && !auth.sessionId) ? sqlExpr`true` : eq(volumes.orgId, auth.orgId),
    )).limit(1);
    if (!v || v.deletedAt) return c.json({ error: 'not found' }, 404);
    if (v.attachedTo) return c.json({ error: 'volume attached to sandbox', sandbox_id: v.attachedTo }, 409);
    await db.insert(hostCommands).values({
      id: `cmd_${ulid()}`,
      hostId: v.hostId!, sandboxId: null,
      op: 'volume.delete',
      payload: { volumeId: id, backingPath: v.backingPath },
      status: 'pending',
    });
    await db.update(volumes).set({ deletedAt: new Date(), state: 'deleted' }).where(eq(volumes.id, id));
    await audit(auth, 'volume.delete', id, c);
    return c.json({ id, state: 'deleted' });
  });

async function audit(auth: AuthCtx, action: string, resourceId: string, c: any) {
  await db.insert(auditEvents).values({
    id: `aud_${ulid()}`,
    orgId: auth.orgId,
    apiKeyId: auth.apiKeyId,
    action,
    resourceType: 'volume',
    resourceId,
    ip: c.req.header('x-forwarded-for') ?? 'local',
  });
}
