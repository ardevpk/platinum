"""Live browser images (apps/api/src/browsers/liveImage.ts, image.ts LIVE_SH), end to end.

A live template's memory image holds a running Chromium and CDP proxy, so a create resumes them
instead of starting them. Two checks:

- browsers.live_image_randomness: the gate the flag waits for on a CPU vendor other than Intel.
  Sandboxes are made straight from each class's live template with a browser's own env and the
  self-test switch (PT_BROWSER_LIVE_SELFTEST: the live Chromium serves whatever the vendor), until
  CLONES of them restored one image (their kernel boot_id, which the builder reads before the
  capture, matches). In each, from inside the guest: a new tab's target id (the browser process), its
  crypto.getRandomValues, Math.random and randomUUID and the first tab's (renderers, killed and
  started again at every restore), and two TLS ClientHello randoms and key shares (the network
  service, likewise). No value may repeat between clones. The image's profile must hold no UMA client
  id and have sign-in off, and a Chromium started again in a clone must make profile identifiers of
  its own. A pass is recorded for the guest's CPU vendor and the class's recipe in
  browsers.live_image_rng_proof, which lets browsers.live_image take effect on that vendor; a
  repeat removes the record and fails.
- browsers.live_image: what a user gets with the flag on for their org (the org's override, put back
  after): a default create resumes the live image (its guest says so), the first tab is there before
  the client is let through, and the page reads the browser's own user agent, timezone and screen; a
  create outside every class (another locale) takes the regular template. On hosts whose CPU vendor
  has no proof for the recipe (and is not Intel), every create takes the regular template: that is
  asserted instead. Its create and first CDP answer are timed beside a regular create's.

Both need the target's operator credential (meta.admin_key_file).
"""
import base64
import hashlib
import json
import os
import time

from checks_browsers import _Cdp, _operator_key, _resolves, browsers_on, failure_metric
from core import Fail, Skip, check

CLASSES = ("us-en-bare", "us-en-managed")
MANAGED_FLAGS = "--webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic"
CLONES = 3                 # clones of one image compared, per class
MAX_CREATES = 10           # per class: sandboxes land on any host, and each host captures its own image
CREATE_TIMEOUT_S = 240
RELEASE_WAIT_S = 20        # a restored guest's release and identity, from inside it
PROOF_KEY = "browsers.live_image_rng_proof"
OVERRIDE = "browserLiveImage"
SETTLE_S = 25              # app_config refreshes every 20 s on every control-plane node
LIVE_WAIT_S = 600          # a new live template is used once a host's seed baker captured it
TIMED = 3                  # creates timed per arm

