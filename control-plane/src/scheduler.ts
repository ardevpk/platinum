// Minimal scheduler: filter by available capacity, pick first host. K-of-N+score added later.
// Reference: research/07 §5, BUILD.md §10.1.

import { db } from './db/client';
import { hosts, sandboxes } from './db/schema';
import { and, eq, sql } from 'drizzle-orm';

export type Placement = { hostId: string; vsockCid: number };

export async function schedule(req: { cpu: number; ramMb: number; diskGb: number }): Promise<Placement | null> {
  // Atomically allocate on a host with enough free capacity.
  // Use Postgres ROW_NUMBER + UPDATE pattern.
  // Plain FOR UPDATE (no SKIP LOCKED) so concurrent allocations on the same host
  // serialize cleanly instead of returning "no capacity" when only one host is alive.
  // The lock window is tiny (single UPDATE), so head-of-line risk is minimal.
  const result = await db.execute(sql`
    WITH cand AS (
      SELECT id FROM ${hosts}
      WHERE state = 'ready'
        AND (cpu_total - cpu_allocated) >= ${req.cpu}
        AND (ram_total_mb - ram_allocated_mb) >= ${req.ramMb}
        AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
        AND extract(epoch from now() - last_heartbeat) < 30
      ORDER BY (cpu_total - cpu_allocated) DESC
      LIMIT 1
      FOR UPDATE
    )
    UPDATE ${hosts}
       SET cpu_allocated = cpu_allocated + ${req.cpu},
           ram_allocated_mb = ram_allocated_mb + ${req.ramMb},
           disk_allocated_gb = disk_allocated_gb + ${req.diskGb}
     WHERE id IN (SELECT id FROM cand)
       AND (cpu_total - cpu_allocated) >= ${req.cpu}
       AND (ram_total_mb - ram_allocated_mb) >= ${req.ramMb}
       AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
     RETURNING id
  `);
  const row = (result as any[])[0];
  if (!row) return null;

  // Allocate a vsock CID — keep it simple: pick a random one in the safe range.
  // Real version: persist a per-host allocator and pick the lowest free.
  const vsockCid = 100 + Math.floor(Math.random() * 100000);

  return { hostId: row.id, vsockCid };
}

export async function releaseCapacity(hostId: string, cpu: number, ramMb: number, diskGb: number) {
  await db.execute(sql`
    UPDATE ${hosts}
       SET cpu_allocated = GREATEST(cpu_allocated - ${cpu}, 0),
           ram_allocated_mb = GREATEST(ram_allocated_mb - ${ramMb}, 0),
           disk_allocated_gb = GREATEST(disk_allocated_gb - ${diskGb}, 0)
     WHERE id = ${hostId}
  `);
}
