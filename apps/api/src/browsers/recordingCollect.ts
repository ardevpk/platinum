// Session recordings, the control plane's work on them (recordings.ts serves them): starting the
// recorder in a create, holding it for a pause or a handoff, reading its chunks out of the guest
// into the bucket, settling recordings whose browser stopped under them, and the retention sweep.
// Never imports service.ts (which calls in here); failures are plain Errors for the caller to word.
//
// Reading out (collect): the guest's recorder (guest/recorder.cjs) leaves each recording as a
// directory of numbered, finished MP4 chunks and a meta.json. A collect lists them, and per
// recording, in order: reads the next chunk, seals it under the recording's key (recordingSeal.ts),
// stores it, records it (the row's chunk count moves only from the number it was read at, so two
// collectors never store one chunk twice into the recording), and deletes it from the guest. Once
// the guest says the recording ended and every chunk is out, the directory goes too. Nothing in
// the guest is trusted: meta.json is parsed and bounded, a chunk is at most MAX_CHUNK_BYTES, a
// recording at most its configured size (and a little), and sizes billed are what was stored.
//
// Who collects: the region leader every COLLECT_MS for each running recorded browser; a pause and
// a delete for their own browser, right before they act, after a hold has made the recorder end
// its recording (finishRecording). One collector per browser at a time: a lease on the browser row.

