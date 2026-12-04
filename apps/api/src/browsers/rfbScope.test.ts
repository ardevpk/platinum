// The display stream's filter (rfbScope.ts), on byte streams as a WebSocket relay sees them: every
// client message type in every mode, the server's messages and encodings, messages split across
// frames byte by byte and merged into one, lengths that lie, and the handshake.

import { expect, test } from 'bun:test';
import { ENC, RFB_VERSION, RfbSession, concatBytes, controlKeyAllowed, encodingAllowed, type RfbMode, type RfbOut } from './rfbScope';

// ── message builders ────────────────────────────────────────────────────────

const enc = new TextEncoder();
const bytes = (...xs: number[]) => Uint8Array.from(xs);
function msg(f: (v: DataView) => void, n: number): Uint8Array {
  const b = new Uint8Array(n); f(new DataView(b.buffer)); return b;
}
const cat = (...p: Uint8Array[]) => concatBytes(p.length ? p : [new Uint8Array(0)]);
const PF32 = bytes(32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0);

// Server side
const S_VERSION = enc.encode(RFB_VERSION);
const sSecurity = (...types: number[]) => bytes(types.length, ...types);
const S_RESULT_OK = bytes(0, 0, 0, 0);
function sInit(w = 1920, h = 1080, name = 'browser') {
  const n = enc.encode(name);
  return cat(msg((v) => { v.setUint16(0, w); v.setUint16(2, h); v.setUint32(20, n.length); }, 24).map((x, i) => (i >= 4 && i < 20 ? PF32[i - 4]! : x)), n);
}
const fbu = (n: number) => msg((v) => { v.setUint8(0, 0); v.setUint16(2, n); }, 4);
const rectHead = (w: number, h: number, e: number, x = 0, y = 0) =>
  msg((v) => { v.setUint16(0, x); v.setUint16(2, y); v.setUint16(4, w); v.setUint16(6, h); v.setInt32(8, e); }, 12);
const fill = (n: number, b = 7) => new Uint8Array(n).fill(b);
const serverCut = (text: string) => { const t = enc.encode(text); return cat(msg((v) => { v.setUint8(0, 3); v.setInt32(4, t.length); }, 8), t); };
const serverFence = (payload: number[]) => cat(msg((v) => { v.setUint8(0, 248); v.setUint32(4, 0x80000000); v.setUint8(8, payload.length); }, 9), bytes(...payload));
/** A Tight compact length (1-3 bytes). */
const compact = (n: number) => n < 128 ? bytes(n) : n < 16384 ? bytes(0x80 | (n & 0x7f), n >> 7) : bytes(0x80 | (n & 0x7f), 0x80 | ((n >> 7) & 0x7f), n >> 14);

// Client side
const C_VERSION = enc.encode(RFB_VERSION);
const setPixelFormat = (pf = PF32) => cat(bytes(0, 0, 0, 0), pf);
const setEncodings = (...e: number[]) => msg((v) => { v.setUint8(0, 2); v.setUint16(2, e.length); e.forEach((x, i) => v.setInt32(4 + 4 * i, x)); }, 4 + 4 * e.length);
const fbur = (incremental = 1) => msg((v) => { v.setUint8(0, 3); v.setUint8(1, incremental); v.setUint16(6, 1920); v.setUint16(8, 1080); }, 10);
const keyEvent = (keysym: number, down: boolean) => msg((v) => { v.setUint8(0, 4); v.setUint8(1, down ? 1 : 0); v.setUint32(4, keysym); }, 8);
const pointer = (mask: number, x: number, y: number) => msg((v) => { v.setUint8(0, 5); v.setUint8(1, mask); v.setUint16(2, x); v.setUint16(4, y); }, 6);
const clientCut = (text: string | number) => {
  const t = typeof text === 'string' ? enc.encode(text) : new Uint8Array(0);
  return cat(msg((v) => { v.setUint8(0, 6); v.setInt32(4, typeof text === 'number' ? text : t.length); }, 8), t);
};
const enableCU = () => msg((v) => { v.setUint8(0, 150); v.setUint8(1, 1); v.setUint16(6, 1920); v.setUint16(8, 1080); }, 10);
const clientFence = (len: number) => cat(msg((v) => { v.setUint8(0, 248); v.setUint8(8, len); }, 9), fill(len, 1));
const setDesktopSize = (screens: number) => cat(msg((v) => { v.setUint8(0, 251); v.setUint16(2, 800); v.setUint16(4, 600); v.setUint8(6, screens); }, 8), fill(16 * screens, 0));

