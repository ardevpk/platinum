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
// recreated, and docs/browsers.md says so. Nor can copies made before the tag: a
// snapshot, a fork or clone, a backup. They are reported, never deleted: each
// newly tagged sandbox's copies go to the log (copiesOf), a snapshot of it no
// longer becomes a template (api/templates.ts from-snapshot), and its own
// restore, clone and restore-from-backup routes are refused by the gate.
//
// Two callers. updateProfile tags at once, when a profile is sealed, the browsers
// of this region started from it. And each region's leader runs a pass at
// startup and every SEAL_TAG_INTERVAL_MS for good (sealedTagPass): browsers are
// regional, so it is the only way a seal served by another region's control
// plane reaches this region's browsers, and it catches a create served by a
// node of the previous release during a rollout. The pass is driven by the
// sealed profiles (tagRecentlySealed), with a full sweep as a rare safety net;
// both are bounded and idempotent, and write only rows that lack the tag.
//
// A browser whose sandbox names no profile (one created before browser_profile_id
// was recorded) cannot be traced to its profile and is never tagged; the docs
// say to recreate it.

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

/** What a newly tagged sandbox already left behind before the tag: never sealed, so reported. */
export type PriorCopies = { sandboxId: string; snapshots: number; children: string[]; backup: boolean };

/** The snapshots, live copies (forks, clones, children) and backup of these sandboxes, where any exist. */
export async function priorCopiesOf(ids: string[]): Promise<PriorCopies[]> {
  if (!ids.length) return [];
  const rows = Array.from(await db.execute(sql`
    SELECT s.id,
           (SELECT count(*)::int FROM snapshots n WHERE n.sandbox_id = s.id) AS snapshots,
           coalesce((SELECT array_agg(c.id ORDER BY c.id) FROM sandboxes c
                      WHERE c.deleted_at IS NULL AND c.id <> s.id
                        AND (c.parent_id = s.id OR c.forked_from_id = s.id
                             OR c.metadata ->> 'forkedFrom' = s.id OR c.metadata ->> 'clonedFrom' = s.id)), '{}'::text[]) AS children,
           (s.backup_s3_key IS NOT NULL) AS backup
      FROM sandboxes s
     WHERE s.id IN (${list(ids)})
     ORDER BY s.id`) as unknown as { id: string; snapshots: number; children: string[]; backup: boolean }[]);
  return rows.filter((r) => r.snapshots > 0 || r.children.length > 0 || r.backup)
    .map((r) => ({ sandboxId: r.id, snapshots: r.snapshots, children: r.children, backup: r.backup }));
}

const reportCopies = (copies: PriorCopies[]) => {
  for (const c of copies) {
    console.warn(`[browsers] sandbox ${c.sandboxId} was just sealed; copies made before that are not: `
      + `${c.snapshots} snapshot(s), live copies [${c.children.join(', ')}], backup ${c.backup ? 'yes' : 'no'}`);
  }
};

type TagOpts = {
  /** Only browsers started from these profiles. */
  profileIds?: string[];
  /** Only browsers of these organizations (the profiles' own, when driven by profiles). */
  orgIds?: string[];
  pageSize?: number;
  maxPages?: number;
  /** Sandbox id to go on after (a sweep's persistent cursor); from the start when absent. */
  after?: string;
};

/**
 * Tag the live browser sandboxes of this region whose profile is sealed (and in the same
 * organization) and which lack browser_profile_sealed. Returns the sandboxes it tagged, whether it
 * looked at every candidate (false when it stopped at its page bound), and the sandbox id it got to.
 */
export async function tagSealedBrowsers(opts: TagOpts = {}): Promise<{ tagged: string[]; done: boolean; cursor: string; copies: PriorCopies[] }> {
  const r = await tagPages(opts);
  // What the newly sealed left behind before the tag, logged for an operator, never deleted.
  const copies = await priorCopiesOf(r.tagged);
  reportCopies(copies);
  return { ...r, copies };
}

