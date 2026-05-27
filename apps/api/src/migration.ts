// Cross-host sandbox migration.
//
// Mechanism (works for sim multi-host on same physical box and for real cluster):
//   1. If sandbox is running, queue sandbox.stop on the source host. Wait for
//      state='stopped' (existing pauseAndSave path — produces stop-snap on disk).
//   2. Copy /var/dnah/data/vms/<id>/ from source.dataRoot → target.dataRoot.
//      • Same physical box: cp -a --reflink=auto (instant on XFS).
//      • Different boxes: rsync -a -e ssh source:.../vms/<id>/ target_ip:.../vms/.
//   3. UPDATE sandboxes SET host_id = target.id.
//   4. Queue sandbox.start on the target host. Wait for state='running'.
//   5. Cleanup source's vms/<id>/ dir (best-effort).
//
// State machine: running → migrating → starting → running. (Or stopped if user
// passed `keep_stopped=true`.)

import { db } from './db/client';
import { sandboxes, hosts, hostCommands } from './db/schema';
import { eq, sql } from 'drizzle-orm';
import { enqueueHostCommand } from './hostCommandPolicy';

export type MigrateOpts = { targetHostId: string; keepStopped?: boolean };

export async function migrateSandbox(sandboxId: string, opts: MigrateOpts): Promise<{ ok: true; targetHostId: string; finalState: string }> {
  const [sbx] = await db.select().from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
  if (!sbx || sbx.deletedAt) throw new Error('sandbox not found');
  if (sbx.hostId === opts.targetHostId) throw new Error('already on target host');
  if (!['running', 'stopped', 'migrating'].includes(sbx.state)) throw new Error(`sandbox in ${sbx.state}, can't migrate`);

  const [src] = await db.select().from(hosts).where(eq(hosts.id, sbx.hostId!)).limit(1);
  const [tgt] = await db.select().from(hosts).where(eq(hosts.id, opts.targetHostId)).limit(1);
  if (!src) throw new Error('source host row missing');
  if (!tgt) throw new Error('target host not found');
  const srcRoot = (src.metadata as any)?.dataRoot ?? '/var/dnah/data';
  const tgtRoot = (tgt.metadata as any)?.dataRoot ?? '/var/dnah/data';
  if (Date.now() - tgt.lastHeartbeat.getTime() > 30000) throw new Error('target host unhealthy (heartbeat stale)');

  console.log(`[migrate] ${sandboxId}: ${src.id} (${srcRoot}) → ${tgt.id} (${tgtRoot})`);
  const startedRunning = sbx.state === 'running';

  // Step 1: stop on source if needed.
  if (startedRunning) {
    await enqueueHostCommand({
      hostId: src.id, sandboxId, op: 'sandbox.stop',
      payload: { sandboxId },
    });
    await db.update(sandboxes).set({ state: 'migrating' }).where(eq(sandboxes.id, sandboxId));
    if (!await waitState(sandboxId, 'stopped', 30000)) throw new Error('stop on source did not complete');
  }

  // Step 2: copy vms/<id>/ from source dataRoot to target dataRoot. The SOURCE
  // host-agent does the copy (it runs as root and has the right permissions).
  // Same physical box → cp; different box → rsync over ssh.
  // Bug we hit: null === null is true, so two distinct hosts both lacking
  // internalIp would have been classified as same-box. Only equate when both
  // sides actually have an internal IP set.
  const sameBox =
    src.publicIp === tgt.publicIp ||
    (!!src.internalIp && !!tgt.internalIp && src.internalIp === tgt.internalIp);
  const xferCmd = await enqueueHostCommand({
    hostId: src.id, sandboxId, op: 'sandbox.transfer',
    payload: {
      sandboxId,
      targetPath: `${tgtRoot}/vms`,
      targetHost: sameBox ? '' : tgt.publicIp,
    },
  });
  // 10 min: a 16 GB rootfs over a 200 Mbps inter-host link sits around 11
  // min uncompressed, but rsync skips empty/sparse blocks so it's normally
  // ~3 min for kortix-computer. 60s was the original default and immediately
  // tripped on any sandbox bigger than ~1 GB.
  if (!await waitCommand(xferCmd, 600000)) throw new Error('transfer to target did not complete');

  // Step 3: flip the host_id pointer.
  await db.update(sandboxes).set({ hostId: tgt.id }).where(eq(sandboxes.id, sandboxId));

  // Step 4: start on target if it was running before.
  if (startedRunning && !opts.keepStopped) {
    await db.update(sandboxes).set({ state: 'starting' }).where(eq(sandboxes.id, sandboxId));
    await enqueueHostCommand({
      hostId: tgt.id, sandboxId, op: 'sandbox.start',
      payload: { sandboxId },
    });
    if (!await waitState(sandboxId, 'running', 30000)) throw new Error('start on target did not complete');
  }

  // Step 5: cleanup source's dir (best-effort). Queued on source host-agent
  // because it has the file perms; result not awaited.
  await enqueueHostCommand({
    hostId: src.id, sandboxId, op: 'sandbox.delete_dir',
    payload: { sandboxId },
  });

  const [final] = await db.select().from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
  return { ok: true, targetHostId: tgt.id, finalState: final!.state };
}

async function waitCommand(cmdId: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await db.execute(sql`SELECT status FROM ${hostCommands} WHERE id = ${cmdId} LIMIT 1`);
    const row = (r as any[])[0];
    if (row?.status === 'done') return true;
    if (row?.status === 'failed') return false;
    await Bun.sleep(25);
  }
  return false;
}

async function waitState(sandboxId: string, target: 'running' | 'stopped', timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await db.execute(sql`SELECT state FROM ${sandboxes} WHERE id = ${sandboxId} LIMIT 1`);
    const row = (r as any[])[0];
    if (!row) return false;
    if (row.state === target) return true;
    if (row.state === 'failed-start') return false;
    await Bun.sleep(50);
  }
  return false;
}
