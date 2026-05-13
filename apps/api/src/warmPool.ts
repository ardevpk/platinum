// Warm pool — keep N pre-restored sandboxes ready so user-visible cold-start is sub-50ms.
//
// Strategy v2 (post-snapshot-restore):
//   1) Per pool config, lazily build a snapshot template ONCE (cold-boot one VM,
//      snapshot it via host-agent's `template.snapshot` op, kill the source).
//   2) Refill the pool by queueing `sandbox.restore_clone` instead of `sandbox.create`.
//      Each restore is ~50-100ms instead of ~1100ms cold boot, and CH's MAP_PRIVATE
//      mmap on the snapshot's memory-ranges file (combined with host-wide KSM) means
//      every clone of a given snapshot CoW-shares physical pages — measured ~10MB
//      resident overhead per clone vs. naive 256MB.
//
// Claim path is unchanged: atomic UPDATE transferring ownership = sub-10ms.

import { db } from "./db/client";
import { sandboxes, templates, hostCommands, hosts } from "./db/schema";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { schedule } from "./scheduler";

export const POOL_ORG_ID = "org_pool_warm_internal";

type PoolConfig = {
  template: string;     // template name (kernel + rootfs)
  cpu: number;
  ramMb: number;
  diskGb: number;
  size: number;         // target pool size
  snapshotName: string; // file-system identifier for the snapshot template (one per cfg)
};

export const POOL_CONFIGS: PoolConfig[] = [
  // 25 fits comfortably on a 60 GB host under repeated bench cycles. Bumped to
  // 50 once but burst tests + orphan accumulation OOM-killed the host. 25 is
  // still plenty to fully absorb the 50-concurrent perf bench we use.
  // disk_gb MUST match the API default in apps/api/src/api/sandboxes.ts
  // (`disk_gb: z.number().default(2)`). If they drift, tryClaim() will never
  // match a pool sandbox and every create silently goes cold-boot.
  { template: "dnah-base", cpu: 1, ramMb: 256, diskGb: 2, size: 25, snapshotName: "warm-base-256" },
];

let started = false;

// In-memory cache of which snapshot templates we've built. Reset on process restart;
// in that case the next refill round will detect missing template via host-agent and rebuild.
const snapshotsBuilt = new Map<string, boolean>();

export async function ensurePoolOrg(): Promise<void> {
  await db.execute(sql`INSERT INTO orgs (id, name) VALUES (${POOL_ORG_ID}, ${"(warm-pool internal)"}) ON CONFLICT (id) DO NOTHING`);
}

export async function tryClaim(
  orgId: string, templateId: string, cpu: number, ramMb: number, diskGb: number,
): Promise<{ id: string; hostId: string; internalIp: string | null; state: string } | null> {
  const rows = await db.execute(sql`
    WITH claim AS (
      SELECT s.id FROM ${sandboxes} s
      -- Only pool sandboxes whose host is currently 'ready' are claimable. A
      -- draining/quarantined/lost host shouldn't hand its pool out — that'd
      -- defeat the whole point of operator state changes.
      JOIN ${hosts} h ON h.id = s.host_id
       WHERE s.metadata->>'pool' = 'true'
         AND s.org_id = ${POOL_ORG_ID}
         AND s.template_id = ${templateId}
         AND s.cpu = ${cpu}
         AND s.ram_mb = ${ramMb}
         AND s.disk_gb = ${diskGb}
         AND s.state = 'running'
         AND s.deleted_at IS NULL
         AND h.state = 'ready'
       ORDER BY s.created_at ASC
       LIMIT 1
       FOR UPDATE OF s SKIP LOCKED
    )
    UPDATE ${sandboxes}
       SET org_id = ${orgId},
           metadata = metadata - 'pool',
           created_at = NOW(),
           started_at = NOW()   -- reset so reconciler grace period applies for the new owner
     WHERE id IN (SELECT id FROM claim)
     RETURNING id, host_id, internal_ip, state
  `);
  const row = (rows as any[])[0];
  if (!row) return null;
  return { id: row.id, hostId: row.host_id, internalIp: row.internal_ip, state: row.state };
}

// Wait for a host_command to reach 'done'/'failed', or timeout.
async function waitCommand(cmdId: string, timeoutMs: number): Promise<"done" | "failed" | "timeout"> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await db.execute(sql`SELECT status FROM ${hostCommands} WHERE id = ${cmdId} LIMIT 1`);
    const row = (r as any[])[0];
    if (row && (row.status === "done" || row.status === "failed")) return row.status;
    await Bun.sleep(50);
  }
  return "timeout";
}

async function waitState(sandboxId: string, target: "running" | "deleted", timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await db.execute(sql`SELECT state, deleted_at FROM ${sandboxes} WHERE id = ${sandboxId} LIMIT 1`);
    const row = (r as any[])[0];
    if (!row) return target === "deleted";
    if (target === "running" && row.state === "running") return true;
    if (target === "deleted" && (row.state === "deleted" || row.deleted_at)) return true;
    if (row.state === "failed-start") return false;
    await Bun.sleep(50);
  }
  return false;
}

