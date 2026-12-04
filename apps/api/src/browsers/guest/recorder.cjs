// The session recorder of a browser created with record: true (browsers/recordings.ts). The create
// writes this file and its settings into the guest (recordingGuest.ts REC_JS, REC_CONFIG), and the
// supervisor runs it as `nobody` while it is there, restarting it when it exits (image.ts).
//
// What it records is what the dashboard's live view shows: the pixels of the tab the agent is on,
// as Chromium composites them. It never runs anything in a page. It holds its own CDP session on
// Chromium's DevTools port (127.0.0.1, never the proxy's), attaches to one page target at a time
// and takes Page.captureScreenshot there, of the viewport as drawn: no clip, so no device emulation
// (a clip is drawn through one, which a page can see change), and nothing enabled on the session at
// all, so nothing reaches the renderer's script context. Never Page.startScreencast: on the guest
// (Chromium 155, software compositing, 2 vCPU) a screencast copies every frame a page draws, sent or
// not, and an animating page then ran at 33-47 frames a second instead of 60 while the guest spent
// 0.9 of a core more; screenshots at 5 a second left it at 60 (guest/recorder.e2e.test.ts holds a
// page's view of itself, its events and its frame timing the same with and without the recorder).
//
// Which tab: CDP has no "brought to front" event, so the agent's tab is inferred as the dashboard
// infers it (apps/web browser-tabs.ts agentOf): the page with the newest open, URL change or title
// change. The recording follows it from one tab to the next.
//
// The pixels: a screenshot right after the tab changed is followed by the next 1000/MAX_FPS ms
// later; a tab that has changed in every screenshot for SUSTAINED_MS (a video, a carousel) is taken
// at SUSTAINED_FPS until it is still again, which halves what an animating page costs; each
// screenshot that comes back the same doubles the wait, up to STILL_MS, so a still tab costs a
// screenshot every STILL_MS (a navigation or a title change looks at once). While the guest's CPU is
// contended (tasks waited for a CPU BUSY_PRESSURE of the last second, /proc/pressure/cpu) it takes
// at most POLL_FPS a second until that falls under CALM_PRESSURE: a recording takes only CPU the
// browser leaves. A screenshot that changed goes, with its time, to one ffmpeg per recording, which
// scales it to fit MAX_WIDTH x MAX_HEIGHT and encodes H.264 into fragmented MP4 (init segment, then
// a fragment per second or so); an unchanged one is not written. The frames go to ffmpeg as
// Matroska (a minimal writer below), so each keeps its exact time: the video has a variable frame
// rate, and a minute without change is one frame shown for a minute, not 900 copies. ffmpeg runs
// at the lowest priority the guest has (SCHED_IDLE when chrt is there, else nice 19), so it uses
// only CPU that Chromium leaves; when it falls behind, frames are dropped and the newest one is
// written once it catches up. A still screen is written again every KEEPALIVE_MS, so what was
// shown last is on disk within seconds.
//
// On disk (DIR, `nobody`'s, 0700, on the root disk so a pause keeps it): one directory per
// recording, named <start ms>-<4 chars>, made at its first frame. Its MP4 bytes are cut at fragment
// boundaries into numbered chunks (000000.m4s holds the init segment first), each written as
// open.part, fsynced and renamed when it is CHUNK_MS old or CHUNK_BYTES big, so every .m4s is
// complete and never changes again. meta.json says when it started and ended and why. The control
// plane reads the chunks out in order, stores them, deletes them here, and removes the directory
// once the recording has ended and every chunk is out. The chunks concatenated are one MP4.
//
// A recording ends when:
//   - the control plane puts a hold in place (HOLD: a handoff with block "all", where a person
//     types what the agent must not see, or a pause about to stop the guest). The current recording
//     is ended and the hold acknowledged (HELD) once every byte of it is in its chunks; nothing is
//     recorded until the hold is removed or runs out, and then a new recording starts;
//   - it reaches MAX_SEGMENT_MS or MAX_SEGMENT_BYTES: a new one starts at once;
//   - this process is told to stop (SIGTERM, SIGINT);
//   - the guest stops without telling it (the idle timeout and the maximum run time stop it
//     outright). If its memory is not kept, the next start finds the recording open, keeps what its
//     open chunk holds up to its last whole fragment, and ends it at the time that chunk was last
//     written. If it is kept, this process resumes where it stopped and the host steps the guest's
//     wall clock to the real time (host-agent guestSyncClock): a wall clock that moves away from
//     the monotonic one by more than CLOCK_STEP_MS is that step, and the recording ends at the time
//     it had reached before it (its last frame shown up to then), so no recording spans a pause.
//     A pause's hold left on the disk is dropped then too: the guest is running again.
//
// Node from the image (22), its standard library only; no dependency.

