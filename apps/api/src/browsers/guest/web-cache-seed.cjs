// The warm web cache's seed (image.ts WEB_CACHE_SEED, flags.browser_web_cache): run by the capture
// builder's hold against the warm-up Chromium (its throwaway profile, never a customer's), before the
// image is taken. It drives that Chromium over its own DevTools port through a fixed list of public
// pages (image.ts WEB_CACHE_SEED_URLS), each pass in order, until the passes or the time are spent, so
// the profile's HTTP disk cache and V8 code cache hold those sites' static assets. The pass after a
// script's first load is the one that makes its code cache (Chromium keeps compiled code for a script
// it has run before), so the list is walked more than once.
//
//   node web-cache-seed.js <devtools port> <budget seconds> <passes> <url>...
//
// What it keeps, and what it never does. Every request of the tab is paused before it is sent (Fetch,
// request stage), and decided by its type:
// - A stylesheet, script, font or image goes on as it was: Chromium's network stack fetches it and
//   keeps it in its cache as any browser would. These are the cache's only entries.
// - A page (a document, a frame's included) never reaches Chromium's network stack, so never its
//   cache: this script fetches it itself (no cookie, redirects handed to Chromium to follow) and gives
//   it to Chromium as the answer, with no validator, no Set-Cookie and Cache-Control: no-store. Pausing
//   it at the response stage instead would not do: the cache sits below DevTools' interception and
//   stores the answer before the response stage sees it (measured, Chrome for Testing 155: a page whose
//   answer was rewritten there was in the cache with its own headers).
// - Everything else (XHR and fetch answers, beacons, media, prefetches, manifests) is refused
//   (BlockedByClient): no API answer and no beacon leaves or is kept.
// - No cookie, storage, login or form: it only navigates. Chromium never writes a Set-Cookie header
//   into its cache, and the supervisor keeps the cache directories alone (Cache, Code Cache); the
//   rest of the profile is deleted with it.
// - The user agent is the browser's own with "HeadlessChrome" read as "Chrome", so a site serves the
//   assets a desktop Chrome gets, not a bot page's.
// - It ends with Browser.close, so Chromium writes its cache index and the code cache whole.
//
// Prints one JSON line: pages visited, pages that loaded, pages fetched here, assets let through,
// requests refused, and the time taken. Exits 0 when at least one page loaded, 1 otherwise or when
// the interception could not be turned on (the supervisor then keeps no seed: a browser of an org with
// the warm cache starts with an empty cache, as without it), 2 when Chromium never answered.

'use strict';
const STATIC = new Set(['Stylesheet', 'Script', 'Font', 'Image']);
/** Headers of a page's answer that are not handed to Chromium: the ones that would let it keep or
 *  revalidate the page, set a cookie, or describe a body this fetch already decoded. */
const DROPPED = /^(cache-control|expires|etag|last-modified|age|pragma|set-cookie|set-cookie2|content-encoding|content-length|transfer-encoding|connection|keep-alive)$/i;
/** Per page: the load event, at most LOAD_MS; then QUIET_MS with no new request (pages load modules after
 *  their load event; a beacon or a long poll may never finish, so only new requests count), at most
 *  SETTLE_MS more. A page's own fetch here gives up after PAGE_MS. */
const LOAD_MS = 15000, QUIET_MS = 1000, SETTLE_MS = 5000, PAGE_MS = 15000;

const [port, budgetS, passes, ...urls] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const end = Date.now() + Number(budgetS) * 1000;