// ── a session through its handshake ─────────────────────────────────────────

type Seen = { toServer: Uint8Array; toClient: Uint8Array; close?: RfbOut['close'] };
const joined = (o: RfbOut): Seen => ({ toServer: cat(...o.toServer), toClient: cat(...o.toClient), close: o.close });
/** Bytes into one side, all at once, or byte by byte (every split a relay could see). */
function feed(s: RfbSession, side: 'client' | 'server', b: Uint8Array, split = false): Seen {
  const parts = split ? [...b].map((x) => bytes(x)) : [b];
  const all: RfbOut = { toServer: [], toClient: [] };
  for (const p of parts) {
    const o = side === 'client' ? s.fromClient(p) : s.fromServer(p);
    all.toServer.push(...o.toServer); all.toClient.push(...o.toClient);
    if (o.close) { all.close = o.close; break; }
  }
  return joined(all);
}
function ready(mode: RfbMode, split = false) {
  const s = new RfbSession(mode);
  expect(feed(s, 'server', S_VERSION, split).toClient).toEqual(S_VERSION);
  expect(feed(s, 'client', C_VERSION, split).toServer).toEqual(C_VERSION);
  // The server offers VncAuth and None: the client is shown None only.
  expect(feed(s, 'server', sSecurity(2, 1), split).toClient).toEqual(bytes(1, 1));
  expect(feed(s, 'client', bytes(1), split).toServer).toEqual(bytes(1));
  expect(feed(s, 'server', S_RESULT_OK, split).toClient).toEqual(S_RESULT_OK);
  // Exclusive asked, shared sent.
  expect(feed(s, 'client', bytes(0), split).toServer).toEqual(bytes(1));
  expect(feed(s, 'server', sInit(), split).toClient).toEqual(sInit());
  expect(s.size).toEqual({ w: 1920, h: 1080 });
  return s;
}

// ── the handshake ───────────────────────────────────────────────────────────

test('the handshake: 3.8 both ways, None only, shared forced, whole or byte by byte', () => {
  ready('view');
  ready('control', true);
});

test('the handshake refuses another version, another security type, and a server without None', () => {
  const a = new RfbSession('view');
  feed(a, 'server', S_VERSION);
  expect(feed(a, 'client', enc.encode('RFB 003.003\n')).close).toEqual({ code: 1008, reason: 'display stream: only RFB 3.8 is spoken' });
  // Closed is closed: nothing more goes either way.
  expect(feed(a, 'server', sSecurity(1))).toMatchObject({ toClient: new Uint8Array(0), close: { code: 1008 } });

  const b = new RfbSession('control');
  feed(b, 'server', S_VERSION); feed(b, 'client', C_VERSION); feed(b, 'server', sSecurity(1, 2));
  expect(feed(b, 'client', bytes(2)).close?.reason).toBe('display stream: only security type None is offered');

  const c = new RfbSession('view');
  feed(c, 'server', S_VERSION); feed(c, 'client', C_VERSION);
  expect(feed(c, 'server', sSecurity(2, 19)).close?.reason).toBe('display stream: the display offers no security type None');

  const d = new RfbSession('view');
  expect(feed(d, 'server', enc.encode('RFB 003.007\n')).close?.code).toBe(1011);
  // A Chromium CDP port answers nothing like RFB: an old browser's /.pt/screen.
  expect(feed(new RfbSession('view'), 'server', enc.encode('{"id":1,"result":{}}')).close?.code).toBe(1011);
});

