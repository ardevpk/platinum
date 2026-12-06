// The volume scrub: what the commits reference, checked against the bucket
// all the time, so an object the store lost is found in minutes and not when
// the next block sweep trips over it.
//
// 2026-12-03 object storage lost 16 map segments it had acknowledged, and the
// loss was found two days later, when the block sweep aborted on one of them
// (sweep.ts "is referenced but missing"). By then the last host copies were
// gone too. The scrub runs two lanes on the region leader, every minute, under
// one request budget (SCRUB_REQUESTS_PER_TICK, about 20 a second):
//
// - recent: every commit since the last tick (its id minted more than five
//   minutes ago, so its flush is done), oldest first: image.json read and rehashed,
//   index.bin and every map segment its image names stat'ed. It runs first
//   and takes at most half the budget; past that it falls behind and catches
//   up.
// - heads: every live volume's head, a page of volumes at a time in id order,
//   starting over when it reaches the end: the same checks, plus the blocks a
//   sample of its segments names (SCRUB_BLOCK_SAMPLE). A whole pass over prod
//   (about 31k heads on 2026-12-07) takes a few hours; a head that stays put is
//   checked again every pass.
//
// A missing object comes back when a copy is held: the inline metadata the
// control plane holds (volume_commit_meta, vol/meta.ts verifyHeldMeta), or a
// trash copy the sweep made (a referenced object in trash is a sweep bug,
// and the copy is the object). It is written back under its own name, which
// is all a heal ever writes. Either way it pages (vol_object_missing), and an
// object that did not come back stays on the list in region_state 'vol.scrub'
// (the alert cron's volObjectsMissing) until it is found again or its commit
// is purged. Objects of an expired or purged commit are never reported:
// retention deletes them on purpose.
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { eq, sql } from 'drizzle-orm';
import { encodeTime } from 'ulid';
import { db } from '../db/client';
import { regionState } from '../db/schema';
import { captureMessage } from '../observability';
import { parseImageJson, parseMapSegment } from './format';
import { loadMetaBody, storedHolds, type MetaKind } from './meta';
import { commitDir, getObject, objKey, platformObjKey, putObject, statObject, trashKey, volS3, withS3Retry, type ObjKind, type VolS3 } from './s3';

/** S3 requests one tick may send (a tick a minute: about 20 a second). */
export const SCRUB_REQUESTS_PER_TICK = 1200;
/**
 * Commits whose id is younger than this are left to a later tick: their flush
 * may still run, and a commit's row lands a while after its id is minted.
 */
const RECENT_SETTLE_MS = 5 * 60_000;
/** Volumes one heads-lane query reads. */
const HEADS_PAGE = 100;
/** Block shas a head's check stats: from one segment it reads, at random. */
export const SCRUB_BLOCK_SAMPLE = 4;
/** The most missing objects the state keeps. */
const MISSING_MAX = 100;

export const SCRUB_STATE = 'vol.scrub';

export type ScrubMissing = {
  key: string; orgId: string; volumeId: string; commitId: string; kind: string; sha: string;
  firstSeenAt: string; lastSeenAt: string;
};
export type ScrubState = {
  recentId?: string; headAfter?: string; passStartedAt?: string; lastPassAt?: string;
  missing?: ScrubMissing[]; healed?: number; lastHealedAt?: string;
};
export type ScrubTick = { requests: number; commits: number; heads: number; objects: number; missing: number; healed: number; transient: number; wrapped: boolean };

