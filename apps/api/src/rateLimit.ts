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
 */
export function rateAllow(key: string, ratePerS: number, burst: number): boolean {
  const now = Date.now();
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
 * Extract caller IP from Hono context headers. Trusts x-real-ip /
 * x-forwarded-for from the immediate upstream (Caddy / Cloudflare).
 * Falls back to "unknown" so the bucket key is still consistent —
 * better to share-limit unknown callers than to silently disable.
 */
export function clientIpFromHeaders(headers: Headers): string {
  return (
    headers.get('cf-connecting-ip') ??
    headers.get('x-real-ip') ??
    (headers.get('x-forwarded-for') ?? '').split(',')[0].trim() ??
    'unknown'
  );
}
