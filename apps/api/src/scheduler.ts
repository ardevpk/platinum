// Minimal scheduler: filter by available capacity, pick first host. K-of-N+score added later.
// Reference: BUILD.md §10.1.

import { db } from './db/client';
import { hosts, sandboxes } from './db/schema';
import { sql } from 'drizzle-orm';

export type Placement = { hostId: string; vsockCid: number };

// schedule(), scheduleOnHost(), allocVsockCid() accept an optional `tx`
// (a Drizzle transaction object). When passed, all DB work runs inside
// that transaction — used by /v1/sandboxes POST to make placement +
// sandbox INSERT + host_commands INSERT atomic (a crash between scheduler
// success and sandbox INSERT used to leak host capacity until the
// 10s reconciler cycle reclaimed it).
// Type as `any` — Drizzle's PgTransaction generic is verbose and these
// .execute() calls are interface-compatible with `db`.
type DBOrTx = typeof db | any;

// Inline capacity recompute — when the scheduler is about to 503, run this first to
// drop any leaked allocations from the host row, then retry. The reconciler does the
// same job on a 10 s cycle, but we want zero recovery window for user-visible 503s.
async function reconcileHostCapacity(): Promise<void> {
  // Exclusion list mirrors reconciler.ts cycle's capacity step + hosts.ts's
  // releaseCapacity trigger states. Stopped/deleted/archived sandboxes do
  // not consume host CPU/RAM/disk — their CH process is gone. Including
  // them here was a bug that made stopped sandboxes ghost-allocate capacity.
  await db.execute(sql`
    WITH live AS (
      SELECT host_id,
             COALESCE(SUM(cpu), 0)::int      AS cpu,
             COALESCE(SUM(ram_mb), 0)::int   AS ram_mb,
             COALESCE(SUM(disk_gb), 0)::int  AS disk_gb,
             COALESCE(SUM(gpus), 0)::int     AS gpus
        FROM ${sandboxes}
       WHERE deleted_at IS NULL
         AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
       GROUP BY host_id
    )
    UPDATE hosts h
       SET cpu_allocated     = COALESCE(l.cpu, 0),
           ram_allocated_mb  = COALESCE(l.ram_mb, 0),
           disk_allocated_gb = COALESCE(l.disk_gb, 0),
           gpu_allocated     = COALESCE(l.gpus, 0)
      FROM live l
     WHERE h.id = l.host_id
  `);
  await db.execute(sql`
    UPDATE hosts h
       SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0
     WHERE NOT EXISTS (
       SELECT 1 FROM ${sandboxes} s
        WHERE s.host_id = h.id AND s.deleted_at IS NULL
          AND s.state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
     )
       AND (h.cpu_allocated > 0 OR h.ram_allocated_mb > 0 OR h.disk_allocated_gb > 0 OR h.gpu_allocated > 0)
  `);
}

export async function schedule(req: { cpu: number; ramMb: number; diskGb: number; gpus?: number; region?: string | null }, tx?: DBOrTx): Promise<Placement | null> {
  const dbOrTx = tx ?? db;
  const gpus = req.gpus ?? 0;
  // Region pin: if the caller passes region, only consider hosts in it.
  // null/undefined = anywhere. Empty string treated like 'anywhere' so the
  // CreateBody pass-through doesn't accidentally require ''.
  const region = req.region && req.region.length ? req.region : null;
  // Atomically allocate on a host with enough free capacity (cpu+ram+disk + optional gpu).
  // Plain FOR UPDATE serializes concurrent allocations on the same row cleanly.
  const result = await dbOrTx.execute(sql`
    WITH cand AS (
      SELECT id FROM ${hosts}
      WHERE state = 'ready'
        AND (cpu_total - cpu_allocated) >= ${req.cpu}
        AND (ram_total_mb - ram_allocated_mb) >= ${req.ramMb}
        AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
        AND (gpu_total - gpu_allocated) >= ${gpus}
        AND ${region ? sql`region = ${region}` : sql`true`}
        AND extract(epoch from now() - last_heartbeat) < 30
      -- Pick the host with the highest *percentage* of free RAM. Heterogeneous
      -- fleets (e.g. a 188 GB box and a 62 GB box) need this — the prior
      -- "ORDER BY (cpu_total - cpu_allocated) DESC" picked the biggest host
      -- in absolute terms every time, so a smaller host stayed at 0% used
      -- while the big one filled up. Percentage spreads load proportionally.
      -- Weighted-random pick: bigger absolute free-RAM gets MORE traffic
      -- but smaller hosts still get a share. The earlier "highest free-%"
      -- ORDER BY was deterministic -- a burst of 10 concurrent creates
      -- ALL landed on the bigger host until it caught up to the smaller's
      -- free-%. Now (free_ram_mb + 1) * random() lottery: a host with
      -- 100 GB free is ~10x more likely to win than a 10 GB host, but
      -- both get traffic. Tied hosts still settle randomly.
      -- (NOTE: no backticks in this template literal, they close the JS
      --  string early and Bun reports 'free_ram_mb is not defined'.)
      ORDER BY (GREATEST(ram_total_mb - ram_allocated_mb, 0) + 1)::float * random() DESC
      LIMIT 1
      FOR UPDATE
    )
    UPDATE ${hosts}
       SET cpu_allocated = cpu_allocated + ${req.cpu},
           ram_allocated_mb = ram_allocated_mb + ${req.ramMb},
           disk_allocated_gb = disk_allocated_gb + ${req.diskGb},
           gpu_allocated = gpu_allocated + ${gpus}
     WHERE id IN (SELECT id FROM cand)
       AND (cpu_total - cpu_allocated) >= ${req.cpu}
       AND (ram_total_mb - ram_allocated_mb) >= ${req.ramMb}
       AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
       AND (gpu_total - gpu_allocated) >= ${gpus}
     RETURNING id
  `);
  let row = (result as any[])[0];
  if (!row) {
    // Try once more after reconciling live capacity. Catches the burst case where
    // capacity was just released but `cpu_allocated` hadn't been zeroed yet.
    // NOTE: reconcileHostCapacity uses the global `db` (committed reads) — running
    // it inside a tx would just lock the hosts table for ourselves. Fine here.
    await reconcileHostCapacity().catch(() => {});
    const retry = await dbOrTx.execute(sql`
      WITH cand AS (
        SELECT id FROM ${hosts}
        WHERE state = 'ready'
          AND (cpu_total - cpu_allocated) >= ${req.cpu}
          AND (ram_total_mb - ram_allocated_mb) >= ${req.ramMb}
          AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
          AND (gpu_total - gpu_allocated) >= ${gpus}
          AND ${region ? sql`region = ${region}` : sql`true`}
          AND extract(epoch from now() - last_heartbeat) < 30
        ORDER BY (ram_total_mb - ram_allocated_mb)::float / NULLIF(ram_total_mb, 0) DESC,
                 (cpu_total - cpu_allocated) DESC
        LIMIT 1
        FOR UPDATE
      )
      UPDATE ${hosts}
         SET cpu_allocated      = cpu_allocated + ${req.cpu},
             ram_allocated_mb   = ram_allocated_mb + ${req.ramMb},
             disk_allocated_gb  = disk_allocated_gb + ${req.diskGb},
             gpu_allocated      = gpu_allocated + ${gpus}
       WHERE id IN (SELECT id FROM cand)
         AND (cpu_total - cpu_allocated) >= ${req.cpu}
         AND (ram_total_mb - ram_allocated_mb) >= ${req.ramMb}
         AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
         AND (gpu_total - gpu_allocated) >= ${gpus}
       RETURNING id
    `);
    row = (retry as any[])[0];
    if (!row) return null;
  }
  const vsockCid = await allocVsockCid(row.id, tx);
  return { hostId: row.id, vsockCid };
}

