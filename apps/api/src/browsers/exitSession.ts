// Which exit a managed browser leaves from, when the first one is outside the
// country it asked for.
//
// The provider picks an exit in the country by its own geo database; the sites a
// browser visits use theirs, and the two disagree for some addresses
// (proxy.ts EXIT_TRIES has the one seen on Dev). The exit check (proxy.ts
// managedExit) finds those before the browser is handed out, and asks for
// another exit here: the provider keeps one exit per session key, so another
// exit is another key. The key carries the sandbox's session number
// (sandboxes.metadata.residentialSession, residentialGrants.ts), so moving on is:
//
//   1. the next number on the sandbox row, which every grant from now on is made
//      with (residentialGrants.ts);
//   2. the sandbox's policy pushed to its host again (api/secrets.ts
//      pushEffectivePolicy). Every push re-registers the sandbox's egress proxy,
//      which drops the grant the host holds and every connection made through it
//      (host-agent egressproxy.go proxyRegister), so the next connection fetches
//      a grant for the new key. Measured on Dev 2026-12-04: 0.18-0.23 s for the
//      push through the public API, then ~1 s for the lookup through the new exit.
//
// A browser started from a saved profile keeps its profile's exit
// (residentialProxy.ts residentialSessionKey), but only while that exit is in the
// country: the number the profile's last accepted exit had is recorded per
// (org, profile, country) in region_state, and the profile's next browser is
// created on it (sandboxes.ts serviceMetadataOf carries it into the create). Only
// ever forward, so two browsers of one profile that moved on at once agree.

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { pushEffectivePolicy } from '../api/secrets';
import { residentialSessionKey } from '../residentialProxy';
import { EXIT_SESSION_STATE_PREFIX, MAX_RESIDENTIAL_SESSION, RESIDENTIAL_SESSION_KEY } from '../residentialGrants';

/** How long a move waits for the host to take the policy again. */
const PUSH_WAIT_MS = 10_000;
/** A push the policy-apply gate sheds (policyApplyGate.ts: two at once per process, shed, not
 *  queued) is tried again this many times in all, 150 ms more apart each time: a create must not
 *  fail closed because two other applies were in flight for a moment. */
const PUSH_SHED_TRIES = 5;

/** The profile's record in one country, under the profile's first session key: the row names
 *  neither the profile nor the org in its key. */
export function profileExitStateKey(orgId: string, profileId: string, country: string): string {
  return EXIT_SESSION_STATE_PREFIX + residentialSessionKey('', { country: country.toLowerCase(), profile: { orgId, profileId } });
}

const sessionNumber = (v: unknown): number =>
  (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= MAX_RESIDENTIAL_SESSION ? v : 0);

/** The session number a browser from this profile starts on in this country: its last accepted
 *  exit's, else 0. A failed read is 0 too: the exit is checked either way. */
export async function profileExitSession(orgId: string, profileId: string, country: string): Promise<number> {
  try {
    const rows = await db.execute(sql`SELECT value FROM region_state WHERE key = ${profileExitStateKey(orgId, profileId, country)}`) as unknown as Array<{ value: unknown }>;
    const v = rows[0]?.value;
    const parsed = (typeof v === 'string' ? JSON.parse(v) : v) as { n?: unknown } | null | undefined;
    return sessionNumber(parsed?.n);
  } catch (e) {
    console.warn(`[browsers] could not read a profile's exit session: ${(e as Error)?.message ?? e}`);
    return 0;
  }
}

/**
 * Records `n` as the profile's exit in this country, unless a higher one is recorded. Best effort:
 * a failed write leaves the profile's next browser on the older exit, which its own check moves on
 * from again if that exit is still elsewhere. Pruned with the session records after
 * residentialGrants.ts RECORD_TTL_DAYS, by when no provider keeps the exit anyway (IPRoyal's
 * sessions, the longest, last 7 days).
 */
export async function recordProfileExitSession(orgId: string, profileId: string, country: string, n: number): Promise<void> {
  if (!sessionNumber(n)) return;
  const value = JSON.stringify({ n, orgId });
  try {
    await db.execute(sql`
      INSERT INTO region_state (key, value, updated_by, updated_at)
      VALUES (${profileExitStateKey(orgId, profileId, country)}, ${value}::jsonb, 'browsers-exit-session', now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()
       WHERE COALESCE((region_state.value->>'n')::numeric, 0) < ${n}::numeric`);
  } catch (e) {
    console.warn(`[browsers] could not record a profile's exit session: ${(e as Error)?.message ?? e}`);
  }
}

/**
 * Moves a running sandbox to the next exit of its residential session (steps 1 and 2 above) and
 * returns the new session number. Throws when the sandbox is gone or its host did not take the
 * push: the exit could not be changed, and the create fails closed. The number has moved on
 * either way, which only matters to a sandbox that is about to be deleted.
 */
export async function rotateResidentialSession(sandboxId: string, push: typeof pushEffectivePolicy = pushEffectivePolicy): Promise<number> {
  const rows = await db.execute(sql`
    UPDATE sandboxes
       SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(${RESIDENTIAL_SESSION_KEY}::text, LEAST(${MAX_RESIDENTIAL_SESSION}::bigint,
             CASE WHEN jsonb_typeof(metadata -> ${RESIDENTIAL_SESSION_KEY}::text) = 'number'
                  THEN floor((metadata ->> ${RESIDENTIAL_SESSION_KEY}::text)::numeric)::bigint ELSE 0 END + 1))
     WHERE id = ${sandboxId} AND deleted_at IS NULL
    RETURNING (metadata ->> ${RESIDENTIAL_SESSION_KEY}::text)::bigint AS n`) as unknown as Array<{ n: string | number }>;
  if (!rows.length) throw new Error('the sandbox is gone');
  for (let attempt = 1; ; attempt++) {
    const out = { shed: false };
    if (await push(sandboxId, PUSH_WAIT_MS, out)) return Number(rows[0]!.n);
    if (!out.shed) throw new Error('the host did not take the new exit in time');
    if (attempt >= PUSH_SHED_TRIES) throw new Error('the sandbox\'s policy could not be pushed (busy)');
    await new Promise((r) => setTimeout(r, 150 * attempt));
  }
}
