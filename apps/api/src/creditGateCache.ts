// The credit gate's ADMIT cache for a create, clone or fork of an org with the
// setting spawnFewerRoundTrips (config.ts flags.spawn_fewer_round_trips; off by
// default). The gate itself, and every caller without the setting, stay in
// billingGate.ts, unchanged.
//
// billingGate is read through its namespace, not a named import: unit tests
// that replace that module with a partial mock (mock.module) keep loading every
// route that imports this one, and only a call with the setting on reaches it.
import * as billingGate from './billingGate';
import type { GateBlockReason } from './billingGate';

// ── THE ADMIT CACHE (org setting spawnFewerRoundTrips; off by default) ─────────
//
// WHY. The gate is one database round trip, ~20 ms on prod (the CP in Amsterdam,
// the database in Frankfurt), and a create whose template is cached has nothing
// else to overlap it with: prod 2026-12-05 [create-timing] p_credit 20-24 ms on
// every such create. An org that creates steadily asks the same question many
// times a second and gets the same answer.
//
// WHAT IT KEEPS. Only an ADMIT that the lookup itself produced. A refusal is
// never kept (the next create asks again, so an org that pays is admitted at
// once), and neither is the fail-open null of a failed lookup.
//
// THE BOUND. A kept admit is served for CREDIT_GATE_CACHE_MS from the moment its
// query was SENT, never longer. Once it is half that old, the next create that
// uses it also sends a fresh query in the background; a refusal from that query
// removes the admit at once. So an org that runs out, is suspended or is deleted
// is refused within CREDIT_GATE_CACHE_MS of the change, on every control plane
// (each keeps its own). That is the same 2 s POST /v1/sandboxes already reuses
// its own early answer for (CREDIT_GATE_REUSE_MS), and the reaper's grace window
// covers the gate-then-debit race exactly as it does for an answer that is 2 s
// old. An answer is applied only if no newer one has been: a slow admit can never
// overwrite a newer refusal.
//
// Callers use it only for an org with the setting (spawnFewerRoundTripsEnabled)
// and call creditGateBlockReason, unchanged, for every other org.
export const CREDIT_GATE_CACHE_MS = 2_000;
const CREDIT_GATE_CACHE_MAX_ORGS = 10_000;

export function createCreditGateCache(
  ask: (orgId: string) => Promise<{ reason: GateBlockReason | null; looked: boolean }> = (orgId) => billingGate.creditGateAnswer(orgId),
  now: () => number = () => performance.now(),
) {
  // Per org: when the newest APPLIED answer's query was sent, and whether it admitted.
  const last = new Map<string, { sentAt: number; admit: boolean; refreshing: boolean }>();
  const query = async (orgId: string): Promise<GateBlockReason | null> => {
    const sentAt = now();
    let a: { reason: GateBlockReason | null; looked: boolean };
    try { a = await ask(orgId); }
    catch (e) { const cur = last.get(orgId); if (cur) cur.refreshing = false; throw e; }
    const cur = last.get(orgId);
    if (!cur || cur.sentAt <= sentAt) {
      if (last.size >= CREDIT_GATE_CACHE_MAX_ORGS && !cur) {
        for (const [k, v] of last) if (now() - v.sentAt >= CREDIT_GATE_CACHE_MS) last.delete(k);
      }
      // A failed lookup applies as "not an admit": nothing may be reused from it.
      last.set(orgId, { sentAt, admit: a.looked && a.reason === null, refreshing: false });
    } else if (cur) cur.refreshing = false;
    return a.reason;
  };
  async function gate(orgId: string): Promise<GateBlockReason | null> {
    const cur = last.get(orgId);
    const age = cur ? now() - cur.sentAt : Infinity;
    if (cur?.admit && age < CREDIT_GATE_CACHE_MS) {
      if (age >= CREDIT_GATE_CACHE_MS / 2 && !cur.refreshing) {
        cur.refreshing = true;
        query(orgId).catch(() => {});
      }
      return null;
    }
    return query(orgId);
  }
  return { gate, forget: (orgId: string) => { last.delete(orgId); }, size: () => last.size };
}
const creditGateCache = createCreditGateCache();
/** creditGateBlockReason for a create, clone or fork of an org with spawnFewerRoundTrips: see THE ADMIT CACHE above. */
export const creditGateCached = creditGateCache.gate;
