// The headful browser's display stream, on the CDP proxy's port (image.ts BROWSER_PORT): a
// WebSocket on /.pt/screen whose binary frames carry RFB to and from the display server, TigerVNC's
// Xvnc, which listens on a Unix socket in the guest only (image.ts SCREEN_SOCKET) and on no TCP
// port. Only the control plane is meant to reach it, for a live link, and it filters every byte
// (browsers/rfbScope.ts); it refuses a preview token on this path, so an agent's CDP URL never
// opens it there. A token sent straight to the host's edge skips the control plane, as for CDP:
// the path is exactly as exposed as the CDP port.
//
// Loaded into the CDP proxy's process before the proxy itself (node --require, from the headful
// supervisor's NODE_OPTIONS), so the proxy's own code, which every browser runs, is unchanged. It
// takes an upgrade on this one path before the proxy's handler sees it; every other request goes
// to the proxy as before. The path is matched as sent, byte for byte: the control plane decides
// on the same string.
//
// An upgrade that carries an Origin from inside the guest is refused, as the proxy refuses one:
// that is a page in this very browser reaching for its screen. At most MAX_STREAMS streams are
// open at once (each costs Xvnc an encoder); one more answers 429.
//
// One stream owns the display's input at a time. Xvnc has one keyboard and one pointer for every
// viewer, so two streams' keys would combine into shortcuts neither sent (Ctrl on one, a letter on
// the other). Each stream's client messages are read here (RFB 3.8, the shapes rfbScope.ts lets
// through), and a stream's KeyEvent and PointerEvent go on only while it owns the input. The first
// stream to send input takes it; the owner keeps it until it closes, or until it holds no key or
// button and has sent no input for OWNER_IDLE_MS, so ownership never moves while a key it sent is
// down. Only a drive link's stream ever sends input through the control plane.

'use strict';
const http = require('http'), net = require('net'), crypto = require('crypto');

const PATH = '/.pt/screen';
const SOCKET = process.env.PT_SCREEN_SOCKET || '/run/pt-browser/screen/rfb';
const MAX_STREAMS = 3;
const OWNER_IDLE_MS = 5000;
/** A client frame larger than this closes the stream: RFB client messages are small. */
const MAX_FRAME = 1 << 20;
const log = (...a) => console.log('[pt-screen]', ...a);

const isScreen = (url) => url === PATH || (typeof url === 'string' && url.startsWith(PATH + '?'));
const local = (s) => s.remoteAddress === s.localAddress || /^(::ffff:)?127\./.test(s.remoteAddress || '') || s.remoteAddress === '::1';
const refuse = (s, status) => s.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');

/** One WebSocket frame from the server (never masked). */
function frame(op, payload) {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | op, n])
    : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255])
      : Buffer.concat([Buffer.from([0x80 | op, 127, 0, 0, 0, 0]), Buffer.from([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255])]);
  return Buffer.concat([head, payload]);
}

// ── input ownership ─────────────────────────────────────────────────────────

const streams = new Set();
let owner = null;

/** Whether this stream's input event may go on now; takes the input when nobody holds it. */
function mayInput(s, now) {
  if (owner && owner !== s && !owner.keys.size && !owner.buttons && now - owner.lastInput >= OWNER_IDLE_MS) owner = null;
  if (!owner) owner = s;
  return owner === s;
}

/** The length of the client message at the front of `b` (null: not all here yet), or -1 for one
 *  this reader does not know, which closes the stream. */
function messageLength(s, b) {
  if (s.step === 0) return 12;          // ProtocolVersion
  if (s.step === 1 || s.step === 2) return 1;  // the security type, then ClientInit
  if (!b.length) return null;
  switch (b[0]) {
    case 0: return 20;                  // SetPixelFormat
    case 2: return b.length < 4 ? null : 4 + 4 * b.readUInt16BE(2);  // SetEncodings
    case 3: return 10;                  // FramebufferUpdateRequest
    case 4: return 8;                   // KeyEvent
    case 5: return 6;                   // PointerEvent
    case 6: return b.length < 8 ? null : 8 + Math.abs(b.readInt32BE(4));  // ClientCutText
    case 150: return 10;                // EnableContinuousUpdates
    case 248: return b.length < 9 ? null : 9 + b[8];  // ClientFence
    case 251: return b.length < 8 ? null : 8 + 16 * b[6];  // SetDesktopSize
    default: return -1;
  }
}

/** A stream's next client bytes: the messages that go on to the display, or null to close. */
function judge(s, bytes) {
  s.pending = s.pending.length ? Buffer.concat([s.pending, bytes]) : bytes;
  const out = [];
  for (;;) {
    const n = messageLength(s, s.pending);
    if (n === null || (n > 0 && s.pending.length < n)) break;
    if (n < 0 || n > MAX_FRAME) return null;
    const m = s.pending.subarray(0, n);
    s.pending = s.pending.subarray(n);
    if (s.step < 3) { s.step++; out.push(m); continue; }
    const t = m[0];
    if (t !== 4 && t !== 5) { out.push(m); continue; }
    const now = Date.now();
    if (!mayInput(s, now)) continue;
    s.lastInput = now;
    if (t === 4) { const k = m.readUInt32BE(4); if (m[1]) s.keys.add(k); else s.keys.delete(k); }
    else s.buttons = m[1];
    out.push(m);
  }
  if (s.pending.length > MAX_FRAME) return null;
  return out;
}

