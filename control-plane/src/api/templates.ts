import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client';
import { templates, sandboxes, hostCommands, snapshots } from '../db/schema';
import { ulid } from 'ulid';
import { desc, eq, and, sql as sqlExpr } from 'drizzle-orm';
import type { AuthCtx } from '../auth';

const CreateBody = z.object({
  name: z.string(),
  version: z.string().default('1.0.0'),
  kernelPath: z.string(),
  rootfsPath: z.string(),
  defaultCpu: z.number().int().default(1),
  defaultRamMb: z.number().int().default(512),
  defaultDiskGb: z.number().int().default(2),
});

export const templatesRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .get('/', async (c) => {
    return c.json(await db.select().from(templates).orderBy(desc(templates.createdAt)).limit(100));
  })
  .post('/', async (c) => {
    const auth = c.get('auth');
    if (auth.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const body = CreateBody.parse(await c.req.json());
    const id = `tpl_${ulid()}`;
    await db.insert(templates).values({
      id, name: body.name, version: body.version,
      kernelPath: body.kernelPath, rootfsPath: body.rootfsPath,
      defaultCpu: body.defaultCpu, defaultRamMb: body.defaultRamMb, defaultDiskGb: body.defaultDiskGb,
      state: 'ready',
    }).onConflictDoUpdate({ target: templates.id, set: { state: 'ready' } });
    return c.json({ id, name: body.name }, 201);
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
