// Retry helper for Postgres serialization & deadlock errors.
//
// Postgres can raise:
//   40001  serialization_failure  — only at SERIALIZABLE; another tx wrote
//                                    a row we'd read. App must retry the
//                                    whole tx.
//   40P01  deadlock_detected      — at any isolation level; two txs took
//                                    locks in opposing order; one was killed.
//                                    App must retry the whole tx.
//
// Both are transient — the operation is logically correct, the conflict
// is temporal. We retry with exponential backoff + jitter.
//
// postgres-js exposes the SQLSTATE on errors as `err.code`. Drizzle
// passes through unchanged.
//
// Usage:
//   await withRetry(() => db.transaction(async (tx) => { ... }));

const RETRYABLE = new Set(['40001', '40P01']);
const DEFAULT_MAX = 3;

export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: { max?: number; baseDelayMs?: number } = {},
): Promise<T> {
  const max = opts.max ?? DEFAULT_MAX;
  const base = opts.baseDelayMs ?? 25;
  let lastErr: any;
  for (let i = 0; i < max; i++) {
    try {
      return await fn();
    } catch (e: any) {
      lastErr = e;
      if (!RETRYABLE.has(e?.code) || i === max - 1) throw e;
      // exponential backoff with jitter: 25-50, 50-100, 100-200…
      const delay = base * Math.pow(2, i) * (1 + Math.random());
      console.warn(`[db.retry] ${e.code} on attempt ${i + 1}/${max} — backing off ${delay.toFixed(0)}ms`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}
