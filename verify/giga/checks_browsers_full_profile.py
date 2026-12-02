"""Full browser profiles: the whole Chromium profile directory, saved as sealed versions.

`browsers.full_profile` signs in on one browser the way a web app does (a cookie, localStorage and
an IndexedDB record on one origin), saves the browser into a full profile, starts a second browser
from that profile, and reads all three back there. The page is served inside the guest by CDP's
Fetch domain, so nothing leaves the guest and no site is needed. It then checks what a user sees
around it: the save restarted Chromium and says so, the version list, the archive download (a
zstd stream of the size and digest the profile reports), a rollback refused for a version that is
not kept, a gzip upload refused as archive_invalid, and the profile gone after delete.
"""
import hashlib
import json
import os

from checks_browsers import _create_running, browsers_on, failure_metric
from core import Fail, check

ORIGIN = "https://full-profile.giga.example"

# node -e <this> set|get <origin>: drives Chromium's own DevTools port (127.0.0.1:9222) in the guest.
_DRIVER = r"""
const [mode, origin] = process.argv.slice(1);
const SET = `(async () => {
  document.cookie = 'giga_sid=s-full; max-age=31536000; path=/; secure; samesite=lax';
  localStorage.setItem('giga_ls', 'l-full');
  const db = await new Promise((ok, no) => { const r = indexedDB.open('giga', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  await new Promise((ok, no) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put('t-full', 'token'); tx.oncomplete = ok; tx.onerror = () => no(tx.error); });
  db.close();
  return 'stored';
})()`;
const GET = `(async () => {
  const idb = await new Promise((ok) => { const r = indexedDB.open('giga'); r.onupgradeneeded = () => r.transaction.abort(); r.onerror = () => ok(null);
    r.onsuccess = () => { const db = r.result; if (!db.objectStoreNames.contains('kv')) { db.close(); return ok(null); }
      const g = db.transaction('kv').objectStore('kv').get('token'); g.onsuccess = () => { db.close(); ok(g.result ?? null); }; g.onerror = () => ok(null); }; });
  return { cookie: document.cookie, localStorage: localStorage.getItem('giga_ls'), indexedDB: idb };
})()`;
(async () => {
  const v = await (await fetch('http://127.0.0.1:9222/json/version')).json();
  const ws = new WebSocket(v.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pend = new Map(); let onEvent = () => {};
  ws.onmessage = (m) => { const x = JSON.parse(m.data); if (x.id && pend.has(x.id)) { pend.get(x.id)(x); pend.delete(x.id); } else onEvent(x); };
  const send = (method, params = {}, sessionId) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank' });
  const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true });
  let loaded; const page = Buffer.from('<!doctype html><p>giga</p>').toString('base64');
  onEvent = (m) => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Fetch.requestPaused') send('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body: page }, sessionId);
    if (m.method === 'Page.loadEventFired' && loaded) loaded();
  };
  await send('Page.enable', {}, sessionId);
  await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
  const done = new Promise((r) => { loaded = r; setTimeout(r, 15000); });
  await send('Page.navigate', { url: origin + '/' }, sessionId);
  await done;
  const r = await send('Runtime.evaluate', { expression: mode === 'set' ? SET : GET, awaitPromise: true, returnByValue: true }, sessionId);
  console.log(JSON.stringify(r.result && r.result.result ? r.result.result.value : r));
  await send('Target.closeTarget', { targetId });
  process.exit(0);
})().catch((e) => { console.log(JSON.stringify({ error: String(e) })); process.exit(1); });
"""


def _drive(ctx, sid, mode):
    out, _, _ = ctx.exec(sid, ["node", "-e", _DRIVER, mode, ORIGIN], timeout_ms=45000)
    try:
        return json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        raise Fail(f"the page driver ({mode}) answered {out[-200:]!r}")


