// Prepaid-credit spend gate — the single predicate every spend-starting path
// (create / start / clone / fork) asks before letting an org begin new
// compute. Deliberately strict at <= 0: the negative-grace window in the
// reconciler protects ALREADY-RUNNING boxes from the 60s sampling lag; it is
// not a license to start new ones on an empty wallet.
//
// Exemptions, in order:
//   - flag off                        → never blocked (metering-only legacy)
//   - platform admin (auth.role)     → callers gate on this BEFORE calling
//   - allowlist scoping               → non-empty list = only those orgs enforced
//   - internal orgs                   → bauth_organization.metadata.internal=true
//
// Fail-open on lookup errors: a transient DB blip must not turn into a
// platform-wide 402 outage. The debit side is equally fail-open (billing.ts),
// so the failure modes match: worst case is a short window of free spend,
// never a wrongly-blocked customer.

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { cfgBool, cfgJson, K } from './config';

// Executor = db or a drizzle transaction — the create path calls this inside
// its spawn transaction, the others from the request handler directly.
// Structural (`execute` only) because PostgresJsDatabase and PgTransaction
// don't share a nominal base; `any`-returning to accept both drizzle shapes.
type Executor = { execute: (q: any) => Promise<any> };

// Flag snapshot, DI-able so tests can drive both predicates against real DB
// rows without mutating the process-global config cache (same reasoning as
// billingGuard's getFlag param).
export type GateFlags = { enforced: boolean; allowlist: string[] | null };
function liveFlags(): GateFlags {
  const allow = cfgJson<string[]>(K.ENFORCE_ORG_ALLOWLIST);
  return { enforced: cfgBool(K.BILLING_ENFORCED), allowlist: Array.isArray(allow) ? allow : null };
}

// Is enforcement live for THIS org? (flag + allowlist scope + internal bypass)
export async function billingEnforcedFor(orgId: string, ex: Executor = db, flags: GateFlags = liveFlags()): Promise<boolean> {
  if (!flags.enforced) return false;
  const allow = flags.allowlist;
  if (Array.isArray(allow) && allow.length > 0 && !allow.includes(orgId)) return false;
  try {
    const rows = await ex.execute(sql`
      SELECT COALESCE(metadata->>'internal', '') AS internal
        FROM bauth_organization WHERE id = ${orgId} LIMIT 1
    `) as any[];
    if (rows[0]?.internal === 'true') return false;
  } catch (e: any) {
    console.warn(`[billing] internal-org lookup failed for ${orgId} (fail-open): ${e?.message ?? e}`);
    return false;
  }
  return true;
}

// True when the org must be refused new spend (enforced AND balance <= 0).
// A missing credit_accounts row reads as $0 — correct for enforcement: an org
// that never received a grant or purchase has nothing to spend.
export async function creditGateBlocked(orgId: string, ex: Executor = db, flags: GateFlags = liveFlags()): Promise<boolean> {
  if (!(await billingEnforcedFor(orgId, ex, flags))) return false;
  try {
    const rows = await ex.execute(sql`
      SELECT COALESCE((SELECT balance_micros FROM credit_accounts WHERE org_id = ${orgId}), 0) AS balance
    `) as any[];
    return Number(rows[0]?.balance ?? 0) <= 0;
  } catch (e: any) {
    console.warn(`[billing] balance lookup failed for ${orgId} (fail-open): ${e?.message ?? e}`);
    return false;
  }
}
