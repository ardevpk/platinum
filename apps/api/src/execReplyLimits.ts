// The limits on exec replies over 16 MiB (execReplyBudget.ts, api/execLargeReply.ts),
// read once from the environment. No imports.

function positiveInt(raw: string | undefined, dflt: number): number {
  if (raw === undefined || raw.trim() === '') return dflt;
  const v = Math.floor(Number(raw));
  return Number.isSafeInteger(v) && v >= 1 ? v : dflt;
}

/**
 * Large replies one control-plane process streams at once. Each holds a few
 * chunks (the fetch's and the response's, ~1 MiB), so 64 is tens of MiB.
 * PT_EXEC_LARGE_STREAMS_MAX, default 64.
 */
export const EXEC_REPLY_MAX_STREAMS = positiveInt(process.env.PT_EXEC_LARGE_STREAMS_MAX, 64);
/** The slowest a client may read a large reply. PT_EXEC_LARGE_REPLY_MIN_BPS, default 1 MiB/s. */
export const EXEC_REPLY_MIN_BYTES_PER_S = positiveInt(process.env.PT_EXEC_LARGE_REPLY_MIN_BPS, 1024 * 1024);
/** ...measured over this window. PT_EXEC_LARGE_REPLY_RATE_WINDOW_MS, default 30 s. */
export const EXEC_REPLY_RATE_WINDOW_MS = positiveInt(process.env.PT_EXEC_LARGE_REPLY_RATE_WINDOW_MS, 30_000);