async function tagPages(opts: TagOpts): Promise<{ tagged: string[]; done: boolean; cursor: string }> {
  const pageSize = opts.pageSize ?? PAGE;
  const maxPages = opts.maxPages ?? MAX_PAGES;
  let cursor = opts.after ?? '';
  if (opts.profileIds?.length === 0 || opts.orgIds?.length === 0) return { tagged: [], done: true, cursor };
  const onlyProfiles = opts.profileIds ? sql`AND s.metadata ->> 'browser_profile_id' IN (${list(opts.profileIds)})` : sql``;
  // The org filter rides on browsers_org_created_idx, so a pass driven by profiles reads only those orgs' browsers.
  const onlyOrgs = opts.orgIds ? sql`AND b.org_id IN (${list(opts.orgIds)})` : sql``;
  const tagged: string[] = [];
  for (let page = 0; page < maxPages; page++) {
    // Live browsers' sandboxes, live and untagged, that name a profile. Deleted browsers are left out:
    // a browser is marked deleted only once its sandbox is.
    const rows = Array.from(await db.execute(sql`
      SELECT s.id, s.org_id, s.metadata ->> 'browser_profile_id' AS profile_id
        FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
       WHERE b.deleted_at IS NULL ${onlyOrgs}
         AND s.deleted_at IS NULL AND s.state <> 'deleted'
         AND s.metadata ->> 'browser_profile_id' IS NOT NULL
         AND coalesce(s.metadata ->> 'browser_profile_sealed', '') <> 'true'
         ${onlyProfiles}
         AND s.id > ${cursor}::text
       ORDER BY s.id
       LIMIT ${pageSize}`) as unknown as Candidate[]);
    if (!rows.length) return { tagged, done: true, cursor };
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
    if (rows.length < pageSize) return { tagged, done: true, cursor };
  }
  return { tagged, done: false, cursor };
}

// ── the leader's pass ───────────────────────────────────────────────────────
//
// Driven by the profiles, not the sandboxes: the global table is walked by (updated_at, id) for
// sealed profiles and each page's browsers are tagged by profile id within those profiles'
// organizations. A seal writes updated_at, so a seal served by any region's control plane shows up
// here within one pass, however many other browsers the region runs.
//
// Two cursors, so a new leader is never late on new seals. The HEAD starts at the database's now
// minus SEALED_LAG_MS and is walked first, with at most HEAD_PAGES of the pass's pages: a seal made
// after a deploy is read in the next pass. At the end of the table it rests at the newest row it
// has seen minus SEALED_LAG_MS (never further back, however many passes find nothing), so a seal
// whose updated_at came from a clock behind ours, or whose transaction committed late, is still
// read. The BACKLOG walks from the epoch up to where the head started, with what is left of the
// pass's pages, once: every seal made before this leader, browsers of an earlier release included.
//
// A full sweep of the region's browser sandboxes runs every SWEEP_EVERY passes as a safety net,
// with a cursor kept across passes and reset only when it reaches the end, so it gets through any
// number of candidates in the end.

const SEALED_PROFILE_PAGE = 500;
const SEALED_PROFILE_PAGES = 10;
const HEAD_PAGES = 4;
export const SEALED_LAG_MS = 10 * 60_000;
/** One full sweep every SWEEP_EVERY passes: every 6 hours at the 5-minute interval. */
const SWEEP_EVERY = 72;

// `at` is Postgres's own text for the timestamp, microseconds included: a JS Date would round them
// off, put a cursor before the page's last row, and read that page again on every pass.
type Watermark = { at: string; id: string };
const EPOCH: Watermark = { at: '1970-01-01 00:00:00+00', id: '' };
/** The head: where its next page starts, and the newest row it has seen. Null until a leader's first pass. */
let head: { from: Watermark; newest: { at: string; id: '' } } | null = null;
/** The backlog: from the epoch to where the head started; null once walked. */
let backlog: { from: Watermark; until: string } | null = null;
let sweepCursor = '';
let passes = 0;

/** Back to a fresh leader's start (tests). */
export function resetSealTagCursors(): void { head = null; backlog = null; sweepCursor = ''; passes = 0; }
/** Where the cursors stand (tests). */
export function sealTagCursors() { return { head, backlog, sweepCursor }; }

type PassBounds = { profilePage?: number; profilePages?: number; headPages?: number; pageSize?: number; maxPages?: number };

