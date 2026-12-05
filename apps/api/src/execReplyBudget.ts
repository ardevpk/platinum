// ── LARGE EXEC REPLIES: ONE PROCESS-WIDE BYTE BUDGET ────────────────────────
//
// An org with its own execOutputMaxMiB (config.ts orgExecOutputMaxBytes) may get
// an /exec reply past the 16 MiB every other org is held to, up to 192 MiB. Such
// a reply is held in this process as one buffer from the moment its frame is
// read until the client has downloaded the response built over it
// (api/execLargeReply.ts streams it out without another copy). This budget
// bounds what all of them hold at once.
//
// It counts frame bytes. The process holds more than that while a reply goes
// out (fetch chunks and slices not yet collected): a 171 MiB reply added
// +207..+314 MiB of RSS on bun 1.4.2, about 1.4x on average, so the default
// 512 MiB of frames is up to ~0.9 GiB of RSS. Size PT_EXEC_LARGE_REPLY_BUDGET_BYTES
// with that factor in mind.
//
// Decisions, each before the command runs unless it says otherwise:
//
//   - Per org: one org holds at most EXEC_REPLY_ORG_SHARE of the budget
//     (half by default), so it cannot starve every other org allowed a large
//     reply. Its call is refused when its own held, reserved and waiting bytes
//     plus its cap would pass that share.
//   - Process: a call is refused when the bytes held, reserved and waiting plus
//     its cap would pass the budget. Both refusals are a 503 and nothing ran.
//   - Reserve (admitBeforeRun): while the budget is under EXEC_REPLY_RESERVE_ABOVE
//     of its size, an admitted call reserves nothing, so an org's small
//     commands (`node -v`, a burst of 100) never wait on each other. Past it,
//     the call reserves its whole cap before it runs: its output then always
//     fits, and the call that would not fit is refused before running instead
//     of losing its output after.
//   - After the command, when a frame says it is over 16 MiB (admit): its
//     exact size is taken from the call's reservation, or else admitted,
//     waiting in line for room until the RPC's own deadline. The reply waits on
//     the host or in the guest meanwhile, never here. Past the deadline the
//     call fails with the command run (503, command_ran true).
//
// A reply that is held is released when its response has gone out, or when
// the client stops reading (execLargeReply.ts, a minimum read rate).
//
// Replies at or under 16 MiB never touch this budget (bodyBudget.ts admits
// them, as before).

import { parsePositiveInt } from './bodyBudget';

const MiB = 1024 * 1024;

function parseFraction(raw: string | undefined, dflt: number): number {
  const v = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(v) && v > 0 && v <= 1 ? v : dflt;
}

/** Bytes of large exec replies this process holds at once. PT_EXEC_LARGE_REPLY_BUDGET_BYTES, default 512 MiB. */
export const EXEC_REPLY_BUDGET_BYTES = parsePositiveInt(process.env.PT_EXEC_LARGE_REPLY_BUDGET_BYTES, 512 * MiB);
/** The most of the budget one org holds. PT_EXEC_LARGE_REPLY_ORG_SHARE, a fraction, default 0.5. */
export const EXEC_REPLY_ORG_SHARE_BYTES = Math.floor(EXEC_REPLY_BUDGET_BYTES * parseFraction(process.env.PT_EXEC_LARGE_REPLY_ORG_SHARE, 0.5));
/** Past this much in use, a call reserves its cap before it runs. PT_EXEC_LARGE_REPLY_RESERVE_ABOVE, a fraction, default 0.5. */
export const EXEC_REPLY_RESERVE_ABOVE_BYTES = Math.floor(EXEC_REPLY_BUDGET_BYTES * parseFraction(process.env.PT_EXEC_LARGE_REPLY_RESERVE_ABOVE, 0.5));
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

type Waiter = { bytes: number; org: string; resolve: (release: () => void) => void; reject: (e: Error) => void; cleanup: () => void };