type Commit = { id: string; volume_id: string; org_id: string; image_sha: string; index_sha: string | null; sub_path?: string };
type Found = { kind: 'image' | 'index' | 'maps' | 'blocks'; key: string; sha: string; c: Commit };

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** One tick: the recent lane, then the heads lane, within `budget` S3 requests. */
export async function runScrub(o: { budget?: number; now?: number } = {}): Promise<ScrubTick> {
  const out: ScrubTick = { requests: 0, commits: 0, heads: 0, objects: 0, missing: 0, healed: 0, transient: 0, wrapped: false };
  const s3 = volS3();
  if (!s3) return out;
  const budget = o.budget ?? SCRUB_REQUESTS_PER_TICK;
  const now = o.now ?? Date.now();
  const state = await readScrubState();
  const lost: Found[] = [];
  const left = () => budget - out.requests;

  // Requests, counted. undefined: the store did not answer (left for later).
  const stat = async (key: string): Promise<boolean | undefined> => {
    out.requests++;
    try { return !!(await statObject(s3, key)); } catch { out.transient++; return undefined; }
  };
  const get = async (key: string): Promise<Uint8Array | null | undefined> => {
    out.requests++;
    try { return await getObject(s3, key); } catch { out.transient++; return undefined; }
  };
  const seen = new Set<string>();
  /** A content-addressed object of the org, or of the platform pseudo-org. */
  const present = async (org: string, kind: ObjKind, sha: string): Promise<boolean | undefined> => {
    const own = await stat(objKey(s3.cfg, org, kind, sha));
    if (own !== false) return own;
    return await stat(platformObjKey(s3.cfg, kind, sha));
  };

  /** The checks of one commit. Returns false when the budget ran out before it was done. */
  const check = async (c: Commit, blocks: number): Promise<boolean> => {
    if (left() < 4) return false;
    const dir = commitDir(s3.cfg, c.org_id, c.volume_id, c.id);
    const img = await get(`${dir}image.json`);
    out.objects++;
    if (img === null || (img && !storedHolds(img, c.image_sha))) lost.push({ kind: 'image', key: `${dir}image.json`, sha: c.image_sha, c });
    if (c.index_sha && !c.sub_path) {
      out.objects++;
      if ((await stat(`${dir}index.bin`)) === false) lost.push({ kind: 'index', key: `${dir}index.bin`, sha: c.index_sha, c });
    }
    // The image to walk: the stored one, or the held one when it is gone.
    const raw = img && storedHolds(img, c.image_sha) ? img : await loadMetaBody(c.org_id, 'image', c.image_sha, c.id);
    if (!raw) return true;
    let segs: string[];
    try { segs = parseImageJson(raw).segments.filter((s): s is string => !!s); } catch { return true; }
    for (const s of segs) {
      if (left() < 2) return false;
      if (seen.has(`${c.org_id}/maps/${s}`)) continue;
      seen.add(`${c.org_id}/maps/${s}`);
      out.objects++;
      if ((await present(c.org_id, 'maps', s)) === false) lost.push({ kind: 'maps', key: objKey(s3.cfg, c.org_id, 'maps', s), sha: s, c });
    }
    if (blocks > 0 && segs.length && left() > blocks * 4 + 1) {
      const seg = segs[Math.floor(Math.random() * segs.length)]!;
      const body = (await get(objKey(s3.cfg, c.org_id, 'maps', seg))) ?? (await loadMetaBody(c.org_id, 'maps', seg));
      let shas: string[] = [];
      try { if (body) shas = parseMapSegment(body); } catch { /* a torn segment is the sweep's to report */ }
      for (let i = 0; i < blocks && shas.length; i++) {
        const b = shas.splice(Math.floor(Math.random() * shas.length), 1)[0]!;
        out.objects++;
        // A block is stored whole (format 1) or as a recipe of chunks (format 2).
        const whole = await present(c.org_id, 'blocks', b);
        if (whole !== false) continue;
        if ((await present(c.org_id, 'recipes', b)) === false) lost.push({ kind: 'blocks', key: objKey(s3.cfg, c.org_id, 'blocks', b), sha: b, c });
      }
    }
    return true;
  };

  // 1. recent: commits since the cursor, up to half the budget. Commit ids
  // are ULIDs, so their order is their time's and the primary key reads the
  // range (volume_commits has no created_at index).
  const upper = `vc_${encodeTime(now - RECENT_SETTLE_MS, 10)}`;
  let recentId = state.recentId && state.recentId.startsWith('vc_') ? state.recentId : upper;
  const recent = (await db.execute(sql`
    SELECT id, volume_id, org_id, image_sha, index_sha, sub_path, expired_at, purged_at, meta_flushed FROM volume_commits
     WHERE id > ${recentId} AND id < ${upper}
     ORDER BY id LIMIT 500`)) as unknown as Array<Commit & { expired_at: unknown; purged_at: unknown; meta_flushed: boolean }>;
  let drained = true;
  for (const c of recent) {
    // Retention's (expired, purged) and the held ones (unflushed: verifyHeldMeta's) are passed over.
    if (!c.expired_at && !c.purged_at && c.meta_flushed) {
      if (out.requests >= budget / 2 || !(await check(c, 0))) { drained = false; break; }
      out.commits++;
    }
    recentId = c.id;
  }
  if (drained && recent.length < 500) recentId = upper;

  // 2. heads: a page of live volumes after the cursor, while the budget lasts.
  let headAfter = state.headAfter ?? '';
  let passStartedAt = state.passStartedAt ?? new Date(now).toISOString();
  let lastPassAt = state.lastPassAt;
  heads: while (left() > 8) {
    const page = (await db.execute(sql`
      SELECT v.id AS vol, c.id, c.volume_id, c.org_id, c.image_sha, c.index_sha, c.sub_path
        FROM volumes v JOIN volume_commits c ON c.id = v.head_commit_id
       WHERE v.id > ${headAfter} AND v.deleted_at IS NULL AND v.driver = 'vold'
         AND c.purged_at IS NULL AND c.meta_flushed
       ORDER BY v.id LIMIT ${HEADS_PAGE}`)) as unknown as Array<Commit & { vol: string }>;
    if (!page.length) {
      // The end of a pass: start over.
      out.wrapped = true;
      lastPassAt = new Date(now).toISOString();
      passStartedAt = lastPassAt;
      headAfter = '';
      break;
    }
    for (const h of page) {
      if (!(await check(h, SCRUB_BLOCK_SAMPLE))) break heads;
      out.heads++;
      headAfter = h.vol;
    }
  }

  // 3. What was found: confirmed against the commit row, healed when a copy is held.
  const kept = new Map((state.missing ?? []).map((m) => [m.key, m]));
  const at = new Date(now).toISOString();
  const healedNow: Found[] = [];
  const byKey = new Map(lost.map((f) => [f.key, f]));
  lost.length = 0;
  lost.push(...byKey.values());
  for (const f of lost) {
    const [row] = (await db.execute(sql`SELECT expired_at, purged_at FROM volume_commits WHERE id = ${f.c.id}`)) as unknown as Array<{ expired_at: unknown; purged_at: unknown }>;
    if (!row || row.expired_at || row.purged_at) continue; // retention let it go
    out.missing++;
    if (await heal(s3, f)) { out.healed++; healedNow.push(f); kept.delete(f.key); continue; }
    const had = kept.get(f.key);
    kept.set(f.key, { key: f.key, orgId: f.c.org_id, volumeId: f.c.volume_id, commitId: f.c.id, kind: f.kind, sha: f.sha, firstSeenAt: had?.firstSeenAt ?? at, lastSeenAt: at });
  }
  // Earlier findings this tick did not see again: gone from the list once they are back, or retention took their commit.
  for (const m of [...kept.values()]) {
    if (m.lastSeenAt === at || left() < 1) continue;
    const [row] = (await db.execute(sql`SELECT expired_at, purged_at FROM volume_commits WHERE id = ${m.commitId}`)) as unknown as Array<{ expired_at: unknown; purged_at: unknown }>;
    if (!row || row.expired_at || row.purged_at || (await stat(m.key)) === true) kept.delete(m.key);
  }
  for (const f of lost) {
    if (!healedNow.includes(f) && kept.has(f.key)) console.error(`[vol-scrub] MISSING in object storage, no copy held: ${f.key} (volume ${f.c.volume_id} commit ${f.c.id})`);
  }
  for (const f of healedNow) console.error(`[vol-scrub] MISSING in object storage, written back from a held copy: ${f.key} (volume ${f.c.volume_id} commit ${f.c.id})`);
  if (out.missing) {
    const first = lost[0]!;
    captureMessage('volume object missing in object storage', 'error', {
      alertKey: 'vol_object_missing', missing: out.missing, healed: out.healed,
      orgId: first.c.org_id, volumeId: first.c.volume_id, commitId: first.c.id, key: first.key,
      keys: lost.slice(0, 20).map((f) => f.key),
    });
  }
  const missing = [...kept.values()].sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt)).slice(-MISSING_MAX);
  await writeScrubState({
    recentId, headAfter, passStartedAt, ...(lastPassAt ? { lastPassAt } : {}), missing,
    healed: (state.healed ?? 0) + out.healed, ...(out.healed ? { lastHealedAt: at } : { ...(state.lastHealedAt ? { lastHealedAt: state.lastHealedAt } : {}) }),
  });
  return out;
}