test('a server that refuses (no security types, or a failed result) passes its reason, then the stream ends', () => {
  const s = new RfbSession('view');
  feed(s, 'server', S_VERSION); feed(s, 'client', C_VERSION);
  const why = enc.encode('too many connections');
  const v = feed(s, 'server', cat(bytes(0), msg((x) => x.setUint32(0, why.length), 4), why));
  expect(v.toClient).toEqual(cat(bytes(0), msg((x) => x.setUint32(0, why.length), 4), why));
  expect(v.close).toEqual({ code: 1011, reason: 'display stream: the display refused the connection' });
});

test('client bytes that come before the server step they answer are held, then go; too many close', () => {
  const s = new RfbSession('view');
  // The client's version and its security choice, before the server said anything.
  expect(feed(s, 'client', cat(C_VERSION, bytes(1))).toServer.length).toBe(0);
  const v = feed(s, 'server', S_VERSION);
  expect(v.toClient).toEqual(S_VERSION);
  expect(v.toServer).toEqual(C_VERSION);
  expect(feed(s, 'server', sSecurity(1)).toServer).toEqual(bytes(1));

  const t = new RfbSession('view');
  expect(feed(t, 'client', fill(64 * 1024 + 1)).close?.reason).toBe('display stream: the client sent too much before the server answered');
});

// ── client messages ─────────────────────────────────────────────────────────

test('every mode: pixel format, encodings, update requests, continuous updates and fences go on', () => {
  for (const mode of ['view', 'control', 'drive'] as const) {
    const s = ready(mode);
    expect(feed(s, 'client', setPixelFormat()).toServer).toEqual(setPixelFormat());
    expect(feed(s, 'client', fbur()).toServer).toEqual(fbur());
    expect(feed(s, 'client', enableCU()).toServer).toEqual(enableCU());
    expect(feed(s, 'client', clientFence(4)).toServer).toEqual(clientFence(4));
  }
});

test('SetEncodings keeps what the parser follows, in order; clipboard, QEMU, XVP, extended buttons and the rest go', () => {
  const s = ready('control');
  // noVNC 1.6's list, as it sends it at quality 6 and compression 2.
  const novnc = [ENC.copyRect, ENC.h264, ENC.tight, ENC.tightPng, ENC.zrle, ENC.jpeg, ENC.hextile, ENC.rre, ENC.zlib, ENC.raw,
    -32 + 6, -256 + 2, ENC.desktopSize, ENC.lastRect, ENC.qemuKey, ENC.qemuLed, ENC.extDesktopSize, ENC.xvp, ENC.fence,
    ENC.continuousUpdates, ENC.desktopName, ENC.extClipboard, ENC.extMouseButtons, ENC.vmwareCursor, ENC.cursor];
  expect(feed(s, 'client', setEncodings(...novnc)).toServer).toEqual(setEncodings(
    ENC.copyRect, ENC.tight, ENC.zrle, ENC.rre, ENC.raw, -26, -254, ENC.desktopSize, ENC.lastRect, ENC.extDesktopSize, ENC.fence,
    ENC.continuousUpdates, ENC.desktopName, ENC.cursor));
  for (const e of [ENC.extClipboard, ENC.extMouseButtons, ENC.qemuKey, ENC.xvp, ENC.cursorWithAlpha, ENC.hextile, ENC.h264]) expect(encodingAllowed(e)).toBe(false);
  // Split across frames: the same rewrite.
  const t = ready('view');
  expect(feed(t, 'client', setEncodings(ENC.extClipboard, ENC.tight), true).toServer).toEqual(setEncodings(ENC.tight));
  // More encodings than any client sends: a lie, and the stream closes.
  expect(feed(ready('view'), 'client', msg((v) => { v.setUint8(0, 2); v.setUint16(2, 300); }, 4)).close?.reason)
    .toBe('display stream: SetEncodings names 300 encodings');
});