// Place a sandbox on a SPECIFIC host (capacity-checked) — used by the warm
// pool to build its snapshot template on every ready host, not just whichever
// the scheduler happened to pick. Returns null if the host can't fit the
// request (caller will fall back / skip).
export async function scheduleOnHost(hostId: string, req: { cpu: number; ramMb: number; diskGb: number; gpus?: number }, tx?: DBOrTx): Promise<Placement | null> {
  const dbOrTx = tx ?? db;
  const gpus = req.gpus ?? 0;
  const upd = await dbOrTx.execute(sql`
    UPDATE ${hosts}
       SET cpu_allocated      = cpu_allocated + ${req.cpu},
           ram_allocated_mb   = ram_allocated_mb + ${req.ramMb},
           disk_allocated_gb  = disk_allocated_gb + ${req.diskGb},
           gpu_allocated      = gpu_allocated + ${gpus}
     WHERE id = ${hostId}
       AND state = 'ready'
       AND extract(epoch from now() - last_heartbeat) < 60
       AND (cpu_total - cpu_allocated) >= ${req.cpu}
       AND (ram_total_mb - ram_allocated_mb) >= ${req.ramMb}
       AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
       AND (gpu_total - gpu_allocated) >= ${gpus}
     RETURNING id
  `);
  if (!(upd as any[])[0]) return null;
  const vsockCid = await allocVsockCid(hostId, tx);
  return { hostId, vsockCid };
}

// Allocate a vsockCid that's free on the chosen host. Random pick + collision
// re-roll. Birthday math: ~370 active sandboxes / host before a single random
// in [100, 100100) hits 50% chance; this keeps allocation correct even in the
// extreme. Bounded to 50 tries — past that the host is hopelessly saturated
// and the create call should 503 anyway.
export async function allocVsockCid(hostId: string, tx?: DBOrTx): Promise<number> {
  const dbOrTx = tx ?? db;
  for (let i = 0; i < 50; i++) {
    const cid = 100 + Math.floor(Math.random() * 100000);
    const r = await dbOrTx.execute(sql`
      SELECT 1 FROM ${sandboxes}
       WHERE host_id = ${hostId} AND vsock_cid = ${cid} AND deleted_at IS NULL
       LIMIT 1
    `);
    if (((r as any[]).length ?? (r as any).rows?.length ?? 0) === 0) return cid;
  }
  throw new Error(`exhausted vsock cid pool on host ${hostId}`);
}

export async function releaseCapacity(hostId: string, cpu: number, ramMb: number, diskGb: number, gpus = 0) {
  await db.execute(sql`
    UPDATE ${hosts}
       SET cpu_allocated = GREATEST(cpu_allocated - ${cpu}, 0),
           ram_allocated_mb = GREATEST(ram_allocated_mb - ${ramMb}, 0),
           disk_allocated_gb = GREATEST(disk_allocated_gb - ${diskGb}, 0),
           gpu_allocated = GREATEST(gpu_allocated - ${gpus}, 0)
     WHERE id = ${hostId}
  `);
}
