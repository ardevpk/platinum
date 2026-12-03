// A stopped or deleted browser cuts off its CDP clients at once.
//
// A browser's CDP URL is a private preview URL of its sandbox's port 3000 (image.ts BROWSER_PORT),
// signed against that exposure's generation (api/sandboxes.ts mintExposedPortUrl). A rotate moves
// the exposure to its next generation (service.ts cdpUrl: an unexpose, then an expose): every
// earlier URL stops working, and the preview proxy closes the sockets they opened
// (sandboxProxy.ts forgetRoute, rejudgeProxySockets).
//
// A stop did neither. The stop freezes the guest, so a client's CDP socket stayed open with every
// command timing out, for 65-120 s on Dev, past a pause and even a delete, until a later resume
// reset it. Every stop claims its sandbox in one statement (sandboxStopAdmission.ts: an API pause,
// the idle timeout, the max_duration expiry, a spend cap, a restart, a drain), and on a browser's
// sandbox that statement now moves the CDP exposure to its next generation, as the rotate does.
// The exposure stays: a URL minted while paused wakes the browser, and a resume mints one. The
// process that claimed closes the sockets. A delete closes them too (api/sandboxes.ts
// DELETE /:id): a deleted sandbox routes nothing.
//
// Only a browser's sandbox, and only its CDP port: no other sandbox's preview links change.
//
// A leaf module (drizzle only), so the stop claim and the sandbox route load it without the
// browsers code.

import { sql, type SQL } from 'drizzle-orm';

/** The CDP port: image.ts BROWSER_PORT (cdpGrant.test.ts pins them equal). */
export const CDP_PORT = 3000;
const KEY = String(CDP_PORT);

/** Whether a sandbox is a browser's: metadata.browser_id, which only the browsers service sets
 *  (api/sandboxes.ts serviceMetadataOf). */
export function isBrowserSandbox(metadata: unknown): boolean {
  return typeof (metadata as { browser_id?: unknown } | null | undefined)?.browser_id === 'string';
}

// A generation is read only when it is a plain whole number, so no stored value can make the
// cast throw and fail the stop it rides on.
const WHOLE = '^[0-9]{1,9}$';
const generation = sql`(metadata #>> ${`{exposures,${KEY},generation}`}::text[])`;
const revokedAt = sql`(metadata #>> ${`{revoked_generations,${KEY}}`}::text[])`;

/** True on a browser's sandbox whose CDP port is privately exposed at a whole-number generation. */
export function cdpExposedSql(): SQL {
  return sql`(jsonb_typeof(metadata -> 'browser_id') = 'string'
      AND (metadata #> ${`{exposures,${KEY},public}`}::text[]) = 'false'::jsonb
      AND coalesce(${generation} ~ ${WHOLE}, false))`;
}

/**
 * The SET term the stop claim adds: a browser's CDP exposure moves to its next generation, and
 * revoked_generations records it, exactly where a rotate leaves them (the unexpose's GREATEST, then
 * the expose at that generation), minus the port leaving exposed_ports in between. Every other
 * sandbox keeps its metadata as it is.
 */
export function cdpRevokeSql(): SQL {
  const next = sql`(${generation}::int + 1)`;
  const revoked = sql`(CASE WHEN coalesce(${revokedAt} ~ ${WHOLE}, false) THEN ${revokedAt}::int ELSE 0 END)`;
  return sql`metadata = CASE WHEN ${cdpExposedSql()}
      THEN jsonb_set(
             jsonb_set(metadata, ${`{exposures,${KEY},generation}`}::text[], to_jsonb(${next})),
             '{revoked_generations}'::text[],
             (CASE WHEN jsonb_typeof(metadata -> 'revoked_generations') = 'object' THEN metadata -> 'revoked_generations' ELSE '{}'::jsonb END)
               || jsonb_build_object(${KEY}::text, greatest(${revoked}, ${next})))
      ELSE metadata END`;
}