test('SetPixelFormat: true colour 8/16/32 only, and only before the first update request', () => {
  const s = ready('view');
  const cmap = PF32.slice(); cmap[3] = 0;
  expect(feed(s, 'client', setPixelFormat(cmap)).close?.reason).toBe('display stream: only true-colour 8, 16 or 32 bit pixels');
  const t = ready('view');
  feed(t, 'client', fbur());
  expect(feed(t, 'client', setPixelFormat()).close?.reason).toBe('display stream: SetPixelFormat after the first update request');
});

test('a view link: keys and pointer are dropped, never forwarded; the stream stays open', () => {
  const s = ready('view');
  const v = feed(s, 'client', cat(keyEvent(0x61, true), keyEvent(0x61, false), pointer(1, 500, 500), pointer(0, 500, 500), fbur()));
  expect(v.toServer).toEqual(fbur());
  expect(v.close).toBeUndefined();
  expect(s.dropped).toMatchObject({ key: 2, pointer: 2 });
});

test('the clipboard never enters: ClientCutText is dropped in every mode, whole, split, or long', () => {
  for (const mode of ['view', 'control', 'drive'] as const) {
    const s = ready(mode);
    expect(feed(s, 'client', cat(clientCut('secret'), fbur()), true).toServer).toEqual(fbur());
    expect(s.dropped.cut).toBe(1);
  }
  // Extended clipboard's negative length is a length too.
  const s = ready('drive');
  expect(feed(s, 'client', cat(msg((v) => { v.setUint8(0, 6); v.setInt32(4, -5); }, 8), fill(5), fbur())).toServer).toEqual(fbur());
  // A length over the bound closes rather than waits for a megabyte.
  expect(feed(ready('control'), 'client', clientCut((1 << 20) + 1)).close).toEqual({ code: 1009, reason: 'display stream: clipboard text too long' });
});

test('SetDesktopSize is dropped (the screen stays the fingerprint\'s); too many screens close', () => {
  const s = ready('drive');
  expect(feed(s, 'client', cat(setDesktopSize(1), fbur())).toServer).toEqual(fbur());
  expect(s.dropped.desktopSize).toBe(1);
  expect(feed(ready('drive'), 'client', setDesktopSize(65)).close?.reason).toBe('display stream: SetDesktopSize names too many screens');
});

test('a fence longer than 64 bytes, and every message type off the list, close the stream', () => {
  expect(feed(ready('view'), 'client', clientFence(65)).close?.reason).toBe('display stream: fence payload too long');
  for (const type of [1, 7, 250, 252, 255]) {
    expect(feed(ready('drive'), 'client', bytes(type, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)).close)
      .toEqual({ code: 1008, reason: `display stream: client message type ${type} is not allowed` });
  }
});

test('messages merged into one frame and split byte by byte give the same bytes to the server', () => {
  const stream = cat(setPixelFormat(), setEncodings(ENC.tight, ENC.extClipboard, ENC.raw), clientCut('x'), fbur(0), enableCU(),
    keyEvent(0x62, true), keyEvent(0x62, false), pointer(1, 100, 900), pointer(0, 100, 900), clientFence(2), setDesktopSize(2), fbur());
  const whole = ready('drive'), split = ready('drive', true);
  const a = feed(whole, 'client', stream), b = feed(split, 'client', stream, true);
  expect(a.toServer).toEqual(b.toServer);
  expect(a.toServer).toEqual(cat(setPixelFormat(), setEncodings(ENC.tight, ENC.raw), fbur(0), enableCU(),
    keyEvent(0x62, true), keyEvent(0x62, false), pointer(1, 100, 900), pointer(0, 100, 900), clientFence(2), fbur()));
});

