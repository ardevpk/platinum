// ── LARGE EXEC REPLIES: ONE PROCESS-WIDE BYTE BUDGET ────────────────────────
//
// An org with its own execOutputMaxMiB (config.ts orgExecOutputMaxBytes) may get
// an /exec reply past the 16 MiB every other org is held to, up to 192 MiB. Such
// a reply is held in this process as one buffer from the moment its frame is
// read until the client has downloaded the response built over it
// (api/sandboxes.ts largeExecResponse streams it out without another copy).
// This budget bounds what all of them hold at once.
//
// Two decisions:
//
//   - Before the command runs (fitsBeforeRun): a call whose org may get a large
//     reply is refused when the replies held and waiting leave no room for one
//     of its cap. Nothing is reserved: an org's small commands (`node -v`, a
//     burst of 100 of them) never wait on each other, only on large replies
//     actually in this process. The refusal is a 503 and the command did not run.
//   - When a reply's frame says it is over 16 MiB (acquireExecReply): its exact
//     size is admitted, waiting in line for room until the RPC's own deadline.
//     The reply waits on the host or in the guest meanwhile, never here. Past
//     the deadline the call fails with the command run (rare: replies drain in
//     about a second each).
//
// Replies at or under 16 MiB never touch this budget (bodyBudget.ts admits
// them, as before).

import { parsePositiveInt } from './bodyBudget';

const MiB = 1024 * 1024;

/** Bytes of large exec replies this process holds at once. PT_EXEC_LARGE_REPLY_BUDGET_BYTES, default 512 MiB. */
export const EXEC_REPLY_BUDGET_BYTES = parsePositiveInt(process.env.PT_EXEC_LARGE_REPLY_BUDGET_BYTES, 512 * MiB);
/** Replies waiting for room at once; past it a reply is refused rather than queued. */
const MAX_WAITERS = 64;

/**
 * A call refused by a large-reply budget: this process's or its host agent's.
 * `ran` says whether the command ran (refused before running, or its reply
 * could not be admitted in time after).
 */
export class ExecReplyBudgetExhausted extends Error {
  readonly code = 'exec_output_budget_exhausted';
  readonly retryAfterS = 1;
  constructor(
    message: string,
    public readonly ran: boolean,
    public readonly where: 'control_plane' | 'host',
    public readonly budgetBytes: number | null,
    public readonly heldBytes: number | null,
  ) {
    super(message);
    this.name = 'ExecReplyBudgetExhausted';
  }
}

type Waiter = { bytes: number; resolve: (release: () => void) => void; reject: (e: Error) => void; cleanup: () => void };

let held = 0;
let waitingBytes = 0;
const waiters: Waiter[] = [];
let generation = 0;
const stats = { admitted: 0, waited: 0, refusedBeforeRun: 0, refusedAfterRun: 0, peakHeld: 0 };

function grant(bytes: number): () => void {
  held += bytes;
  if (held > stats.peakHeld) stats.peakHeld = held;
  stats.admitted++;
  const gen = generation;
  let done = false;
  return () => {
    if (done || gen !== generation) return;
    done = true;
    held -= bytes;
    drain();
  };
}

/** Grant waiters strictly in order: a large reply at the head is never starved by smaller ones behind it. */
function drain(): void {
  while (waiters.length && held + waiters[0].bytes <= EXEC_REPLY_BUDGET_BYTES) {
    const w = waiters.shift()!;
    waitingBytes -= w.bytes;
    w.cleanup();
    w.resolve(grant(w.bytes));
  }
}

/** Is there room, now, for a reply of `maxReplyBytes`? Counts replies held and waiting. Reserves nothing. */
export function fitsBeforeRun(maxReplyBytes: number): boolean {
  const ok = held + waitingBytes + maxReplyBytes <= EXEC_REPLY_BUDGET_BYTES;
  if (!ok) stats.refusedBeforeRun++;
  return ok;
}

/** The refusal fitsBeforeRun answers with. */
export function refusedBeforeRun(maxReplyBytes: number): ExecReplyBudgetExhausted {
  return new ExecReplyBudgetExhausted(
    `this control plane holds ${mib(held + waitingBytes)} of its ${mib(EXEC_REPLY_BUDGET_BYTES)} budget for exec replies over 16 MiB, `
      + `and this call may return up to ${mib(maxReplyBytes)}. The command was not run. Retry shortly.`,
    false, 'control_plane', EXEC_REPLY_BUDGET_BYTES, held + waitingBytes,
  );
}

/**
 * Admit one large reply of `bytes`, waiting in line until `signal` aborts.
 * Resolves to its release (idempotent). Rejects with ExecReplyBudgetExhausted
 * (ran: true): the guest has already answered.
 */
export function acquireExecReply(bytes: number, signal?: AbortSignal): Promise<() => void> {
  const refuse = (why: string) => {
    stats.refusedAfterRun++;
    return new ExecReplyBudgetExhausted(
      `the command ran, but its ${mib(bytes)} reply ${why} (${mib(held)} of this control plane's ${mib(EXEC_REPLY_BUDGET_BYTES)} `
        + 'budget for exec replies over 16 MiB is held). It was not returned. Sending the call again runs the command again.',
      true, 'control_plane', EXEC_REPLY_BUDGET_BYTES, held,
    );
  };
  if (bytes > EXEC_REPLY_BUDGET_BYTES) return Promise.reject(refuse('is larger than the whole budget'));
  if (!waiters.length && held + bytes <= EXEC_REPLY_BUDGET_BYTES) return Promise.resolve(grant(bytes));
  if (signal?.aborted) return Promise.reject(refuse('found no room before the call\'s deadline'));
  if (waiters.length >= MAX_WAITERS) return Promise.reject(refuse('found the waiting line full'));
  stats.waited++;
  return new Promise<() => void>((resolve, reject) => {
    const onAbort = () => {
      const i = waiters.indexOf(w);
      if (i < 0) return;
      waiters.splice(i, 1);
      waitingBytes -= bytes;
      reject(refuse('found no room before the call\'s deadline'));
      drain(); // the head may have been this waiter
    };
    const w: Waiter = { bytes, resolve, reject, cleanup: () => signal?.removeEventListener('abort', onAbort) };
    signal?.addEventListener('abort', onAbort, { once: true });
    waiters.push(w);
    waitingBytes += bytes;
  });
}

const mib = (n: number) => `${Math.round((n / MiB) * 10) / 10} MiB`;

/** For /metrics and tests. */
export function execReplyBudgetStats() {
  return { budgetBytes: EXEC_REPLY_BUDGET_BYTES, heldBytes: held, waitingBytes, waiters: waiters.length, ...stats };
}

/** Test hook: forget every lease and waiter. Leases granted before it become no-ops. */
export function __resetExecReplyBudgetForTest(): void {
  generation++;
  held = 0;
  waitingBytes = 0;
  for (const w of waiters.splice(0)) { w.cleanup(); w.reject(new Error('reset')); }
  for (const k of Object.keys(stats) as Array<keyof typeof stats>) stats[k] = 0;
}