(async () => {
  let v = null;
  for (let i = 0; i < 100 && !v; i++) {
    try { v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await sleep(100); }
  }
  if (!v) { console.log(JSON.stringify({ err: 'no DevTools' })); process.exit(2); }
  const ws = new WebSocket(v.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error('DevTools socket')); });
  let id = 0;
  const pend = new Map(), on = new Map();
  ws.onmessage = (m) => {
    const x = JSON.parse(m.data);
    if (x.id && pend.has(x.id)) { pend.get(x.id)(x); pend.delete(x.id); } else if (x.method) for (const f of on.get(x.method) || []) f(x.params, x.sessionId);
  };
  ws.onclose = () => { for (const r of pend.values()) r({ error: { message: 'closed' } }); pend.clear(); };
  const call = (method, params = {}, sessionId) => new Promise((r) => {
    const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const listen = (m, f) => on.set(m, [...(on.get(m) || []), f]);
  const close = (code, out) => {
    ws.send(JSON.stringify({ id: ++id, method: 'Browser.close' }));
    console.log(JSON.stringify(out));
    setTimeout(() => process.exit(code), 200);
  };

  const ua = String(v['User-Agent'] || '').replace('HeadlessChrome', 'Chrome');
  const t = ((await call('Target.createTarget', { url: 'about:blank' })).result || {}).targetId;
  const s = ((await call('Target.attachToTarget', { targetId: t, flatten: true })).result || {}).sessionId;
  if (!s) return close(1, { err: 'no page session' });
  let last = Date.now(), loaded = false, pages = 0, assets = 0, refused = 0;
  /** A page (a document request): fetched here, never by Chromium's network stack, and given to
   *  Chromium uncacheable. A redirect is handed over as it came, so Chromium follows it (and that
   *  request is paused again). Anything that goes wrong fails the request, as a dead site would. */
  const page = async (p, sid) => {
    try {
      const r = await fetch(p.request.url, { redirect: 'manual', signal: AbortSignal.timeout(PAGE_MS), headers: {
        'User-Agent': ua, Accept: p.request.headers.Accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9' } });
      const body = Buffer.from(await r.arrayBuffer());
      const responseHeaders = [];
      r.headers.forEach((value, name) => { if (!DROPPED.test(name)) responseHeaders.push({ name, value }); });
      responseHeaders.push({ name: 'Cache-Control', value: 'no-store' });
      pages++;
      await call('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: r.status, responseHeaders, body: body.toString('base64') }, sid);
    } catch {
      await call('Fetch.failRequest', { requestId: p.requestId, errorReason: 'Failed' }, sid);
    }
  };
  listen('Fetch.requestPaused', (p, sid) => {
    if (STATIC.has(p.resourceType)) { assets++; call('Fetch.continueRequest', { requestId: p.requestId }, sid); return; }
    if (p.resourceType === 'Document' && p.request && p.request.method === 'GET') { page(p, sid); return; }
    refused++;
    call('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }, sid);
  });
  listen('Network.requestWillBeSent', () => { last = Date.now(); });
  listen('Page.loadEventFired', () => { loaded = true; });
  await call('Page.enable', {}, s);
  await call('Network.enable', {}, s);
  if (ua) await call('Network.setUserAgentOverride', { userAgent: ua }, s);
  // Every request, before it is sent. Without it nothing is walked: an unfiltered walk would cache pages.
  const f = await call('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, s);
  if (!f || f.error) return close(1, { err: `Fetch.enable: ${JSON.stringify(f && f.error)}` });

  const t0 = Date.now();
  let visited = 0, ok = 0;
  outer: for (let pass = 0; pass < Number(passes); pass++) {
    for (const url of urls) {
      if (Date.now() >= end) break outer;
      loaded = false; visited++;
      const n = await call('Page.navigate', { url }, s);
      if (n.error || (n.result && n.result.errorText)) continue;
      const loadBy = Math.min(end, Date.now() + LOAD_MS);
      while (!loaded && Date.now() < loadBy) await sleep(50);
      if (loaded) ok++;
      const settleBy = Math.min(end, Date.now() + SETTLE_MS);
      while (Date.now() < settleBy && Date.now() - last < QUIET_MS) await sleep(50);
    }
  }
  await call('Page.navigate', { url: 'about:blank' }, s);
  await call('Fetch.disable', {}, s);
  close(ok > 0 ? 0 : 1, { visited, loaded: ok, pages, assets, refused, ms: Date.now() - t0 });
})().catch((e) => { console.log(JSON.stringify({ err: String((e && e.message) || e) })); process.exit(1); });