// ── control: a person's hands on the page, not on the browser ───────────────

test('control keys: letters and editing go; function keys, Alt, Super, Menu and XF86 keys never', () => {
  const s = ready('control');
  const ok = cat(keyEvent(0x61, true), keyEvent(0x61, false), keyEvent(0xff0d, true), keyEvent(0xff0d, false), keyEvent(0xff1b, true), keyEvent(0xff1b, false));
  expect(feed(s, 'client', ok).toServer).toEqual(ok);
  for (const k of [0xffc9 /* F12 */, 0xffc3 /* F6 */, 0xffe9 /* Alt_L */, 0xffea, 0xffeb /* Super_L */, 0xffe7 /* Meta_L */, 0xff67 /* Menu */, 0x1008ff26 /* XF86Back */]) {
    expect(feed(s, 'client', cat(keyEvent(k, true), keyEvent(k, false))).toServer.length).toBe(0);
  }
  expect(controlKeyAllowed(0xffbe, false)).toBe(false);   // F1
  expect(controlKeyAllowed(0xfe03, false)).toBe(true);    // AltGr types characters
});

test('control keys with Ctrl held: select all, copy, paste, cut, undo, redo, find and editing only', () => {
  const s = ready('control');
  const ctrl = [keyEvent(0xffe3, true)];
  expect(feed(s, 'client', ctrl[0]!).toServer).toEqual(ctrl[0]!);
  for (const c of 'acvxyzfACVXYZF') expect(feed(s, 'client', keyEvent(c.charCodeAt(0), true)).toServer.length).toBe(8);
  for (const k of [0xff08, 0xffff, 0xff51, 0xff53, 0xff50, 0xff57, 0xffe1]) expect(feed(s, 'client', keyEvent(k, true)).toServer.length).toBe(8);
  // Ctrl+L, Ctrl+T, Ctrl+W, Ctrl+N, Ctrl+U, Ctrl+S, Ctrl+P, Ctrl+Tab, Ctrl+PageDown, Ctrl+= (zoom), Ctrl+Shift+I.
  for (const k of [...'ltwnuspILTWNJ'].map((c) => c.charCodeAt(0)).concat([0xff09, 0xff56, 0x3d])) {
    expect(feed(s, 'client', keyEvent(k, true)).toServer.length).toBe(0);
  }
  // The release of a key whose press was dropped is dropped too; Ctrl's own release goes.
  expect(feed(s, 'client', keyEvent(0x6c, false)).toServer.length).toBe(0);
  expect(feed(s, 'client', keyEvent(0xffe3, false)).toServer).toEqual(keyEvent(0xffe3, false));
  // With Ctrl up again, the same letter goes.
  expect(feed(s, 'client', keyEvent(0x6c, true)).toServer).toEqual(keyEvent(0x6c, true));
});

