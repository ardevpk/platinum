// The browser's own CAPTCHA click, for a browser created with solve_captchas: true. Not in the
// template: the create writes this file beside the launch settings (image.ts CAPTCHA_SOLVER_FILE,
// root's), and the CDP proxy (cdp-proxy.cjs) loads it from there when a page gets a
// Cloudflare Turnstile frame, which the interstitial challenge page shows too. So it works for
// every client, whatever it is, and for none at all.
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
// The page cannot aim it elsewhere. Just before the press and again before the release, what is
// under the pointer must be the widget's own frame (DOM.getNodeForLocation): a page that lays
// another site's button over the checkbox, before or during the mouse's approach, gets no press.
// A page gets at most PAGE_CLICKS clicks per PAGE_WINDOW_MS, however many widgets it renders.
// And a client typing into the page keeps its keys: no click while a field of the page took a key
// in the last TYPING_MS, and the focus goes back where it was after the click. That is read and
// put back from an isolated world of the page's main frame, which the page's scripts never see.
//
// What it does not do: a widget inside another site's frame (its box is not in the page's
// viewport), and the pass is read from the widget's English "Success!" (other languages end when
// the frame goes away, or at MS_TOTAL).

'use strict';
const FRAME = /^https:\/\/challenges\.cloudflare\.com\/cdn-cgi\/challenge-platform\//;
const AUTO_MS = 3000, MS_BETWEEN = 8000, MS_TOTAL = 60000, MAX_CLICKS = 3, TICK_MS = 1000, URL_WAIT_MS = 15000;
const PAGE_CLICKS = 3, PAGE_WINDOW_MS = 60000, TYPING_MS = 2000;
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

/** Press times per page (its session) in the last PAGE_WINDOW_MS. */
const pageClicks = new Map();
function pageAllows(page, t) {
  const l = (pageClicks.get(page) || []).filter((x) => t - x < PAGE_WINDOW_MS);
  pageClicks.set(page, l);
  return l.length < PAGE_CLICKS;
}

// Run in the isolated world: notes the page's last key or input; is a field being typed into; put the focus back.
const KEYS = `(() => { if (window.__ptKeys === undefined) { window.__ptKeys = -1e9; for (const t of ['keydown', 'beforeinput', 'input']) addEventListener(t, () => { window.__ptKeys = performance.now(); }, true); } })()`;
const TYPING = `(() => { const a = document.activeElement; return !!a && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) && performance.now() - window.__ptKeys < ${TYPING_MS}; })()`;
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
 * viewport, and a frame inside another site's frame has no box there.
 */
function watch({ send, page, frame, target, log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, rnd = Math.random }) {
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
        if (world) await send('Runtime.evaluate', { expression: KEYS, contextId: world }, page);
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
      if (!pageAllows(page, now())) { await send('DOM.disable', {}, frame); continue; }
      const ev = async (expression, byValue = true) => world ? ((await send('Runtime.evaluate', { expression, contextId: world, returnByValue: byValue }, page)) || {}).result : undefined;
      // Someone is typing into the page: not now (it does not count as a try).
      if ((await ev(TYPING) || {}).value === true) { await send('DOM.disable', {}, frame); continue; }
      const owner = await send('DOM.getFrameOwner', { frameId: targetId }, page);
      if (!owner) continue;
      await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: owner.backendNodeId }, page);
      const fb = boxOf((await send('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, page) || {}).model, 'content');
      const cb = boxOf((await send('DOM.getBoxModel', { backendNodeId: w.checkbox.backendNodeId }, frame) || {}).model);
      await send('DOM.disable', {}, frame);
      if (!fb || !cb || cb.w < 4) { await send('DOM.disable', {}, page); continue; }
      const to = { x: fb.x + cb.x + cb.w * (0.3 + rnd() * 0.4), y: fb.y + cb.y + cb.h * (0.3 + rnd() * 0.4) };
      // What is under the pointer must be this widget's frame, or there is no press.
      const ours = async () => ((await send('DOM.getNodeForLocation', { x: Math.round(to.x), y: Math.round(to.y), includeUserAgentShadowDOM: true, ignorePointerEventsNone: true }, page)) || {}).backendNodeId === owner.backendNodeId;
      // From where the pointer was, or a point of the viewport's lower right, toward the widget.
      const vp = ((await send('Page.getLayoutMetrics', {}, page)) || {}).cssVisualViewport || { clientWidth: 1280, clientHeight: 720 };
      const from = pointer.get(page) || { x: Math.min(vp.clientWidth - 5, to.x + 120 + rnd() * 400), y: Math.min(vp.clientHeight - 5, to.y + 60 + rnd() * 250) };
      const focused = await ev('document.activeElement', false);
      const mouse = (type, p, extra) => send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, ...extra }, page);
      for (const s of path(from, to, cb.w, rnd)) { await mouse('mouseMoved', s, { button: 'none', buttons: 0 }); await sleep(s.dt); }
      pointer.set(page, to);
      await sleep(90 + rnd() * 220);
      last = now();
      if (!await ours()) {
        await send('DOM.disable', {}, page);
        log('the challenge checkbox is covered: no press');
        return { clicks, why: 'covered' };
      }
      pageClicks.get(page).push(now());
      await mouse('mousePressed', to, { button: 'left', buttons: 1, clickCount: 1 });
      await sleep(60 + rnd() * 70);
      // Covered after the press: the release still goes (the pressed frame holds the mouse, so
      // nothing else gets it), and that is the last try on this widget.
      const still = await ours();
      await mouse('mouseReleased', to, { button: 'left', buttons: 0, clickCount: 1 });
      await send('DOM.disable', {}, page);
      clicks++;
      if (focused && focused.objectId) {
        await send('Runtime.callFunctionOn', { objectId: focused.objectId, functionDeclaration: REFOCUS }, page);
        await send('Runtime.releaseObject', { objectId: focused.objectId }, page);
      }
      log(`clicked the challenge checkbox (${clicks})`);
      if (!still) { log('the challenge checkbox was covered during the press'); return { clicks, why: 'covered' }; }
    }
    return { clicks, why: 'timed out' };
  }
}

module.exports = { watch, path, readWidget, FRAME };
