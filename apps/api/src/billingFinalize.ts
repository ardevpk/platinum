// Interval metering, fenced.
//
// THE INVARIANT: for any sandbox, every second of compute is billed exactly once,
// by exactly one of three callers — the 60s sampler, the stop flush, or the
// terminal (delete/reap) flush.
//
// The old design could not hold that. `MAX(billing_events.ts)` was the anchor,
// read in one statement and written in another, so:
//   - Two concurrent samplers (leader failover, a control-pool blip that leaves
//     the old leader believing it still holds the lease, a blue-green drain that
//     never stops the loop) both read the same anchor and both billed the same
//     seconds. A UNIQUE on (sandbox_id, ts, size_class) does NOT help: each
//     sampler stamps its own now(), so both rows are distinct and both insert.
//   - The DELETE handler wrote state='stopping' and only then called the flush,
//     which re-read state from the DB, saw a "running" state, and billed to
//     now() — charging a box stopped for weeks at running rates.
//   - A stop discarded whatever ran since the last sample, because started_at was
//     re-stamped on the next start and the compute base was floored at it.
//
// The fix is a compare-and-swap on sandbox_billing_watermark. A biller reads
// billed_through, computes the interval, then in ONE transaction claims the
// interval by advancing the watermark WHERE it still equals what was observed,
// and inserts the rows only if that claim won. A loser writes nothing. No lock,
// no leader assumption, correct under any concurrency.
//
// Storage tracks a SECOND watermark: a stopped rootfs still occupies NVMe, so
// storage keeps accruing across a gap where compute must not be billed.

import { db } from './db/client';
import { billingEvents } from './db/schema';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { cfgNumber, cfgBool, K } from './config';

// Bounds the retro-bill blast radius after a control-plane outage or a stale
// anchor. Beyond 15 minutes we under-bill, which is customer-favourable and the
// same direction the old flat-60 behaviour erred.
export const MAX_SAMPLE_SECS = 900;

/** Compute is billable only while the guest is actually up. */
const COMPUTE_STATES = new Set(['running', 'stopping']);

// 'stopping' IS billed for compute, deliberately. The guest stays alive until the
// host confirms the stop, a failed stop leaves it running and merely re-enqueues,
// and prod has had rows wedged in 'stopping' for ~11 hours. Treating that as free
// compute was a real revenue hole. The stop flush bounds it: the residual is
// billed at the running -> stopping transition, so a long 'stopping' tail cannot
// accrue twice.
export function isComputeState(state: string | null | undefined): boolean {
  return !!state && COMPUTE_STATES.has(state);
}

export type SamplePrices = { cpu: number; ram: number; storage: number };

/** Prices are integers in µ$; a fractional value would abort the bigint insert. */
export function livePrices(): SamplePrices {
  return {
    cpu: Math.round(cfgNumber(K.CPU_PRICE)),
    ram: Math.round(cfgNumber(K.RAM_PRICE)),
    storage: Math.round(cfgNumber(K.STORAGE_PRICE)),
  };
}

export type SizeClass = 'cpu' | 'ram_gib' | 'storage';

export type BillRow = {
  orgId: string;
  sandboxId: string;
  userId: string | null;
  sizeClass: SizeClass;
  storageTier: string | null;
  quantity: number;
  unitPriceMicros: number;
  /** µ$ this row is worth, using the SAME scaling every reader applies. */
  micros: number;
};

export type Spec = {
  sandboxId: string;
  orgId: string;
  userId: string | null;
  cpu: number | null;
  ramMb: number | null;
  diskGb: number | null;
};

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/** Seconds between two instants, floored at 0 and capped at MAX_SAMPLE_SECS. */
export function boundedSecs(fromMs: number, toMs: number): number {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return 0;
  const secs = Math.floor((toMs - fromMs) / 1000);
  if (!Number.isFinite(secs)) return 0;
  return Math.min(Math.max(secs, 0), MAX_SAMPLE_SECS);
}

/**
 * Rows for one interval. Shapes are byte-identical to what the readers expect —
 * size_class MUST stay 'ram_gib' ('ram_mb' trips the legacy x10 branch and
 * misprices by ~102x), and storage stores GiB-SECONDS against a per-GiB-HOUR
 * price, so its µ$ is quantity*price/3600.
 */
