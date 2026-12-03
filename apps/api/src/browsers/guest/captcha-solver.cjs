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
//   - The whole browser (one proxy, one copy of this module) gets at most CAP_MINUTE clicks a
//     minute and CAP_HOUR an hour, however many widgets, tabs or popups its pages make, and one
//     widget at a time drives the mouse. A click's slot is taken before the mouse moves.
// And a client typing into the page keeps its keys: around each try only, listeners in an isolated
// world of the page's main frame (which the page's scripts never see) watch for a key; one during
// the look before the approach or during the approach calls the try off before the press, and
// the focus goes back where it was after a click. They are removed when the try ends.
//
// What it does not do: a widget inside another site's frame (its box is not in the page's
// viewport), and the pass is read from the widget's English "Success!" (other languages end when
// the frame goes away, or at MS_TOTAL).

'use strict';
const FRAME = /^https:\/\/challenges\.cloudflare\.com\/cdn-cgi\/challenge-platform\//;
const AUTO_MS = 3000, MS_BETWEEN = 8000, MS_TOTAL = 60000, MAX_CLICKS = 3, TICK_MS = 1000, URL_WAIT_MS = 15000;
const CAP_MINUTE = 3, CAP_HOUR = 10, LOOK_MS = 300, FRAME_MS = 17;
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

/** What every widget of the browser shares: the click times of the last hour, and the mouse. */
function browserState() { return { presses: [], mouse: Promise.resolve() }; }
const BROWSER = browserState();

/** Takes a click's slot now, if the browser has one left this minute and this hour; the slot's time, or null. */
function reserve(b, t) {
  while (b.presses.length && t - b.presses[0] >= 3600000) b.presses.shift();
  if (b.presses.length >= CAP_HOUR || b.presses.filter((x) => t - x < 60000).length >= CAP_MINUTE) return null;
  b.presses.push(t);
  return t;
}
const release = (b, slot) => { const i = b.presses.lastIndexOf(slot); if (i >= 0) b.presses.splice(i, 1); };

/** Runs fn once no other widget of the browser is driving the mouse. */
function exclusive(b, fn) {
  const run = b.mouse.then(fn, fn);
  b.mouse = run.then(() => {}, () => {});
  return run;
}

// Run in the isolated world, around one try: start watching for keys and input; was there any; stop; put the focus back.
const WATCH_KEYS = `(() => { window.__ptKey = false; window.__ptOn = () => { window.__ptKey = true; }; for (const t of ['keydown', 'beforeinput', 'input']) addEventListener(t, window.__ptOn, true); })()`;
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
 * browser's widgets share (tests pass their own).
 */
function watch({ send, page, frame, target, log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, rnd = Math.random, browser = BROWSER }) {
  const targetId = target.targetId;
  let t0 = now(), clicks = 0, last = -Infinity, seen = false, world = 0;
  // How each challenge frame ended goes to the guest log (no other frame does).
  return run().then((r) => { if (seen) log(`a Turnstile frame ${r.why} after ${r.clicks} click(s)`); return r; });
  async function run() {
    // The session it came through is a page's when its frame tree's root has no parent.
    const tree = await send('Page.getFrameTree', {}, page);
    if (!tree || tree.frameTree.frame.parentId) return { clicks, why: 'not in a page' };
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
      const r = await exclusive(browser, () => attempt(w.checkbox.backendNodeId));
      await send('DOM.disable', {}, frame);
      await send('DOM.disable', {}, page);
      if (r === 'clicked' || r === 'covered during the press') { clicks++; last = now(); log(`clicked the challenge checkbox (${clicks})`); }
      if (r === 'covered' || r === 'covered during the press') { log(`the challenge checkbox is ${r}: no more tries`); return { clicks, why: 'covered' }; }
    }
    return { clicks, why: 'timed out' };
  }

  /** One try, while no other widget drives the mouse: 'clicked', 'covered', 'covered during the press', or why it did not press. */
  async function attempt(checkbox) {
    const slot = reserve(browser, now());
    if (slot === null) return 'capped';
    let pressed = false;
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
      const ours = async () => ((await send('DOM.getNodeForLocation', { x: to.x, y: to.y, includeUserAgentShadowDOM: true, ignorePointerEventsNone: false }, page)) || {}).backendNodeId === owner.backendNodeId;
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
      if (!await ours()) return 'covered';
      await sleep(FRAME_MS);
      if (!await ours()) return 'covered';
      await mouse('mousePressed', to, { button: 'left', buttons: 1, clickCount: 1 });
      pressed = true;
      await sleep(60 + rnd() * 70);
      // Covered after the press: the release still goes (the pressed frame holds the mouse, so
      // nothing else gets it), and that is the last try on this widget.
      const still = await ours();
      await mouse('mouseReleased', to, { button: 'left', buttons: 0, clickCount: 1 });
      if (focused && focused.objectId) {
        await send('Runtime.callFunctionOn', { objectId: focused.objectId, functionDeclaration: REFOCUS }, page);
        await send('Runtime.releaseObject', { objectId: focused.objectId }, page);
      }
      return still ? 'clicked' : 'covered during the press';
    } finally {
      await ev(UNWATCH_KEYS);
      if (!pressed) release(browser, slot);
    }
  }
}

module.exports = { watch, path, readWidget, browserState, FRAME };
