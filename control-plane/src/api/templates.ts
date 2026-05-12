import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client';
import { templates, sandboxes, hostCommands, snapshots } from '../db/schema';
import { ulid } from 'ulid';
import { desc, eq, and, sql as sqlExpr } from 'drizzle-orm';
import type { AuthCtx } from '../auth';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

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
    return c.json(await db.select().from(templates).orderBy(desc(templates.createdAt)).limit(100));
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
      contentHash: body.contentHash ?? actualHash ?? null,
    }).onConflictDoUpdate({ target: templates.id, set: { state: 'ready' } });
    return c.json({ id, name: body.name, content_hash: body.contentHash ?? actualHash }, 201);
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
