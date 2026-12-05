// The limits on exec replies over 16 MiB (execReplyBudget.ts, api/execLargeReply.ts),
// read once from the environment. No imports.

function positiveInt(raw: string | undefined, dflt: number): number {
  if (raw === undefined || raw.trim() === '') return dflt;
  const v = Math.floor(Number(raw));
  return Number.isSafeInteger(v) && v >= 1 ? v : dflt;
}

/**
 * Large replies one control-plane process streams at once. A slow stream costs
 * about 9 MiB of RSS while it runs (64 slow 64 MiB reads, 40 streaming, the
 * rest waiting: +360 MiB with the clients in the same process; the fetch's
 * read-ahead, the response's, chunks not yet collected), so 24 keeps them near
 * ~216 MiB. A waiting reply costs nothing here. PT_EXEC_LARGE_STREAMS_MAX, default 24.
 */
export const EXEC_REPLY_MAX_STREAMS = positiveInt(process.env.PT_EXEC_LARGE_STREAMS_MAX, 24);
/** The slowest a client may read a large reply. PT_EXEC_LARGE_REPLY_MIN_BPS, default 1 MiB/s. */
export const EXEC_REPLY_MIN_BYTES_PER_S = positiveInt(process.env.PT_EXEC_LARGE_REPLY_MIN_BPS, 1024 * 1024);
/** ...measured over this window. PT_EXEC_LARGE_REPLY_RATE_WINDOW_MS, default 30 s. */
export const EXEC_REPLY_RATE_WINDOW_MS = positiveInt(process.env.PT_EXEC_LARGE_REPLY_RATE_WINDOW_MS, 30_000);
