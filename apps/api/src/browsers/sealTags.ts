// browser_profile_sealed for browsers that started before their profile was sealed.
//
// A create from a sealed profile tags its sandbox on the service channel
// (service.ts initialize). Two kinds of browser miss that tag: one created before
// the tag existed (a release that shipped sealed profiles without it), and one
// started from a profile that was exportable then and sealed since. Both carry
// browser_profile_id (residentialGrants.ts), so they can be found: a live
// browser's sandbox whose profile is now sealed, in the same organization, and
// which lacks the tag, gets it, merged into its metadata exactly as the create
// would have written it. From then on save-profile refuses to put its state in
// an exportable profile (profiles.ts saveProfile) and the sandbox API refuses its
// disk (sealedSandboxGate.ts).
//
// Restricted CDP cannot follow: the mode is the guest's env and filter, set at
// create (service.ts restrictCdp). Such a browser keeps its CDP mode until it is
// recreated, and docs/browsers.md says so.
//
// Two callers. updateProfile tags at once, when a profile is sealed, the browsers
// of this region started from it. And each region's leader runs a pass at
// startup and every SEAL_TAG_INTERVAL_MS for good: browsers are regional, so it
// is the only way a seal served by another region's control plane reaches this
// region's browsers, and it catches a create served by a node of the previous
// release during a rollout. A pass reads the live browsers' sandboxes (through
// the browsers table, so never every sandbox) and one global query per page for
// their profiles; it is bounded, idempotent, and writes only rows that lack the tag.

import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { browserProfiles } from './schema';
import { noteSandboxSealed } from '../api/sandboxes';

/** Sandboxes read per page, and pages per pass: a pass looks at no more than their product. */
const PAGE = 500;
const MAX_PAGES = 20;
export const SEAL_TAG_INTERVAL_MS = 5 * 60_000;

type Candidate = { id: string; org_id: string; profile_id: string };
/** `x, y, z` as one bind parameter each, for an IN list. */
const list = (xs: string[]) => sql.join(xs.map((x) => sql`${x}::text`), sql`, `);

/**
 * Tag the live browser sandboxes of this region whose profile is sealed (and in the same
 * organization) and which lack browser_profile_sealed. `profileIds`: only browsers started from
 * those. Returns the sandboxes it tagged, and whether it looked at every candidate (false when it
 * stopped at its page bound; the next pass goes on).
 */
export async function tagSealedBrowsers(opts: { profileIds?: string[]; pageSize?: number; maxPages?: number } = {}): Promise<{ tagged: string[]; done: boolean }> {
  const pageSize = opts.pageSize ?? PAGE;
  const maxPages = opts.maxPages ?? MAX_PAGES;
  if (opts.profileIds && opts.profileIds.length === 0) return { tagged: [], done: true };
  const only = opts.profileIds ? sql`AND s.metadata ->> 'browser_profile_id' IN (${list(opts.profileIds)})` : sql``;
  const tagged: string[] = [];
  let cursor = '';
  for (let page = 0; page < maxPages; page++) {
    // Every browser's sandbox, live and untagged, that names a profile: the browsers table is small
    // and its sandbox_id is unique-indexed, so this never walks the sandboxes table.
    const rows = Array.from(await db.execute(sql`
      SELECT s.id, s.org_id, s.metadata ->> 'browser_profile_id' AS profile_id
        FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
       WHERE s.deleted_at IS NULL AND s.state <> 'deleted'
         AND s.metadata ->> 'browser_profile_id' IS NOT NULL
         AND coalesce(s.metadata ->> 'browser_profile_sealed', '') <> 'true'
         ${only}
         AND s.id > ${cursor}::text
       ORDER BY s.id
       LIMIT ${pageSize}`) as unknown as Candidate[]);
    if (!rows.length) return { tagged, done: true };
    cursor = rows[rows.length - 1].id;
    const profileIds = [...new Set(rows.map((r) => r.profile_id))];
    // Profiles are global (db/ownership.ts): which of these are sealed, and whose.
    const sealed = new Map((await dbGlobal.select({ id: browserProfiles.id, orgId: browserProfiles.orgId }).from(browserProfiles)
      .where(and(inArray(browserProfiles.id, profileIds), eq(browserProfiles.exportable, false)))).map((p) => [p.id, p.orgId]));
    const ids = rows.filter((r) => sealed.get(r.profile_id) === r.org_id).map((r) => r.id);
    if (ids.length) {
      // The create's tag, merged in; a row that got it meanwhile (or was deleted) is left alone.
      const done = Array.from(await db.execute(sql`
        UPDATE sandboxes SET metadata = coalesce(metadata, '{}'::jsonb) || '{"browser_profile_sealed": true}'::jsonb
         WHERE id IN (${list(ids)}) AND deleted_at IS NULL
           AND coalesce(metadata ->> 'browser_profile_sealed', '') <> 'true'
        RETURNING id`) as unknown as { id: string }[]).map((r) => r.id);
      for (const id of done) noteSandboxSealed(id);
      tagged.push(...done);
    }
    if (rows.length < pageSize) return { tagged, done: true };
  }
  return { tagged, done: false };
}

let started = false;
let running = false;
/** Region leader only (sandboxes and browsers are regional): a pass at startup, then every SEAL_TAG_INTERVAL_MS. */
export function startSealedBrowserTagger(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  const pass = () => {
    if (!isLeader() || running) return;
    running = true;
    tagSealedBrowsers()
      .then(({ tagged, done }) => {
        if (tagged.length) console.log(`[browsers] tagged ${tagged.length} browser sandbox(es) whose profile is sealed${done ? '' : '; more next pass'}`);
      })
      .catch((e: any) => console.warn(`[browsers] sealed-profile tagging failed: ${e?.message ?? e}`))
      .finally(() => { running = false; });
  };
  // Once leadership has had a moment to settle after boot, then on the interval.
  setTimeout(pass, 30_000).unref?.();
  setInterval(pass, SEAL_TAG_INTERVAL_MS).unref?.();
}
