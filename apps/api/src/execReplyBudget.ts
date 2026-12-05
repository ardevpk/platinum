// ── LARGE EXEC REPLIES: ONE PROCESS-WIDE BYTE BUDGET ────────────────────────
//
// An org with its own execOutputMaxMiB (config.ts orgExecOutputMaxBytes) may get
// an /exec reply past the 16 MiB every other org is held to, up to 256 MiB. Such
// a reply is held in this process as one buffer from the moment its frame is
// read until the client has downloaded the response built over it
// (api/execLargeReply.ts streams it out without another copy). This budget
// bounds what all of them hold at once (limits: execReplyLimits.ts).
//
// It counts frame bytes. The process holds more than that while a reply goes
// out (fetch chunks and slices not yet collected): a 171 MiB reply added
// +207..+314 MiB of RSS on bun 1.4.2, about 1.4x on average, so the default
// 512 MiB of frames is up to ~0.9 GiB of RSS. Size PT_EXEC_LARGE_REPLY_BUDGET_BYTES
// with that factor in mind.
//
// A reply is charged what it is, never the org's cap: its size is known from
// its frame's length before a byte of its body is read. Replies at or under
// 16 MiB never touch this budget (bodyBudget.ts admits them, as before), so an
// org's small commands never wait on its large ones.
//
//   - Before the command runs (admitBeforeRun): refused (503, nothing ran) only
//     when the org already has EXEC_REPLY_ORG_MAX_LARGE large replies held or
//     waiting, or when the budget has no room left for any large reply.
//     Nothing is reserved.
//   - When a frame says it is over 16 MiB (acquireExecReply): admitted when its
//     size fits the budget, its org's share (counting the org's held bytes) and
//     its org's count; else it waits
//     in its org's line until the RPC's deadline. The reply waits on the host or
//     in the guest meanwhile, never here. Each org's line is FIFO, and a reply
//     that does not fit blocks only its own org's line: the oldest head that
//     fits, from any org, goes first. Past the deadline the call fails with the
//     command run (503, command_ran true); a line already as long as the org's
//     count refuses at once.
//
// An org's share is EXEC_REPLY_ORG_SHARE_BYTES (half the budget), or its own
// cap when that is larger, never more than the budget (orgShareFor): one reply
// of the org's cap always fits on its own. At the defaults (512 MiB, a 256 MiB
// cap at most) both are 256 MiB: two orgs' largest replies fit side by side,
// and a 234 MiB reply (a 128 MiB base64-text file read through base64) fits
// when nothing else of its org is held. That reply added +273..+312 MiB of RSS
// (1.2-1.3x) and took 1.1-1.3 s end to end on bun 1.4.2 (exec-largeOutput.test.ts),
// so two orgs' largest replies at once stay under ~0.7 GiB of RSS.
//
// A reply that is held is released when its response has gone out, or when
// the client stops reading (execLargeReply.ts, a minimum read rate).

import { EXEC_REPLY_BUDGET_BYTES, EXEC_REPLY_ORG_MAX_LARGE, EXEC_REPLY_ORG_SHARE_BYTES } from './execReplyLimits';

export { EXEC_REPLY_BUDGET_BYTES, EXEC_REPLY_ORG_MAX_LARGE, EXEC_REPLY_ORG_SHARE_BYTES };

const MiB = 1024 * 1024;
/** The smallest reply this budget admits: one byte past the 16 MiB every org gets. */
const SMALLEST_LARGE = 16 * MiB + 1;
/** Replies waiting for room at once, all orgs; past it a reply is refused rather than queued. */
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

type Waiter = { seq: number; bytes: number; org: string; share: number; resolve: (release: () => void) => void; reject: (e: Error) => void; cleanup: () => void };
type Org = { held: number; count: number; line: Waiter[] };

let held = 0;
let waitingBytes = 0;
let waiterCount = 0;
let seq = 0;
const orgs = new Map<string, Org>();
let generation = 0;
const stats = { admitted: 0, waited: 0, refusedBeforeRun: 0, refusedAfterRun: 0, peakHeld: 0 };

const orgOf = (id: string): Org => {
  let o = orgs.get(id);
  if (!o) { o = { held: 0, count: 0, line: [] }; orgs.set(id, o); }
  return o;
};
const forget = (id: string) => {
  const o = orgs.get(id);
  if (o && o.held === 0 && o.count === 0 && o.line.length === 0) orgs.delete(id);
};
const fits = (o: Org, bytes: number, share: number) =>
  held + bytes <= EXEC_REPLY_BUDGET_BYTES && o.held + bytes <= share && o.count < EXEC_REPLY_ORG_MAX_LARGE;

/** One org's share: half the budget, or its own cap when larger (one reply of its cap always fits), never past the budget. */
export function orgShareFor(maxReplyBytes: number): number {
  return Math.min(EXEC_REPLY_BUDGET_BYTES, Math.max(EXEC_REPLY_ORG_SHARE_BYTES, maxReplyBytes));
}

/** Charge `bytes` to `id` now; the release is idempotent and a no-op after a test reset. */
function take(id: string, bytes: number): () => void {
  const o = orgOf(id);
  held += bytes;
  o.held += bytes;
  o.count++;
  stats.admitted++;
  if (held > stats.peakHeld) stats.peakHeld = held;
  const gen = generation;
  let done = false;
  return () => {
    if (done || gen !== generation) return;
    done = true;
    held -= bytes;
    o.held -= bytes;
    o.count--;
    forget(id);
    drain();
  };
}

