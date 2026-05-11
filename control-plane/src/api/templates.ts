import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client';
import { templates } from '../db/schema';
import { ulid } from 'ulid';
import { desc, eq } from 'drizzle-orm';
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
  });