# Inside a clone, once released: what its Chromium draws at random, read on its own DevTools port.
_RNG_JS = r"""
const http = require('http'), net = require('net'), fs = require('fs');
const get = (p) => new Promise((r) => { http.get('http://127.0.0.1:9222' + p, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => { try { r(JSON.parse(b)); } catch { r(null); } }); }).on('error', () => r(null)); });
const hellos = [];
// A page on 127.0.0.1 (a secure context: crypto.randomUUID is there, not on about:blank).
const page = http.createServer((q, r) => r.end('<title>rng</title>'));
// The ClientHello's random, and its first key share that is not GREASE (the first 32 bytes of it).
function parse(h) {
  const out = { random: h.slice(11, 43).toString('hex'), share: null };
  try {
    let o = 43; o += 1 + h[o]; o += 2 + h.readUInt16BE(o); o += 1 + h[o];
    const end = o + 2 + h.readUInt16BE(o); o += 2;
    while (o + 4 <= end) {
      const type = h.readUInt16BE(o), len = h.readUInt16BE(o + 2), body = h.slice(o + 4, o + 4 + len);
      if (type === 0x33) for (let i = 2; i + 4 <= body.length;) {
        const g = body.readUInt16BE(i), n = body.readUInt16BE(i + 2);
        if ((g & 0x0f0f) !== 0x0a0a && n >= 32) { out.share = body.slice(i + 4, i + 4 + 32).toString('hex'); break; }
        i += 4 + n;
      }
      o += 4 + len;
    }
  } catch {}
  return out;
}
const srv = net.createServer((s) => { let buf = Buffer.alloc(0); s.on('data', (d) => { buf = Buffer.concat([buf, d]); if (buf.length >= 200 && !s.done) { s.done = 1; hellos.push(buf); s.destroy(); } }); s.on('error', () => {}); });
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
(async () => {
  await new Promise((r) => srv.listen(18443, '127.0.0.1', r));
  await new Promise((r) => page.listen(18080, '127.0.0.1', r));
  const v = await get('/json/version');
  const ws = new WebSocket(v.webSocketDebuggerUrl); let id = 0; const pend = new Map();
  const send = (method, params = {}, sessionId) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) })); });
  ws.onmessage = (m) => { const x = JSON.parse(m.data); if (x.id) { const r = pend.get(x.id); if (r) { pend.delete(x.id); r(x.error ? { error: x.error } : x.result); } } };
  await new Promise((r) => (ws.onopen = r));
  const out = {};
  const pages = (await send('Target.getTargets')).targetInfos.filter((t) => t.type === 'page');
  out.pages = pages.length;
  const ev = async (s, e) => (await send('Runtime.evaluate', { expression: e, returnByValue: true }, s)).result?.value;
  const R = 'Array.from(crypto.getRandomValues(new Uint8Array(16))).map(b=>b.toString(16).padStart(2,"0")).join("")';
  if (pages[0]) {
    const a0 = await send('Target.attachToTarget', { targetId: pages[0].targetId, flatten: true });
    out.firstTab = await ev(a0.sessionId, R + '+"|"+Math.random().toFixed(15)');
  }
  const c = await send('Target.createTarget', { url: 'about:blank' });
  out.newTarget = c.targetId;
  const a = await send('Target.attachToTarget', { targetId: c.targetId, flatten: true });
  await send('Page.enable', {}, a.sessionId);
  await send('Page.navigate', { url: 'http://127.0.0.1:18080/' }, a.sessionId);
  for (let i = 0; i < 50 && (await ev(a.sessionId, 'document.title')) !== 'rng'; i++) await new Promise((r) => setTimeout(r, 100));
  out.rand = await ev(a.sessionId, R);
  out.math = await ev(a.sessionId, '[Math.random(),Math.random()].map(x=>x.toFixed(15)).join(",")');
  out.uuid = await ev(a.sessionId, 'crypto.randomUUID()');
  await send('Page.navigate', { url: 'https://127.0.0.1:18443/a' }, a.sessionId);
  await new Promise((r) => setTimeout(r, 800));
  await send('Page.navigate', { url: 'https://localhost:18443/b' }, a.sessionId);
  await new Promise((r) => setTimeout(r, 800));
  out.hellos = hellos.map(parse);
  const P = '/var/lib/platinum-browser/profile', ls = read(P + '/Local State') || {}, pr = read(P + '/Default/Preferences') || {}, u = ls.user_experience_metrics || {};
  out.profile = { client: u.client_id2 || null, entropy: u.limited_entropy_randomization_source || null, guid: pr.enterprise_profile_guid || null,
    device: ((pr.google || {}).services || {}).signin_scoped_device_id || null, signin: (pr.signin || {}).allowed };
  console.log(JSON.stringify(out));
  process.exit(0);
})().catch((e) => { console.log(JSON.stringify({ error: String(e) })); process.exit(0); });
"""

# The guest's own facts: whether it restored a live image and what it decided, its vendor and boot id.
_GUEST = ("for i in $(seq 1 %d); do grep -q 'identity applied\\|restored from a live image: restart\\|restored from the template image' /var/log/pt-app.log && break; sleep 0.25; done; "
          "printf 'mode=%%s\\n' \"$(cat /run/pt-browser/live-mode 2>/dev/null)\"; "
          "sed -n 's/^vendor_id[[:space:]]*:[[:space:]]*/vendor=/p' /proc/cpuinfo | head -n 1; "
          "printf 'boot=%%s\\n' \"$(cat /proc/sys/kernel/random/boot_id)\"; "
          "grep -a 'restored from a live image\\|live image' /var/log/pt-app.log | tail -n 3 | sed 's/^/log=/'") % (RELEASE_WAIT_S * 4)


def _as(key):
    return {"Authorization": f"Bearer {key}"}


def _kv(out):
    d, logs = {}, []
    for line in out.splitlines():
        k, _, v = line.partition("=")
        if k == "log":
            logs.append(v)
        elif k:
            d[k] = v.strip()
    d["log"] = logs
    return d