/**
 * Write a missing object back from a copy held elsewhere: the inline metadata
 * the control plane holds, or the sweep's trash copy. Only bytes that hash to
 * the object's own name are written; true once it reads back right.
 */
async function heal(s3: VolS3, f: Found): Promise<boolean> {
  let body: Uint8Array | null = null;
  if (f.kind !== 'blocks') body = await loadMetaBody(f.c.org_id, f.kind as MetaKind, f.sha, f.c.id).catch(() => null);
  if (!body && (f.kind === 'maps' || f.kind === 'blocks')) {
    const t = await getObject(s3, trashKey(s3.cfg, f.c.org_id, f.kind, f.sha)).catch(() => null);
    if (t && (f.kind === 'blocks' ? sha256(t) === f.sha || storedHolds(t, f.sha) : storedHolds(t, f.sha))) body = t;
  }
  if (!body) return false;
  try {
    await withS3Retry(() => putObject(s3, f.key, body!));
    const back = await getObject(s3, f.key);
    return !!back && storedHolds(back, f.sha);
  } catch (e: any) {
    console.error(`[vol-scrub] writing ${f.key} back failed: ${e?.message ?? e}`);
    return false;
  }
}

export async function readScrubState(): Promise<ScrubState> {
  const [row] = await db.select({ value: regionState.value }).from(regionState).where(eq(regionState.key, SCRUB_STATE)).limit(1);
  return (row?.value as ScrubState | undefined) ?? {};
}

async function writeScrubState(value: ScrubState): Promise<void> {
  await db.insert(regionState).values({ key: SCRUB_STATE, value, updatedBy: hostname() })
    .onConflictDoUpdate({ target: regionState.key, set: { value, updatedBy: hostname(), updatedAt: new Date() } });
}
