"""The warm web cache (flags.browser_web_cache, org override `browserWebCache`): each host's capture of the
browser template seeds an HTTP disk cache and V8 code cache from a fixed list of public pages
(browsers/image.ts WEB_CACHE_SEED, guest/web-cache-seed.cjs), and a browser created with the grant starts
with it in its profile (image.ts WEB_CACHE_INSTALL).

browsers.web_cache turns the org's `browserWebCache` override on with the target's operator credential
(without one it Skips: the setting is per org and off by default), creates a browser, and checks what a
user of it would see: the guest says its profile started with the cache, the browser holds no cookie
before its first navigation, and its first visit to the first page of the list takes stylesheets or
scripts from the disk cache. Then with the override off: a browser's first visit to the same page takes
none from the disk cache. The override is put back as it was.
"""
import os
import time

from core import Fail, Skip, check
from checks_browsers import _Cdp, browsers_on, failure_metric

SETTLE_S = 60  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
PAGE = "https://en.wikipedia.org/wiki/Main_Page"  # image.ts WEB_CACHE_SEED_URLS[0]
INSTALLED = "[pt-browser] the profile starts with the warm web cache"
SEEDED = "[pt-browser] web cache seeded"
NO_SEED = "[pt-browser] WARNING: no web cache seed"
ASSETS = ("Script", "Stylesheet", "Font", "Image")


def first_visit(cdp_url):
    """A fresh tab's first visit to PAGE: the cookies the browser held before it, and per static-asset
    response whether it came from the disk cache."""
    cdp = _Cdp(cdp_url, timeout=60)
    try:
        cookies = (cdp.call("Storage.getCookies", {}, timeout=30) or {}).get("cookies")
        tid = (cdp.call("Target.createTarget", {"url": "about:blank"}) or {}).get("targetId")
        ses = tid and (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
        if not ses:
            raise Fail("could not open and attach a tab")
        try:
            for method in ("Page.enable", "Network.enable"):
                if cdp.call(method, {}, session=ses, timeout=30) is None:
                    raise Fail(f"{method} got no answer")
            seen = len(cdp.events)
            nav = cdp.call("Page.navigate", {"url": PAGE}, session=ses, timeout=60) or {}
            if not nav.get("frameId") or nav.get("errorText"):
                raise Fail(f"Page.navigate {PAGE} -> {nav}")
            end = time.monotonic() + 45
            while time.monotonic() < end and not any(e.get("method") == "Page.loadEventFired" and e.get("sessionId") == ses
                                                     for e in cdp.events[seen:]):
                cdp.call("Browser.getVersion", timeout=10)
                time.sleep(0.05)
            got = []
            for e in cdp.events[seen:]:
                if e.get("sessionId") == ses and e.get("method") == "Network.responseReceived" and (e.get("params") or {}).get("type") in ASSETS:
                    r = e["params"]["response"]
                    got.append({"type": e["params"]["type"], "disk": bool(r.get("fromDiskCache")), "status": r.get("status")})
            return {"cookies_before": cookies, "assets": got}
        finally:
            cdp.call("Target.closeTarget", {"targetId": tid}, timeout=10)
    finally:
        cdp.close()


def verdict(on, log, visit):
    """What is wrong with one browser (its guest log, its first visit) for a create with the cache `on`, or None."""
    if visit["cookies_before"] is None:
        return "Storage.getCookies got no answer"
    if visit["cookies_before"]:
        return f"the browser held {len(visit['cookies_before'])} cookies before its first navigation"
    assets = visit["assets"]
    if not assets:
        return f"no static asset was loaded by {PAGE}"
    disk = sum(a["disk"] for a in assets)
    if on:
        if INSTALLED not in log:
            seed = NO_SEED if NO_SEED in log else SEEDED if SEEDED in log else "no seed line (a cold boot?)"
            return f"the guest never moved the seed into the profile (its capture says: {seed})"
        if disk == 0:
            return f"none of the {len(assets)} static assets of the first visit came from the disk cache"
        return None
    if INSTALLED in log:
        return "a browser created without the cache started with it"
    if disk:
        return f"{disk} static assets of a cache-less browser's first visit came from the disk cache"
    return None


def _operator_key(ctx):
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


def _patch(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _browser(ctx, on):
    code, b, _ = ctx.req("POST", "/v1/browsers", {"name": "giga-web-cache"}, timeout=240, retry_503=False)
    if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
        raise Fail(f"browser create -> {code}: {str(b)[:200]}")
    try:
        visit = first_visit(b["cdp_url"])
        log = ctx.exec(b["sandbox_id"], "grep -a '^\\[pt-browser\\]' /var/log/pt-app.log | tail -n 40; true", check_rc=False)[0]
        bad = verdict(on, log, visit)
        if bad:
            raise Fail(f"web cache {'on' if on else 'off'}: {bad}")
        return {"on": on, "assets": len(visit["assets"]), "from_disk": sum(a["disk"] for a in visit["assets"])}
    finally:
        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)


@check("browsers.web_cache", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_web_cache(ctx):
    """A browser of an org with the warm web cache starts with the template's seeded cache and no cookie, and its first
    visit to a seeded site takes static assets from the disk cache; a browser without it takes none."""
    with browsers_on(ctx), failure_metric(ctx):
        admin = _operator_key(ctx)
        if not admin:
            raise Skip("needs the operator key (meta.admin_key_file): the setting is per org and off by default")
        code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
        org = (me or {}).get("orgId") if code == 200 and isinstance(me, dict) else None
        if not org:
            raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
        old = None
        try:
            old = _patch(ctx, admin, org, {"set": {"browserWebCache": True}}).get("old") or {}
            time.sleep(SETTLE_S)
            on = _browser(ctx, True)
            _patch(ctx, admin, org, {"set": {"browserWebCache": False}})
            time.sleep(SETTLE_S)
            off = _browser(ctx, False)
            ctx.metric("web_cache", [on, off])
        finally:
            if isinstance(old, dict):
                if isinstance(old.get("browserWebCache"), bool):
                    _patch(ctx, admin, org, {"set": {"browserWebCache": old["browserWebCache"]}})
                else:
                    _patch(ctx, admin, org, {"unset": ["browserWebCache"]})