'use strict';
const fs = require('fs'), path = require('path'), http = require('http'), { spawn } = require('child_process');

const CFG_FILE = process.argv[2] || '/var/lib/pt-browser-launch/rec.json';
const DEFAULTS = {
  dir: '/var/lib/pt-recorder', chromiumPort: 9222, ffmpeg: 'ffmpeg',
  maxFps: 5, sustainedFps: 2, sustainedMs: 3000, pollFps: 1, stillMs: 2000, captureTimeoutMs: 2000, busyPressure: 0.25, calmPressure: 0.1, maxWidth: 1280, maxHeight: 800, jpegQuality: 70, crf: 30, preset: 'veryfast',
  chunkMs: 30000, chunkBytes: 2 * 1024 * 1024, keepaliveMs: 5000, fsyncMs: 1000, clockStepMs: 5000,
  maxSegmentMs: 4 * 3600 * 1000, maxSegmentBytes: 1024 * 1024 * 1024, maxBacklogBytes: 512 * 1024 * 1024,
};
let fileCfg = {};
try { fileCfg = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')); } catch (e) { /* defaults */ }
const CFG = Object.assign({}, DEFAULTS, fileCfg);
const DIR = CFG.dir;
const HOLD = path.join(DIR, 'hold');
const HELD = path.join(DIR, 'held');
const READY = path.join(DIR, '.ready');
const SEG_RE = /^\d{13}-[0-9a-z]{4}$/;
const CHUNK_RE = /^\d{6}\.m4s$/;
const log = (...a) => console.log('[pt-recorder]', ...a);
const now = () => Date.now();

// ── small file helpers ──────────────────────────────────────────────────────

/** Written whole or not at all: a temporary file, fsynced, renamed over the old one. */
function writeAtomic(file, text) {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
function fsyncDir(dir) { try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch { /* best effort */ } }
const chunkName = (n) => String(n).padStart(6, '0') + '.m4s';

// ── MP4 boxes ───────────────────────────────────────────────────────────────

/** The length of the whole top-level boxes at the start of `buf`, up to the end of the last whole
 *  `mdat` (a fragment's end) when `toFragment`, or of the last whole box of any kind otherwise. */
function wholeBoxes(buf, toFragment) {
  let off = 0, keep = 0;
  while (off + 8 <= buf.length) {
    let size = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    if (size === 1) { if (off + 16 > buf.length) break; size = Number(buf.readBigUInt64BE(off + 8)); }
    if (size < 8 || off + size > buf.length) break;
    off += size;
    if (!toFragment || type === 'mdat') keep = off;
  }
  return keep;
}

// ── Matroska, the frames' way into ffmpeg ───────────────────────────────────
// Only what ffmpeg's demuxer needs for one MJPEG track: an EBML header, a Segment and its Clusters
// of unknown size (a stream), times in milliseconds.

function vint(n) {
  for (let len = 1; len <= 8; len++) {
    if (n < 2 ** (7 * len) - 1) {
      const b = Buffer.alloc(len);
      let v = n;
      for (let i = len - 1; i >= 0; i--) { b[i] = v & 0xff; v = Math.floor(v / 256); }
      b[0] |= 0x80 >> (len - 1);
      return b;
    }
  }
  throw new Error('EBML size too large');
}
const UNKNOWN = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
const ebmlId = (id) => Buffer.from(id.toString(16).padStart(id > 0xffffff ? 8 : id > 0xffff ? 6 : id > 0xff ? 4 : 2, '0'), 'hex');
function uintBytes(n) { const out = []; do { out.unshift(n & 0xff); n = Math.floor(n / 256); } while (n > 0); return Buffer.from(out); }
const el = (id, data) => { const d = Buffer.isBuffer(data) ? data : typeof data === 'string' ? Buffer.from(data) : uintBytes(data); return Buffer.concat([ebmlId(id), vint(d.length), d]); };
const els = (id, ...kids) => el(id, Buffer.concat(kids));

function mkvHeader(width, height) {
  return Buffer.concat([
    els(0x1a45dfa3, el(0x4286, 1), el(0x42f7, 1), el(0x42f2, 4), el(0x42f3, 8), el(0x4282, 'matroska'), el(0x4287, 4), el(0x4285, 2)),
    ebmlId(0x18538067), UNKNOWN,
    els(0x1549a966, el(0x2ad7b1, 1000000), el(0x4d80, 'pt-recorder'), el(0x5741, 'pt-recorder')),
    els(0x1654ae6b, els(0xae, el(0xd7, 1), el(0x73c5, 1), el(0x83, 1), el(0x86, 'V_MJPEG'),
      els(0xe0, el(0xb0, width), el(0xba, height)))),
  ]);
}
/** A cluster starts at `ts`; a block's time is at most 32767 ms past it. */
const mkvCluster = (ts) => Buffer.concat([ebmlId(0x1f43b675), UNKNOWN, el(0xe7, ts)]);
function mkvBlock(rel, jpeg) {
  const head = Buffer.from([0x81, (rel >> 8) & 0xff, rel & 0xff, 0x80]);
  return Buffer.concat([ebmlId(0xa3), vint(head.length + jpeg.length), head, jpeg]);
}

/** A JPEG's pixel size, from its first SOF marker; null when there is none. */
function jpegSize(b) {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i++; continue; }
    const m = b[i + 1];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}

// ── one recording ───────────────────────────────────────────────────────────

const even = (n) => Math.max(2, n - (n % 2));
const hasChrt = fs.existsSync('/usr/bin/chrt');
let encoderFailures = 0;

class Recording {
  constructor() {
    this.id = `${now()}-${Math.random().toString(36).slice(2, 6).padEnd(4, '0')}`;
    this.dir = path.join(DIR, this.id);
    this.started = 0; this.t0 = 0; this.frames = 0; this.dropped = 0;
    this.chunks = 0; this.bytes = 0; this.fd = null; this.partBytes = 0; this.partAt = 0; this.syncedAt = 0;
    this.ff = null; this.out = Buffer.alloc(0); this.cluster = -1; this.lastTs = -1;
    this.last = null; this.pending = null; this.writtenAt = 0; this.ending = null; this.size = null;
  }
  get part() { return path.join(this.dir, 'open.part'); }
  meta(extra = {}) {
    return JSON.stringify({ v: 1, id: this.id, at: now(), started_at: this.started, ended_at: null, end_reason: null, width: this.size?.width ?? null,
      height: this.size?.height ?? null, chunks: this.chunks, bytes: this.bytes, frames: this.frames, dropped: this.dropped, ...extra });
  }

  /** The first frame makes the directory and starts the encoder at that frame's size, scaled to fit
   *  MAX_WIDTH x MAX_HEIGHT; later frames of another size are scaled into it. */
  start(jpeg) {
    const s = jpegSize(jpeg);
    if (!s) return false;
    const k = Math.min(1, CFG.maxWidth / s.width, CFG.maxHeight / s.height);
    this.size = { width: even(Math.round(s.width * k)), height: even(Math.round(s.height * k)) };
    fs.mkdirSync(this.dir, { mode: 0o700 });
    this.started = now(); this.t0 = this.started;
    writeAtomic(path.join(this.dir, 'meta.json'), this.meta());
    fsyncDir(DIR);
    const { width: W, height: H } = this.size;
    // No probing of the input (its one track is declared): ffmpeg would otherwise wait for 5 s of it.
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-probesize', '32', '-analyzeduration', '0', '-fflags', 'nobuffer',
      '-f', 'matroska', '-i', 'pipe:0', '-an',
      '-vf', `scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=bilinear,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`,
      '-c:v', 'libx264', '-preset', CFG.preset, '-tune', 'zerolatency', '-crf', String(CFG.crf), '-threads', '1',
      '-g', '600', '-force_key_frames', 'expr:gte(t,n_forced*10)', '-fps_mode', 'passthrough',
      '-f', 'mp4', '-movflags', '+empty_moov+default_base_moof+frag_keyframe', '-frag_duration', '1000000', '-flush_packets', '1',
      '-video_track_timescale', '1000', 'pipe:1'];
    const cmd = hasChrt ? ['/usr/bin/chrt', ['-i', '0', 'nice', '-n', '19', CFG.ffmpeg, ...args]] : ['nice', ['-n', '19', CFG.ffmpeg, ...args]];
    const ff = spawn(cmd[0], cmd[1], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.ff = ff;
    let err = '';
    ff.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    ff.stdout.on('data', (d) => this.onOutput(d));
    ff.stdin.on('error', () => {});
    ff.stdin.on('drain', () => { if (this.pending && !this.ending) { const p = this.pending; this.pending = null; this.write(p.jpeg, p.at); } });
    this.exited = new Promise((resolve) => ff.on('close', (code) => {
      if (code === 0) encoderFailures = 0;
      if (code !== 0 && !this.ending) { encoderFailures++; log(`ffmpeg exited (${code}) in ${this.id}: ${err.trim().split('\n').pop() || 'no message'}`); if (current === this) end('encoder_failed'); }
      resolve(code);
    }));
    ff.on('error', (e) => log('ffmpeg could not start:', e.message));
    ff.stdin.write(mkvHeader(s.width, s.height));
    return true;
  }

  /** One frame at wall time `at`, unless the encoder is behind: then it waits as the newest. */
  frame(jpeg, at) {
    if (!this.ff && !this.start(jpeg)) return;
    this.last = jpeg;
    if (this.ff.stdin.writableLength > 4 * 1024 * 1024) { if (this.pending) this.dropped++; this.pending = { jpeg, at }; return; }
    this.write(jpeg, at);
  }
  write(jpeg, at) {
    let ts = Math.max(0, at - this.t0);
    if (ts <= this.lastTs) ts = this.lastTs + 1;
    if (this.cluster < 0 || ts - this.cluster > 30000) { this.cluster = ts; this.ff.stdin.write(mkvCluster(ts)); }
    this.ff.stdin.write(mkvBlock(ts - this.cluster, jpeg));
    this.lastTs = ts; this.frames++; this.writtenAt = now();
  }
  /** A still screen: the last frame again, so the fragment before it reaches the disk. */
  keepalive() {
    if (this.ff && this.last && !this.ending && now() - this.writtenAt >= CFG.keepaliveMs && this.ff.stdin.writableLength === 0) this.write(this.last, now());
  }

  onOutput(d) {
    this.out = this.out.length ? Buffer.concat([this.out, d]) : d;
    const n = wholeBoxes(this.out, false);
    if (!n) return;
    const boxes = this.out.subarray(0, n);
    this.out = this.out.subarray(n);
    // Each whole box goes to the open chunk; a chunk is closed only after a fragment's mdat.
    let off = 0;
    while (off < boxes.length) {
      let size = boxes.readUInt32BE(off);
      if (size === 1) size = Number(boxes.readBigUInt64BE(off + 8));
      const type = boxes.toString('latin1', off + 4, off + 8);
      this.append(boxes.subarray(off, off + size));
      off += size;
      if (type === 'mdat') this.fragmentDone();
    }
  }
  append(b) {
    if (this.fd === null) { this.fd = fs.openSync(this.part, 'w', 0o600); this.partBytes = 0; this.partAt = now(); }
    fs.writeSync(this.fd, b);
    this.partBytes += b.length;
  }
  fragmentDone() {
    const t = now();
    if (this.partBytes >= CFG.chunkBytes || t - this.partAt >= CFG.chunkMs) this.closeChunk();
    else if (t - this.syncedAt >= CFG.fsyncMs) { fs.fsyncSync(this.fd); this.syncedAt = t; }
    if (this.bytes + this.partBytes >= CFG.maxSegmentBytes) setImmediate(() => { if (current === this) end('limit'); });
  }
  closeChunk() {
    if (this.fd === null) return;
    fs.fsyncSync(this.fd); fs.closeSync(this.fd); this.fd = null;
    if (this.partBytes > 0) {
      fs.renameSync(this.part, path.join(this.dir, chunkName(this.chunks)));
      this.chunks++; this.bytes += this.partBytes;
      writeAtomic(path.join(this.dir, 'meta.json'), this.meta());
      fsyncDir(this.dir);
    } else fs.rmSync(this.part, { force: true });
    this.partBytes = 0;
  }

  /** Ends it at `at`: the last frame shown until then, the encoder flushed, every byte in a chunk. */
  async finish(reason, at = now()) {
    if (this.ending) return this.ending;
    this.ending = (async () => {
      if (this.ff) {
        if (this.last) { this.pending = null; try { this.write(this.last, at); } catch { /* closed */ } }
        this.ff.stdin.end();
        const killer = setTimeout(() => { try { this.ff.kill('SIGKILL'); } catch { /* gone */ } }, 10_000);
        await this.exited;
        clearTimeout(killer);
        const rest = wholeBoxes(this.out, false);
        if (rest) { this.append(this.out.subarray(0, rest)); }
        this.closeChunk();
      }
      if (this.started) {
        writeAtomic(path.join(this.dir, 'meta.json'), this.meta({ ended_at: Math.max(at, this.started), end_reason: reason }));
        fsyncDir(this.dir);
        log(`recording ${this.id} ended (${reason}): ${this.frames} frames, ${this.chunks} chunks, ${this.bytes} bytes${this.dropped ? `, ${this.dropped} frames dropped` : ''}`);
      }
    })();
    return this.ending;
  }
}

// ── what the last run left ──────────────────────────────────────────────────

/** A recording the guest stopped under (no end in its meta): its open chunk is kept to its last
 *  whole fragment, and it ends when its last byte was written. One with nothing kept is removed. */
function recover() {
  let names = [];
  try { names = fs.readdirSync(DIR); } catch { return; }
  for (const id of names.filter((n) => SEG_RE.test(n))) {
    const dir = path.join(DIR, id);
    let meta;
    try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch { meta = null; }
    if (meta && meta.ended_at) continue;
    try {
      const files = fs.readdirSync(dir);
      const chunks = files.filter((f) => CHUNK_RE.test(f)).sort();
      let lastAt = 0, bytes = meta?.bytes ?? 0, count = chunks.length;
      for (const c of chunks) lastAt = Math.max(lastAt, fs.statSync(path.join(dir, c)).mtimeMs);
      const part = path.join(dir, 'open.part');
      if (fs.existsSync(part)) {
        const buf = fs.readFileSync(part);
        const keep = wholeBoxes(buf, true);
        // The first chunk's init segment comes before its first fragment, so a kept fragment means a kept init.
        if (keep > 0) {
          fs.truncateSync(part, keep);
          lastAt = Math.max(lastAt, fs.statSync(part).mtimeMs);
          fs.renameSync(part, path.join(dir, chunkName(count)));
          count++; bytes += keep;
        } else fs.rmSync(part, { force: true });
      }
      if (!count || !meta) { fs.rmSync(dir, { recursive: true, force: true }); continue; }
      const endedAt = Math.round(lastAt) || meta.started_at;
      writeAtomic(path.join(dir, 'meta.json'), JSON.stringify({ ...meta, at: endedAt, ended_at: endedAt, end_reason: 'interrupted', chunks: count, bytes }));
      fsyncDir(dir);
      log(`recording ${id} was interrupted; kept ${count} chunks`);
    } catch (e) { log(`recovering ${id}:`, e.message); }
  }
}

// ── the hold ────────────────────────────────────────────────────────────────

/** The control plane's hold: { until (ms), reason, nonce, boot }, or null when none is in force.
 *  A hold names the boot it was put in place on: a pause's hold is still on the disk when the
 *  guest starts again, and must not keep the next run from recording. */
let bootId = '';
try { bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { /* not Linux */ }
function readHold() {
  try {
    const h = JSON.parse(fs.readFileSync(HOLD, 'utf8'));
    if (h.boot && bootId && h.boot !== bootId) return null;
    if (typeof h.until === 'number' && h.until > now() && h.until < now() + 48 * 3600_000) return h;
  } catch { /* none */ }
  return null;
}

/** Bytes waiting in DIR for the control plane: past MAX_BACKLOG_BYTES the recorder stops taking frames. */
function backlogBytes() {
  let total = 0;
  try {
    for (const id of fs.readdirSync(DIR).filter((n) => SEG_RE.test(n))) {
      for (const f of fs.readdirSync(path.join(DIR, id))) total += fs.statSync(path.join(DIR, id, f)).size;
    }
  } catch { /* gone meanwhile */ }
  return total;
}

// ── Chromium ────────────────────────────────────────────────────────────────

let current = new Recording();
let hold = null, heldNonce = null, full = false, busy = false;

/** CPU pressure: the share of the last second in which some task waited for a CPU. */
let psi = null;
function cpuPressure() {
  try {
    const total = Number(/^some .*total=(\d+)/m.exec(fs.readFileSync('/proc/pressure/cpu', 'utf8'))[1]);
    const t = now(), was = psi;
    psi = { total, t };
    return was ? (total - was.total) / 1000 / Math.max(1, t - was.t) : 0;
  } catch { return 0; }
}

async function end(reason, at) {
  const r = current;
  current = new Recording();
  await r.finish(reason, at);
}

// ── the guest's clock ───────────────────────────────────────────────────────

/** The wall time the guest had reached before its clock was stepped by more than CLOCK_STEP_MS
 *  since the last reading, else 0. Pure, for the tests: (wall, monotonic) then and now. */
function stepOf(wallThen, monoThen, wallNow, monoNow, limit) {
  const expected = wallThen + (monoNow - monoThen);
  return Math.abs(wallNow - expected) > limit ? Math.round(expected) : 0;
}
let clockAt = { wall: Date.now(), mono: performance.now() };
/** Every frame and every tick asks first: after a pause that kept the guest's memory, whichever
 *  runs first sees the step and ends the recording where the guest stopped (the header above). */
function checkClock() {
  const wall = Date.now(), mono = performance.now();
  const before = stepOf(clockAt.wall, clockAt.mono, wall, mono, CFG.clockStepMs);
  clockAt = { wall, mono };
  if (!before) return;
  log(`the guest's clock was stepped by ${Math.round((wall - before) / 1000)} s (the guest was paused with its memory kept)`);
  if (current.started) end('interrupted', before);
  // A pause's hold is for the stop it came before; the guest runs again (a handoff's stays).
  const h = readHold();
  if (h && (h.reason === 'paused' || h.reason === 'deleted')) { try { fs.rmSync(HOLD, { force: true }); } catch (e) { log('hold:', e.message); } }
}

const browserUrl = () => new Promise((resolve) => {
  const g = http.get({ host: '127.0.0.1', port: CFG.chromiumPort, path: '/json/version', timeout: 3000 }, (res) => {
    let b = ''; res.setEncoding('utf8'); res.on('data', (d) => { b += d; });
    res.on('end', () => { try { resolve(JSON.parse(b).webSocketDebuggerUrl || null); } catch { resolve(null); } });
  });
  g.on('error', () => resolve(null)); g.on('timeout', () => { g.destroy(); resolve(null); });
});

const isPage = (t) => !!t && t.type === 'page' && !/^(chrome|chrome-extension|devtools|chrome-untrusted):/.test(t.url || '');
const blank = (u) => !u || u === 'about:blank';

/**
 * One connection to Chromium: discovery, the followed tab's frames. Resolves when the connection
 * closes (Chromium restarted or exited).
 *
 * Frames are screenshots of the followed tab's viewport, taken one at a time (the header above
 * says how often). Chromium never answers a capture that a navigation interrupted, nor one of a tab
 * that draws nothing (one in the background): a capture is let go after CAPTURE_TIMEOUT_MS, and at
 * once when the followed tab navigates, and the next is taken from the new page. Without a clip a
 * capture changes nothing in the page, so letting one go, or detaching while one is out, is safe.
 */
function session(url) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    const tabs = new Map();
    let watched = null, sid = null, switching = Promise.resolve();
    let pollTimer = null, gen = 0, inflight = null, shot = 0, lastShot = null, still = 0, lost = 0, changingSince = 0;
    const send = (method, params, sessionId, timeoutMs) => new Promise((res) => {
      if (ws.readyState !== 1) return res(null);
      const i = ++id;
      pending.set(i, res);
      ws.send(JSON.stringify({ id: i, method, params: params || {}, ...(sessionId ? { sessionId } : {}) }));
      if (timeoutMs) setTimeout(() => { if (pending.delete(i)) res(null); }, timeoutMs);
    });
    const recording = () => !hold && !full;
    const stopPoll = () => { gen++; if (pollTimer) clearTimeout(pollTimer); pollTimer = null; };
    const schedule = (s, ms) => {
      if (pollTimer) clearTimeout(pollTimer);
      const g = gen;
      pollTimer = setTimeout(() => { pollTimer = null; if (g === gen) poll(s, g); }, ms);
    };
    // The next screenshot: soon after a change, later and later while the tab stays the same. Captures
    // that went unanswered (a tab that draws nothing) back off to one every 30 s, so few pile up in
    // Chromium waiting for a frame.
    const nextWait = () => {
      if (lost) return Math.min(30_000, CFG.captureTimeoutMs * 2 ** (lost - 1));
      const fast = 1000 / (changingSince && now() - changingSince >= CFG.sustainedMs ? CFG.sustainedFps : CFG.maxFps);
      const wait = still === 0 ? fast : Math.min(CFG.stillMs, fast * 2 ** still);
      return busy ? Math.max(wait, 1000 / CFG.pollFps) : wait;
    };
    const poll = (s, g) => {
      if (s !== sid || !recording() || inflight) return;
      const t0 = now(), mine = ++shot;
      inflight = send('Page.captureScreenshot', { format: 'jpeg', quality: CFG.jpegQuality, optimizeForSpeed: true }, s, CFG.captureTimeoutMs).then((r) => {
        // Let go of (the tab navigated, or the session moved on): its answer no longer counts.
        if (mine !== shot) return;
        inflight = null;
        checkClock();
        lost = r ? 0 : lost + 1;
        if (g !== gen || s !== sid || !recording()) return;
        // A new recording starts at its first frame, even when the tab has not changed since the last one.
        if (r?.data && (r.data !== lastShot || !current.started)) {
          lastShot = r.data; still = 0; changingSince = changingSince || t0;
          try { current.frame(Buffer.from(r.data, 'base64'), t0); } catch (e) { log('frame:', e.message); }
        } else { still++; changingSince = 0; }
        schedule(s, Math.max(0, nextWait() - (now() - t0)));
      });
    };
    // A capture out is let go of; its answer, if it ever comes, is ignored.
    const letGo = () => { shot++; inflight = null; };
    // The followed tab navigated or retitled: look at the new page at once, at the fast rate.
    const kick = () => { still = 0; lost = 0; changingSince = 0; if (!sid || !recording()) return; letGo(); schedule(sid, 0); };
    const agent = () => { let best = null; for (const t of tabs.values()) if (!best || t.t >= best.t) best = t; return best; };
    const follow = () => {
      switching = switching.then(async () => {
        const a = agent();
        if ((a?.id ?? null) === watched) return;
        stopPoll();
        letGo();
        if (sid) { const old = sid; sid = null; await send('Target.detachFromTarget', { sessionId: old }); }
        watched = a?.id ?? null; lastShot = null; still = 0; lost = 0; changingSince = 0;
        if (!watched) return;
        const r = await send('Target.attachToTarget', { targetId: watched, flatten: true });
        if (!r?.sessionId) { watched = null; return; }
        sid = r.sessionId;
        if (recording()) schedule(sid, 0);
      }).catch((e) => log('follow:', e.message));
    };
    // After a hold or a full disk: the tab as it is now starts the next recording.
    session.restart = () => { stopPoll(); letGo(); lastShot = null; still = 0; changingSince = 0; if (sid && recording()) schedule(sid, 0); };
    session.pause = () => { stopPoll(); letGo(); };

    ws.onopen = async () => {
      await send('Target.setDiscoverTargets', { discover: true });
      const r = await send('Target.getTargets');
      let order = 0;
      for (const t of r?.targetInfos || []) if (isPage(t) && !tabs.has(t.targetId)) tabs.set(t.targetId, { id: t.targetId, url: t.url || '', title: t.title || '', t: order++ });
      follow();
      try { writeAtomic(READY, JSON.stringify({ pid: process.pid, at: now() })); } catch (e) { log('ready marker:', e.message); }
    };
    ws.onmessage = (m) => {
      let msg; try { msg = JSON.parse(m.data); } catch { return; }
      if (msg.id) { const res = pending.get(msg.id); if (res) { pending.delete(msg.id); res(msg.error ? null : msg.result); } return; }
      const p = msg.params || {};
      switch (msg.method) {
        case 'Target.targetCreated': {
          const t = p.targetInfo;
          if (isPage(t) && !tabs.has(t.targetId)) { tabs.set(t.targetId, { id: t.targetId, url: t.url || '', title: t.title || '', t: now() }); follow(); }
          break;
        }
        case 'Target.targetInfoChanged': {
          const t = p.targetInfo, cur = t && tabs.get(t.targetId);
          if (!cur) { if (isPage(t)) { tabs.set(t.targetId, { id: t.targetId, url: t.url || '', title: t.title || '', t: now() }); follow(); } break; }
          if (!isPage(t)) break;
          const url = t.url || '', title = t.title || '';
          const moved = url !== cur.url && !blank(url);
          const titled = !moved && title !== cur.title && !!title && title !== url && title !== 'about:blank';
          tabs.set(t.targetId, { ...cur, url, title, t: moved || titled ? now() : cur.t });
          if (moved || titled) { if (t.targetId === watched) kick(); follow(); }
          break;
        }
        case 'Target.targetDestroyed':
          if (tabs.delete(p.targetId)) { if (p.targetId === watched) { stopPoll(); watched = null; sid = null; } follow(); }
          break;
        case 'Target.detachedFromTarget':
          if (p.sessionId === sid) { stopPoll(); sid = null; watched = null; follow(); }
          break;
      }
    };
    ws.onerror = () => {};
    ws.onclose = () => { stopPoll(); for (const r of pending.values()) r(null); pending.clear(); session.restart = session.pause = () => {}; resolve(); };
  });
}
session.restart = session.pause = () => {};