// ── the stream ──────────────────────────────────────────────────────────────

function open(req, c, head) {
  const key = req.headers['sec-websocket-key'];
  if (!/^websocket$/i.test(req.headers.upgrade || '') || !key || req.headers['sec-websocket-version'] !== '13') return refuse(c, '400 Bad Request');
  if (req.headers.origin && local(c)) return refuse(c, '403 Forbidden');
  if (streams.size >= MAX_STREAMS) return refuse(c, '429 Too Many Requests');
  const s = { step: 0, pending: Buffer.alloc(0), keys: new Set(), buttons: 0, lastInput: 0 };
  streams.add(s);
  // A client that hangs up before the display answers (its request and its FIN in one read) frees
  // its place at once; the display connection, when it comes, is closed unused.
  let early = false;
  const hangUp = () => { early = true; streams.delete(s); };
  c.once('end', hangUp);
  c.once('close', hangUp);
  const u = net.connect(SOCKET);
  u.once('error', (e) => { log('display socket:', e.code || e.message); streams.delete(s); if (!c.destroyed) refuse(c, '503 Service Unavailable'); });
  u.once('connect', () => {
    c.off('end', hangUp);
    c.off('close', hangUp);
    if (early || c.destroyed || c.readableEnded) { streams.delete(s); u.destroy(); c.destroy(); return; }
    const protos = String(req.headers['sec-websocket-protocol'] || '').split(',').map((x) => x.trim());
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    c.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n'
      + (protos.includes('binary') ? 'Sec-WebSocket-Protocol: binary\r\n' : '') + '\r\n');
    c.setNoDelay(true);
    bridge(s, c, u, head);
  });
}

function bridge(s, c, u, head) {
  let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0), done = false;
  const gone = () => {
    streams.delete(s);
    // Xvnc releases what a stream held when its connection closes; the input is free with it.
    if (owner === s) owner = null;
  };
  const end = (code, why) => {
    if (done) return;
    done = true; gone();
    try { c.end(frame(8, Buffer.concat([Buffer.from([code >> 8, code & 255]), Buffer.from(why || '')]))); } catch {}
    u.destroy();
  };
  u.on('data', (d) => { if (!c.write(frame(2, d))) u.pause(); });
  c.on('drain', () => u.resume());
  u.on('drain', () => c.resume());
  u.on('close', () => end(1011, 'the display closed'));
  u.on('error', () => {});
  c.on('close', () => { done = true; gone(); u.destroy(); });
  // The HTTP server's sockets are half-open: a client that hangs up sends 'end', never 'close'.
  c.on('end', () => { done = true; gone(); u.destroy(); c.destroy(); });
  c.on('error', () => {});
  const read = () => {
    for (;;) {
      if (buf.length < 2) return;
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f, masked = buf[1] & 0x80;
      let n = buf[1] & 0x7f, o = 2;
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); o = 4; }
      else if (n === 127) { if (buf.length < 10) return; n = buf.readUInt32BE(2) * 2 ** 32 + buf.readUInt32BE(6); o = 10; }
      if (!masked) return end(1002, 'client frames must be masked');
      if (n > MAX_FRAME) return end(1009, 'frame too large');
      if (buf.length < o + 4 + n) return;
      const mask = buf.subarray(o, o + 4), p = Buffer.from(buf.subarray(o + 4, o + 4 + n));
      for (let i = 0; i < p.length; i++) p[i] ^= mask[i & 3];
      buf = buf.subarray(o + 4 + n);
      if (op === 0x8) return end(1000, '');
      if (op === 0x9) { c.write(frame(0xa, p)); continue; }
      if (op === 0xa) continue;
      if (op === 0x1) return end(1003, 'RFB is binary');
      // Binary, and its continuations: RFB is a byte stream, so a fragment is read as it comes.
      if (op === 0x2 || op === 0x0) {
        const msgs = judge(s, p);
        if (!msgs) return end(1008, 'not an RFB message this display takes');
        for (const m of msgs) if (!u.write(m)) c.pause();
        continue;
      }
      if (!fin || op > 0xa) return end(1002, 'bad frame');
    }
  };
  c.on('data', (d) => { buf = buf.length ? Buffer.concat([buf, d]) : d; read(); });
  read();
}

// Before the CDP proxy's own upgrade handler: this path only.
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (type, req, socket, head) {
  if (type === 'upgrade' && isScreen(req && req.url)) {
    socket.on('error', () => {});
    try { open(req, socket, head); } catch (e) { log('upgrade:', e.message); refuse(socket, '500 Internal Server Error'); }
    return true;
  }
  return emit.apply(this, arguments);
};

module.exports = { PATH, isScreen, frame, MAX_STREAMS, OWNER_IDLE_MS, stats: () => ({ streams: streams.size, owned: !!owner }) };