/** Held: admitted replies and reservations. */
let held = 0;
let waitingBytes = 0;
const orgHeld = new Map<string, number>();
const orgWaiting = new Map<string, number>();
const waiters: Waiter[] = [];
let generation = 0;
const stats = { admitted: 0, waited: 0, reserved: 0, refusedBeforeRun: 0, refusedAfterRun: 0, peakHeld: 0 };

const add = (m: Map<string, number>, org: string, n: number) => {
  const v = (m.get(org) ?? 0) + n;
  if (v > 0) m.set(org, v); else m.delete(org);
};
const orgUse = (org: string) => (orgHeld.get(org) ?? 0) + (orgWaiting.get(org) ?? 0);

/** Take `bytes` now; the release is idempotent and a no-op after a test reset. */
function take(bytes: number, org: string): () => void {
  held += bytes;
  add(orgHeld, org, bytes);
  if (held > stats.peakHeld) stats.peakHeld = held;
  const gen = generation;
  let done = false;
  return () => {
    if (done || gen !== generation) return;
    done = true;
    held -= bytes;
    add(orgHeld, org, -bytes);
    drain();
  };
}

const fitsNow = (bytes: number, org: string) =>
  held + bytes <= EXEC_REPLY_BUDGET_BYTES && (orgHeld.get(org) ?? 0) + bytes <= EXEC_REPLY_ORG_SHARE_BYTES;

/** Grant waiters in order: a large reply at the head is never starved by smaller ones behind it. */
function drain(): void {
  while (waiters.length && fitsNow(waiters[0].bytes, waiters[0].org)) {
    const w = waiters.shift()!;
    waitingBytes -= w.bytes;
    add(orgWaiting, w.org, -w.bytes);
    w.cleanup();
    stats.admitted++;
    w.resolve(take(w.bytes, w.org));
  }
}

/** One call's place in the budget, decided before its command runs (admitBeforeRun). */
export type ReplyAdmission = {
  /** Bytes reserved for this call before it ran (0 below the reserve threshold). */
  readonly reserved: number;
  /** Admit a frame of `n` (over 16 MiB): from the reservation, or waiting until `signal`. */
  admit: (n: number, signal?: AbortSignal) => Promise<() => void>;
  /** The call is over: what is left of its reservation goes back. Idempotent. */
  done: () => void;
};

/**
 * Decide, before the command runs, whether a call of `org` that may return up
 * to `maxReplyBytes` goes ahead: an admission, or the 503 to answer with.
 */
export function admitBeforeRun(org: string, maxReplyBytes: number): ReplyAdmission | ExecReplyBudgetExhausted {
  const inUse = held + waitingBytes;
  if (orgUse(org) + maxReplyBytes > EXEC_REPLY_ORG_SHARE_BYTES) {
    stats.refusedBeforeRun++;
    return new ExecReplyBudgetExhausted(
      `this organization holds ${mib(orgUse(org))} of its ${mib(EXEC_REPLY_ORG_SHARE_BYTES)} share of this control plane's budget `
        + `for exec replies over 16 MiB, and this call may return up to ${mib(maxReplyBytes)}. The command was not run. Retry shortly.`,
      false, 'control_plane', EXEC_REPLY_BUDGET_BYTES, inUse,
    );
  }
  if (inUse + maxReplyBytes > EXEC_REPLY_BUDGET_BYTES) {
    stats.refusedBeforeRun++;
    return new ExecReplyBudgetExhausted(
      `this control plane holds ${mib(inUse)} of its ${mib(EXEC_REPLY_BUDGET_BYTES)} budget for exec replies over 16 MiB, `
        + `and this call may return up to ${mib(maxReplyBytes)}. The command was not run. Retry shortly.`,
      false, 'control_plane', EXEC_REPLY_BUDGET_BYTES, inUse,
    );
  }
  // Under the threshold nothing is reserved; past it, the whole cap is.
  let left = 0;
  let giveBack: (() => void) | null = null;
  if (inUse > EXEC_REPLY_RESERVE_ABOVE_BYTES) {
    left = maxReplyBytes;
    stats.reserved++;
    held += left;
    add(orgHeld, org, left);
    if (held > stats.peakHeld) stats.peakHeld = held;
    const gen = generation;
    giveBack = () => {
      if (gen !== generation || left <= 0) return;
      held -= left;
      add(orgHeld, org, -left);
      left = 0;
      drain();
    };
  }
  const reserved = left;
  return {
    reserved,
    admit: (n, signal) => {
      if (left >= n) {
        // The frame takes its size out of the reservation; the rest goes back now.
        const gen = generation;
        left -= n;
        giveBack?.();
        stats.admitted++;
        let done = false;
        return Promise.resolve(() => {
          if (done || gen !== generation) return;
          done = true;
          held -= n;
          add(orgHeld, org, -n);
          drain();
        });
      }
      giveBack?.();
      return acquireExecReply(n, signal, org);
    },
    done: () => { giveBack?.(); },
  };
}

