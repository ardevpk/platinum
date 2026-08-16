import { and, asc, eq, gt } from 'drizzle-orm';
import { db } from './db/client';
import { cacheNodes } from './db/schema';
import { issueCacheGrant } from './cacheGrant';

const TOPOLOGY_CACHE_MS = 5_000;
const NODE_FRESH_MS = 30_000;

export type RegionalCacheConfig = {
  version: 1;
  region: string;
  endpoints: Array<{ url: string; weight: number; pin?: string[] }>;
  grant?: string;
  grantExpiresAt?: string;
};

type Cached = { expires: number; value: Array<{ url: string; weight: number; pin?: string[] }> };
const cache = new Map<string, Cached>();

const SPKI_PIN_RE = /^[0-9a-f]{64}$/;

/** Draining nodes finish already-issued requests but never receive new grants. */
export function cacheNodeEligibleForTopology(state: string): boolean {
  return state === 'ready';
}

/**
 * `metadata.spkiPin` accepts both shapes: a bare string (what /register
 * currently writes — one node reports one current cert) and an array (the
 * eventual rotation-set shape, old+new pins shipped together so a key
 * rotation doesn't race the host's 5s topology cache). Normalising here
 * means a future rotation feature can start writing arrays without a data
 * migration. Anything that isn't exactly 64 lowercase hex chars is DROPPED,
 * never shipped: on the host side a malformed pin rejects the whole
 * endpoint, so a bad value here would silently dark an otherwise-healthy
 * node rather than just losing one stale rotation entry.
 */
function normalizeSpkiPins(raw: unknown): string[] {
  const candidates = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  return candidates.filter((p): p is string => typeof p === 'string' && SPKI_PIN_RE.test(p));
}

async function healthyEndpoints(region: string, now: Date): Promise<Array<{ url: string; weight: number; pin?: string[] }>> {
  const hit = cache.get(region);
  if (hit && hit.expires > now.getTime()) return hit.value;
  // Only READY and recently heartbeating nodes enter host topology. Draining,
  // disabled, registering and stale nodes disappear after this bounded cache.
  const rows = await db.select({ endpoint: cacheNodes.endpoint, weight: cacheNodes.weight, metadata: cacheNodes.metadata })
    .from(cacheNodes)
    .where(and(
      eq(cacheNodes.region, region),
      eq(cacheNodes.state, 'ready'),
      gt(cacheNodes.lastHeartbeat, new Date(now.getTime() - NODE_FRESH_MS)),
    ))
    .orderBy(asc(cacheNodes.id));
  // The host agent's regionalCacheConfig decodes `pin` as a JSON array of hex
  // strings (a set, not a single value — see normalizeSpkiPins above), and
  // treats a MISSING key as a hard parse rejection, same as a malformed one,
  // never as "skip verification". So this key is omitted entirely (not sent
  // as `pin: []`) whenever there is nothing valid to ship.
  const value = rows.map(r => {
    const pins = normalizeSpkiPins((r.metadata as Record<string, unknown> | null)?.spkiPin);
    return { url: r.endpoint, weight: Math.max(1, Number(r.weight) || 1), ...(pins.length ? { pin: pins } : {}) };
  });
  cache.set(region, { expires: now.getTime() + TOPOLOGY_CACHE_MS, value });
  return value;
}

export async function regionalCacheConfigForHost(hostId: string, region: string, now = new Date()): Promise<RegionalCacheConfig> {
  const endpoints = await healthyEndpoints(region, now);
  if (endpoints.length === 0) return { version: 1, region, endpoints: [] };
  const grant = issueCacheGrant(hostId, region, now);
  // No stable signing key in production means no data-plane topology. This is
  // deliberately an empty config, not an unsigned/static fleet credential.
  if (!grant) return { version: 1, region, endpoints: [] };
  return { version: 1, region, endpoints, grant: grant.token, grantExpiresAt: grant.expiresAt };
}

export function resetCacheTopologyForTest(): void { cache.clear(); }