/** Admit the oldest line head that fits, from any org, until none does. */
function drain(): void {
  for (;;) {
    let next: Waiter | null = null;
    for (const o of orgs.values()) {
      const w = o.line[0];
      if (w && fits(o, w.bytes, w.share) && (!next || w.seq < next.seq)) next = w;
    }
    if (!next) return;
    orgOf(next.org).line.shift();
    waitingBytes -= next.bytes;
    waiterCount--;
    next.cleanup();
    next.resolve(take(next.org, next.bytes));
  }
}

/** One call's place in the budget, decided before its command runs (admitBeforeRun). */
export type ReplyAdmission = {
  /** Admit this call's frame of `n` (over 16 MiB), waiting until `signal`. */
  admit: (n: number, signal?: AbortSignal) => Promise<() => void>;
  /** The call is over. Nothing is reserved, so nothing goes back; kept for the caller's one exit. */
  done: () => void;
};

/**
 * Decide, before the command runs, whether a call of `org` that may return up
 * to `maxReplyBytes` goes ahead: an admission, or the 503 to answer with.
 */
export function admitBeforeRun(org: string, maxReplyBytes: number): ReplyAdmission | ExecReplyBudgetExhausted {
  // The cap is never charged up front (a reply is, at its real size); it sets the org's share.
  const share = orgShareFor(maxReplyBytes);
  const o = orgs.get(org);
  if (o && o.count + o.line.length >= EXEC_REPLY_ORG_MAX_LARGE) {
    stats.refusedBeforeRun++;
    return new ExecReplyBudgetExhausted(
      `this organization already has ${o.count + o.line.length} exec replies over 16 MiB held or waiting on this control plane, `
        + `the most it may (${EXEC_REPLY_ORG_MAX_LARGE}). The command was not run. Retry when one has been downloaded.`,
      false, 'control_plane', EXEC_REPLY_BUDGET_BYTES, held,
    );
  }
  if (held + SMALLEST_LARGE > EXEC_REPLY_BUDGET_BYTES) {
    stats.refusedBeforeRun++;
    return new ExecReplyBudgetExhausted(
      `this control plane holds ${mib(held)} of its ${mib(EXEC_REPLY_BUDGET_BYTES)} budget for exec replies over 16 MiB, `
        + 'with no room for another. The command was not run. Retry shortly.',
      false, 'control_plane', EXEC_REPLY_BUDGET_BYTES, held,
    );
  }
  return { admit: (n, signal) => acquireExecReply(n, signal, org, share), done: () => {} };
}

/**
 * Admit one large reply of `bytes` for `org`, waiting in its org's line until
 * `signal` aborts. Resolves to its release (idempotent). Rejects with
 * ExecReplyBudgetExhausted (ran: true): the guest has already answered.
 */
export function acquireExecReply(bytes: number, signal?: AbortSignal, org = '', share = EXEC_REPLY_ORG_SHARE_BYTES): Promise<() => void> {
  const refuse = (why: string) => {
    stats.refusedAfterRun++;
    return new ExecReplyBudgetExhausted(
      `the command ran, but its ${mib(bytes)} reply ${why} (${mib(held)} of this control plane's ${mib(EXEC_REPLY_BUDGET_BYTES)} `
        + 'budget for exec replies over 16 MiB is held). It was not returned. Sending the call again runs the command again.',
      true, 'control_plane', EXEC_REPLY_BUDGET_BYTES, held,
    );
  };
  if (bytes > EXEC_REPLY_BUDGET_BYTES || bytes > share) return Promise.reject(refuse('is larger than the budget allows one organization'));
  const o = orgOf(org);
  if (o.line.length === 0 && fits(o, bytes, share)) return Promise.resolve(take(org, bytes));
  const refusal = signal?.aborted ? 'found no room before the call\'s deadline'
    : o.line.length >= EXEC_REPLY_ORG_MAX_LARGE ? 'found its organization\'s line full'
    : waiterCount >= MAX_WAITERS ? 'found the waiting line full' : null;
  if (refusal) { forget(org); return Promise.reject(refuse(refusal)); }
  stats.waited++;
  return new Promise<() => void>((resolve, reject) => {
    const onAbort = () => {
      const i = o.line.indexOf(w);
      if (i < 0) return;
      o.line.splice(i, 1);
      waitingBytes -= bytes;
      waiterCount--;
      forget(org);
      reject(refuse('found no room before the call\'s deadline'));
      drain(); // this org's next waiter may fit now
    };
    const w: Waiter = { seq: ++seq, bytes, org, share, resolve, reject, cleanup: () => signal?.removeEventListener('abort', onAbort) };
    signal?.addEventListener('abort', onAbort, { once: true });
    o.line.push(w);
    waitingBytes += bytes;
    waiterCount++;
  });
}

const mib = (n: number) => `${Math.round((n / MiB) * 10) / 10} MiB`;

/** For /metrics and tests. */
export function execReplyBudgetStats() {
  return {
    budgetBytes: EXEC_REPLY_BUDGET_BYTES, orgShareBytes: EXEC_REPLY_ORG_SHARE_BYTES, orgMaxLarge: EXEC_REPLY_ORG_MAX_LARGE,
    heldBytes: held, waitingBytes, waiters: waiterCount, ...stats,
  };
}

/** Bytes one org holds or waits for (tests). */
export function execReplyOrgUse(org: string): number {
  const o = orgs.get(org);
  return o ? o.held + o.line.reduce((n, w) => n + w.bytes, 0) : 0;
}

/** Test hook: forget every lease and waiter. Leases granted before it become no-ops. */
export function __resetExecReplyBudgetForTest(): void {
  generation++;
  held = 0;
  waitingBytes = 0;
  waiterCount = 0;
  for (const o of orgs.values()) for (const w of o.line.splice(0)) { w.cleanup(); w.reject(new Error('reset')); }
  orgs.clear();
  for (const k of Object.keys(stats) as Array<keyof typeof stats>) stats[k] = 0;
}