// Build a snapshot template by cold-booting a builder VM, snapshotting it, killing source.
// Returns true on success, false on failure (caller falls back to cold-boot pool refill).
async function buildSnapshotTemplate(cfg: PoolConfig): Promise<boolean> {
  const [tpl] = await db.select().from(templates).where(eq(templates.name, cfg.template)).limit(1);
  if (!tpl || tpl.state !== "ready") return false;
  const placement = await schedule({ cpu: cfg.cpu, ramMb: cfg.ramMb, diskGb: cfg.diskGb });
  if (!placement) return false;

  const builderId = `sbx_${ulid()}`;
  await db.insert(sandboxes).values({
    id: builderId,
    orgId: POOL_ORG_ID,
    templateId: tpl.id,
    hostId: placement.hostId,
    state: "provisioning",
    cpu: cfg.cpu, ramMb: cfg.ramMb, diskGb: cfg.diskGb,
    vsockCid: placement.vsockCid,
    metadata: { pool: true, snapshotBuilder: true, snapshotName: cfg.snapshotName },
  });
  const createCmd = `cmd_${ulid()}`;
  await db.insert(hostCommands).values({
    id: createCmd,
    hostId: placement.hostId,
    sandboxId: builderId,
    op: "sandbox.create",
    payload: {
      sandboxId: builderId,
      cpu: cfg.cpu, ramMb: cfg.ramMb, diskGb: cfg.diskGb,
      vsockCid: placement.vsockCid,
      kernelPath: tpl.kernelPath,
      rootfsPath: tpl.rootfsPath,
      volumes: [],
    },
    status: "pending",
  });
  console.log(`[warm-pool] building snapshot template '${cfg.snapshotName}' via builder ${builderId}`);

  if (!await waitState(builderId, "running", 30000)) {
    console.warn(`[warm-pool] builder ${builderId} did not reach running`);
    return false;
  }

  const snapCmd = `cmd_${ulid()}`;
  await db.insert(hostCommands).values({
    id: snapCmd,
    hostId: placement.hostId,
    sandboxId: builderId,
    op: "template.snapshot",
    payload: { sandboxId: builderId, templateName: cfg.snapshotName },
    status: "pending",
  });
  const status = await waitCommand(snapCmd, 30000);
  if (status !== "done") {
    console.warn(`[warm-pool] template.snapshot failed: ${status}`);
    return false;
  }
  console.log(`[warm-pool] snapshot template '${cfg.snapshotName}' built`);
  return true;
}

// Provision one pool VM via restore-clone (cheap path).
async function provisionPoolVM(cfg: PoolConfig): Promise<void> {
  const [tpl] = await db.select().from(templates).where(eq(templates.name, cfg.template)).limit(1);
  if (!tpl || tpl.state !== "ready") return;
  const placement = await schedule({ cpu: cfg.cpu, ramMb: cfg.ramMb, diskGb: cfg.diskGb });
  if (!placement) return;

  const sbxId = `sbx_${ulid()}`;
  await db.insert(sandboxes).values({
    id: sbxId,
    orgId: POOL_ORG_ID,
    templateId: tpl.id,
    hostId: placement.hostId,
    state: "provisioning",
    cpu: cfg.cpu, ramMb: cfg.ramMb, diskGb: cfg.diskGb,
    vsockCid: placement.vsockCid,
    metadata: { pool: true },
  });
  await db.insert(hostCommands).values({
    id: `cmd_${ulid()}`,
    hostId: placement.hostId,
    sandboxId: sbxId,
    op: "sandbox.restore_clone",
    payload: {
      sandboxId: sbxId,
      templateName: cfg.snapshotName,
      cpu: cfg.cpu,
      ramMb: cfg.ramMb,
    },
    status: "pending",
  });
}

async function poolSize(cfg: PoolConfig): Promise<number> {
  const [tpl] = await db.select().from(templates).where(eq(templates.name, cfg.template)).limit(1);
  if (!tpl) return 0;
  const r = await db.execute(sql`
    SELECT COUNT(*)::int AS n FROM ${sandboxes}
     WHERE metadata->>'pool' = 'true'
       AND (metadata->>'snapshotBuilder' IS NULL OR metadata->>'snapshotBuilder' = 'false')
       AND org_id = ${POOL_ORG_ID}
       AND template_id = ${tpl.id}
       AND cpu = ${cfg.cpu}
       AND ram_mb = ${cfg.ramMb}
       AND disk_gb = ${cfg.diskGb}
       AND state IN ('provisioning', 'running')
       AND deleted_at IS NULL
  `);
  return (r as any[])[0]?.n ?? 0;
}

async function maintainOnce(): Promise<void> {
  for (const cfg of POOL_CONFIGS) {
    try {
      // Bootstrap snapshot template once per process. Failures are tolerated — we'll retry
      // next pass. While we don't yet have a built snapshot, pool refill skips this cycle.
      if (!snapshotsBuilt.get(cfg.snapshotName)) {
        const ok = await buildSnapshotTemplate(cfg);
        if (!ok) continue;
        snapshotsBuilt.set(cfg.snapshotName, true);
      }
      const have = await poolSize(cfg);
      const need = cfg.size - have;
      for (let i = 0; i < need; i++) {
        await provisionPoolVM(cfg);
      }
    } catch (e: any) {
      console.warn(`[warm-pool] maintain ${cfg.template}/${cfg.ramMb}MB error: ${e.message}`);
    }
  }
}

export function startPoolMaintenance(): void {
  if (started) return;
  started = true;
  (async () => {
    await ensurePoolOrg();
    while (true) {
      await maintainOnce();
      await Bun.sleep(2000);
    }
  })().catch((e) => console.error(`[warm-pool] maintenance loop crashed: ${e}`));
}
