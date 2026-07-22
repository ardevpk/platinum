// Per-op tunables for the host_commands queue.
//
// Two knobs per op:
//   visibilityTimeoutS — seconds after picked_at that the reconciler waits
//                        before marking an in_progress command failed (assumes
//                        agent crashed). Interactive ops need short timeouts
//                        so a stuck request fails-loud at 60s, not 30min.
//   maxAttempts        — how many times to re-enqueue on transient failure.
//                        User-semantic ops (exec) stay at 1 (let the caller
//                        retry). Side-effect-free idempotent ops get more.
//
// The DB column defaults (visibility_timeout_s=1800, max_attempts=1) are
// the safe fallback for any op not listed here.
//
// Research: research/postgres/02-job-queues-with-skip-locked.md

export interface OpPolicy {
  visibilityTimeoutS: number;
  maxAttempts: number;
}

const POLICIES: Record<string, OpPolicy> = {
  // ── interactive ops (user is waiting) ───────────────────────────
  'sandbox.exec':                 { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.files.read':           { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.files.write':          { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.files.list':           { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.files.delete':         { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.files.mkdir':          { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.run-code':             { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.share.get':            { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.share.put':            { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.share.list':           { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.share.mkdir':          { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.share.delete':         { visibilityTimeoutS: 60,  maxAttempts: 1 },

  // ── lifecycle (user is waiting, but slower) ─────────────────────
  // start/stop/pause/resume of an 8 GiB VM all run pauseAndSave or
  // loadAndResume, which clock 30-70 s on prod NVMe (memory snapshot +
  // disk write or restore + guest-ready wait). 60 s was inside that
  // window — the reconciler reaped in-flight commands as "host-agent
  // crash" and the user saw spurious failed/failed-start transitions.
  'sandbox.create':               { visibilityTimeoutS: 180, maxAttempts: 1 },
  'sandbox.restore_clone':        { visibilityTimeoutS: 180, maxAttempts: 1 },
  'sandbox.start':                { visibilityTimeoutS: 180, maxAttempts: 1 },
  'sandbox.stop':                 { visibilityTimeoutS: 120, maxAttempts: 1 },
  'sandbox.pause':                { visibilityTimeoutS: 120, maxAttempts: 1 },
  'sandbox.resume':               { visibilityTimeoutS: 180, maxAttempts: 1 },
  'sandbox.delete':               { visibilityTimeoutS: 120, maxAttempts: 2 }, // delete should keep trying
  'sandbox.fork':                 { visibilityTimeoutS: 180, maxAttempts: 1 },

  // ── volumes (transient virtio-blk races are common) ─────────────
  'volume.create':                { visibilityTimeoutS: 60,  maxAttempts: 3 },
  'volume.attach':                { visibilityTimeoutS: 60,  maxAttempts: 3 },
  'volume.detach':                { visibilityTimeoutS: 60,  maxAttempts: 3 },
  'volume.delete':                { visibilityTimeoutS: 60,  maxAttempts: 2 },

  // ── background / heavy ops (user is NOT waiting) ────────────────
  // Snapshot + restore: typical 8 GiB kortix clocks 30-90 s, but under
  // burst-load with the warm pool refilling a template in parallel we've
  // seen single snapshots stretch to 4m28s and the corresponding restore
  // to 5m09s. The reconciler at 300 s flipped these to "in_progress past
  // visibility_timeout, host-agent crash?" — sandbox got stuck in
  // 'resuming' forever even though the host eventually completed. 900 s
  // covers the worst observed × 1.5.
  'sandbox.snapshot':             { visibilityTimeoutS: 900, maxAttempts: 1 },
  'sandbox.restore':              { visibilityTimeoutS: 900, maxAttempts: 1 },
  'sandbox.snapshot.delete':      { visibilityTimeoutS: 60,  maxAttempts: 2 },
  'sandbox.archive':              { visibilityTimeoutS: 1800, maxAttempts: 3 }, // S3 upload, flaky
  'sandbox.unarchive':            { visibilityTimeoutS: 1800, maxAttempts: 3 },
  'sandbox.backup':               { visibilityTimeoutS: 1800, maxAttempts: 3 },
  'sandbox.restore-from-backup':  { visibilityTimeoutS: 1800, maxAttempts: 1 },
  'sandbox.migrate':              { visibilityTimeoutS: 1800, maxAttempts: 1 },
  'sandbox.expose':               { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.unexpose':             { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.ssh-keys':             { visibilityTimeoutS: 60,  maxAttempts: 2 },

  // ── admin storage-purge ─────────────────────────────────────────
  // template.evict is a fast RemoveAll (targeted rootfs dir); retry a couple
  // times since it's idempotent and disk-reclaim is the whole point. cas.gc
  // walks the full cas-chunks store + fetches every live manifest from S3 —
  // multi-minute on a big host; one attempt (the daily sweep is the backstop).
  'template.evict':               { visibilityTimeoutS: 120,  maxAttempts: 2 },
  'cas.gc':                       { visibilityTimeoutS: 1800, maxAttempts: 1 },
};

export function policyFor(op: string): OpPolicy {
  return POLICIES[op] ?? { visibilityTimeoutS: 1800, maxAttempts: 1 };
}

import { ulid } from 'ulid';
import { db } from './db/client';
import { hostCommands } from './db/schema';

// Centralised host_command enqueuer. Use this instead of direct
// db.insert(hostCommands).values({...}) so the per-op visibility/retry
// policy is applied consistently. Accepts an optional `tx` (Drizzle
// transaction) — sites doing transactional spawn (POST /v1/sandboxes)
// pass it so the command lands atomically with the sandbox row.
export interface EnqueueArgs {
  hostId: string;
  sandboxId?: string | null;
  op: string;
  payload: unknown;
  // Override defaults if a caller needs custom policy (e.g. a one-shot
  // admin op that should retry more aggressively). Usually unused.
  visibilityTimeoutS?: number;
  maxAttempts?: number;
}

export async function enqueueHostCommand(args: EnqueueArgs, tx?: any): Promise<string> {
  const id = `cmd_${ulid()}`;
  const policy = policyFor(args.op);
  const dbOrTx = tx ?? db;
  await dbOrTx.insert(hostCommands).values({
    id,
    hostId: args.hostId,
    sandboxId: args.sandboxId ?? null,
    op: args.op,
    payload: args.payload,
    status: 'pending',
    visibilityTimeoutS: args.visibilityTimeoutS ?? policy.visibilityTimeoutS,
    maxAttempts:        args.maxAttempts        ?? policy.maxAttempts,
  });
  return id;
}