import { ulid } from 'ulid';
import { and, eq, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { browsers, browserRecordings, browserRecordingChunks } from './schema';
import { deletePath, execInvm, listDir, readFileStream, writeFile } from '../invmAgent';
import { cfgNumber, K } from '../config';
import { recordingStore, type RecordingStore } from './recordingStore';
import { newDataKey, openDataKey, recordingAad, sealChunk, sealDataKey } from './recordingSeal';
import {
  CHUNK_RE, GUEST_ID_RE, PLACE_FILES_CMD, PREPARE_DIR_CMD, REC_CONFIG_FILE, REC_DIR, REC_JS, REC_JS_FILE, RELEASE_PAUSE_HOLD_CMD,
  RECORDER_DEFAULTS, chunkFile, guestDir, holdCmd, metaFile, parseMeta, readyCmd, recorderConfig, releaseCmd,
  type GuestMeta, type HoldReason, type RecorderSettings,
} from './recordingGuest';

type Rec = typeof browserRecordings.$inferSelect;
type BrowserRef = { id: string; orgId: string; sandboxId: string | null };

/** How often the leader reads every running recorded browser's chunks out. */
export const COLLECT_MS = 30_000;
/** One chunk read from a guest: the recorder cuts them at 2 MiB, so anything near this is not its. */
export const MAX_CHUNK_BYTES = 64 * 1024 * 1024;
const META_MAX_BYTES = 8192;
/** How long a collect may hold a browser before another may take it (renewed per chunk). */
const LEASE_S = 90;
const DAY_MS = 86_400_000;

export const END_REASONS = ['paused', 'deleted', 'handoff', 'limit', 'error'] as const;
export type EndReason = typeof END_REASONS[number];
/** The guest's reason for an end, as the API says it. A recording the guest stopped under ended
 *  with its browser: a pause (by the API, the idle timeout or the maximum run time). */
export function endReasonOf(guest: string | null): EndReason {
  switch (guest) {
    case 'paused': case 'interrupted': case 'stopped': return 'paused';
    case 'handoff': return 'handoff';
    case 'deleted': return 'deleted';
    case 'limit': return 'limit';
    default: return 'error';
  }
}

export const retentionMs = () => cfgNumber(K.BROWSERS_RECORDING_RETENTION_DAYS) * DAY_MS;

/** The recorder's settings for a browser created now (config, recordingGuest.ts RECORDER_DEFAULTS). */
export function recorderSettings(): RecorderSettings {
  return {
    ...RECORDER_DEFAULTS,
    maxFps: cfgNumber(K.BROWSERS_RECORDING_MAX_FPS),
    maxSegmentMs: cfgNumber(K.BROWSERS_RECORDING_MAX_MINUTES) * 60_000,
    maxSegmentBytes: cfgNumber(K.BROWSERS_RECORDING_MAX_MB) * 1024 * 1024,
  };
}

const exitOf = (r: { exit_code?: number } | null | undefined) => r?.exit_code ?? 1;

// ── the recorder in the guest ───────────────────────────────────────────────

/** How long a create waits for the recorder to hold its session on Chromium. */
const READY_WAIT_S = 20;

/**
 * A create with record: true, once its guest runs: the recorder's directory, settings and program
 * go in, and the create waits until it records (its session on Chromium is attached). Throws when
 * any step fails: the create fails rather than hand out a browser that does not record.
 */
export async function startRecorder(sandboxId: string, settings: RecorderSettings = recorderSettings()): Promise<void> {
  const prep = await execInvm(sandboxId, PREPARE_DIR_CMD, 20_000);
  if (exitOf(prep) !== 0) throw new Error('the recorder\'s directory could not be made');
  await writeFile(sandboxId, `${REC_CONFIG_FILE}.new`, Buffer.from(recorderConfig(settings)), 0o644, 15_000);
  await writeFile(sandboxId, `${REC_JS_FILE}.new`, Buffer.from(REC_JS), 0o644, 15_000);
  const placed = await execInvm(sandboxId, PLACE_FILES_CMD, 15_000);
  if (exitOf(placed) !== 0) throw new Error('the recorder could not be put in place');
  const ready = await execInvm(sandboxId, readyCmd(READY_WAIT_S), READY_WAIT_S * 1000 + 5_000);
  if (exitOf(ready) !== 0) throw new Error('the recorder did not start');
}

/**
 * The recorder held: its current recording ends, all of it in chunks, and nothing is recorded
 * until `until` (ms) or a release. Resolves true once the recorder acknowledged, or when it is not
 * running (no recorder file: nothing records); throws when it did not acknowledge in `waitS`.
 */
export async function holdRecorder(sandboxId: string, h: { until: number; reason: HoldReason; nonce: string }, waitS = 10): Promise<boolean> {
  const r = await execInvm(sandboxId, holdCmd(h, waitS), waitS * 1000 + 5_000);
  const code = exitOf(r);
  if (code === 0 || code === 2) return code === 0;
  throw new Error('the recorder did not acknowledge the hold');
}

/** Best effort: the hold removed if it is still `nonce`'s. One left behind runs out by itself. */
export async function releaseRecorder(sandboxId: string, nonce: string): Promise<void> {
  try { await execInvm(sandboxId, releaseCmd(nonce), 10_000); }
  catch (e) { console.warn(`[browsers] recording hold ${nonce} on ${sandboxId}: release failed (${(e as Error).message}); it runs out by itself`); }
}

/** Best effort, after a resume: a pause's hold left in the guest is removed (recordingGuest.ts
 *  RELEASE_PAUSE_HOLD_CMD), so the resumed browser records at once. One left behind runs out. */
export async function releasePauseHold(sandboxId: string): Promise<void> {
  try { await execInvm(sandboxId, RELEASE_PAUSE_HOLD_CMD, 10_000); }
  catch (e) { console.warn(`[browsers] recording on ${sandboxId}: the pause's hold was not released (${(e as Error).message}); it runs out by itself`); }
}

/** A pause's hold lasts this long, so a pause that fails does not stop the recording for good. */
const PAUSE_HOLD_MS = 120_000;

/**
 * Before a pause or a delete stops a recorded browser's guest: the recorder ends its recording,
 * and every chunk of it is read out, within `budgetMs`. Never throws: what does not make it stays
 * in the guest (a pause keeps the disk; the next run reads it out), and the stop goes ahead.
 * Returns the hold's nonce, for a release if the stop then fails.
 */
export async function finishRecording(b: BrowserRef, reason: 'paused' | 'deleted', budgetMs = 20_000): Promise<string | null> {
  if (!b.sandboxId) return null;
  const nonce = `p${ulid()}`;
  const deadline = Date.now() + budgetMs;
  try {
    await holdRecorder(b.sandboxId, { until: Date.now() + PAUSE_HOLD_MS, reason, nonce }, Math.min(10, Math.max(1, Math.floor(budgetMs / 2000))));
    await collect(b, { deadline, waitForLease: true });
  } catch (e) {
    console.warn(`[browsers] recording of ${b.id} before ${reason === 'paused' ? 'a pause' : 'a delete'}: ${(e as Error).message}`);
  }
  return nonce;
}

// ── reading out ─────────────────────────────────────────────────────────────

async function readGuestFile(sandboxId: string, path: string, max: number): Promise<Uint8Array> {
  const r = await readFileStream(sandboxId, path, 60_000);
  if (r.size > max) { await r.body.cancel().catch(() => {}); throw new Error(`${path} is ${r.size} bytes, over ${max}`); }
  const bytes = new Uint8Array(await new Response(r.body).arrayBuffer());
  if (bytes.length !== r.size) throw new Error(`${path}: read ${bytes.length} of ${r.size} bytes`);
  return bytes;
}

async function lease(browserId: string, wait: boolean, deadline: number): Promise<boolean> {
  for (;;) {
    const got = await db.update(browsers).set({ recordingLeaseUntil: sql`now() + make_interval(secs => ${LEASE_S})` })
      .where(and(eq(browsers.id, browserId), or(isNull(browsers.recordingLeaseUntil), lt(browsers.recordingLeaseUntil, sql`now()`))))
      .returning({ id: browsers.id });
    if (got.length) return true;
    if (!wait || Date.now() > deadline) return false;
    await Bun.sleep(250);
  }
}
const renew = (browserId: string) => db.update(browsers)
  .set({ recordingLeaseUntil: sql`now() + make_interval(secs => ${LEASE_S})` }).where(eq(browsers.id, browserId));
const unlease = (browserId: string) => db.update(browsers).set({ recordingLeaseUntil: null }).where(eq(browsers.id, browserId));

/** The guest's times, kept inside what the browser's own life allows. */
const clampTime = (t: number, notBefore: number) => Math.min(Math.max(t, notBefore), Date.now());

/** The row for a recording the guest names, made the first time it is seen. */
async function rowFor(b: BrowserRef, meta: GuestMeta, store: RecordingStore, browserCreated: number): Promise<Rec> {
  const [have] = await db.select().from(browserRecordings)
    .where(and(eq(browserRecordings.browserId, b.id), eq(browserRecordings.guestId, meta.id))).limit(1);
  if (have) return have;
  const id = `brec_${ulid()}`;
  const started = new Date(clampTime(meta.started_at, browserCreated - 60_000));
  const key = newDataKey();
  const [made] = await db.insert(browserRecordings).values({
    id, orgId: b.orgId, browserId: b.id, guestId: meta.id, startedAt: started, lastAt: started,
    width: meta.width, height: meta.height, bucket: store.bucket,
    keyEnc: sealDataKey(key, recordingAad(b.orgId, b.id, id)),
    // Until it ends: as long as it may run, and the retention after that.
    expiresAt: new Date(started.getTime() + recorderSettings().maxSegmentMs + retentionMs()),
  }).onConflictDoNothing().returning();
  if (made) return made;
  const [won] = await db.select().from(browserRecordings)
    .where(and(eq(browserRecordings.browserId, b.id), eq(browserRecordings.guestId, meta.id))).limit(1);
  if (!won) throw new Error(`recording ${meta.id} of ${b.id} could not be recorded`);
  return won;
}

export type CollectResult = { recordings: number; chunks: number; bytes: number; ended: number; skipped?: string };

/**
 * Reads out every finished chunk the browser's guest holds (the header above). `deadline`: stops
 * starting new chunks after it. `waitForLease`: waits for another collector to finish, up to the
 * deadline, instead of skipping.
 */
export async function collect(b: BrowserRef, opts: { deadline?: number; waitForLease?: boolean } = {}): Promise<CollectResult> {
  const out: CollectResult = { recordings: 0, chunks: 0, bytes: 0, ended: 0 };
  const sid = b.sandboxId;
  if (!sid) return { ...out, skipped: 'no sandbox' };
  const store = recordingStore();
  if (!store) return { ...out, skipped: 'no object storage' };
  const deadline = opts.deadline ?? Date.now() + 120_000;
  if (!await lease(b.id, !!opts.waitForLease, deadline)) return { ...out, skipped: 'leased' };
  try {
    const ls = await listDir(sid, REC_DIR);
    if (!ls?.ok) return { ...out, skipped: 'no recordings in the guest' };
    const [brow] = await db.select({ createdAt: browsers.createdAt }).from(browsers).where(eq(browsers.id, b.id)).limit(1);
    const browserCreated = brow?.createdAt.getTime() ?? 0;
    const ids = (ls.entries ?? []).filter((e) => e.is_dir && GUEST_ID_RE.test(e.name)).map((e) => e.name).sort();
    for (const gid of ids) {
      if (Date.now() > deadline) break;
      const meta = parseMeta(Buffer.from(await readGuestFile(sid, metaFile(gid), META_MAX_BYTES)).toString('utf8'), gid);
      if (!meta) { console.warn(`[browsers] recording ${gid} of ${b.id}: its meta.json does not read; left in the guest`); continue; }
      let rec = await rowFor(b, meta, store, browserCreated);
      out.recordings++;
      // Deleted (DELETE, or its retention) while part of it was still in the guest: the rest goes too.
      if (rec.deletedAt || !rec.keyEnc) { await deletePath(sid, guestDir(gid), true); continue; }
      const aad = recordingAad(rec.orgId, rec.browserId, rec.id);
      const key = openDataKey(rec.keyEnc, aad);
      const files = await listDir(sid, guestDir(gid));
      const sizes = new Map<number, number>();
      for (const e of files?.entries ?? []) if (!e.is_dir && CHUNK_RE.test(e.name)) sizes.set(Number(e.name.slice(0, 6)), e.size);
      const cap = recorderSettings().maxSegmentBytes * 1.1;
      while (sizes.has(rec.chunks) && Date.now() <= deadline) {
        const seq = rec.chunks;
        const size = sizes.get(seq)!;
        if (size <= 0 || size > MAX_CHUNK_BYTES || rec.bytes + size > cap) {
          console.warn(`[browsers] recording ${rec.id} of ${b.id}: chunk ${seq} is ${size} bytes (recording at ${rec.bytes}); the recording ends here`);
          await db.update(browserRecordings).set({ endedAt: rec.lastAt, endReason: 'error', expiresAt: new Date(rec.lastAt.getTime() + retentionMs()), updatedAt: new Date() })
            .where(and(eq(browserRecordings.id, rec.id), isNull(browserRecordings.endedAt)));
          await deletePath(sid, guestDir(gid), true);
          break;
        }
        const plain = await readGuestFile(sid, chunkFile(gid, seq), MAX_CHUNK_BYTES);
        const { sealed, nonce } = sealChunk(key, aad, seq, plain);
        const objectKey = store.keyFor(rec.orgId, rec.browserId, rec.id, seq);
        await store.put(objectKey, sealed);
        const moved = await db.transaction(async (tx) => {
          const [r] = await tx.update(browserRecordings).set({
            chunks: sql`${browserRecordings.chunks} + 1`, bytes: sql`${browserRecordings.bytes} + ${plain.length}`,
            storedBytes: sql`${browserRecordings.storedBytes} + ${sealed.length}`, updatedAt: new Date(),
          }).where(and(eq(browserRecordings.id, rec.id), eq(browserRecordings.chunks, seq), isNull(browserRecordings.deletedAt))).returning();
          if (!r) return null;
          await tx.insert(browserRecordingChunks).values({
            recordingId: rec.id, seq, key: objectKey, offset: rec.bytes, bytes: plain.length, storedBytes: sealed.length, nonce,
          });
          return r;
        });
        if (!moved) {
          // Another collector stored it first, or the recording was deleted meanwhile.
          await store.delete(objectKey).catch(() => {});
          const [fresh] = await db.select().from(browserRecordings).where(eq(browserRecordings.id, rec.id)).limit(1);
          if (!fresh || fresh.deletedAt || fresh.chunks === seq) break;
          rec = fresh;
          continue;
        }
        rec = moved;
        out.chunks++; out.bytes += plain.length;
        await deletePath(sid, chunkFile(gid, seq));
        await renew(b.id);
      }
      // What the guest last wrote is what a reader can play up to, once its chunks are all out.
      if (rec.chunks >= meta.chunks) {
        const notBefore = rec.startedAt.getTime();
        const lastAt = new Date(clampTime(meta.ended_at ?? meta.at, notBefore));
        const ended = meta.ended_at !== null;
        await db.update(browserRecordings).set({
          lastAt, width: meta.width ?? rec.width, height: meta.height ?? rec.height, updatedAt: new Date(),
          ...(ended ? { endedAt: lastAt, endReason: endReasonOf(meta.end_reason), expiresAt: new Date(lastAt.getTime() + retentionMs()) } : {}),
        }).where(eq(browserRecordings.id, rec.id));
        if (ended) { out.ended++; await deletePath(sid, guestDir(gid), true); }
      }
    }
    return out;
  } finally {
    await unlease(b.id).catch(() => {});
  }
}

// ── recordings whose browser stopped under them ─────────────────────────────

/**
 * A recording still open whose browser no longer runs ended with it: at the last byte stored, as
 * `paused`, or `deleted` once the browser is. A paused browser's guest may still hold its last
 * chunk; the next run reads it out and the recording grows by it. One with nothing stored is left
 * for that run, or marked deleted once its browser is. `browserId`: that browser only.
 */
export async function settleOpen(browserId?: string): Promise<number> {
  const rows = await db.select({ rec: browserRecordings, state: sandboxes.state, sbxDeleted: sandboxes.deletedAt, browserDeleted: browsers.deletedAt })
    .from(browserRecordings)
    .innerJoin(browsers, eq(browsers.id, browserRecordings.browserId))
    .leftJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId))
    .where(and(isNull(browserRecordings.endedAt), isNull(browserRecordings.deletedAt), browserId ? eq(browserRecordings.browserId, browserId) : undefined))
    .limit(500);
  let n = 0;
  for (const { rec, state, sbxDeleted, browserDeleted } of rows) {
    const gone = !!browserDeleted || !!sbxDeleted || state === 'deleted' || state === null;
    if (!gone && state === 'running') continue;
    const now = new Date();
    if (rec.chunks === 0) {
      if (!gone) continue;
      await db.update(browserRecordings).set({ endedAt: rec.lastAt, endReason: 'deleted', deletedAt: now, keyEnc: null, updatedAt: now })
        .where(and(eq(browserRecordings.id, rec.id), isNull(browserRecordings.endedAt)));
    } else {
      await db.update(browserRecordings).set({
        endedAt: rec.lastAt, endReason: gone ? 'deleted' : 'paused', expiresAt: new Date(rec.lastAt.getTime() + retentionMs()), updatedAt: now,
      }).where(and(eq(browserRecordings.id, rec.id), isNull(browserRecordings.endedAt)));
    }
    n++;
  }
  return n;
}

