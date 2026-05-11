// Sandbox lifecycle API.
// Reference: BUILD.md §8.2.

import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { sandboxes, templates, hosts, hostCommands, auditEvents } from '../db/schema';
import { schedule } from '../scheduler';
import { eq, and, ne, sql as sqlExpr } from 'drizzle-orm';
import type { AuthCtx } from '../auth';

const CreateBody = z.object({
  template: z.string(),
  cpu: z.number().int().min(1).max(16).default(1),
  ram_mb: z.number().int().min(128).max(32768).default(512),
  disk_gb: z.number().int().min(1).max(100).default(2),
  metadata: z.record(z.unknown()).default({}),
});

const ExecBody = z.object({
  cmd: z.array(z.string()).min(1),
  timeout_ms: z.number().int().min(100).max(300000).default(30000),
});

export const sandboxesRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .post('/', async (c) => {
    const auth = c.get('auth');
    const body = CreateBody.parse(await c.req.json());

    const [tpl] = await db.select().from(templates).where(eq(templates.name, body.template)).limit(1);
    if (!tpl) return c.json({ error: 'template not found', template: body.template }, 404);
    if (tpl.state !== 'ready') return c.json({ error: 'template not ready', state: tpl.state }, 409);

    const sbxId = `sbx_${ulid()}`;
    const placement = await schedule({
      cpu: body.cpu, ramMb: body.ram_mb, diskGb: body.disk_gb,
    });
    if (!placement) return c.json({ error: 'no capacity' }, 503);

    await db.insert(sandboxes).values({
      id: sbxId,
      orgId: auth.orgId,
      templateId: tpl.id,
      hostId: placement.hostId,
      state: 'provisioning',
      cpu: body.cpu,
      ramMb: body.ram_mb,
      diskGb: body.disk_gb,
      vsockCid: placement.vsockCid,
      metadata: body.metadata,
    });

    // Enqueue command for host agent to pick up
    await db.insert(hostCommands).values({
      id: `cmd_${ulid()}`,
      hostId: placement.hostId,
      sandboxId: sbxId,
      op: 'sandbox.create',
      payload: {
        sandboxId: sbxId,
        cpu: body.cpu, ramMb: body.ram_mb, diskGb: body.disk_gb,
        vsockCid: placement.vsockCid,
        kernelPath: tpl.kernelPath,
        rootfsPath: tpl.rootfsPath,
      },
      status: 'pending',
    });

    await audit(auth, 'sandbox.create', sbxId, c);
    return c.json({ id: sbxId, state: 'provisioning', host_id: placement.hostId }, 201);
  })

  .get('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      auth.role === 'admin' ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    return c.json(sbx);
  })

  .post('/:id/exec', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = ExecBody.parse(await c.req.json());
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      auth.role === 'admin' ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', state: sbx.state }, 409);

    const cmdId = `cmd_${ulid()}`;
    await db.insert(hostCommands).values({
      id: cmdId,
      hostId: sbx.hostId!,
      sandboxId: id,
      op: 'sandbox.exec',
      payload: { sandboxId: id, vsockCid: sbx.vsockCid, cmd: body.cmd, timeoutMs: body.timeout_ms },
      status: 'pending',
    });

    // Poll briefly for completion (synchronous-ish for v1)
    const deadline = Date.now() + body.timeout_ms + 5000;
    while (Date.now() < deadline) {
      const [cmd] = await db.select().from(hostCommands).where(eq(hostCommands.id, cmdId)).limit(1);
      if (cmd && (cmd.status === 'done' || cmd.status === 'failed')) {
        await audit(auth, 'sandbox.exec', id, c);
        return c.json({ result: cmd.result, error: cmd.errorMessage });
      }
      await Bun.sleep(50);
    }
    return c.json({ error: 'exec timed out (host agent not responding)' }, 504);
  })

  .post('/:id/expose', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = z.object({
      port: z.number().int().min(1).max(65535),
      // Future: requires_token for HMAC-gated public links
    }).parse(await c.req.json());

    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      auth.role === 'admin' ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'not found' }, 404);
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running' }, 409);

    // Add port to exposed_ports if not already present
    const ports = sbx.exposedPorts ?? [];
    if (!ports.includes(body.port)) {
      ports.push(body.port);
      await db.update(sandboxes).set({ exposedPorts: ports }).where(eq(sandboxes.id, id));
    }

    // URL: <port>-<short_id>.<HOST_PUBLIC_IP>.nip.io  (no DNS setup needed)
    const shortId = id.replace(/^sbx_/, '').toLowerCase();
    const publicHost = process.env.PUBLIC_HOST_IP ?? '127.0.0.1';
    const edgePort = parseInt(process.env.EDGE_PORT ?? '80');
    const portSuffix = edgePort === 80 ? '' : `:${edgePort}`;
    const url = `http://${body.port}-${shortId}.${publicHost}.nip.io${portSuffix}/`;

    await audit(auth, 'sandbox.expose', id, c);
    return c.json({ url, port: body.port, sandbox_id: id });
  })

  .delete('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      auth.role === 'admin' ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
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
    return c.json({ id, state: 'stopping' });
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
