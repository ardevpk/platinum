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
  for (const [k, t] of lastAuditMs) if (t < cutoff) lastAuditMs.delete(k);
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
  return rateCheck(key, ratePerS, burst, now).ok;
}

/**
 * Same token bucket as rateAllow, but it also reports how long the caller
 * should wait before the bucket has a whole token again. Exposed so a 429 can
 * carry a Retry-After instead of a bare refusal.
 */
export function rateCheck(
  key: string, ratePerS: number, burst: number, now: number = Date.now(),
): { ok: boolean; retryAfterS: number } {
  let b = buckets.get(key);
  if (!b) {
    buckets.set(key, { tokens: burst - 1, lastRefillMs: now });
    return { ok: true, retryAfterS: 0 };
  }
  const elapsedS = (now - b.lastRefillMs) / 1000;
  b.tokens = Math.min(burst, b.tokens + elapsedS * ratePerS);
  b.lastRefillMs = now;
  if (b.tokens < 1) return { ok: false, retryAfterS: Math.max(1, Math.ceil((1 - b.tokens) / ratePerS)) };
  b.tokens -= 1;
  return { ok: true, retryAfterS: 0 };
}

/**
 * Spawn admission for endpoints that mint a brand-new billed VM.
 *
 * The ORG bucket is checked FIRST and deliberately so: rateCheck always allows
 * (and creates a Map entry for) a never-seen key, so a rotating-IP caller
 * otherwise buys one free create plus one unevicted bucket per IP. Failing on
 * the un-rotatable org key first closes both windows. Note the ordering does
 * burn an org token on a request the IP bucket then denies: accepted, since an
 * IP-denied request is abusive traffic anyway.
 *
 * Either axis is independently disabled by passing a rate of 0.
 * Returns which bucket denied so the caller can label the 429 and the audit row.
 */
export function spawnAdmit(
  orgId: string, ip: string,
  orgRate: number, orgBurst: number, ipRate: number, ipBurst: number,
  now: number = Date.now(),
): { ok: true } | { ok: false; bucket: 'org' | 'ip'; retryAfterS: number; limitPerS: number; burst: number } {
  if (orgRate > 0) {
    const r = rateCheck(`spawn-org:${orgId}`, orgRate, orgBurst, now);
    if (!r.ok) return { ok: false, bucket: 'org', retryAfterS: r.retryAfterS, limitPerS: orgRate, burst: orgBurst };
  }
  if (ipRate > 0) {
    const r = rateCheck(`spawn:${ip}`, ipRate, ipBurst, now);
    if (!r.ok) return { ok: false, bucket: 'ip', retryAfterS: r.retryAfterS, limitPerS: ipRate, burst: ipBurst };
  }
  return { ok: true };
}

// Last time we wrote a throttle audit row for a given bucket key. Swept by the
// same interval as the buckets themselves so it cannot grow unbounded.
const lastAuditMs = new Map<string, number>();

/**
 * True at most once per 10s per key. A 429 audit row is a signal that an org or
 * an IP is flooding, not a per-request log stream: unsampled, a flood evicts the
 * org's genuine audit history (limits.audit_max_rows) and sheds unrelated
 * buffered rows fleet-wide. Dashboards must read these rows as an occurrence
 * signal, never as a denial count.
 */
export function shouldAuditThrottle(key: string, now: number = Date.now()): boolean {
  const prev = lastAuditMs.get(key) ?? 0;
  if (now - prev < 10_000) return false;
  lastAuditMs.set(key, now);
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
// A loopback peer means the request arrived through our OWN same-host reverse
// proxy (Caddy → 127.0.0.1:3000), so x-pt-peer-ip is the proxy, NOT the client —
// this is why audit rows all showed ::ffff:127.0.0.1. In that case the real
// client lives in the proxy-set headers (Caddy overwrites X-Real-IP with the
// immediate peer + preserves the X-Forwarded-For chain, so they're trustworthy).
const isLoopbackPeer = (ip: string): boolean =>
  ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' ||
  ip.startsWith('127.') || ip.startsWith('::ffff:127.');

export function clientIpFromHeaders(headers: Headers): string {
  const peer = headers.get('x-pt-peer-ip');
  // Direct-to-Bun (dev, or any non-proxied path): the TCP peer IS the client and
  // can't be spoofed — trust it. Behind our proxy the peer is loopback, so fall
  // through to the proxy-forwarded client IP.
  if (peer && !isLoopbackPeer(peer)) return peer;
  const forwarded =
    headers.get('cf-connecting-ip') ??
    headers.get('x-real-ip') ??
    // .trim() yields '' (not nullish) when x-forwarded-for is absent, so coalesce
    // on emptiness, not nullishness. Leftmost = original client.
    ((headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || '');
  return forwarded || peer || 'unknown';
}