// ── deletion ────────────────────────────────────────────────────────────────

/** Erases a recording: its key first (the video is unreadable from then on, wherever a copy is),
 *  then its chunks' objects and rows. The row stays, deleted, with nothing to open. */
export async function eraseRecording(id: string): Promise<boolean> {
  const now = new Date();
  const [r] = await db.update(browserRecordings).set({ deletedAt: now, keyEnc: null, updatedAt: now, endedAt: sql`coalesce(${browserRecordings.endedAt}, ${browserRecordings.lastAt})` })
    .where(and(eq(browserRecordings.id, id), isNull(browserRecordings.deletedAt))).returning({ id: browserRecordings.id, bucket: browserRecordings.bucket });
  if (!r) return false;
  const chunks = await db.select({ key: browserRecordingChunks.key }).from(browserRecordingChunks).where(eq(browserRecordingChunks.recordingId, id));
  const store = recordingStore(r.bucket);
  if (!store) console.warn(`[browsers] recording ${id}: no credentials for bucket ${r.bucket} here; its key is erased, its ${chunks.length} objects stay`);
  else for (const c of chunks) await store.delete(c.key).catch((e) => console.warn(`[browsers] recording ${id}: delete of ${c.key} failed (${(e as Error).message}); its key is erased`));
  await db.delete(browserRecordingChunks).where(eq(browserRecordingChunks.recordingId, id));
  return true;
}

