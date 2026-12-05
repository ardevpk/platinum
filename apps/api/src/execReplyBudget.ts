// ── LARGE EXEC REPLIES: A BOUND ON HOW MANY STREAM AT ONCE ──────────────────
//
// An org with its own execOutputMaxMiB (config.ts orgExecOutputMaxBytes) may get
// an /exec reply past the 16 MiB every other org is held to, up to 256 MiB.
// Such a reply is never held whole: it is passed through from the host agent to
// the client as it arrives, a few chunks at a time, with backpressure at every
// hop (api/execLargeReply.ts). What one costs this process is its buffers (the
// fetch's chunk, the response's), not its size, so the only bound is on how
// many stream at once: EXEC_REPLY_MAX_STREAMS (execReplyLimits.ts).
//
// The bound is decided before the command runs (admitBeforeRun): a call of an
// org with the setting is refused (503, nothing ran) only while this process is
// already streaming the most it may. A reply that turns out large once its
// command has run is always streamed, never refused after. Replies at or
// under 16 MiB never count, so an org's small commands (`node -v`, 100 of
// them at once) run whatever its large ones do. The host agent keeps the same
// bound on its side (vsockrpc_largereply.go).

import { EXEC_REPLY_MAX_STREAMS } from './execReplyLimits';

export { EXEC_REPLY_MAX_STREAMS };

/**
 * A call refused by a large-reply bound: this process's or its host agent's.
 * `ran` says whether the command ran (always false here; a host agent that
 * predates streaming can say otherwise).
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

let active = 0;
let generation = 0;
const stats = { started: 0, refusedBeforeRun: 0, peakActive: 0 };

/** Null when a call of an org with the setting may run now; else the 503 to answer with. */
export function admitBeforeRun(): ExecReplyBudgetExhausted | null {
  if (active < EXEC_REPLY_MAX_STREAMS) return null;
  stats.refusedBeforeRun++;
  return new ExecReplyBudgetExhausted(
    `this control plane is streaming ${active} exec replies over 16 MiB, the most it streams at once. `
      + 'The command was not run. Retry shortly.',
    false, 'control_plane', EXEC_REPLY_MAX_STREAMS, active,
  );
}

/** One large reply starts streaming; the release (idempotent) when it ends, however it ends. */
export function beginLargeStream(): () => void {
  active++;
  stats.started++;
  if (active > stats.peakActive) stats.peakActive = active;
  const gen = generation;
  let done = false;
  return () => {
    if (done || gen !== generation) return;
    done = true;
    active--;
  };
}

/** For /metrics and tests. */
export function execReplyBudgetStats() {
  return { maxStreams: EXEC_REPLY_MAX_STREAMS, activeStreams: active, ...stats };
}

/** Test hook: forget every stream. Releases from before it become no-ops. */
export function __resetExecReplyBudgetForTest(): void {
  generation++;
  active = 0;
  for (const k of Object.keys(stats) as Array<keyof typeof stats>) stats[k] = 0;
}
