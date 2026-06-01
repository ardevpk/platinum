// In-memory token bucket for per-(IP, route) rate limit. Used to bound DoS
// against the spawn endpoint — stolen-token or rogue-script can otherwise
// flood the scheduler before PT_ORG_MAX_INFLIGHT throttles them.
//
// Why in-memory: at 10k users on a single CP we're talking ≤10k buckets;
// ~80 bytes each = ~800 KB. No Redis dependency, no extra process.
// On CP restart, buckets reset — acceptable: bursts re-allowed for a few
// seconds, which is less of a concern than a hard external dep.
//
// Multi-CP HA caveat: each CP keeps its own buckets, so the effective
// global rate is N × the configured rate. Document if/when HA lands.

interface Bucket {
  tokens: number;
  lastRefillMs: number;
}

const buckets = new Map<string, Bucket>();

// Periodic eviction so stale IPs don't accumulate. 10 min idle → drop.
// At ~80B/bucket × 10k IPs = 800 KB, no urgency, but keeps the map clean.
setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [k, b] of buckets) if (b.lastRefillMs < cutoff) buckets.delete(k);
}, 5 * 60 * 1000);

/**
 * Token-bucket rate check. Returns true if the request is allowed (and
 * deducts a token). Returns false if rate-limited.
 *
 * @param key      Unique identifier (typically `ip:route`).
 * @param ratePerS Refill rate in tokens per second (e.g. 5 = 5 req/s sustained).
 * @param burst    Max bucket size (e.g. 20 = allow short 20-req burst).
 * @param now      Current time in ms; defaults to Date.now(). Injectable so
 *                 refill behaviour is testable without sleeping (flaky) — prod
 *                 callers never pass it.
 */
export function rateAllow(key: string, ratePerS: number, burst: number, now: number = Date.now()): boolean {
  let b = buckets.get(key);
  if (!b) {
    b = { tokens: burst - 1, lastRefillMs: now };
    buckets.set(key, b);
    return true;
  }
  const elapsedS = (now - b.lastRefillMs) / 1000;
  b.tokens = Math.min(burst, b.tokens + elapsedS * ratePerS);
  b.lastRefillMs = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

/**
 * Extract caller IP from Hono context headers.
 *
 * x-pt-peer-ip is stamped by Bun.serve at the request entry (server.ts) from
 * `srv.requestIP(req)`. That's the actual TCP peer — can't be spoofed by a
 * client because Bun overwrites whatever the client sent. Prefer it.
 *
 * The other headers are upstream-supplied: cf-connecting-ip (Cloudflare),
 * x-real-ip (Caddy), x-forwarded-for (general). Trusted only as a fallback
 * for when CP runs behind a chain that does NOT carry the x-pt-peer-ip we
 * stamp ourselves — practically: dev mode talking direct to Bun without the
 * server.ts wrapper, which shouldn't happen in prod.
 *
 * Falls back to "unknown" so the bucket key stays consistent — better to
 * share-limit unknown callers than to silently disable.
 */
export function clientIpFromHeaders(headers: Headers): string {
  return (
    headers.get('x-pt-peer-ip') ??
    headers.get('cf-connecting-ip') ??
    headers.get('x-real-ip') ??
    // .trim() yields '' (not nullish) when x-forwarded-for is absent, so the
    // final fallback must coalesce on emptiness, not nullishness.
    ((headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown')
  );
}