test('control pointer: a press lands on the page only; moves, drags out and releases go; no back button', () => {
  const s = ready('control');
  // No rectangle known yet: no press anywhere, the move still goes.
  expect(feed(s, 'client', pointer(1, 500, 500)).toServer).toEqual(pointer(0, 500, 500));
  feed(s, 'client', pointer(0, 500, 500));
  s.setPageRect({ x: 0, y: 143, w: 1920, h: 937 });
  // On the tab strip and the toolbar (the close button, the menu): the press is stripped.
  expect(feed(s, 'client', pointer(1, 1900, 10)).toServer).toEqual(pointer(0, 1900, 10));
  expect(feed(s, 'client', pointer(4, 1900, 100)).toServer).toEqual(pointer(0, 1900, 100));
  expect(feed(s, 'client', pointer(0, 1900, 100)).toServer).toEqual(pointer(0, 1900, 100));
  // On the page: it goes; a drag that leaves the page keeps its button, and its release goes.
  expect(feed(s, 'client', pointer(1, 600, 600)).toServer).toEqual(pointer(1, 600, 600));
  expect(feed(s, 'client', pointer(1, 600, 20)).toServer).toEqual(pointer(1, 600, 20));
  expect(feed(s, 'client', pointer(0, 600, 20)).toServer).toEqual(pointer(0, 600, 20));
  // The back button (X button 8) never: it steps the tab's history.
  expect(feed(s, 'client', pointer(0x80, 600, 600)).toServer).toEqual(pointer(0, 600, 600));
  // The wheel on the page goes; with Ctrl held it would zoom (devicePixelRatio): stripped.
  expect(feed(s, 'client', pointer(8, 600, 600)).toServer).toEqual(pointer(8, 600, 600));
  feed(s, 'client', pointer(0, 600, 600));
  feed(s, 'client', keyEvent(0xffe4, true));
  expect(feed(s, 'client', pointer(16, 600, 600)).toServer).toEqual(pointer(0, 600, 600));
  expect(s.dropped.press).toBe(5);
});

test('the page rectangle takes only whole, non-negative, non-empty values', () => {
  const s = new RfbSession('control');
  s.setPageRect({ x: 0, y: 143, w: 1920, h: 937 });
  expect(s.pageRect).toEqual({ x: 0, y: 143, w: 1920, h: 937 });
  for (const bad of [{ x: -1, y: 0, w: 10, h: 10 }, { x: 0, y: 0, w: 0, h: 10 }, { x: 0.5, y: 0, w: 10, h: 10 }, { x: 0, y: 0, w: 1e9, h: 1 }] as any[]) {
    s.setPageRect(bad);
    expect(s.pageRect).toBeNull();
  }
  s.setPageRect({ x: 'a' } as any);
  expect(s.pageRect).toBeNull();
});

test('a drive link sends the whole browser\'s input: function keys, Alt, the back button, anywhere', () => {
  const s = ready('drive');
  const all = cat(keyEvent(0xffc9, true), keyEvent(0xffc9, false), keyEvent(0xffe9, true), pointer(0x81, 10, 10), pointer(0, 10, 10));
  expect(feed(s, 'client', all).toServer).toEqual(all);
});

// ── the server's stream ─────────────────────────────────────────────────────

/** A FramebufferUpdate of every encoding the parser follows, as TigerVNC writes them (32 bpp). */
function everyEncoding(): Uint8Array {
  const tightJpeg = cat(rectHead(64, 64, ENC.tight), bytes(0x90), compact(300), fill(300));
  return cat(
    fbu(14),
    rectHead(2, 2, ENC.raw), fill(2 * 2 * 4),
    rectHead(10, 10, ENC.copyRect), bytes(0, 1, 0, 2),
    rectHead(8, 8, ENC.rre), msg((v) => v.setUint32(0, 2), 4), fill(4), fill(2 * (4 + 8)),
    rectHead(100, 30, ENC.zrle), msg((v) => v.setUint32(0, 40), 4), fill(40),
    rectHead(50, 50, ENC.tight), bytes(0x80), fill(3),                                   // fill
    tightJpeg,                                                                           // jpeg, a 2-byte length
    rectHead(1, 3, ENC.tight), bytes(0x00), fill(9),                                     // basic copy, under 12 bytes: raw
    rectHead(200, 100, ENC.tight), bytes(0x01), compact(20000), fill(20000),             // basic copy, a 3-byte length
    rectHead(16, 4, ENC.tight), bytes(0x40 | 0x10, 1), bytes(1), fill(2 * 3), fill(8),   // palette of 2: 1 bit per pixel, under 12
    rectHead(30, 30, ENC.tight), bytes(0x40, 1), bytes(15), fill(16 * 3), compact(77), fill(77), // palette of 16
    rectHead(40, 40, ENC.tight), bytes(0x40, 2), compact(90), fill(90),                  // gradient
    rectHead(16, 16, ENC.cursor), fill(16 * 16 * 4 + 2 * 16),
    rectHead(1920, 1080, ENC.extDesktopSize), bytes(1, 0, 0, 0), fill(16),
    rectHead(0, 0, ENC.desktopName), msg((v) => v.setUint32(0, 7), 4), enc.encode('browser'),
  );
}

