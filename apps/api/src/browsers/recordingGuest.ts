// The guest half of session recording (recordings.ts): where the recorder lives in a browser's
// guest, its settings, and the commands the control plane runs there. Pure: no database, no
// network (the caller execs these).
//
// The recorder (guest/recorder.cjs) is not in the template: a template's entrypoint is capped at
// 16384 characters and holds about 15200. The create writes it into the launch directory
// (image.ts LAUNCH_DIR, root's, on the root disk so a pause keeps it) beside its settings, and the
// supervisor runs it as `nobody` while it is there, at every start of the guest. It writes its
// recordings into REC_DIR, which is `nobody`'s and 0700: Chromium's user cannot touch them (a
// download cannot land there), and nothing in the recorder holds a credential.
//
// The control plane talks to it through files in REC_DIR (guest/recorder.cjs says what each means):
//   hold    root writes { until, reason, nonce, boot }: the current recording ends and nothing is
//           recorded until it is removed or runs out. A pause about to stop the guest, and a
//           handoff with block "all", put one in place.
//   held    the recorder writes { nonce } once the recording the hold ended is all in chunks.
//   .ready  the recorder writes it once it holds its session on Chromium.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LAUNCH_DIR } from './image';

export const REC_DIR = '/var/lib/pt-recorder';
export const REC_JS_FILE = `${LAUNCH_DIR}/rec.js`;
export const REC_CONFIG_FILE = `${LAUNCH_DIR}/rec.json`;
const HOLD = `${REC_DIR}/hold`;
const HELD = `${REC_DIR}/held`;
const READY = `${REC_DIR}/.ready`;

/** The recorder as the create writes it (guest/recorder.cjs, unchanged). */
export const REC_JS = readFileSync(join(import.meta.dir, 'guest', 'recorder.cjs'), 'utf8');

/** A recording's directory in REC_DIR: its start (ms) and four characters. */
export const GUEST_ID_RE = /^\d{13}-[0-9a-z]{4}$/;
export const CHUNK_RE = /^\d{6}\.m4s$/;
export const chunkFile = (guestId: string, seq: number) => `${REC_DIR}/${guestId}/${String(seq).padStart(6, '0')}.m4s`;
export const metaFile = (guestId: string) => `${REC_DIR}/${guestId}/meta.json`;
export const guestDir = (guestId: string) => `${REC_DIR}/${guestId}`;

/** What the recorder is told (guest/recorder.cjs DEFAULTS has the rest). */
export type RecorderSettings = {
  maxFps: number; maxWidth: number; maxHeight: number;
  maxSegmentMs: number; maxSegmentBytes: number;
};
export const RECORDER_DEFAULTS: RecorderSettings = {
  maxFps: 5, maxWidth: 1280, maxHeight: 800, maxSegmentMs: 240 * 60_000, maxSegmentBytes: 1024 * 1024 * 1024,
};
export const recorderConfig = (s: RecorderSettings) => JSON.stringify({ dir: REC_DIR, ...s });

/** Root, once per create, before the recorder is written: REC_DIR as the recorder's own. A path
 *  a guest user put there first (a link, a file) is removed, not followed. */
export const PREPARE_DIR_CMD: string[] = ['sh', '-c',
  `[ -L ${REC_DIR} ] && rm -f ${REC_DIR}; mkdir -p ${REC_DIR} && chown -h nobody:nogroup ${REC_DIR} && chmod 700 ${REC_DIR}`];

/** Root: the recorder's two files moved into place from the temporary names the create wrote
 *  (`<file>.new`), the settings first, so the supervisor never starts a recorder without them. */
export const PLACE_FILES_CMD: string[] = ['sh', '-c',
  `chown root:root ${REC_CONFIG_FILE}.new ${REC_JS_FILE}.new && chmod 644 ${REC_CONFIG_FILE}.new ${REC_JS_FILE}.new`
  + ` && mv -f ${REC_CONFIG_FILE}.new ${REC_CONFIG_FILE} && mv -f ${REC_JS_FILE}.new ${REC_JS_FILE}`];