/**
 * Admit one large reply of `bytes` for `org`, waiting in line until `signal`
 * aborts. Resolves to its release (idempotent). Rejects with
 * ExecReplyBudgetExhausted (ran: true): the guest has already answered.
 */
export function acquireExecReply(bytes: number, signal?: AbortSignal, org = ''): Promise<() => void> {
  const refuse = (why: string) => {
    stats.refusedAfterRun++;
    return new ExecReplyBudgetExhausted(
      `the command ran, but its ${mib(bytes)} reply ${why} (${mib(held)} of this control plane's ${mib(EXEC_REPLY_BUDGET_BYTES)} `
        + 'budget for exec replies over 16 MiB is held). It was not returned. Sending the call again runs the command again.',
      true, 'control_plane', EXEC_REPLY_BUDGET_BYTES, held,
    );
  };
  if (bytes > EXEC_REPLY_BUDGET_BYTES || bytes > EXEC_REPLY_ORG_SHARE_BYTES) return Promise.reject(refuse('is larger than the budget allows one organization'));
  if (!waiters.length && fitsNow(bytes, org)) { stats.admitted++; return Promise.resolve(take(bytes, org)); }
  if (signal?.aborted) return Promise.reject(refuse('found no room before the call\'s deadline'));
  if (waiters.length >= MAX_WAITERS) return Promise.reject(refuse('found the waiting line full'));
  stats.waited++;
  return new Promise<() => void>((resolve, reject) => {
    const onAbort = () => {
      const i = waiters.indexOf(w);
      if (i < 0) return;
      waiters.splice(i, 1);
      waitingBytes -= bytes;
      add(orgWaiting, org, -bytes);
      reject(refuse('found no room before the call\'s deadline'));
      drain(); // the head may have been this waiter
    };
    const w: Waiter = { bytes, org, resolve, reject, cleanup: () => signal?.removeEventListener('abort', onAbort) };
    signal?.addEventListener('abort', onAbort, { once: true });
    waiters.push(w);
    waitingBytes += bytes;
    add(orgWaiting, org, bytes);
  });
}

const mib = (n: number) => `${Math.round((n / MiB) * 10) / 10} MiB`;

/** For /metrics and tests. */
export function execReplyBudgetStats() {
  return {
    budgetBytes: EXEC_REPLY_BUDGET_BYTES, orgShareBytes: EXEC_REPLY_ORG_SHARE_BYTES, reserveAboveBytes: EXEC_REPLY_RESERVE_ABOVE_BYTES,
    heldBytes: held, waitingBytes, waiters: waiters.length, ...stats,
  };
}

/** Bytes one org holds or waits for (tests). */
export function execReplyOrgUse(org: string): number { return orgUse(org); }

/** Test hook: forget every lease and waiter. Leases granted before it become no-ops. */
export function __resetExecReplyBudgetForTest(): void {
  generation++;
  held = 0;
  waitingBytes = 0;
  orgHeld.clear();
  orgWaiting.clear();
  for (const w of waiters.splice(0)) { w.cleanup(); w.reject(new Error('reset')); }
  for (const k of Object.keys(stats) as Array<keyof typeof stats>) stats[k] = 0;
}
