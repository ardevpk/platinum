// The guest half of recording, pure (recordingGuest.ts, guest/recorder.cjs's helpers): the
// guest's meta.json is read only within bounds, the hold commands pass every value as an argument,
// and the recorder's Matroska and MP4 box helpers do what ffmpeg and the chunker rely on.

import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseMeta, holdCmd, releaseCmd, GUEST_ID_RE, REC_JS, recorderConfig, RECORDER_DEFAULTS, RELEASE_PAUSE_HOLD_CMD } from './recordingGuest';

const rec = createRequire(import.meta.url)('./guest/recorder.cjs');
const now = Date.now();
const id = `${now}-ab12`;

test('meta.json: read only with every value bounded, and only for the directory that holds it', () => {
  const good = { v: 1, id, at: now + 5, started_at: now, ended_at: now + 9, end_reason: 'paused', width: 1280, height: 720, chunks: 3, bytes: 1234 };
  expect(parseMeta(JSON.stringify(good), id)).toEqual({ id, at: now + 5, started_at: now, ended_at: now + 9, end_reason: 'paused', width: 1280, height: 720, chunks: 3, bytes: 1234 });
  expect(parseMeta(JSON.stringify({ ...good, ended_at: null }), id)?.ended_at).toBeNull();
  expect(parseMeta(JSON.stringify(good), `${now}-zz99`)).toBeNull();
  for (const bad of [{ started_at: 5 }, { started_at: 'x' }, { chunks: -1 }, { chunks: 1.5 }, { bytes: 2 ** 60 }, { ended_at: 'soon' }, { ended_at: 1e20 }]) {
    expect(parseMeta(JSON.stringify({ ...good, ...bad }), id)).toBeNull();
  }
  expect(parseMeta('not json', id)).toBeNull();
  expect(parseMeta(JSON.stringify({ ...good, width: 1e9 }), id)?.width).toBeNull();
  expect(parseMeta(JSON.stringify({ ...good, end_reason: 'x'.repeat(500) }), id)?.end_reason?.length).toBe(32);
  expect(GUEST_ID_RE.test(id)).toBe(true);
  expect(GUEST_ID_RE.test('../etc')).toBe(false);
});

test('a hold names its nonce and reason as arguments, never in the script; a bad nonce is refused', () => {
  const cmd = holdCmd({ until: now + 1000, reason: 'handoff', nonce: 'hnd_01ABC' }, 5);
  expect(cmd.slice(0, 2)).toEqual(['sh', '-c']);
  expect(cmd[2]).not.toContain('hnd_01ABC');
  expect(cmd.slice(3)).toEqual(['recording-hold', '/var/lib/pt-browser-launch/rec.js', String(now + 1000), 'handoff', 'hnd_01ABC', '/var/lib/pt-recorder/hold', '/var/lib/pt-recorder/held']);
  expect(() => holdCmd({ until: now, reason: 'handoff', nonce: 'a"; rm -rf /' }, 5)).toThrow();
  expect(() => releaseCmd('$(id)')).toThrow();
  expect(releaseCmd('p01X').slice(3)).toEqual(['recording-release', 'p01X', '/var/lib/pt-recorder/hold']);
});

