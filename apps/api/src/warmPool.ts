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
  // Optional env vars baked into the builder so the snapshot captures a VM
  // running with the right config. Kortix needs KORTIX_ENABLE_INNER_DOCKER=0
  // to skip the broken DinD path on Firecracker microVMs.
  envVars?: Record<string, string>;
  // Optional: an HTTP path inside the guest that must return 2xx before the
  // builder VM is snapshotted. Without this, the snapshot happens as soon as
  // vsock RPC is up — which is fine for dnah-base but NOT for images like
  // Kortix where the user-facing service (s6 → opencode → kortix-master) needs
  // an extra ~30 s before /kortix/health flips to runtimeReady=true.
  readyHttp?:  { port: number; path: string; timeoutSec: number };
};

export const POOL_CONFIGS: PoolConfig[] = [
  // disk_gb MUST match the API default in apps/api/src/api/sandboxes.ts
  // (`disk_gb: z.number().default(2)`). If they drift, tryClaim() will never
  // match a pool sandbox and every create silently goes cold-boot.
  { template: "dnah-base",       cpu: 1, ramMb: 256,  diskGb: 2, size: 25, snapshotName: "warm-base-256" },
  // NOT-YET-ENABLED: Kortix Suna warm pool. Snapshot+clone is mechanically
  // working — claim returns 200 OK with `warm:true` in ~200 ms — but the Bun
  // runtime that hosts kortix-master accepts the TCP connect post-restore yet
  // doesn't process HTTP (event loop frozen). Same applies to other JS
  // runtimes we tried. Until we add a "soft-restart kortix-master after warm
  // claim" hook, Kortix users are better off on cold-boot (~60 s to
  // /kortix/health=200), which is honest and actually works.
  // { template: "kortix-computer", cpu: 4, ramMb: 8192, diskGb: 4, size: 4,  snapshotName: "warm-kortix-8g",
  //   envVars:   { KORTIX_ENABLE_INNER_DOCKER: "0", PUID: "911", PGID: "911", TZ: "UTC" },
  //   readyHttp: { port: 8000, path: "/kortix/health", timeoutSec: 180 } },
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
// Poll an HTTP endpoint inside the guest until 2xx or timeout. Uses /exec to
// run `curl` in the VM rather than reaching in via the edge proxy, since pool
// builders aren't exposed externally and this keeps the path independent of
// the proxy's port-routing config.
async function waitForGuestHttp(sandboxId: string, port: number, path: string, timeoutMs: number): Promise<boolean> {
  const { execInvm } = await import("./invmAgent");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await execInvm(sandboxId, ["sh", "-c",
        `curl -sk -m 3 -o /dev/null -w '%{http_code}' http://localhost:${port}${path}`], 5000);
      const code = (r.stdout ?? "").trim();
      if (/^2\d\d$/.test(code)) return true;
    } catch { /* keep polling */ }
    await Bun.sleep(2000);
  }
  return false;
}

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
      envVars: cfg.envVars ?? {},
    },
    status: "pending",
  });
  console.log(`[warm-pool] building snapshot template '${cfg.snapshotName}' via builder ${builderId}`);

  if (!await waitState(builderId, "running", 30000)) {
    console.warn(`[warm-pool] builder ${builderId} did not reach running`);
    return false;
  }

  // Optional: wait for the image's user-facing health endpoint to flip 2xx
  // before snapshotting. Without this, clones from the snapshot resume in a
  // half-booted state and the user-visible runtime takes another 30+ s to
  // become ready — defeating the point of the warm pool for slow-booting
  // payloads like Kortix Suna.
  if (cfg.readyHttp) {
    const ok = await waitForGuestHttp(builderId, cfg.readyHttp.port, cfg.readyHttp.path, cfg.readyHttp.timeoutSec * 1000);
    if (!ok) {
      console.warn(`[warm-pool] builder ${builderId} ${cfg.readyHttp.path}:${cfg.readyHttp.port} never returned 2xx within ${cfg.readyHttp.timeoutSec}s — snapshotting anyway`);
    }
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