def env_sum(env):
    """START=2 and SUM as the browser service sends them (service.ts withEnvSum): the sha256 of the
    PT_BROWSER_ lines but SUM, KEY=VALUE, sorted bytewise, each ending in a newline."""
    out = {k: v for k, v in env.items() if k != "PT_BROWSER_SUM"}
    out["PT_BROWSER_START"] = "2"
    lines = sorted((f"{k}={v}" for k, v in out.items() if k.startswith("PT_BROWSER_")), key=lambda s: s.encode())
    out["PT_BROWSER_SUM"] = hashlib.sha256("".join(l + "\n" for l in lines).encode()).hexdigest()
    return out


def clone_env(browser_env, cls):
    """A browser's env (its /etc/pt-env PT_BROWSER_ lines) for a sandbox made straight from a live
    template of `cls`: chosen, the self-test switch, and the class's proxy switches or none."""
    env = {k: v for k, v in browser_env.items() if k.startswith("PT_BROWSER_") and k not in ("PT_BROWSER_SUM", "PT_BROWSER_LAUNCH_FLAGS")}
    env.update({"PT_BROWSER_LIVE": "1", "PT_BROWSER_LIVE_SELFTEST": "1", "PT_BROWSER_LIVE_VENDORS": "", "PT_BROWSER_LIVE_MAX_AGE_S": "86400"})
    if cls == "us-en-managed":
        env["PT_BROWSER_LAUNCH_FLAGS"] = MANAGED_FLAGS
    return env_sum(env)


def repeats(clones):
    """Every value two clones of one image share, by what it is: {} when none repeats."""
    def vals(c):
        hs = c.get("hellos") or []
        return {
            "new tab target id": [c.get("newTarget")], "getRandomValues": [c.get("rand")], "Math.random": [c.get("math")],
            "randomUUID": [c.get("uuid")], "first tab": [c.get("firstTab")],
            "TLS ClientHello random": [h.get("random") for h in hs], "TLS key share": [h.get("share") for h in hs],
        }
    seen, out = {}, {}
    for i, c in enumerate(clones):
        for what, vs in vals(c).items():
            for v in vs:
                if not v:
                    continue
                if (what, v) in seen and seen[(what, v)] != i:
                    out.setdefault(what, []).append(v[:24])
                seen.setdefault((what, v), i)
    return out


def missing(clones):
    """What a clone did not draw at all (a value a comparison would otherwise pass by being absent)."""
    out = []
    for i, c in enumerate(clones):
        for k in ("newTarget", "rand", "math", "uuid", "firstTab"):
            if not c.get(k):
                out.append(f"clone {i}: {k}")
        if len(c.get("hellos") or []) < 2:
            out.append(f"clone {i}: {len(c.get('hellos') or [])} TLS ClientHellos")
    return out


def _config_value(ctx, admin, key):
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    row = next((r for r in b.get("config") or [] if isinstance(r, dict) and r.get("key") == key), None)
    if row is None:
        raise Skip(f"{key} is not a config key on this API: it has no live browser images")
    return row.get("value")


def _put_proof(ctx, admin, vendor, recipe, entry):
    """Records (entry) or removes (None) one vendor's proof for one recipe, keeping every other."""
    proof = _config_value(ctx, admin, PROOF_KEY)
    proof = dict(proof) if isinstance(proof, dict) else {}
    mine = dict(proof.get(vendor) or {})
    if entry is None:
        if recipe not in mine:
            return
        mine.pop(recipe)
    else:
        mine[recipe] = entry
    if mine:
        proof[vendor] = mine
    else:
        proof.pop(vendor, None)
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{PROOF_KEY}", {"value": proof}, retry_503=False, headers=_as(admin))
    if code != 200:
        raise Fail(f"PUT /internal/admin/config/{PROOF_KEY} -> {code}: {str(b)[:200]}")


def _live_template(ctx, admin, cls):
    code, b, _ = ctx.req("POST", "/v1/browsers/template", {"live": cls}, retry_503=False, headers=_as(admin))
    if code == 400:
        raise Skip(f"POST /v1/browsers/template {{live}} -> 400: this API has no live browser images ({str(b)[:120]})")
    if code >= 300 or not isinstance(b, dict) or not b.get("id") or not b.get("recipe"):
        raise Fail(f"POST /v1/browsers/template {{live: {cls}}} -> {code}: {str(b)[:200]}")
    return b


def _browser_env(ctx, b):
    out, _, _ = ctx.exec(b["sandbox_id"], "grep '^PT_BROWSER_' /etc/pt-env", check_rc=False)
    env = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
    if not env.get("PT_BROWSER_FP"):
        raise Fail(f"the browser's env has no fingerprint: {sorted(env)}")
    return env


