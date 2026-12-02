// Which sandboxes on a host get the residential proxy URL right now
// (POST /internal/hosts/:id/residential-proxy, residentialProxy.ts), from which
// provider, and which orgs may ask for it at all.

import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes } from './db/schema';
import { storedPolicy } from './api/network';
import { creditGateBlockReason } from './billingGate';
import { cfgBool, cfgJson, K } from './config';
import { residentialHealth } from './residentialHealth';
import { ispClaimOf, ispGrantUrls } from './ispPool';
import {
  chooseResidentialProvider, configuredResidentialProviders, ResidentialProxyUnavailable,
  residentialProxyConfigured, residentialProxyUrl,
} from './residentialProxy';

/** A credential is configured AND flags.residential_proxy_enabled is on. */
export function residentialProxyEnabled(): boolean {
  if (!residentialProxyConfigured()) return false;
  try { return cfgBool(K.RESIDENTIAL_PROXY); } catch { return true; }
}

// WHY A POSITIVE BALANCE IS NOT ENOUGH. Every signup gets a trial credit, and
// the proxy egresses through Platinum's own residential provider account. With
// the balance as the only test, a stranger could sign up and spend the trial on
// credential stuffing or scraping from residential IPs that are billed to, and
// reported against, that account. So the proxy asks for money the org has
// actually paid: credit_ledger.cash_delta_cents, which only Stripe purchases
// and auto top-ups set (credits.ts CASH_LEDGER_TYPES), and which refunds and
// lost chargebacks subtract. Trial, milestone, promotion and admin grants leave
// it NULL, so none of them count. An org whose payments were all refunded is
// back to zero and loses the proxy again.
//
// Internal and postpaid orgs pass without a payment: both are operator-set
// (billingGate.ts) and both already answer for what they spend. An operator can
// also decide per org with limits.org_overrides[orgId].residentialProxy: true
// lets an org in before it has paid (an enterprise trial), false refuses one
// that would otherwise pass (the per-org abuse switch). Neither beats
// flags.residential_proxy_enabled, and none of this replaces the credit gate:
// a paid org at $0 is still refused by creditGateBlockReason.
export interface ResidentialPaySignals {
  /** limits.org_overrides[orgId].residentialProxy, when it is a boolean. */
  override: boolean | undefined;
  internal: boolean;
  postpaid: boolean;
  /** Net real cash paid, USD cents: SUM(credit_ledger.cash_delta_cents). */
  cashPaidCents: number;
}

export function residentialPayAllows(s: ResidentialPaySignals): boolean {
  if (s.override !== undefined) return s.override;
  return s.internal || s.postpaid || s.cashPaidCents > 0;
}