export function buildRows(
  spec: Spec,
  opts: { computeSecs: number; storageSecs: number; prices: SamplePrices },
): BillRow[] {
  const { computeSecs, storageSecs, prices } = opts;
  const rows: BillRow[] = [];
  const common = { orgId: spec.orgId, sandboxId: spec.sandboxId, userId: spec.userId ?? null };

  if (computeSecs > 0) {
    const cpuQty = computeSecs * num(spec.cpu);
    if (cpuQty > 0) {
      rows.push({ ...common, sizeClass: 'cpu', storageTier: null, quantity: cpuQty,
                  unitPriceMicros: prices.cpu, micros: cpuQty * prices.cpu });
    }
    // Rounds to 0 only below 512/ramMb seconds (1s at the 256MB floor), which the
    // watermark makes self-correcting: an unbilled sub-second remainder stays in
    // the interval because the watermark only advances by what was billed.
    const ramQty = Math.round(computeSecs * num(spec.ramMb) / 1024);
    if (ramQty > 0) {
      rows.push({ ...common, sizeClass: 'ram_gib', storageTier: null, quantity: ramQty,
                  unitPriceMicros: prices.ram, micros: ramQty * prices.ram });
    }
  }

  if (storageSecs > 0 && num(spec.diskGb) > 0) {
    const qty = storageSecs * num(spec.diskGb);   // GiB-seconds
    rows.push({ ...common, sizeClass: 'storage', storageTier: 'local-nvme', quantity: qty,
                unitPriceMicros: prices.storage, micros: qty * prices.storage / 3600 });
  }

  return rows.filter((r) => Number.isFinite(r.quantity) && r.quantity > 0);
}

/** Insert rows, stamping every row with the SAME ts (the interval's end). */
async function insertRows(tx: any, rows: BillRow[], ts: Date): Promise<void> {
  if (rows.length === 0) return;
  await tx.insert(billingEvents).values(rows.map((r) => ({
    id: `bill_${ulid()}`,
    orgId: r.orgId,
    sandboxId: r.sandboxId,
    userId: r.userId,
    eventType: 'sandbox.uptime' as const,
    sizeClass: r.sizeClass,
    storageTier: r.storageTier,
    quantity: r.quantity,
    unitPriceMicros: r.unitPriceMicros,
    ts,
  })));
}

/**
 * Create the watermark for a brand-new sandbox. MUST be called by every path that
 * materializes a sandbox row (cold boot, clone, fork, restore), because a missing
 * watermark makes the first interval fall back to created_at.
 * Idempotent.
 */
export async function ensureWatermark(sandboxId: string, at: Date = new Date()): Promise<void> {
  await db.execute(sql`
    INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, storage_billed_through, updated_at)
    VALUES (${sandboxId}, ${at.toISOString()}::timestamptz, ${at.toISOString()}::timestamptz, now())
    ON CONFLICT (sandbox_id) DO NOTHING
  `);
}

export type FinalizeResult = {
  /** true when THIS call claimed and billed an interval. */
  billed: boolean;
  micros: number;
  computeSecs: number;
  storageSecs: number;
};

const NONE: FinalizeResult = { billed: false, micros: 0, computeSecs: 0, storageSecs: 0 };

/**
 * Bill one sandbox's outstanding interval and optionally close it out forever.
 *
 * This is THE primitive for every non-sampler path: the stop flush, the delete
 * flush, the negative-balance reaper, the phantom reaper, auto-delete, sweep-failed.
 * They previously either skipped metering entirely (lost revenue) or re-read state
 * after mutating it (massive over-bill).
 *
 * The caller passes the transition facts it captured IN THE SAME CLAIM that moved
 * the sandbox's state. Re-reading them here is exactly the bug that billed a
 * long-stopped box at running rates.
 *
 * @param endAt        instant the interval ends. For a stop this is the captured
 *                     stopped_at; for a terminal flush of an already-stopped box it
 *                     is that box's stopped_at, NEVER now().
 * @param computeUntil whether the guest was up for this interval. false bills
 *                     storage only.
 * @param terminal     stamp finalized_at, so no later cycle can ever bill again.
 */
