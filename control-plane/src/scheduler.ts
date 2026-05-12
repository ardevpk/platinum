// Minimal scheduler: filter by available capacity, pick first host. K-of-N+score added later.
// Reference: research/07 §5, BUILD.md §10.1.

import { db } from './db/client';
import { hosts } from './db/schema';
import { sql } from 'drizzle-orm';

export type Placement = { hostId: string; vsockCid: number };

export async function schedule(req: { cpu: number; ramMb: number; diskGb: number; gpus?: number }): Promise<Placement | null> {
  const gpus = req.gpus ?? 0;
  // Atomically allocate on a host with enough free capacity (cpu+ram+disk + optional gpu).
  // Plain FOR UPDATE serializes concurrent allocations on the same row cleanly.
  const result = await db.execute(sql`
    WITH cand AS (
      SELECT id FROM ${hosts}
      WHERE state = 'ready'
        AND (cpu_total - cpu_allocated) >= ${req.cpu}
        AND (ram_total_mb - ram_allocated_mb) >= ${req.ramMb}
        AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
        AND (gpu_total - gpu_allocated) >= ${gpus}
        AND extract(epoch from now() - last_heartbeat) < 30
      ORDER BY (cpu_total - cpu_allocated) DESC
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
  const row = (result as any[])[0];
  if (!row) return null;
  const vsockCid = 100 + Math.floor(Math.random() * 100000);
  return { hostId: row.id, vsockCid };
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