@check("browsers.full_profile", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_full_profile(ctx):
    """A sign-in kept in a cookie, localStorage and IndexedDB survives a full profile from one browser into a new one."""
    with browsers_on(ctx), failure_metric(ctx):
        _full_profile(ctx)


def _full_profile(ctx):
    tag = os.urandom(4).hex()
    pid = None
    made = []
    try:
        code, p, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-{tag}-full", "format": "full"})
        if code != 201 or not isinstance(p, dict) or p.get("format") != "full" or p.get("archive") is not None:
            raise Fail(f"create a full profile -> {code}: {str(p)[:200]}")
        pid = p["id"]

        bid, sid, _ = _create_running(ctx)
        made.append(bid)
        if _drive(ctx, sid, "set") != "stored":
            raise Fail("the page could not store its sign-in")

        code, saved, ms = ctx.req("POST", f"/v1/browsers/{bid}/save-profile", {"profile_id": pid, "format": "full"}, timeout=240)
        if code != 200 or not isinstance(saved, dict) or (saved.get("archive") or {}).get("version") != 1 or saved.get("chromium_restarted") is not True:
            raise Fail(f"save-profile format full -> {code}: {str(saved)[:200]}")
        ctx.time("browser_save_full_profile", ms)
        archive = saved["archive"]
        ctx.metric("full_profile_archive_bytes", archive.get("bytes"))
        if "s-full" in json.dumps(saved) or "t-full" in json.dumps(saved):
            raise Fail("a save answer carries a stored value")
        # The saved browser still runs after its Chromium restarted, and is still signed in.
        if _drive(ctx, sid, "get").get("indexedDB") != "t-full":
            raise Fail("the saved browser lost its IndexedDB record across the restart")

        code, b2, ms = ctx.req("POST", "/v1/browsers", {"name": f"giga-{tag}-loaded", "profile_id": pid}, timeout=240, retry_503=False)
        if code != 201 or not isinstance(b2, dict) or b2.get("status") != "running":
            raise Fail(f"create from the full profile -> {code}: {str(b2)[:200]}")
        made.append(b2["id"])
        if b2.get("sandbox_id"):
            ctx.adopt(b2["sandbox_id"])
        ctx.time("browser_create_from_full_profile", ms)
        got = _drive(ctx, b2["sandbox_id"], "get")
        want = {"cookie": "giga_sid=s-full", "localStorage": "l-full", "indexedDB": "t-full"}
        if got != want:
            raise Fail(f"the new browser read back {got}, want {want}")

        code, v, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}/versions")
        if code != 200 or v.get("current") != 1 or [x.get("version") for x in v.get("versions", [])] != [1]:
            raise Fail(f"versions -> {code}: {str(v)[:200]}")
        code, raw, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}/archive", raw=True, timeout=120)
        if code != 200 or not isinstance(raw, (bytes, bytearray)) or raw[:4] != b"\x28\xb5\x2f\xfd":
            raise Fail(f"archive download -> {code}: not a zstd stream")
        if len(raw) != archive["bytes"] or hashlib.sha256(raw).hexdigest() != archive["sha256"]:
            raise Fail(f"the archive download is {len(raw)} bytes, the profile says {archive['bytes']}")
        code, r, _ = ctx.req("POST", f"/v1/browsers/profiles/{pid}/rollback", {"version": 7})
        if code != 404:
            raise Fail(f"rollback to a version not kept -> {code}: {str(r)[:160]}")
        code, r, _ = ctx.req("PUT", f"/v1/browsers/profiles/{pid}/archive", data=b"\x1f\x8b\x08\x00not a profile",
                             headers={"Content-Type": "application/zstd"})
        if code != 400 or not isinstance(r, dict) or r.get("code") != "archive_invalid":
            raise Fail(f"a gzip upload -> {code}: {str(r)[:160]}")
    finally:
        for b in made:
            ctx.req("DELETE", f"/v1/browsers/{b}", timeout=120)
        if pid:
            ctx.req("DELETE", f"/v1/browsers/profiles/{pid}")
    code, _, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}")
    if code != 404:
        raise Fail(f"a deleted profile still reads ({code})")
