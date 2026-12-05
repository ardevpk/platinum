// The limits on exec replies over 16 MiB (execReplyBudget.ts, api/execLargeReply.ts),
// read once from the environment. No imports, so config.ts can refuse an org
// cap these limits could never serve.

const MiB = 1024 * 1024;

function positiveInt(raw: string | undefined, dflt: number): number {
  if (raw === undefined || raw.trim() === '') return dflt;
  const v = Math.floor(Number(raw));
  return Number.isSafeInteger(v) && v >= 1 ? v : dflt;
}

function fraction(raw: string | undefined, dflt: number): number {
  const v = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(v) && v > 0 && v <= 1 ? v : dflt;
}

/** Bytes of large exec replies one control-plane process holds at once. PT_EXEC_LARGE_REPLY_BUDGET_BYTES, default 512 MiB. */
export const EXEC_REPLY_BUDGET_BYTES = positiveInt(process.env.PT_EXEC_LARGE_REPLY_BUDGET_BYTES, 512 * MiB);
/** The most of it one org holds. PT_EXEC_LARGE_REPLY_ORG_SHARE, a fraction, default 0.5. */
export const EXEC_REPLY_ORG_SHARE_BYTES = Math.floor(EXEC_REPLY_BUDGET_BYTES * fraction(process.env.PT_EXEC_LARGE_REPLY_ORG_SHARE, 0.5));
/** Large replies one org has held or waiting at once. PT_EXEC_LARGE_REPLY_ORG_MAX, default 2. */
export const EXEC_REPLY_ORG_MAX_LARGE = positiveInt(process.env.PT_EXEC_LARGE_REPLY_ORG_MAX, 2);
/** The slowest a client may read a large reply. PT_EXEC_LARGE_REPLY_MIN_BPS, default 1 MiB/s. */
export const EXEC_REPLY_MIN_BYTES_PER_S = positiveInt(process.env.PT_EXEC_LARGE_REPLY_MIN_BPS, MiB);
/** ...measured over this window. PT_EXEC_LARGE_REPLY_RATE_WINDOW_MS, default 30 s. */
export const EXEC_REPLY_RATE_WINDOW_MS = positiveInt(process.env.PT_EXEC_LARGE_REPLY_RATE_WINDOW_MS, 30_000);