def _create_browser(ctx, body, what):
    ctx.reserve()
    t0 = time.monotonic()
    code, b, _ = ctx.req("POST", "/v1/browsers", body, timeout=CREATE_TIMEOUT_S, retry_503=False)
    ms = round((time.monotonic() - t0) * 1000)
    if isinstance(b, dict) and b.get("sandbox_id"):
        ctx.adopt(b["sandbox_id"])
    if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
        raise Fail(f"{what} -> {code}: {str(b)[:200]}")
    return b, ms


def _delete_browser(ctx, bid):
    if bid:
        ctx.req("DELETE", f"/v1/browsers/{bid}", retry_503=False)


def _clone(ctx, tpl_id, env):
    """A sandbox made straight from the live template: (sandbox id, how it came up)."""
    ctx.reserve()
    code, b, _ = ctx.req("POST", "/v1/sandboxes", {"template": tpl_id, "envVars": env, "expose": [{"port": 3000, "public": False}],
                                                    "auto_stop_minutes": 15, "wait": True, "cpu": 2, "ram_mb": 2048, "disk_gb": 10},
                         timeout=CREATE_TIMEOUT_S, retry_503=False)
    sid = b.get("id") if isinstance(b, dict) else None
    if sid:
        ctx.adopt(sid)
    if code >= 300 or not sid:
        raise Fail(f"sandbox from the live template -> {code}: {str(b)[:200]}")
    return sid, b.get("via")


def _rng(ctx, sid):
    js = base64.b64encode(_RNG_JS.encode()).decode()
    out, _, _ = ctx.exec(sid, f"echo {js} | base64 -d >/tmp/pt-rng.js && node /tmp/pt-rng.js", check_rc=False, timeout_ms=60000)
    try:
        r = json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        raise Fail(f"the randomness probe gave no answer: {out[:200]!r}")
    if r.get("error"):
        raise Fail(f"the randomness probe failed in the guest: {r['error'][:200]}")
    return r


