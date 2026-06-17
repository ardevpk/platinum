// Singleton-worker leader election via a renewable DB lease.
//
// Why not pg_advisory_lock: a session-level advisory lock needs a connection
// pinned for the process lifetime. Through a transaction pooler (PlanetScale
// PSBouncer, PgBouncer transaction mode) the session isn't pinned, so the lock
// silently doesn't hold — BOTH control planes think they're leader, or neither
// does. A lease row claimed by ONE atomic transactional UPSERT is pooler-safe
// and is the standard HA-singleton pattern. Works identically on a direct local
// Postgres (dev) and a pooled PlanetScale (prod) — no session state, one cheap
// query per renew tick.
//
// Safety: at most one holder of a non-expired lease. The leader renews every
// RENEW_MS; the lease lives TTL_MS (= 3× renew, so two missed renewals are
// tolerated before a standby can take over). All expiry math runs on the DB
// clock (now()), so node clock skew can't trigger a false takeover. On graceful
// shutdown the leader releases the lease, so a blue-green swap fails over in
// ~one renew tick instead of waiting out the TTL.
//
// A leader that stalls long enough to LOSE its lease (>TTL, with a standby up)
// is degraded — it exits so the supervisor restarts it as a follower, rather
// than leaving its already-started singleton loops double-running alongside the
// new leader. A single-CP deployment has no contender, so this never fires and
// the lease just renews itself forever.
//
// Scope: one lease row per `scope` (PK). 'global' today. A future per-region
// control plane sets PT_LEADER_SCOPE='region:eu-west' — each region elects its
// own leader from this same table with zero code change.

import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { sql } from './db/client';

const SCOPE = (process.env.PT_LEADER_SCOPE ?? 'global').slice(0, 128);
const TTL_MS = 30_000;
const RENEW_MS = 10_000;
// Unique per process, so a CP only ever renews/releases its OWN lease.
const SELF = `${hostname()}-${process.pid}-${randomBytes(4).toString('hex')}`;

let _isLeader = false;
let _started = false;

/** Live leadership flag (e.g. for a /health readiness field). */
export function isLeader(): boolean {
  return _isLeader;
}

/** One atomic claim/renew. Returns true iff we now hold a fresh lease. */
async function claim(): Promise<boolean> {
  const ttl = `${Math.round(TTL_MS / 1000)} seconds`;
  // INSERT the lease, or take it over if it's already ours OR has lapsed, then
  // bump expires_at. ON CONFLICT WHERE prevents stealing a live lease held by
  // someone else; RETURNING is non-empty iff this statement wrote our row.
  const rows = await sql<{ holder: string }[]>`
    INSERT INTO leader_lease (scope, holder, acquired_at, renewed_at, expires_at)
    VALUES (${SCOPE}, ${SELF}, now(), now(), now() + ${ttl}::interval)
    ON CONFLICT (scope) DO UPDATE
      SET holder      = ${SELF},
          acquired_at = CASE WHEN leader_lease.holder = ${SELF}
                             THEN leader_lease.acquired_at ELSE now() END,
          renewed_at  = now(),
          expires_at  = now() + ${ttl}::interval
      WHERE leader_lease.holder = ${SELF}
         OR leader_lease.expires_at < now()
    RETURNING holder
  `;
  return rows.length > 0 && rows[0]!.holder === SELF;
}

/**
 * Maintain the leader lease; call `start()` exactly once when this CP first
 * becomes leader. The HTTP layer runs on every CP regardless — only the
 * singleton background loops gate on leadership.
 */
export function runAsLeader(start: () => void): void {
  const go = () => {
    if (!_started) {
      _started = true;
      start();
    }
  };
  const tick = async () => {
    let won: boolean;
    try {
      won = await claim();
    } catch (e: any) {
      // DB blip: keep the current role rather than flap. If we were leader, no
      // standby can claim while the DB is unreachable to it either, so staying
      // leader is safe (fail-open, matching the previous behaviour).
      console.warn(
        `[leader] tick error (keeping role=${_isLeader ? 'leader' : 'follower'}): ${e?.message ?? e}`,
      );
      if (_isLeader) go();
      return;
    }
    if (won) {
      if (!_isLeader) console.log(`[leader] acquired lease (scope=${SCOPE}, self=${SELF})`);
      _isLeader = true;
      go();
    } else if (_isLeader) {
      // We held it and a standby took over → we stalled past the TTL. Exit so the
      // supervisor restarts us as a follower instead of double-running the loops.
      console.error(
        `[leader] LOST lease (scope=${SCOPE}) — another CP took over after a >${TTL_MS}ms stall. Exiting to restart as a follower.`,
      );
      try { await sql.end({ timeout: 2 }); } catch {}
      process.exit(1);
    } else {
      _isLeader = false; // steady-state follower
    }
  };
  void tick(); // immediate first attempt
  setInterval(tick, RENEW_MS).unref();
}

/**
 * Graceful-shutdown handoff: drop our lease (CAS on holder) so a standby takes
 * over in ~one renew tick instead of waiting out the TTL. No-op if not leader.
 */
export async function releaseLeadership(): Promise<void> {
  if (!_isLeader) return;
  _isLeader = false;
  try {
    await sql`DELETE FROM leader_lease WHERE scope = ${SCOPE} AND holder = ${SELF}`;
    console.log(`[leader] released lease (scope=${SCOPE}) on shutdown`);
  } catch (e: any) {
    console.warn(`[leader] release failed: ${e?.message ?? e}`);
  }
}