test('the recorder ships as written and takes its settings from one JSON file', () => {
  // Frames are screenshots of the viewport as drawn. Never a screencast (it copies every frame a page
  // draws: an animating page lost a third of its frame rate on the guest), never a clip or any
  // emulation (a page can see those change), never anything that reaches a page's script context.
  const sent = [...REC_JS.matchAll(/send\('([A-Za-z]+\.[A-Za-z]+)'/g)].map((m) => m[1]).sort();
  expect([...new Set(sent)]).toEqual(['Page.captureScreenshot', 'Target.attachToTarget', 'Target.detachFromTarget', 'Target.getTargets', 'Target.setDiscoverTargets']);
  const code = REC_JS.split('\n').filter((l) => !l.trimStart().startsWith('//') && !l.trimStart().startsWith('*')).join('\n');
  for (const never of ['startScreencast', 'Emulation.', 'clip:', 'Runtime.', 'Debugger.', 'DOM.', 'Page.enable', 'addScriptToEvaluate']) expect(code).not.toContain(never);
  expect(JSON.parse(recorderConfig(RECORDER_DEFAULTS))).toEqual({ dir: '/var/lib/pt-recorder', ...RECORDER_DEFAULTS });
});

test('Matroska: sizes as EBML varints, and one block per frame with its time and the keyframe flag', () => {
  expect([...rec.vint(0)]).toEqual([0x80]);
  expect([...rec.vint(126)]).toEqual([0xfe]);
  expect([...rec.vint(127)]).toEqual([0x40, 0x7f]);
  expect([...rec.vint(300)]).toEqual([0x41, 0x2c]);
  const block = rec.mkvBlock(1234, Buffer.from([1, 2, 3]));
  // SimpleBlock id, size 7, track 1, time 1234 (0x04d2), keyframe, the frame.
  expect([...block]).toEqual([0xa3, 0x87, 0x81, 0x04, 0xd2, 0x80, 1, 2, 3]);
  const head = rec.mkvHeader(1280, 720);
  expect(head.subarray(0, 4).toString('hex')).toBe('1a45dfa3');
  expect(head.includes(Buffer.from('V_MJPEG'))).toBe(true);
});

test('a JPEG\'s size comes from its frame header', () => {
  // SOI, APP0 (16 bytes), SOF0 with height 720 and width 1280.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...new Array(14).fill(0), 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0xd0, 0x05, 0x00, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  expect(rec.jpegSize(jpeg)).toEqual({ width: 1280, height: 720 });
  expect(rec.jpegSize(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).toBeNull();
});

test('whole MP4 boxes: a chunk is cut only after a whole fragment, and a torn box is never kept', () => {
  const box = (type: string, n: number) => { const b = Buffer.alloc(8 + n); b.writeUInt32BE(8 + n, 0); b.write(type, 4, 'latin1'); return b; };
  const stream = Buffer.concat([box('ftyp', 4), box('moov', 20), box('moof', 10), box('mdat', 100), box('moof', 10), box('mdat', 50)]);
  const toFirstFragment = 12 + 28 + 18 + 108;
  expect(rec.wholeBoxes(stream, true)).toBe(stream.length);
  expect(rec.wholeBoxes(stream.subarray(0, stream.length - 1), true)).toBe(toFirstFragment);
  expect(rec.wholeBoxes(stream.subarray(0, stream.length - 1), false)).toBe(toFirstFragment + 18);
  expect(rec.wholeBoxes(stream.subarray(0, 30), true)).toBe(0);
  // A size field smaller than a box header ends the walk.
  const bad = Buffer.from(stream); bad.writeUInt32BE(3, 12 + 28);
  expect(rec.wholeBoxes(bad, true)).toBe(0);
});

test('a resume removes a pause\'s hold, never a handoff\'s; the file is an argument', () => {
  expect(RELEASE_PAUSE_HOLD_CMD.slice(3)).toEqual(['recording-resume', '/var/lib/pt-recorder/hold']);
  const dir = mkdtempSync(join(tmpdir(), 'rec-hold-')), hold = join(dir, 'hold');
  const left = (reason: string) => {
    writeFileSync(hold, JSON.stringify({ until: now + 60_000, reason, nonce: 'n1', boot: 'b' }));
    expect(Bun.spawnSync([...RELEASE_PAUSE_HOLD_CMD.slice(0, 4), hold]).exitCode).toBe(0);
    return existsSync(hold);
  };
  expect({ paused: left('paused'), deleted: left('deleted'), handoff: left('handoff') }).toEqual({ paused: false, deleted: false, handoff: true });
  rmSync(hold, { force: true });
  expect(Bun.spawnSync([...RELEASE_PAUSE_HOLD_CMD.slice(0, 4), hold]).exitCode).toBe(0);
  rmSync(dir, { recursive: true, force: true });
});

test('a pause that kept memory: a wall clock stepped away from the monotonic one ends the recording where the guest stopped', () => {
  const limit = 5000;
  // 250 ms later on both clocks, or an event loop stalled 30 s (both moved): no step.
  expect(rec.stepOf(now, 1000, now + 250, 1250, limit)).toBe(0);
  expect(rec.stepOf(now, 1000, now + 30_000, 31_000, limit)).toBe(0);
  // Frozen for an hour and stepped forward on resume: the time the guest had reached before it.
  expect(rec.stepOf(now, 1000, now + 3_600_000 + 400, 1400, limit)).toBe(now + 400);
  // Stepped back as far, the same; a slew of a second or two is not a step.
  expect(rec.stepOf(now, 1000, now - 60_000, 1100, limit)).toBe(now + 100);
  expect(rec.stepOf(now, 1000, now + 2250, 1250, limit)).toBe(0);
  expect(REC_JS).toContain('checkClock();');
});