// ── the loop ────────────────────────────────────────────────────────────────

async function tick() {
  checkClock();
  // The hold: in force, the current recording ends and the hold is acknowledged once it has.
  const h = readHold();
  if (h && !hold) { hold = h; session.pause(); await end(['paused', 'deleted', 'handoff'].includes(h.reason) ? h.reason : 'handoff'); }
  if (h) hold = h;
  if (h && h.nonce && h.nonce !== heldNonce) {
    try { writeAtomic(HELD, JSON.stringify({ nonce: h.nonce, at: now() })); heldNonce = h.nonce; } catch (e) { log('held:', e.message); }
  }
  if (!h && hold) { hold = null; heldNonce = null; session.restart(); }
  if (!hold) {
    if (current.started && now() - current.started >= CFG.maxSegmentMs) await end('limit');
    current.keepalive();
  }
  if (now() - (psi?.t ?? 0) >= 1000) {
    const p = cpuPressure();
    if (!busy && p >= CFG.busyPressure) busy = true;
    else if (busy && p < CFG.calmPressure) busy = false;
  }
}

async function main() {
  fs.rmSync(READY, { force: true });
  recover();
  let ticking = false;
  setInterval(() => {
    if (ticking) return;
    ticking = true;
    tick().catch((e) => log('tick:', e.message)).finally(() => { ticking = false; });
  }, 250);
  setInterval(() => {
    const over = backlogBytes() > CFG.maxBacklogBytes;
    if (over && !full) { full = true; log('the recordings waiting here passed their cap; recording pauses until they are collected'); session.pause(); end('backlog'); }
    else if (!over && full) { full = false; session.restart(); }
  }, 10_000);
  const stop = async (sig) => { log(`${sig}: ending the recording`); await current.finish('stopped').catch(() => {}); process.exit(0); };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  for (;;) {
    if (encoderFailures >= 5) { log('the encoder failed 5 times in a row; recording stops until the next start'); await new Promise(() => {}); }
    const url = await browserUrl();
    if (!url) { await new Promise((r) => setTimeout(r, 250)); continue; }
    await session(url);
    await new Promise((r) => setTimeout(r, 250));
  }
}

if (require.main === module) main();
module.exports = { wholeBoxes, jpegSize, mkvHeader, mkvCluster, mkvBlock, vint, recover, stepOf };