@check("browsers.live_image_randomness", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_live_image_randomness(ctx):
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target (meta.admin_key_file)")
    with browsers_on(ctx), failure_metric(ctx):
        _config_value(ctx, admin, PROOF_KEY)  # Skips on an API without live images
        b, _ = _create_browser(ctx, {"name": f"giga-live-rng-{os.urandom(3).hex()}"}, "a regular create (its env)")
        try:
            base = _browser_env(ctx, b)
        finally:
            _delete_browser(ctx, b["id"])
        results = {}
        for cls in CLASSES:
            results[cls] = _prove_class(ctx, admin, cls, base)
        ctx.metric("live_rng", results)


def _prove_class(ctx, admin, cls, base):
    tpl = _live_template(ctx, admin, cls)
    env = clone_env(base, cls)
    groups, tries, vendor, boot = {}, [], None, None
    made = []
    try:
        group = None
        for _ in range(MAX_CREATES):
            sid, via = _clone(ctx, tpl["id"], env)
            made.append(sid)
            if via != "restore":
                # A cold boot (no host held the image yet): a regular start, nothing to compare.
                tries.append([via, "-"])
                continue
            g = _kv(ctx.exec(sid, _GUEST, check_rc=False, timeout_ms=(RELEASE_WAIT_S + 10) * 1000)[0])
            tries.append([via, g.get("mode") or "-"])
            vendor = vendor or g.get("vendor")
            if g.get("mode") != "live":
                raise Fail(f"{cls}: a self-test clone did not serve its live Chromium (mode {g.get('mode')!r}): {g.get('log')}")
            groups.setdefault(g.get("boot"), []).append(sid)
            if len(groups[g.get("boot")]) >= CLONES:
                boot, group = g.get("boot"), groups[g.get("boot")]
                break
        if not group:
            raise Fail(f"{cls}: no {CLONES} clones of one image in {len(tries)} creates ([via, mode]: {tries}; "
                       f"per image: {sorted(len(v) for v in groups.values())}): the live template {tpl['name']} is not captured on enough hosts yet")
        clones = [_rng(ctx, sid) for sid in group]
        gaps, rep = missing(clones), repeats(clones)
        bad = []
        for i, c in enumerate(clones):
            p = c.get("profile") or {}
            if p.get("client"):
                bad.append(f"clone {i} holds a UMA client id")
            if p.get("signin") is not False:
                bad.append(f"clone {i} has browser sign-in {p.get('signin')!r} (wanted off)")
        # A Chromium started again in a clone makes profile identifiers of its own.
        image = clones[0].get("profile") or {}
        ctx.exec(group[0], "for d in /proc/[0-9]*; do n=; read -r n <$d/comm 2>/dev/null; case $n in chromium) "
                           "case \"$(tr '\\0' ' ' <$d/cmdline)\" in *--type=*) ;; *) kill -9 ${d#/proc/};; esac;; esac; done; "
                           "for i in $(seq 1 60); do sleep 0.5; curl -sf -m 1 http://127.0.0.1:9222/json/version >/dev/null && break; done; sleep 4",
                 check_rc=False, timeout_ms=60000)
        # Chromium writes Local State and Preferences about 10 s after a change.
        ctx.exec(group[0], "sleep 12", check_rc=False, timeout_ms=30000)
        again = (_rng(ctx, group[0]).get("profile") or {})
        for k in ("guid", "device", "entropy"):
            if not again.get(k) or again.get(k) == image.get(k):
                bad.append(f"a restarted Chromium's {k} is {str(again.get(k))[:12]!r}, the image's {str(image.get(k))[:12]!r}")
        if gaps or rep or bad:
            if rep and vendor:
                _put_proof(ctx, admin, vendor, tpl["recipe"], None)
            raise Fail(f"{cls} on {vendor}: " + "; ".join(
                [f"repeated across {CLONES} clones of one image: {rep}" if rep else "", f"not drawn: {gaps}" if gaps else "", "; ".join(bad)]).strip("; "))
        if not vendor:
            raise Fail(f"{cls}: the guest names no CPU vendor; nothing recorded")
        _put_proof(ctx, admin, vendor, tpl["recipe"], {
            "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "clones": len(clones), "boot_id": boot,
            "template": tpl["name"], "check": "browsers.live_image_randomness",
        })
        ctx.note(f"{cls}: {len(clones)} clones of one image on {vendor} drew no repeated value; proof recorded for {tpl['recipe']}")
        return {"vendor": vendor, "recipe": tpl["recipe"], "creates": tries, "clones": len(clones)}
    finally:
        for sid in made:
            ctx.req("DELETE", f"/v1/sandboxes/{sid}", retry_503=False)


@check("browsers.live_image", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_live_image(ctx):
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target (meta.admin_key_file)")
    with browsers_on(ctx), failure_metric(ctx):
        proof = _config_value(ctx, admin, PROOF_KEY)  # Skips on an API without live images
        code, me, _ = ctx.req("GET", "/v1/me")
        org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
        if not org:
            raise Fail(f"GET /v1/me -> {code}: no orgId")
        tpl = _live_template(ctx, admin, "us-en-bare")
        code, res, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", {"set": {OVERRIDE: True}}, retry_503=False, headers=_as(admin))
        if code != 200 or not isinstance(res, dict):
            raise Fail(f"PATCH /internal/admin/org-overrides/{org} {OVERRIDE} -> {code}: {str(res)[:200]}")
        old = (res.get("old") or {}).get(OVERRIDE) if isinstance(res.get("old"), dict) else None
        try:
            time.sleep(SETTLE_S)
            _live_e2e(ctx, tpl, proof)
        finally:
            body = {"set": {OVERRIDE: old}} if isinstance(old, bool) else {"unset": [OVERRIDE]}
            ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", body, retry_503=False, headers=_as(admin))


def _guest_of(ctx, b):
    return _kv(ctx.exec(b["sandbox_id"], _GUEST, check_rc=False, timeout_ms=(RELEASE_WAIT_S + 10) * 1000)[0])


def _first_cdp_ms(url):
    t0 = time.monotonic()
    cdp = _Cdp(url)
    try:
        if cdp.call("Browser.getVersion") is None:
            raise Fail("Browser.getVersion got no answer")
        return round((time.monotonic() - t0) * 1000), cdp
    except Exception:
        cdp.close()
        raise


def _live_e2e(ctx, tpl, proof):
    bids = []
    try:
        # A regular create first: its guest names the CPU vendor, and it is the arm timed beside.
        reg, reg_ms = _create_browser(ctx, {"name": "giga-live-off", "fingerprint": {"locale": "fr-FR"}}, "an out-of-class create")
        bids.append(reg["id"])
        g = _guest_of(ctx, reg)
        vendor = g.get("vendor")
        if any("restored from a live image" in l for l in g["log"]):
            raise Fail(f"a create outside every class (locale fr-FR) restored a live image: {g['log']}")
        proven = vendor == "GenuineIntel" or bool(((proof or {}).get(vendor) or {}).get(tpl["recipe"]))
        if not proven:
            # The gate: this vendor has no proof for the recipe, so no create may take the live image.
            b, _ = _create_browser(ctx, {"name": "giga-live-gated"}, "a default create on an unproven vendor")
            bids.append(b["id"])
            gg = _guest_of(ctx, b)
            if any("restored from a live image" in l for l in gg["log"]):
                raise Fail(f"browsers.live_image took effect on {vendor} with no proof for {tpl['recipe']}: {gg['log']}")
            ctx.note(f"hosts are {vendor} with no randomness proof for {tpl['recipe']}: every create took the regular template, as it must")
            ctx.metric("live_image_gated_vendor", vendor)
            return
        if not _resolves(reg.get("cdp_url") or ""):
            raise Skip("the browser's preview host does not resolve from this runner")
        # Until a host holds the new live image (the seed baker's capture), creates take the regular template.
        end = time.monotonic() + LIVE_WAIT_S
        live = None
        waited = 0
        while live is None:
            b, ms = _create_browser(ctx, {"name": "giga-live-on"}, "a default create with live images on")
            bids.append(b["id"])
            gl = _guest_of(ctx, b)
            if any("restored from a live image: live" in l for l in gl["log"]):
                live = (b, ms, gl)
                break
            if any("restored from a live image: restart" in l for l in gl["log"]):
                raise Fail(f"a default create restored a live image but restarted its Chromium: {gl['log']}")
            _delete_browser(ctx, b["id"])
            if time.monotonic() > end:
                raise Fail(f"no default create took the live image within {LIVE_WAIT_S} s ({tpl['name']}, baked {tpl.get('created_at')})")
            waited += 20
            time.sleep(20)
        ctx.metric("live_image_wait_s", waited)
        b, ms, gl = live
        fp = json.loads(base64.b64decode(_browser_env(ctx, b)["PT_BROWSER_FP"]))
        first_ms, cdp = _first_cdp_ms(b["cdp_url"])
        try:
            pages = [t for t in (cdp.call("Target.getTargets") or {}).get("targetInfos", []) if t.get("type") == "page"]
            if len(pages) != 1:
                raise Fail(f"the live browser had {len(pages)} pages when its client got through (wanted its one first tab)")
            ses = (cdp.call("Target.attachToTarget", {"targetId": pages[0]["targetId"], "flatten": True}) or {}).get("sessionId")
            seen = json.loads(((cdp.call("Runtime.evaluate", {"returnByValue": True, "expression":
                "JSON.stringify({ua:navigator.userAgent,tz:Intl.DateTimeFormat().resolvedOptions().timeZone,screen:[screen.width,screen.height],"
                "avail:[screen.availTop,screen.availHeight],outer:[outerWidth,outerHeight],langs:navigator.languages})"}, session=ses) or {})
                .get("result") or {}).get("value") or "{}")
        finally:
            cdp.close()
        want = {"ua": fp["userAgent"], "tz": fp["timezone"], "screen": [fp["screen"]["width"], fp["screen"]["height"]],
                "avail": [fp["workArea"]["top"], fp["screen"]["height"] - fp["workArea"]["top"] - fp["workArea"]["bottom"]],
                "outer": [fp["window"]["width"], fp["window"]["height"]], "langs": fp["languages"]}
        wrong = {k: [seen.get(k), v] for k, v in want.items() if seen.get(k) != v}
        if wrong:
            raise Fail(f"the live browser's first tab reads another identity than its fingerprint ([seen, wanted]): {wrong}")
        ctx.time("live_image_create_ms", ms)
        ctx.time("live_image_first_cdp_ms", first_ms)
        # Timed beside: creates of each arm, alternated.
        for i in range(TIMED):
            for name, body, arm in (("giga-live-t", {}, "live"), ("giga-live-r", {"fingerprint": {"locale": "fr-FR"}}, "regular")):
                bb, cms = _create_browser(ctx, {"name": f"{name}{i}", **body}, f"a timed {arm} create")
                bids.append(bb["id"])
                fms, c = _first_cdp_ms(bb["cdp_url"])
                c.close()
                ctx.time(f"{arm}_create_ms", cms)
                ctx.time(f"{arm}_create_to_first_cdp_ms", cms + fms)
                _delete_browser(ctx, bb["id"])
        ctx.note(f"live image {tpl['name']} on {vendor}: identity {sorted(want)} as drawn; {gl['log'][-1:]}")
    finally:
        for bid in bids:
            _delete_browser(ctx, bid)