/** The org's residentialProxy override; anything but a boolean reads as absent. */
function residentialProxyOverride(orgId: string): boolean | undefined {
  try {
    const v = (cfgJson<Record<string, { residentialProxy?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.residentialProxy;
    return typeof v === 'boolean' ? v : undefined;
  } catch { return undefined; }
}

type Executor = { execute: (q: any) => Promise<any> };

/**
 * May this org use the residential proxy (see above)? One round trip, skipped
 * when an override decides.
 *
 * THROWS on a lookup error, unlike creditGateBlockReason, which fails open.
 * Failing open would hand a residential IP to an org that never paid; failing
 * closed would make residentialGrants leave the sandbox out, which the host
 * reads as a refusal and drops a paying customer's grant over a DB blip. An
 * error is neither: the request 500s, a create or /network can be retried, and
 * the host keeps its cached grant until upstreamCredStale (upstream.go).
 */
export async function residentialProxyPaidFor(orgId: string, ex: Executor = db): Promise<boolean> {
  const override = residentialProxyOverride(orgId);
  if (override !== undefined) return override;
  const rows = await ex.execute(sql`
    SELECT
      COALESCE((SELECT metadata->>'internal' FROM bauth_organization WHERE id = ${orgId} LIMIT 1), '') AS internal,
      COALESCE((SELECT metadata->>'postpaid' FROM bauth_organization WHERE id = ${orgId} LIMIT 1), '') AS postpaid,
      COALESCE((SELECT SUM(cash_delta_cents) FROM credit_ledger
                 WHERE org_id = ${orgId} AND cash_delta_cents IS NOT NULL), 0)::bigint AS cash
  `) as any[];
  return residentialPayAllows({
    override,
    internal: rows[0]?.internal === 'true',
    postpaid: rows[0]?.postpaid === 'true',
    cashPaidCents: Number(rows[0]?.cash ?? 0),
  });
}

/**
 * The saved browser profile a browser's sandbox was started from, or null.
 * Read from the reserved metadata the browsers service puts on the create
 * (browsers/service.ts initialize), beside browser_id. Callers cannot set
 * either: the create strips both from caller metadata and adds back only the
 * in-process service's (sandboxes.ts stripReservedMetadata, serviceMetadataOf),
 * and a fork or clone does not carry them (carriedMetadata).
 */
export function browserProfileOf(r: { orgId: string; metadata: unknown }): { orgId: string; profileId: string } | null {
  const m = r.metadata as { browser_id?: unknown; browser_profile_id?: unknown } | null | undefined;
  if (!m || typeof m !== 'object' || typeof m.browser_id !== 'string') return null;
  const profileId = m.browser_profile_id;
  return typeof profileId === 'string' && profileId ? { orgId: r.orgId, profileId } : null;
}

// WHICH PROVIDER. A deployment can list several (RESIDENTIAL_PROXY_PROVIDERS,
// residentialProxy.ts); chooseResidentialProvider picks one per sandbox from
// three inputs read here: the provider the sandbox already has, the operator's
// per-org choice, and this node's health view (residentialHealth.ts).
//
// The provider a sandbox got is recorded in sandboxes.metadata.residentialProvider
// (a platform key: callers cannot set it, a fork or clone does not carry it,
// vendor APIs do not echo it). That record is what keeps a sandbox on its
// provider across grant refreshes and across control-plane nodes, and what
// usage will be attributed by per provider. It is written only when it changes,
// with a jsonb merge, so a grant refresh costs no write. No migration: a row
// without it has no provider yet and gets the first healthy one, which on a
// one-provider deployment is the provider it was already using.
export const RESIDENTIAL_PROVIDER_KEY = 'residentialProvider';

/** The provider recorded on a sandbox row, or null. */
export function residentialProviderOf(r: { metadata: unknown }): string | null {
  const v = (r.metadata as Record<string, unknown> | null | undefined)?.[RESIDENTIAL_PROVIDER_KEY];
  return typeof v === 'string' && v ? v : null;
}

/** limits.org_overrides[orgId].residentialProvider: the provider an operator put
 *  this org on. A name that is not configured here is ignored (the normal order
 *  applies); anything but a string reads as absent. */
export function residentialProviderOverride(orgId: string): string | null {
  try {
    const v = (cfgJson<Record<string, { residentialProvider?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.residentialProvider;
    return typeof v === 'string' && v ? v.toLowerCase() : null;
  } catch { return null; }
}

/** The provider and proxy URL one granted sandbox gets. A browser started from a
 *  saved profile shares that profile's session (residentialProxy.ts
 *  residentialSessionKey), anything else has its own. */
export function residentialGrantFor(
  r: { id: string; orgId: string; metadata: unknown },
  country: string | null,
  healthy: (name: string) => boolean = residentialHealth.healthy,
): { provider: string; url: string } {
  const provider = chooseResidentialProvider({
    order: configuredResidentialProviders(),
    current: residentialProviderOf(r),
    preferred: residentialProviderOverride(r.orgId),
    healthy,
  });
  if (!provider) throw new ResidentialProxyUnavailable();
  return { provider, url: residentialProxyUrl(r.id, { country, profile: browserProfileOf(r), provider }) };
}

/** The proxy URL one granted sandbox gets (residentialGrantFor). */
export function residentialGrantUrl(r: { id: string; orgId: string; metadata: unknown }, country: string | null): string {
  return residentialGrantFor(r, country).url;
}

/** Records the provider a sandbox's grant now comes from. A failed write is
 *  logged, not thrown: the grant is still right, and the next refresh retries. */
async function recordResidentialProvider(sandboxId: string, provider: string): Promise<void> {
  try {
    await db.execute(sql`
      UPDATE sandboxes
         SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(${RESIDENTIAL_PROVIDER_KEY}::text, ${provider}::text)
       WHERE id = ${sandboxId}`);
  } catch (e) {
    console.warn(`[residential] could not record provider ${provider} on ${sandboxId}: ${(e as Error)?.message ?? e}`);
  }
}

/**
 * The proxy URL for each of `sandboxIds` that is placed on `hostId`, has the
 * residential proxy in its policy, and belongs to an org the credit gate lets
 * spend and that has paid (residentialProxyPaidFor). Every other id is left
 * out, which the host reads as a refusal. This is what withdraws a grant made
 * before either answer changed, within the host's re-check interval. A sandbox
 * whose provider changed (its first grant, or a failover) has it recorded.
 *
 * A browser's sandbox with a static ISP claim (ispPool.ts) gets the URL of its
 * claimed IP instead of a residential session, under the same gates, and only
 * while the claim is open and held by its org; it never falls back to a
 * residential exit, which would be a different address.
 */
export async function residentialGrants(
  hostId: string,
  sandboxIds: string[],
  healthy: (name: string) => boolean = residentialHealth.healthy,
): Promise<Array<{ sandboxId: string; url: string }>> {
  if (!residentialProxyEnabled() || sandboxIds.length === 0) return [];
  const rows = await db.select({ id: sandboxes.id, orgId: sandboxes.orgId, metadata: sandboxes.metadata })
    .from(sandboxes)
    .where(and(inArray(sandboxes.id, sandboxIds), eq(sandboxes.hostId, hostId)));
  const out: Array<{ sandboxId: string; url: string }> = [];
  const isp: Array<{ id: string; orgId: string; claimId: string }> = [];
  for (const r of rows) {
    const res = storedPolicy(r)?.residential;
    if (!res || await creditGateBlockReason(r.orgId)) continue;
    if (!await residentialProxyPaidFor(r.orgId)) continue;
    const claimId = ispClaimOf(r);
    if (claimId) { isp.push({ id: r.id, orgId: r.orgId, claimId }); continue; }
    const grant = residentialGrantFor(r, res.country, healthy);
    if (grant.provider !== residentialProviderOf(r)) await recordResidentialProvider(r.id, grant.provider);
    out.push({ sandboxId: r.id, url: grant.url });
  }
  // One read for every ISP sandbox of the batch: a claim no longer held is left out (refused).
  for (const [sandboxId, url] of await ispGrantUrls(isp)) out.push({ sandboxId, url });
  return out;
}
