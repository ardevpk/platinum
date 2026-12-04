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
// that is a page in this very browser reaching for its screen.
//
// While a stream is open, the page's rectangle on the screen (where a control link's button
// presses may land) goes to the control plane as a text frame, {"pt":"page",x,y,w,h}, at once and
// whenever it changes (polled each POLL_MS over a CDP connection of this module's own): the
// smallest of every tab's, so it never takes in the browser's own UI. The control plane consumes
// these frames; no viewer sees them.

'use strict';
const http = require('http'), net = require('net'), crypto = require('crypto');

const PATH = '/.pt/screen';
const SOCKET = process.env.PT_SCREEN_SOCKET || '/run/pt-browser/screen/rfb';
const CHROMIUM_PORT = Number(process.env.PT_CHROMIUM_PORT || 9222);
const POLL_MS = 1000;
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

// ── the page's rectangle ────────────────────────────────────────────────────

const streams = new Set();
let rect = null, rectText = '', cdp = null, timer = null;

async function chromium() {
  const v = await new Promise((resolve) => {
    const g = http.get({ host: '127.0.0.1', port: CHROMIUM_PORT, path: '/json/version', timeout: 2000 }, (r) => {
      let b = ''; r.setEncoding('utf8'); r.on('data', (d) => { b += d; }); r.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
    });
    g.on('error', () => resolve(null)); g.on('timeout', () => { g.destroy(); resolve(null); });
  });
  const m = v && /^ws:\/\/[^/]+(\/devtools\/browser\/[\w-]+)$/.exec(v.webSocketDebuggerUrl || '');
  if (!m) return null;
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${CHROMIUM_PORT}${m[1]}`);
    let id = 0;
    const pend = new Map();
    const c = {
      ws, sessions: new Map(),
      // A busy renderer may not answer: null after 2 s, so the poll never stalls.
      call: (method, params, sessionId) => new Promise((res) => {
        if (ws.readyState !== 1) return res(null);
        const i = ++id;
        const t = setTimeout(() => { pend.delete(i); res(null); }, 2000);
        pend.set(i, (v) => { clearTimeout(t); res(v); });
        ws.send(JSON.stringify({ id: i, method, params: params || {}, ...(sessionId ? { sessionId } : {}) }));
      }),
    };
    ws.onmessage = (e) => {
      let x; try { x = JSON.parse(e.data); } catch { return; }
      if (x.id && pend.has(x.id)) { pend.get(x.id)(x.error ? null : x.result); pend.delete(x.id); }
      else if (x.method === 'Target.detachedFromTarget') { for (const [t, s] of c.sessions) if (s === x.params.sessionId) c.sessions.delete(t); }
    };
    ws.onopen = () => resolve(c);
    ws.onerror = () => resolve(null);
    ws.onclose = () => { for (const r of pend.values()) r(null); pend.clear(); if (cdp === c) cdp = null; };
  });
}

/** Every tab's content area on the screen, intersected: its window's bottom edge, the window's
 *  width, and the tab's viewport height (device pixels) above that edge. */
async function measure() {
  if (!cdp) cdp = await chromium();
  if (!cdp) return null;
  const t = await cdp.call('Target.getTargets');
  const pages = (t && t.targetInfos || []).filter((i) => i.type === 'page');
  let r = null;
  for (const p of pages) {
    let s = cdp.sessions.get(p.targetId);
    if (!s) {
      const a = await cdp.call('Target.attachToTarget', { targetId: p.targetId, flatten: true });
      if (!a) continue;
      s = a.sessionId; cdp.sessions.set(p.targetId, s);
    }
    const [w, m] = await Promise.all([cdp.call('Browser.getWindowForTarget', { targetId: p.targetId }), cdp.call('Page.getLayoutMetrics', {}, s)]);
    const vp = m && (m.layoutViewport || m.cssLayoutViewport);
    if (!w || !vp || w.bounds.windowState === 'minimized') continue;
    const b = w.bounds, h = Math.min(Math.round(vp.clientHeight), b.height);
    const one = { x: b.left, y: b.top + b.height - h, w: b.width, h };
    r = !r ? one : (() => {
      const x = Math.max(r.x, one.x), y = Math.max(r.y, one.y);
      return { x, y, w: Math.max(0, Math.min(r.x + r.w, one.x + one.w) - x), h: Math.max(0, Math.min(r.y + r.h, one.y + one.h) - y) };
    })();
  }
  for (const [tid, s] of cdp.sessions) if (!pages.some((p) => p.targetId === tid)) { cdp.sessions.delete(tid); void cdp.call('Target.detachFromTarget', { sessionId: s }); }
  return r && r.w > 0 && r.h > 0 ? r : { x: 0, y: 0, w: 0, h: 0 };
}

let measuring = false;
async function tick() {
  if (measuring) return;
  measuring = true;
  try {
    rect = await measure();
    const text = JSON.stringify({ pt: 'page', ...(rect || { x: 0, y: 0, w: 0, h: 0 }) });
    if (text !== rectText) { rectText = text; for (const s of streams) s.text(text); }
  } catch (e) { log('page rectangle:', e.message); }
  finally { measuring = false; }
}

function watch() {
  if (timer) return;
  timer = setInterval(() => { if (!streams.size) { clearInterval(timer); timer = null; if (cdp) { try { cdp.ws.close(); } catch {} cdp = null; } return; } void tick(); }, POLL_MS);
  timer.unref();
}

// ── the stream ──────────────────────────────────────────────────────────────

function open(req, c, head) {
  const key = req.headers['sec-websocket-key'];
  if (!/^websocket$/i.test(req.headers.upgrade || '') || !key || req.headers['sec-websocket-version'] !== '13') return refuse(c, '400 Bad Request');
  if (req.headers.origin && local(c)) return refuse(c, '403 Forbidden');
  const u = net.connect(SOCKET);
  u.once('error', (e) => { log('display socket:', e.code || e.message); if (!c.destroyed) refuse(c, '503 Service Unavailable'); });
  u.once('connect', () => {
    const protos = String(req.headers['sec-websocket-protocol'] || '').split(',').map((s) => s.trim());
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    c.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n'
      + (protos.includes('binary') ? 'Sec-WebSocket-Protocol: binary\r\n' : '') + '\r\n');
    c.setNoDelay(true);
    bridge(c, u, head);
  });
}

function bridge(c, u, head) {
  let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0), done = false;
  const s = { text: (t) => { if (!done) c.write(frame(1, Buffer.from(t))); } };
  const end = (code, why) => {
    if (done) return;
    done = true; streams.delete(s);
    try { c.end(frame(8, Buffer.concat([Buffer.from([code >> 8, code & 255]), Buffer.from(why || '')]))); } catch {}
    u.destroy();
  };
  u.on('data', (d) => { if (!c.write(frame(2, d))) u.pause(); });
  c.on('drain', () => u.resume());
  u.on('drain', () => c.resume());
  u.on('close', () => end(1011, 'the display closed'));
  u.on('error', () => {});
  c.on('close', () => { done = true; streams.delete(s); u.destroy(); });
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
      // Binary, and its continuations: RFB is a byte stream, so a fragment is written as it comes.
      if (op === 0x2 || op === 0x0) { if (!u.write(p)) c.pause(); continue; }
      if (!fin || op > 0xa) return end(1002, 'bad frame');
    }
  };
  c.on('data', (d) => { buf = buf.length ? Buffer.concat([buf, d]) : d; read(); });
  streams.add(s);
  if (rectText) s.text(rectText);
  watch();
  void tick();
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

module.exports = { PATH, isScreen, frame };