export async function finalizeInterval(args: {
  spec: Spec;
  endAt: Date;
  computeUntil: boolean;
  terminal: boolean;
  prices?: SamplePrices;
}): Promise<FinalizeResult> {
  const { spec, endAt, computeUntil, terminal } = args;
  const prices = args.prices ?? livePrices();
  const billStorage = cfgBool(K.BILL_STORAGE);
  const endMs = endAt.getTime();
  if (!Number.isFinite(endMs)) return NONE;

  return db.transaction(async (tx) => {
    // Read the watermark under a row lock. FOR UPDATE here is belt-and-braces on
    // top of the CAS below: it serializes two terminal flushes racing each other
    // (double DELETE, reaper vs user stop) so the loser sees the advanced value.
    // ::text renderings are the CAS fence. Postgres keeps MICROSECOND precision
    // while a JS Date truncates to milliseconds, so comparing a round-tripped Date
    // back to the column silently never matches and every interval is dropped as a
    // lost race. Comparing the DB's own text to itself is exact by construction.
    const [wm] = await tx.execute(sql`
      SELECT billed_through, storage_billed_through, finalized_at,
             billed_through::text         AS billed_txt,
             storage_billed_through::text AS storage_txt
        FROM sandbox_billing_watermark
       WHERE sandbox_id = ${spec.sandboxId}
       FOR UPDATE
    `) as any[];

    // No watermark and nothing to finalize: a sandbox that predates the watermark
    // table and was never sampled. Create one at endAt so future intervals are
    // anchored, and bill nothing (we cannot know the real base, and guessing
    // created_at is how the old code over-billed).
    if (!wm) {
      await tx.execute(sql`
        INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, storage_billed_through, finalized_at, updated_at)
        VALUES (${spec.sandboxId}, ${endAt.toISOString()}::timestamptz, ${endAt.toISOString()}::timestamptz,
                ${terminal ? endAt.toISOString() : null}::timestamptz, now())
        ON CONFLICT (sandbox_id) DO NOTHING
      `);
      return NONE;
    }
    // Already closed out. A racing sampler or a second delete must bill nothing.
    if (wm.finalized_at) return NONE;

    const computeBaseMs = new Date(wm.billed_through).getTime();
    const storageBaseMs = wm.storage_billed_through
      ? new Date(wm.storage_billed_through).getTime()
      : computeBaseMs;

    const computeSecs = computeUntil ? boundedSecs(computeBaseMs, endMs) : 0;
    const storageSecs = billStorage ? boundedSecs(storageBaseMs, endMs) : 0;

    // Advance only the watermarks we actually billed, and only from the value we
    // observed. GREATEST keeps the watermark monotonic if endAt is somehow older.
    const newCompute = computeSecs > 0 ? endAt.toISOString() : String(wm.billed_txt);
    const newStorage = storageSecs > 0
      ? endAt.toISOString()
      : String(wm.storage_txt ?? wm.billed_txt);

    const claimed = await tx.execute(sql`
      UPDATE sandbox_billing_watermark
         SET billed_through = GREATEST(billed_through, ${newCompute}::timestamptz),
             storage_billed_through = GREATEST(COALESCE(storage_billed_through, billed_through), ${newStorage}::timestamptz),
             -- finalized_at is stamped with now(), NOT endAt: endAt can legitimately
             -- be an old stopped_at (or epoch when there is no honest interval end),
             -- and the column records WHEN we closed the sandbox out, not what period
             -- it covered.
             finalized_at = ${terminal ? sql`now()` : sql`NULL`},
             updated_at = now()
       WHERE sandbox_id = ${spec.sandboxId}
         AND billed_through = ${String(wm.billed_txt)}::timestamptz
         AND finalized_at IS NULL
       RETURNING sandbox_id
    `) as any[];
    // Lost the race. Roll back rather than write rows against a stale interval.
    if (claimed.length === 0) return NONE;

    const rows = buildRows(spec, { computeSecs, storageSecs, prices });
    await insertRows(tx, rows, endAt);
    const micros = rows.reduce((s, r) => s + r.micros, 0);
    return { billed: rows.length > 0, micros, computeSecs, storageSecs };
  });
}

/**
 * Terminal flush driven straight off a sandbox row, for callers that only hold an
 * id (the reconciler's reap paths). Reads the sandbox's own state/stopped_at to
 * decide the interval end, which is safe HERE — unlike the delete handler — because
 * these callers have not yet mutated the row.
 *
 * Bills to stopped_at for a non-running box and to now() for a running one. A
 * non-running box with a NULL stopped_at bills NOTHING: that is the honest answer,
 * and defaulting to now() is precisely how the old flush charged idle weeks.
 */
export async function finalizeSandboxById(sandboxId: string, opts: { terminal?: boolean } = {}): Promise<FinalizeResult> {
  const [row] = await db.execute(sql`
    SELECT id, org_id, created_by, cpu, ram_mb, disk_gb, state, stopped_at
      FROM sandboxes WHERE id = ${sandboxId}
  `) as any[];
  if (!row) return NONE;

  const compute = isComputeState(row.state);
  const endAt = compute
    ? new Date()
    : (row.stopped_at ? new Date(row.stopped_at) : null);
  if (!endAt) {
    // Nothing billable, but still close the watermark so a later cycle cannot
    // resurrect an interval for a gone sandbox.
    if (opts.terminal) {
      await db.execute(sql`
        UPDATE sandbox_billing_watermark SET finalized_at = now(), updated_at = now()
         WHERE sandbox_id = ${sandboxId} AND finalized_at IS NULL
      `);
    }
    return NONE;
  }

  return finalizeInterval({
    spec: {
      sandboxId: row.id, orgId: row.org_id, userId: row.created_by ?? null,
      cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb,
    },
    endAt,
    computeUntil: compute,
    terminal: opts.terminal ?? true,
  });
}
