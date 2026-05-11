// Warm pool — keep N pre-booted sandboxes ready so user-visible cold-start is sub-50ms.
import { db } from "./db/client";
import { sandboxes, templates, hostCommands } from "./db/schema";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { schedule } from "./scheduler";

export const POOL_ORG_ID = "org_pool_warm_internal";

export const POOL_CONFIGS: { template: string; cpu: number; ramMb: number; diskGb: number; size: number }[] = [
  { template: "dnah-base", cpu: 1, ramMb: 256, diskGb: 1, size: 12 },
];

let started = false;

export async function ensurePoolOrg(): Promise<void> {
  await db.execute(sql`INSERT INTO orgs (id, name) VALUES (${POOL_ORG_ID}, ${"(warm-pool internal)"}) ON CONFLICT (id) DO NOTHING`);
}

export async function tryClaim(
  orgId: string, templateId: string, cpu: number, ramMb: number, diskGb: number,
): Promise<{ id: string; hostId: string; internalIp: string | null; state: string } | null> {
  const rows = await db.execute(sql`
    WITH claim AS (
      SELECT id FROM ${sandboxes}
       WHERE metadata->>'pool' = 'true'
         AND org_id = ${POOL_ORG_ID}
         AND template_id = ${templateId}
         AND cpu = ${cpu}
         AND ram_mb = ${ramMb}
         AND disk_gb = ${diskGb}
         AND state = 'running'
         AND deleted_at IS NULL
       ORDER BY created_at ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED
    )
    UPDATE ${sandboxes}
       SET org_id = ${orgId},
           metadata = metadata - 'pool',
           created_at = NOW()
     WHERE id IN (SELECT id FROM claim)
     RETURNING id, host_id, internal_ip, state
  `);
  const row = (rows as any[])[0];
  if (!row) return null;
  return { id: row.id, hostId: row.host_id, internalIp: row.internal_ip, state: row.state };
}

async function provisionPoolVM(cfg: { template: string; cpu: number; ramMb: number; diskGb: number }): Promise<void> {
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
    op: "sandbox.create",
    payload: {
      sandboxId: sbxId,
      cpu: cfg.cpu, ramMb: cfg.ramMb, diskGb: cfg.diskGb,
      vsockCid: placement.vsockCid,
      kernelPath: tpl.kernelPath,
      rootfsPath: tpl.rootfsPath,
      volumes: [],
    },
    status: "pending",
  });
  console.log(`[warm-pool] provisioning ${sbxId} (${cfg.template}, ${cfg.ramMb}MB)`);
}

async function poolSize(cfg: { template: string; cpu: number; ramMb: number; diskGb: number }): Promise<number> {
  const [tpl] = await db.select().from(templates).where(eq(templates.name, cfg.template)).limit(1);
  if (!tpl) return 0;
  const r = await db.execute(sql`
    SELECT COUNT(*)::int AS n FROM ${sandboxes}
     WHERE metadata->>'pool' = 'true'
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