/** Up to `pages` pages of sealed profiles after `from` (and before `until`), each page's browsers tagged. */
async function walkSealed(from: Watermark, until: string | null, pages: number, b: PassBounds) {
  const profilePage = b.profilePage ?? SEALED_PROFILE_PAGE;
  const tagged: string[] = [];
  let at = from;
  for (let page = 0; page < pages; page++) {
    const rows = await dbGlobal.select({ id: browserProfiles.id, orgId: browserProfiles.orgId, updatedAt: sql<string>`${browserProfiles.updatedAt}::text` })
      .from(browserProfiles)
      .where(and(eq(browserProfiles.exportable, false),
        sql`(${browserProfiles.updatedAt}, ${browserProfiles.id}) > (${at.at}::timestamptz, ${at.id}::text)`,
        until === null ? undefined : sql`${browserProfiles.updatedAt} < ${until}::timestamptz`))
      .orderBy(browserProfiles.updatedAt, browserProfiles.id).limit(profilePage);
    if (rows.length) {
      const r = await tagSealedBrowsers({
        profileIds: rows.map((p) => p.id), orgIds: [...new Set(rows.map((p) => p.orgId))], pageSize: b.pageSize, maxPages: b.maxPages,
      });
      tagged.push(...r.tagged);
      // Their browsers outran this pass's bound: the same page again next pass (the tagged drop out).
      if (!r.done) return { tagged, at, used: page + 1, end: false, stalled: true };
      const last = rows[rows.length - 1];
      at = { at: last.updatedAt, id: last.id };
    }
    if (rows.length < profilePage) return { tagged, at, used: page + 1, end: true, stalled: false };
  }
  return { tagged, at, used: pages, end: false, stalled: false };
}

const lagBehind = async (at: string) => (Array.from(await dbGlobal.execute(sql`
  SELECT greatest(${at}::timestamptz - make_interval(secs => ${SEALED_LAG_MS / 1000}::int), 'epoch'::timestamptz)::text AS at`)) as unknown as { at: string }[])[0].at;

/** Sealed profiles: the head first (new seals), then the backlog with what is left of the pass. */
export async function tagRecentlySealed(b: PassBounds = {}): Promise<{ tagged: string[]; done: boolean }> {
  if (!head) {
    // A new leader: new seals from the database's now minus the lag, the rest as backlog.
    const [now] = Array.from(await dbGlobal.execute(sql`SELECT now()::text AS at`)) as unknown as { at: string }[];
    const start = await lagBehind(now.at);
    head = { from: { at: start, id: '' }, newest: { at: now.at, id: '' as const } };
    backlog = { from: EPOCH, until: start };
  }
  const budget = b.profilePages ?? SEALED_PROFILE_PAGES;
  const h = await walkSealed(head.from, null, Math.min(budget, b.headPages ?? HEAD_PAGES), b);
  // The newest seen, compared by Postgres (the text is its own; its order is not a string's).
  const [newest] = Array.from(await dbGlobal.execute(sql`
    SELECT greatest(${h.at.at}::timestamptz, ${head.newest.at}::timestamptz)::text AS at`)) as unknown as { at: string }[];
  head.newest = { at: newest.at, id: '' as const };
  // At the end, rest at the newest row seen minus the lag; otherwise go on from where it stopped.
  head.from = h.end ? { at: await lagBehind(head.newest.at), id: '' } : h.at;
  const tagged = [...h.tagged];
  const done = h.end;
  if (backlog && !h.stalled) {
    const left = budget - h.used;
    if (left > 0) {
      const k = await walkSealed(backlog.from, backlog.until, left, b);
      tagged.push(...k.tagged);
      backlog.from = k.at;
      if (k.end) backlog = null;
    }
  }
  return { tagged, done: done && backlog === null };
}

/** The safety net: every live browser sandbox, from a cursor kept across calls, reset only at the end. */
export async function sweepSealedBrowsers(b: PassBounds = {}): Promise<{ tagged: string[]; done: boolean }> {
  const r = await tagSealedBrowsers({ after: sweepCursor, pageSize: b.pageSize, maxPages: b.maxPages });
  sweepCursor = r.done ? '' : r.cursor;
  return { tagged: r.tagged, done: r.done };
}

/** One leader pass: recently sealed profiles, and every SWEEP_EVERY passes the sweep too. */
export async function sealedTagPass(b: PassBounds = {}): Promise<{ tagged: string[]; swept: boolean }> {
  const recent = await tagRecentlySealed(b);
  const swept = passes++ % SWEEP_EVERY === 0;
  const sweep = swept ? await sweepSealedBrowsers(b) : { tagged: [] as string[] };
  return { tagged: [...recent.tagged, ...sweep.tagged], swept };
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
    sealedTagPass()
      .then(({ tagged, swept }) => {
        if (tagged.length) console.log(`[browsers] tagged ${tagged.length} browser sandbox(es) whose profile is sealed${swept ? ' (with the full sweep)' : ''}`);
      })
      .catch((e: any) => console.warn(`[browsers] sealed-profile tagging failed: ${e?.message ?? e}`))
      .finally(() => { running = false; });
  };
  // Once leadership has had a moment to settle after boot, then on the interval.
  setTimeout(pass, 30_000).unref?.();
  setInterval(pass, SEAL_TAG_INTERVAL_MS).unref?.();
}
