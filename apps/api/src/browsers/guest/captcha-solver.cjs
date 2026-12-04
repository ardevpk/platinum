// The browser's own CAPTCHA click, for a browser created with solve_captchas: true. Not in the
// template: the create writes this file beside the launch settings (image.ts CAPTCHA_SOLVER_FILE,
// root's), and the CDP proxy (cdp-proxy.cjs) loads it from there and offers it every
// out-of-process frame. A Cloudflare Turnstile frame, which the interstitial challenge page shows
// too, gets clicked. So it works for every client, whatever it is, and for none at all.
//
// It does what browser_captcha_solve does (packages/captcha-turnstile), from the proxy's own CDP
// session: it waits a few seconds for a pass without a click; then, while the widget shows its
// checkbox, it moves the mouse to it along a human path (a bowed curve, eased, with tremor, a
// Fitts-like duration), rests, presses and releases, up to MAX_CLICKS times, MS_BETWEEN apart.
// It reads the DOM and sends Input.dispatchMouseEvent, and runs nothing in the page's own world,
// so the page sees nothing a person's mouse would not give it: Chromium gives these events the
// screen position of the window, the browser's toolbar and the frame, isTrusted, movement and
// pressure, as for a real mouse (in a cross-site frame, field for field). It stops once the
// widget shows no checkbox for good, the frame goes away, or after MS_TOTAL.
//
// The page cannot aim it elsewhere:
//   - The click point is a whole pixel, the same one for the hit test, the press and the release.
//     What is under it must be the widget's own frame, as a real click finds it (an element with
//     pointer-events: none is passed through, so a widget made click-through over another site's
//     frame does not count): twice, a frame apart, just before the press, and again before the
//     release. A page that lays another site's button over the checkbox, or under a click-through
//     widget, before or during the mouse's approach, gets no press.
//     The hit test reads document coordinates, the press viewport ones: the page's scroll offset,
//     read just before each test, joins them, and a scroll between the two tests calls it off.
//   - The whole browser (one proxy, one copy of this module) gets at most CAP_MINUTE clicks a
//     minute and CAP_HOUR an hour, however many widgets, tabs or popups its pages make, and one
//     site (the top page's last two host labels) SITE_HOUR an hour of those. A click's slot is
//     taken before the mouse moves. The times are kept in STATE_FILE, so a proxy restart keeps them.
//   - One widget at a time drives the mouse, and no try can hold it: every command gives up after
//     CMD_MS and a try after TRY_MS (Chromium never answers input for a tab in the background, nor
//     a page that loops), and then that widget is left alone. A tab that is not visible is not tried.
// And a client typing into the page keeps its keys: around each try only, listeners in an isolated
// world of the page's main frame (which the page's scripts never see) watch for a trusted key (a
// key the page makes up itself does not count); one during the look before the approach or during
// the approach calls the try off before the press, and the focus goes back where it was after a
// click. They are removed when the try ends.
//
// What it does not do: a widget inside another site's frame (its box is not in the page's
// viewport), and the pass is read from the widget's English "Success!" (other languages end when
// the frame goes away, or at MS_TOTAL).

'use strict';
const FRAME = /^https:\/\/challenges\.cloudflare\.com\/cdn-cgi\/challenge-platform\//;
const AUTO_MS = 3000, MS_BETWEEN = 8000, MS_TOTAL = 60000, MAX_CLICKS = 3, TICK_MS = 1000, URL_WAIT_MS = 15000;
const CAP_MINUTE = 3, CAP_HOUR = 10, SITE_HOUR = 5, LOOK_MS = 300, FRAME_MS = 17, CMD_MS = 2500, TRY_MS = 10000;
const STATE_FILE = process.env.PT_CAPTCHA_STATE || '/tmp/pt-captcha/clicks.json';
const fs = require('fs'), nodePath = require('path');
const HIDDEN = /display:\s*none|visibility:\s*hidden/;
const SKIP = new Set(['STYLE', 'SCRIPT', 'HEAD', 'TITLE', 'NOSCRIPT', 'TEMPLATE']);

const attr = (n, k) => { const a = n.attributes || []; for (let i = 0; i < a.length; i += 2) if (a[i] === k) return a[i + 1]; return undefined; };

/** The widget's visible checkbox and text, from its document (a shadow-piercing snapshot). */
function readWidget(root) {
  let box = null; const text = [];
  const walk = (n, hidden) => {
    if (SKIP.has(n.nodeName)) return;
    const h = hidden || HIDDEN.test(attr(n, 'style') || '');
    if (!h && n.nodeName === 'INPUT' && attr(n, 'type') === 'checkbox') box = n;
    if (!h && n.nodeType === 3 && n.nodeValue && n.nodeValue.trim()) text.push(n.nodeValue.trim());
    for (const c of n.children || []) walk(c, h);
    for (const c of n.shadowRoots || []) walk(c, h);
    if (n.contentDocument) walk(n.contentDocument, h);
  };
  walk(root, false);
  return { checkbox: box, text: text.join(' ') };
}

