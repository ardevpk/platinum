// A managed-proxy browser placed in the region nearest its exit country (browsers.region_near_exit,
// off by default; per org browserRegionNearExit).
//
// Every page round trip of a managed-proxy browser goes guest → host → the provider's gateway →
// the residential exit → the site, and back. With the guest in eu-west and the exit in the US, each
// of them crosses the Atlantic: on Dev (2026-12-04, eu-west guest, n = 24 and 20) one round trip
// through a US exit took p50 249 ms against 81 ms through a French one, and a first navigation to
// example.com p50 1.9 s against 0.55 s. A guest in the exit's region takes the ocean out of every
// round trip.
//
// The price is the client's: the CDP URL is then the far region's, and a client near the old region
// pays the distance on every CDP command. That is why this is a per-org opt-in, for orgs whose
// clients run near their exits (an org whose agents run in us-east and browse through US exits wins
// on both legs).
//
// Only a create that leaves placement to the platform moves: no region named, no saved profile
// (a profile's browsers keep running where they always have: its exit session, its pinned machine
// and its sites' view of it stay as they were), a managed proxy with a country, a region named for
// that country in browsers.exit_regions, and the org allowed to use it. The create is then forwarded
// whole to that region with `region` added, exactly as if the caller had named it. A region that
// refuses before anything was made there (the browser template not copied there yet, no capacity,
// not granted, unreachable) is skipped for SKIP_MS and the create is made here as before, so turning
// this on never fails a create that succeeds today.

import type { Context } from 'hono';
import { and, eq } from 'drizzle-orm';
import { gunzipSync, brotliDecompressSync, inflateSync } from 'node:zlib';
import { db } from '../db/client';
import { browsers } from './schema';
import { browserExitRegion, browserRegionNearExitOn, orgMayUseRegion } from '../config';
import { normalizeToPublicRegion } from '../regions';
import { PROXY_HEADER, servedHere } from '../crossRegionProxy';
import { regionalCreate } from '../regionalCreate';
import type { AuthCtx } from '../auth';

/** How long a region that refused a placed create is not asked again. */
export const SKIP_MS = 60_000;

/** What of a create the placement reads: the route's parsed body. */
export type NearExitInput = {
  region?: string;
  profile_id?: string;
  proxy?: { type: string; country?: string | null } | Record<string, unknown>;
};

export type NearExit = { region: string } | { skip: string };

const skipped = new Map<string, number>();
/** Tests: forget every refusal. */
export function resetNearExit(): void { skipped.clear(); }

/** Where a create goes, or why it stays: no I/O, never throws. */
export function nearExitRegion(orgId: string, input: NearExitInput, proxied: boolean, now = Date.now()): NearExit {
  if (input.region) return { skip: 'the create names its region' };
  if (proxied) return { skip: 'forwarded by another region' };
  if (!browserRegionNearExitOn(orgId)) return { skip: 'off' };
  if (input.profile_id) return { skip: 'a saved profile stays where it runs' };
  const proxy = input.proxy as { type?: unknown; country?: unknown } | undefined;
  if (proxy?.type !== 'managed' || typeof proxy.country !== 'string' || !proxy.country) return { skip: 'no managed exit country' };
  const named = browserExitRegion(proxy.country);
  if (!named) return { skip: `no region for exit country ${proxy.country.toUpperCase()}` };
  const region = normalizeToPublicRegion(named);
  if (!region) return { skip: `unknown region ${named}` };
  if (servedHere(region)) return { skip: 'served here' };
  if (!orgMayUseRegion(orgId, region)) return { skip: `${region} is not enabled for the org` };
  if ((skipped.get(region) ?? 0) > now) return { skip: `${region} refused within ${SKIP_MS / 1000} s` };
  return { region };
}

/** Refusals that mean the region made nothing for this create, so it can be made here instead. */
const NOTHING_MADE: Record<number, Set<string>> = {
  403: new Set(['region_not_enabled']),
  409: new Set(['template_not_resident']),
  502: new Set(['region_loop']),
  503: new Set(['browser_template_unavailable', 'capacity']),
};
/** Errors of a forward that never reached the region (nothing can have been made there). */
const UNREACHED = /^(ConnectionRefused|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|FailedToOpenSocket|UnableToConnect)$/;

async function refusalCode(res: Response): Promise<string | null> {
  if (!NOTHING_MADE[res.status]) return null;
  try {
    let bytes = Buffer.from(await res.clone().arrayBuffer());
    // The forward keeps the region's Content-Encoding (crossRegionProxy.ts decompress: false).
    const enc = (res.headers.get('content-encoding') ?? '').toLowerCase();
    if (enc === 'gzip') bytes = gunzipSync(bytes);
    else if (enc === 'br') bytes = brotliDecompressSync(bytes);
    else if (enc === 'deflate') bytes = inflateSync(bytes);
    const code = JSON.parse(bytes.toString('utf8'))?.code;
    return typeof code === 'string' && NOTHING_MADE[res.status].has(code) ? code : null;
  } catch { return null; }
}

/** A keyed create this region already made: its retry is replayed here, never placed again. */
async function keyedHere(auth: AuthCtx, idemKey: string | null): Promise<boolean> {
  if (!idemKey) return false;
  const actorKey = auth.apiKeyId ?? auth.userId ?? 'org';
  const [row] = await db.select({ id: browsers.id }).from(browsers)
    .where(and(eq(browsers.orgId, auth.orgId), eq(browsers.actorKey, actorKey), eq(browsers.idempotencyKey, idemKey))).limit(1);
  return !!row;
}

/**
 * The create forwarded to the region nearest its exit, or null: make it here. `raw` is the caller's
 * JSON body as sent; the region gets it with `region` added.
 */
export async function placeNearExit(
  c: Context, auth: AuthCtx, raw: Record<string, unknown>, input: NearExitInput, idemKey: string | null,
): Promise<Response | null> {
  const near = nearExitRegion(auth.orgId, input, c.req.header(PROXY_HEADER) === '1');
  if ('skip' in near) return null;
  if (await keyedHere(auth, idemKey)) return null;
  const { region } = near;
  const country = String((input.proxy as { country?: string }).country).toUpperCase();
  let res: Response | null;
  try {
    res = await regionalCreate(c, region, false, JSON.stringify({ ...raw, region }));
  } catch (e) {
    const code = String((e as { code?: unknown })?.code ?? '');
    if (!UNREACHED.test(code)) throw e;
    skipped.set(region, Date.now() + SKIP_MS);
    console.warn(`[browsers] near-exit region ${region} unreachable (${code}): made here; skipped for ${SKIP_MS / 1000} s`);
    return null;
  }
  if (!res) return null;
  const refused = await refusalCode(res);
  if (refused) {
    skipped.set(region, Date.now() + SKIP_MS);
    console.warn(`[browsers] near-exit region ${region} refused (${res.status} ${refused}): made here; skipped for ${SKIP_MS / 1000} s`);
    return null;
  }
  if (res.status < 400) console.log(`[browsers] create placed in ${region}, near its exit country ${country}`);
  return res;
}