/** Waits (up to `waitS`) for the recorder to hold its session on Chromium; exits 1 if it does not. */
export function readyCmd(waitS: number): string[] {
  const n = Math.max(1, Math.ceil(waitS * 10));
  return ['sh', '-c', `i=0; while [ $i -lt ${n} ]; do [ -f ${READY} ] && exit 0; i=$((i + 1)); sleep 0.1; done; exit 1`];
}

export type HoldReason = 'paused' | 'deleted' | 'handoff';
const NONCE_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Root: the hold in place (written whole, then renamed), naming this boot so a pause's hold left on
 * the disk does not hold the next run; then waits (up to `waitS`) for the recorder to acknowledge
 * it, which it does once the recording the hold ended is all in chunks. Exits 0 when acknowledged,
 * 2 when the recorder is not running (no recorder file, so nothing records), 1 on a timeout.
 * Every value is passed as an argument, never parsed by the shell.
 */
export function holdCmd(h: { until: number; reason: HoldReason; nonce: string }, waitS: number): string[] {
  if (!NONCE_RE.test(h.nonce)) throw new Error('bad hold nonce');
  const n = Math.max(1, Math.ceil(waitS * 10));
  return ['sh', '-c',
    '[ -f "$1" ] || exit 2; b=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)'
    + ` && printf '{"until":%s,"reason":"%s","nonce":"%s","boot":"%s"}' "$2" "$3" "$4" "$b" >"$5.new" && mv -f "$5.new" "$5" || exit 1;`
    + ` i=0; while [ $i -lt ${n} ]; do grep -q "\\"nonce\\":\\"$4\\"" "$6" 2>/dev/null && exit 0; i=$((i + 1)); sleep 0.1; done; exit 1`,
    'recording-hold', REC_JS_FILE, String(Math.floor(h.until)), h.reason, h.nonce, HOLD, HELD];
}

/** Root: the hold removed if it is still the one named (a later hold stays). */
export function releaseCmd(nonce: string): string[] {
  if (!NONCE_RE.test(nonce)) throw new Error('bad hold nonce');
  return ['sh', '-c', 'grep -q "\\"nonce\\":\\"$1\\"" "$2" 2>/dev/null && rm -f "$2"; exit 0', 'recording-release', nonce, HOLD];
}

/** Root, after a resume: a pause's hold removed (a handoff's stays). A pause that kept the guest's
 *  memory resumes the recorder with that hold still on the disk under the same boot, and it would
 *  record nothing until the hold ran out (the recorder drops it itself when it sees the clock
 *  stepped; a pause too short to see is this one's). */
export const RELEASE_PAUSE_HOLD_CMD: string[] = ['sh', '-c',
  'grep -q -E "\\"reason\\":\\"(paused|deleted)\\"" "$1" 2>/dev/null && rm -f "$1"; exit 0', 'recording-resume', HOLD];

/** The meta.json the recorder keeps per recording, as far as the control plane reads it. Every
 *  value is the guest's, so each is checked and bounded before it is used. */
export type GuestMeta = {
  id: string; at: number; started_at: number; ended_at: number | null; end_reason: string | null;
  width: number | null; height: number | null; chunks: number; bytes: number;
};
const ms = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 1.5e12 && v < 4e12 ? Math.floor(v) : null);
const count = (v: unknown, max: number) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : null);

export function parseMeta(text: string, guestId: string): GuestMeta | null {
  let m: any;
  try { m = JSON.parse(text); } catch { return null; }
  if (!m || typeof m !== 'object' || m.id !== guestId) return null;
  const started = ms(m.started_at), chunks = count(m.chunks, 1_000_000), bytes = count(m.bytes, 2 ** 52);
  if (started === null || chunks === null || bytes === null) return null;
  const ended = m.ended_at === null || m.ended_at === undefined ? null : ms(m.ended_at);
  if (m.ended_at != null && ended === null) return null;
  return {
    id: guestId, at: ms(m.at) ?? started, started_at: started, ended_at: ended,
    end_reason: typeof m.end_reason === 'string' ? m.end_reason.slice(0, 32) : null,
    width: count(m.width, 8192), height: count(m.height, 8192), chunks, bytes,
  };
}
