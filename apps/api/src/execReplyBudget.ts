// ── LARGE EXEC REPLIES: A BOUND ON HOW MANY STREAM AT ONCE ──────────────────
//
// An org with its own execOutputMaxMiB (config.ts orgExecOutputMaxBytes) may get
// an /exec reply past the 16 MiB every other org is held to, up to 256 MiB.
// Such a reply is never held whole: it is passed through from the host agent to
// the client as it arrives, with backpressure at every hop
// (api/execLargeReply.ts). What one costs this process is its buffers while it
// streams (~9 MiB measured for a slow one), so the bound is on how many stream at once:
// EXEC_REPLY_MAX_STREAMS (execReplyLimits.ts).
//
// Nothing is decided before a command runs, and small replies never count: an
// org's 100 parallel `node -v` run whatever its large replies do. A slot is
// taken when a large reply STARTS (its frame's length is in), atomically. With
// none free the reply waits, in line, for one: the guest holds its bytes and the
// host reads none, so a waiting reply costs nothing here. The wait is bounded
// by the call's own deadline; past it the call fails with the command run (500,
// command_ran true, retryable false: a 502 or 503 body is replaced at the edge).
//
// Fair share: while replies of another org wait, an org holds at most
// EXEC_REPLY_ORG_SHARE slots (a quarter of the bound); one org alone may use
// them all. So one org's slow downloads cannot starve the others.

import { EXEC_REPLY_MAX_STREAMS } from './execReplyLimits';

export { EXEC_REPLY_MAX_STREAMS };

/** Slots one org holds while another org's reply waits. */
export const EXEC_REPLY_ORG_SHARE = Math.max(1, Math.floor(EXEC_REPLY_MAX_STREAMS / 4));

/**
 * A large reply that could not be streamed: no slot here (or on its host agent)
 * before the call's deadline. `ran` says whether the command ran (always, once
 * its reply has started; a host agent's refusal may say otherwise).
 */
export class ExecReplyBudgetExhausted extends Error {
  readonly code = 'exec_output_budget_exhausted';
  readonly retryAfterS = 1;
  constructor(
    message: string,
    public readonly ran: boolean,
    public readonly where: 'control_plane' | 'host',
    public readonly maxStreams: number | null,
    public readonly activeStreams: number | null,
  ) {
    super(message);
    this.name = 'ExecReplyBudgetExhausted';
  }
}

type Waiter = { org: string; resolve: (release: () => void) => void; reject: (e: Error) => void; cleanup: () => void };

let active = 0;
const byOrg = new Map<string, number>();
const line: Waiter[] = [];
let generation = 0;
const stats = { started: 0, waited: 0, timedOut: 0, peakActive: 0 };

function take(org: string): () => void {
  active++;
  byOrg.set(org, (byOrg.get(org) ?? 0) + 1);
  stats.started++;
  if (active > stats.peakActive) stats.peakActive = active;
  const gen = generation;
  let done = false;
  return () => {
    if (done || gen !== generation) return;
    done = true;
    active--;
    const n = (byOrg.get(org) ?? 1) - 1;
    if (n > 0) byOrg.set(org, n); else byOrg.delete(org);
    grant();
  };
}

/** May a reply of `org` start now? A free slot, and the org under its share unless no other org waits. */
function mayStart(org: string): boolean {
  if (active >= EXEC_REPLY_MAX_STREAMS) return false;
  if ((byOrg.get(org) ?? 0) < EXEC_REPLY_ORG_SHARE) return true;
  return !line.some((w) => w.org !== org);
}

/** Start waiting replies in line order; one whose org is past its share waits while another org's goes first. */
function grant(): void {
  for (let i = 0; i < line.length && active < EXEC_REPLY_MAX_STREAMS;) {
    const w = line[i];
    if (!mayStart(w.org)) { i++; continue; }
    line.splice(i, 1);
    w.cleanup();
    w.resolve(take(w.org));
  }
}

/**
 * A slot for one large reply of `org`, taken atomically: at once when one is
 * free (and the org is within its share), else in line until `signal` (the
 * call's deadline) aborts. Resolves to its release (idempotent); rejects with
 * ExecReplyBudgetExhausted (ran: true).
 */
export function acquireLargeStream(org: string, signal?: AbortSignal): Promise<() => void> {
  if (!line.length && mayStart(org)) return Promise.resolve(take(org));
  const refuse = () => {
    stats.timedOut++;
    return new ExecReplyBudgetExhausted(
      `the command ran, but its reply is over 16 MiB and this control plane was streaming the most it may `
        + `(${active} of ${EXEC_REPLY_MAX_STREAMS}) until the call's deadline. It was not returned, and the command `
        + 'must not be sent again blindly: it would run again.',
      true, 'control_plane', EXEC_REPLY_MAX_STREAMS, active,
    );
  };
  if (signal?.aborted) return Promise.reject(refuse());
  stats.waited++;
  return new Promise<() => void>((resolve, reject) => {
    const onAbort = () => {
      const i = line.indexOf(w);
      if (i < 0) return;
      line.splice(i, 1);
      reject(refuse());
      grant(); // this org's absence may let another start
    };
    const w: Waiter = { org, resolve, reject, cleanup: () => signal?.removeEventListener('abort', onAbort) };
    signal?.addEventListener('abort', onAbort, { once: true });
    line.push(w);
    grant();
  });
}

/** For /metrics and tests. */
export function execReplyBudgetStats() {
  return { maxStreams: EXEC_REPLY_MAX_STREAMS, orgShare: EXEC_REPLY_ORG_SHARE, activeStreams: active, waiting: line.length, ...stats };
}

/** Streams one org holds (tests). */
export function execReplyOrgStreams(org: string): number { return byOrg.get(org) ?? 0; }

/** Test hook: forget every stream and waiter. Releases from before it become no-ops. */
export function __resetExecReplyBudgetForTest(): void {
  generation++;
  active = 0;
  byOrg.clear();
  for (const w of line.splice(0)) { w.cleanup(); w.reject(new Error('reset')); }
  for (const k of Object.keys(stats) as Array<keyof typeof stats>) stats[k] = 0;
}