test('every encoding the parser follows passes byte for byte, whole and split byte by byte', () => {
  const stream = cat(everyEncoding(), bytes(2) /* Bell */, bytes(150) /* EndOfContinuousUpdates */, serverFence([1, 2, 3]),
    msg((v) => { v.setUint8(0, 1); v.setUint16(2, 0); v.setUint16(4, 2); }, 6), fill(12) /* SetColourMapEntries */, everyEncoding());
  const a = feed(ready('view'), 'server', stream);
  expect(a.close).toBeUndefined();
  expect(a.toClient).toEqual(stream);
  const b = feed(ready('view'), 'server', stream, true);
  expect(b.close).toBeUndefined();
  expect(b.toClient).toEqual(stream);
});

test('LastRect ends an update of unknown length; DesktopSize moves the screen size the session knows', () => {
  const s = ready('view');
  const u = cat(fbu(0xffff), rectHead(800, 600, ENC.desktopSize), rectHead(0, 0, ENC.lastRect), bytes(2));
  expect(feed(s, 'server', u).toClient).toEqual(u);
  expect(s.size).toEqual({ w: 800, h: 600 });
});

test('the page\'s clipboard never leaves: ServerCutText is dropped in every mode, whole or split', () => {
  for (const mode of ['view', 'control', 'drive'] as const) {
    const s = ready(mode);
    const v = feed(s, 'server', cat(bytes(2), serverCut('the page copied this'), bytes(150)), true);
    expect(v.toClient).toEqual(bytes(2, 150));
    expect(s.dropped.serverCut).toBe(1);
  }
  expect(feed(ready('view'), 'server', msg((v) => { v.setUint8(0, 3); v.setInt32(4, (16 << 20) + 1); }, 8)).close?.code).toBe(1011);
});

test('a server message or encoding the parser does not follow closes the stream rather than pass it', () => {
  expect(feed(ready('view'), 'server', bytes(250, 0, 1, 1)).close?.reason).toBe('display stream: server message type 250 is not followed here');
  expect(feed(ready('view'), 'server', cat(fbu(1), rectHead(16, 16, ENC.hextile))).close?.reason).toBe('display stream: encoding 5 is not followed here');
  expect(feed(ready('view'), 'server', cat(fbu(1), rectHead(16, 16, ENC.tight), bytes(0xa0))).close?.reason).toBe('display stream: Tight compression 10 is not followed here');
  expect(feed(ready('view'), 'server', cat(fbu(1), rectHead(16, 16, ENC.tight), bytes(0x40, 3))).close?.reason).toBe('display stream: Tight filter 3 is not followed here');
  expect(feed(ready('view'), 'server', serverFence(Array(65).fill(0))).close?.reason).toBe('display stream: fence payload too long');
});

test('16-bit pixels: raw, cursor and Tight sizes follow the client\'s pixel format', () => {
  const s = ready('view');
  const pf16 = bytes(16, 16, 0, 1, 0, 31, 0, 63, 0, 31, 11, 5, 0, 0, 0, 0);
  feed(s, 'client', setPixelFormat(pf16));
  const u = cat(fbu(3), rectHead(3, 3, ENC.raw), fill(18), rectHead(8, 2, ENC.cursor), fill(8 * 2 * 2 + 2), rectHead(5, 5, ENC.tight), bytes(0x80), fill(2));
  const v = feed(s, 'server', cat(u, bytes(2)), true);
  expect(v.close).toBeUndefined();
  expect(v.toClient).toEqual(cat(u, bytes(2)));
});