/** A box from a box model's quad: `content` for a frame (where its document starts), `border` for the checkbox. */
const boxOf = (m, q = 'border') => m && m[q] && { x: Math.min(m[q][0], m[q][6]), y: Math.min(m[q][1], m[q][3]), w: Math.abs(m[q][2] - m[q][0]), h: Math.abs(m[q][5] - m[q][1]) };

/** What every widget of the browser shares: the clicks of the last hour ({ t, site }), kept in `file`
 *  when one is given, and the mouse. */
function browserState(file) {
  let presses = [];
  if (file) try { presses = JSON.parse(fs.readFileSync(file, 'utf8')).filter((p) => p && typeof p.t === 'number'); } catch { /* none yet */ }
  return { presses, mouse: Promise.resolve(), file };
}
function save(b) {
  if (!b.file) return;
  try {
    fs.mkdirSync(nodePath.dirname(b.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${b.file}.new`, JSON.stringify(b.presses), { mode: 0o600 });
    fs.renameSync(`${b.file}.new`, b.file);
  } catch { /* the cap still holds for this process */ }
}
const BROWSER = browserState(STATE_FILE);

/** The site a top page is on: its host's last two labels (an address as it is). Coarser than the
 *  registrable domain for a multi-part suffix (co.uk), which only makes the budget stricter. */
const siteOf = (url) => { try { const h = new URL(url).hostname; return /^[\d.]+$|:/.test(h) ? h : h.split('.').slice(-2).join('.'); } catch { return ''; } };

/** Takes a click's slot now, if the browser has one left this minute and this hour and the site this hour; the slot, or null. */
function reserve(b, t, site) {
  b.presses = b.presses.filter((p) => t - p.t < 3600000);
  if (b.presses.length >= CAP_HOUR || b.presses.filter((p) => t - p.t < 60000).length >= CAP_MINUTE
    || b.presses.filter((p) => p.site === site).length >= SITE_HOUR) return null;
  const slot = { t, site };
  b.presses.push(slot);
  save(b);
  return slot;
}
const release = (b, slot) => { const i = b.presses.indexOf(slot); if (i >= 0) { b.presses.splice(i, 1); save(b); } };

/** Runs fn once no other widget of the browser is driving the mouse. */
function exclusive(b, fn) {
  const run = b.mouse.then(fn, fn);
  b.mouse = run.then(() => {}, () => {});
  return run;
}

// Run in the isolated world, around one try: start watching for keys and input; was there any; stop; put the focus back.
const WATCH_KEYS = `(() => { window.__ptKey = false; window.__ptOn = (e) => { if (e.isTrusted) window.__ptKey = true; }; for (const t of ['keydown', 'beforeinput', 'input']) addEventListener(t, window.__ptOn, true); })()`;
const KEYED = 'window.__ptKey === true';
const UNWATCH_KEYS = `(() => { for (const t of ['keydown', 'beforeinput', 'input']) removeEventListener(t, window.__ptOn, true); delete window.__ptOn; delete window.__ptKey; })()`;
const REFOCUS = 'function () { if (this !== document.body && this.isConnected && document.activeElement !== this) this.focus({ preventScroll: true }); }';

/** A human pointer path from a to b: a quadratic curve bowed to one side, eased in and out,
 *  with a little tremor on the way and none at the end; its duration grows with the distance
 *  and shrinks with the target's size (Fitts). Each step: { x, y, dt } in CSS px and ms. */
function path(a, b, size, rnd = Math.random) {
  const d = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const ms = 220 + 110 * Math.log2(1 + d / Math.max(8, size)) + rnd() * 180;
  const n = Math.max(10, Math.min(60, Math.round(ms / 16)));
  const bow = (rnd() - 0.5) * 0.5 * Math.min(d, 400);
  const c = { x: (a.x + b.x) / 2 - ((b.y - a.y) / d) * bow, y: (a.y + b.y) / 2 + ((b.x - a.x) / d) * bow };
  const out = [];
  for (let i = 1; i <= n; i++) {
    const s = i / n, t = s < 0.5 ? 2 * s * s : 1 - (2 - 2 * s) ** 2 / 2;
    const j = i < n ? (rnd() - 0.5) * 1.4 : 0;
    out.push({ x: (1 - t) ** 2 * a.x + 2 * (1 - t) * t * c.x + t * t * b.x + j, y: (1 - t) ** 2 * a.y + 2 * (1 - t) * t * c.y + t * t * b.y + j, dt: ms / n });
  }
  return out;
}

/** Where the pointer of each page is (its session), so the next move starts where the last ended. */
const pointer = new Map();

/**
 * Watches one frame (the proxy offers it every out-of-process frame) until its Turnstile passes
 * or it gives up. `send(method, params, sessionId)` answers a command's result or null; `page` is
 * the session the frame was attached through, `frame` the frame's own session, `target` its
 * targetInfo. Only a frame of a page's own document is clicked: input goes to the page, in its
 * viewport, and a frame inside another site's frame has no box there. `browser` is what the
 * browser's widgets share (tests pass their own); `timer(ms)` waits real time for the command and
 * try deadlines, whatever `sleep` does.
 */
function watch({ send: raw, page, frame, target, log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, rnd = Math.random,
  browser = BROWSER, cmdMs = CMD_MS, tryMs = TRY_MS, timer = (ms) => new Promise((r) => setTimeout(r, ms).unref()) }) {
  const targetId = target.targetId;
  let t0 = now(), clicks = 0, last = -Infinity, seen = false, world = 0, site = '';
  // Every command answers within cmdMs, or reads as no answer.
  const sendTimed = (method, params, session) => Promise.race([raw(method, params, session), timer(cmdMs).then(() => null)]);
  const send = sendTimed;
  // How each challenge frame ended goes to the guest log (no other frame does).
  return run().then((r) => { if (seen) log(`a Turnstile frame ${r.why} after ${r.clicks} click(s)`); return r; });
  async function run() {
    // The session it came through is a page's when its frame tree's root has no parent.
    const tree = await send('Page.getFrameTree', {}, page);
    if (!tree || tree.frameTree.frame.parentId) return { clicks, why: 'not in a page' };
    site = siteOf(tree.frameTree.frame.url);
    while (now() - t0 < MS_TOTAL) {
      await sleep(TICK_MS);
      // A frame is attached before its first navigation commits: its URL is empty until then.
      const info = await send('Target.getTargetInfo', { targetId });
      const url = info && info.targetInfo ? info.targetInfo.url : null;
      if (url === null) return { clicks, why: 'gone' };
      if (!url || url === 'about:blank') { if (now() - t0 > URL_WAIT_MS) return { clicks, why: 'not a challenge frame' }; continue; }
      if (!FRAME.test(url)) return { clicks, why: seen ? 'gone' : 'not a challenge frame' };
      if (!seen) {
        t0 = now();
        world = ((await send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'pt-captcha' }, page)) || {}).executionContextId || 0;
      }
      seen = true;
      if (now() - t0 < AUTO_MS || now() - last < MS_BETWEEN) continue;
      const doc = await send('DOM.getDocument', { depth: -1, pierce: true }, frame);
      if (!doc) return { clicks, why: 'gone' };
      const w = readWidget(doc.root);
      if (!w.checkbox) await send('DOM.disable', {}, frame);
      if (/\bsuccess\b/i.test(w.text) && !w.checkbox) return { clicks, why: 'passed' };
      if (!w.checkbox) continue;
      if (clicks >= MAX_CLICKS) return { clicks, why: 'gave up' };
      // A tab in the background gets no input: not tried, not waited on.
      const vis = world && ((await send('Runtime.evaluate', { expression: 'document.visibilityState', contextId: world, returnByValue: true }, page)) || {}).result;
      if (world && (!vis || vis.value !== 'visible')) { await send('DOM.disable', {}, frame); continue; }
      const ctl = { dead: false, pressed: false, released: false, at: null, slot: null };
      const r = await exclusive(browser, () => Promise.race([attempt(w.checkbox.backendNodeId, ctl), timer(tryMs).then(() => {
        ctl.dead = true;
        // Its slot goes back at once when it never pressed.
        if (!ctl.pressed && ctl.slot) { release(browser, ctl.slot); ctl.slot = null; }
        // Pressed and not released: the release goes, unawaited, so the page is not left with the button down.
        if (ctl.pressed && !ctl.released && ctl.at) raw('Input.dispatchMouseEvent', { type: 'mouseReleased', x: ctl.at.x, y: ctl.at.y, button: 'left', buttons: 0, clickCount: 1 }, page);
        if (world) raw('Runtime.evaluate', { expression: UNWATCH_KEYS, contextId: world }, page);
        return 'stuck';
      })]));
      await send('DOM.disable', {}, frame);
      await send('DOM.disable', {}, page);
      if (r === 'stuck') { log('a try on the challenge checkbox got no answer in time: the widget is left alone'); return { clicks, why: 'stuck' }; }
      if (r === 'clicked' || r === 'covered during the press') { clicks++; last = now(); log(`clicked the challenge checkbox (${clicks})`); }
      if (r === 'covered' || r === 'covered during the press') { log(`the challenge checkbox is ${r}: no more tries`); return { clicks, why: 'covered' }; }
    }
    return { clicks, why: 'timed out' };
  }

  /** One try, while no other widget drives the mouse: 'clicked', 'covered', 'covered during the press', or why it did not press.
   *  Once `ctl.dead` (the try's deadline passed and the mouse went to another widget), it sends nothing more. */
  async function attempt(checkbox, ctl) {
    const slot = ctl.slot = reserve(browser, now(), site);
    if (slot === null) return 'capped';
    let pressed = false;
    const send = (method, params, session) => (ctl.dead ? Promise.resolve(null) : sendTimed(method, params, session));
    const ev = async (expression, byValue = true) => world ? ((await send('Runtime.evaluate', { expression, contextId: world, returnByValue: byValue }, page)) || {}).result : undefined;
    try {
      const owner = await send('DOM.getFrameOwner', { frameId: targetId }, page);
      if (!owner) return 'no frame owner';
      await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: owner.backendNodeId }, page);
      const fb = boxOf((await send('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, page) || {}).model, 'content');
      const cb = boxOf((await send('DOM.getBoxModel', { backendNodeId: checkbox }, frame) || {}).model);
      if (!fb || !cb || cb.w < 4) return 'no box';
      // One whole pixel, the point of the hit test, the press and the release alike.
      const to = { x: Math.round(fb.x + cb.x + cb.w * (0.3 + rnd() * 0.4)), y: Math.round(fb.y + cb.y + cb.h * (0.3 + rnd() * 0.4)) };
      // The hit test is in document coordinates: the point plus the scroll offset read just before it. Its answer and the offset.
      const hitTest = async () => {
        const v = ((await send('Page.getLayoutMetrics', {}, page)) || {}).cssLayoutViewport;
        if (!v) return { ok: false, at: '' };
        const hit = await send('DOM.getNodeForLocation', { x: Math.round(to.x + v.pageX), y: Math.round(to.y + v.pageY), includeUserAgentShadowDOM: true, ignorePointerEventsNone: false }, page);
        return { ok: !!hit && hit.backendNodeId === owner.backendNodeId, at: `${v.pageX},${v.pageY}` };
      };
      // Someone typing into the page: a key during a short look, or during the approach, calls it off.
      await ev(WATCH_KEYS);
      await sleep(LOOK_MS);
      if ((await ev(KEYED) || {}).value === true) return 'typing';
      const vp = ((await send('Page.getLayoutMetrics', {}, page)) || {}).cssVisualViewport || { clientWidth: 1280, clientHeight: 720 };
      const from = pointer.get(page) || { x: Math.min(vp.clientWidth - 5, to.x + 120 + rnd() * 400), y: Math.min(vp.clientHeight - 5, to.y + 60 + rnd() * 250) };
      const focused = await ev('document.activeElement', false);
      const mouse = (type, p, extra) => send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, ...extra }, page);
      for (const s of path(from, to, cb.w, rnd)) { await mouse('mouseMoved', s, { button: 'none', buttons: 0 }); await sleep(s.dt); }
      pointer.set(page, to);
      await sleep(90 + rnd() * 220);
      if ((await ev(KEYED) || {}).value === true) return 'typing';
      if (ctl.dead) return 'stuck';
      const first = await hitTest();
      if (!first.ok) return 'covered';
      await sleep(FRAME_MS);
      const second = await hitTest();
      // Covered, or scrolled between the two tests (the point the press goes to moved under the page).
      if (!second.ok || second.at !== first.at) return 'covered';
      if (ctl.dead) return 'stuck';
      ctl.at = to;
      await mouse('mousePressed', to, { button: 'left', buttons: 1, clickCount: 1 });
      pressed = ctl.pressed = true;
      await sleep(60 + rnd() * 70);
      // Covered after the press: the release still goes (the pressed frame holds the mouse, so
      // nothing else gets it), and that is the last try on this widget.
      const still = (await hitTest()).ok;
      await mouse('mouseReleased', to, { button: 'left', buttons: 0, clickCount: 1 });
      ctl.released = true;
      if (focused && focused.objectId) {
        await send('Runtime.callFunctionOn', { objectId: focused.objectId, functionDeclaration: REFOCUS }, page);
        await send('Runtime.releaseObject', { objectId: focused.objectId }, page);
      }
      return still ? 'clicked' : 'covered during the press';
    } finally {
      if (!ctl.dead) await ev(UNWATCH_KEYS);
      if (!pressed && ctl.slot) { release(browser, slot); ctl.slot = null; }
    }
  }
}

module.exports = { watch, path, readWidget, browserState, FRAME };