/** Recordings ended longer ago than their retention, erased; at most `limit` per pass. */
export async function sweepExpired(now = new Date(), limit = 200): Promise<number> {
  const due = await db.select({ id: browserRecordings.id }).from(browserRecordings)
    .where(and(isNull(browserRecordings.deletedAt), isNotNull(browserRecordings.endedAt), lt(browserRecordings.expiresAt, now)))
    .limit(limit);
  let n = 0;
  for (const { id } of due) if (await eraseRecording(id).catch((e) => { console.warn(`[browsers] recording ${id}: retention erase failed: ${(e as Error).message}`); return false; })) n++;
  if (n) console.log(`[browsers] erased ${n} recording(s) past their retention`);
  return n;
}

// ── the leader's keeper ─────────────────────────────────────────────────────

/** Browsers read out at once per pass. */
const COLLECT_CONCURRENCY = 4;
const SWEEP_EVERY_MS = 10 * 60_000;

/** One pass: every running recorded browser of this region read out, open recordings of stopped
 *  browsers settled. */
export async function collectPass(): Promise<{ browsers: number; chunks: number; settled: number }> {
  const rows = await db.select({ id: browsers.id, orgId: browsers.orgId, sandboxId: browsers.sandboxId }).from(browsers)
    .innerJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId))
    .where(and(eq(browsers.record, true), isNull(browsers.deletedAt), isNotNull(browsers.readyAt), eq(sandboxes.state, 'running'), isNull(sandboxes.deletedAt)));
  let chunks = 0;
  for (let i = 0; i < rows.length; i += COLLECT_CONCURRENCY) {
    const batch = await Promise.all(rows.slice(i, i + COLLECT_CONCURRENCY).map((b) => collect(b, { deadline: Date.now() + COLLECT_MS })
      .catch((e) => { console.warn(`[browsers] recording read-out of ${b.id} failed: ${(e as Error).message}`); return null; })));
    for (const r of batch) chunks += r?.chunks ?? 0;
  }
  const settled = await settleOpen();
  return { browsers: rows.length, chunks, settled };
}

let keeperStarted = false;
/** Region leader only: recordings are regional, like their browsers. */
export function startRecordingKeeper(isLeader: () => boolean): void {
  if (keeperStarted) return;
  keeperStarted = true;
  let busy = false, lastSweep = 0;
  setInterval(() => {
    if (busy || !isLeader()) return;
    busy = true;
    (async () => {
      await collectPass();
      if (Date.now() - lastSweep >= SWEEP_EVERY_MS) { lastSweep = Date.now(); await sweepExpired(); }
    })().catch((e) => console.warn(`[browsers] recording keeper failed: ${(e as Error).message}`)).finally(() => { busy = false; });
  }, COLLECT_MS).unref?.();
}
