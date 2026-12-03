"""A sealed profile (exportable: false) against the rest of the browsers API: its state never leaves
through the API, from the browsers started from it either.

`browsers.sealed_full_cdp_refused` makes no browser. A create from a sealed profile that asks for
`cdp_access: "full"` (a CDP URL that reads every cookie) is refused with 403 profile_sealed before
anything is made: no browser carries the run's tag afterwards.

`browsers.sealed_compose` starts a browser from a sealed profile holding a cookie. Its create answers
`cdp_access: "restricted"`, and its sandbox refuses a file read of the profile, a command and a fork
with 403 profile_sealed. save-profile into a new exportable profile is refused with 403
profile_sealed and leaves that profile empty; save-profile into a sealed profile answers 200. The
sealed profile is then deleted, and save-profile into an exportable profile is still refused: the
seal is the tag the create put on the browser's sandbox, not a lookup of the profile.
"""
import os

from checks_browsers import browsers_on, failure_metric
from checks_browsers_restricted import _namespace_on
from core import Fail, Skip, check

_STATE = {
    "cookies": [{"name": "giga_sid", "value": "s-sealed-compose", "domain": "sealed.giga.example", "path": "/", "expires": -1,
                 "httpOnly": True, "secure": True, "sameSite": "Lax"}],
    "origins": [{"origin": "https://sealed.giga.example", "localStorage": [{"name": "giga_token", "value": "t-sealed-compose"}]}],
}


def _profile(ctx, name, exportable, state=True):
    code, p, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": name, "exportable": exportable})
    if code != 201 or not isinstance(p, dict) or p.get("exportable") is not exportable:
        raise Fail(f"create profile exportable={exportable} -> {code}: {str(p)[:200]}")
    if state:
        code, b, _ = ctx.req("PUT", f"/v1/browsers/profiles/{p['id']}/state", _STATE)
        if code != 200:
            raise Fail(f"upload into {p['id']} -> {code}: {str(b)[:200]}")
    return p["id"]


def _tagged(ctx, tag):
    code, b, _ = ctx.req("GET", f"/v1/browsers?metadata[giga_run]={tag}")
    if code != 200 or not isinstance(b, dict) or not isinstance(b.get("rows"), list):
        raise Fail(f"GET /v1/browsers filtered -> {code}: {str(b)[:200]}")
    return [r["id"] for r in b["rows"]]


@check("browsers.sealed_full_cdp_refused", "browsers", kind="correctness", cost="light", serial=True)
def browsers_sealed_full_cdp_refused(ctx):
    """A create from a sealed profile with cdp_access full is a 403 profile_sealed, and makes no browser."""
    with _namespace_on(ctx), failure_metric(ctx):
        _full_cdp_refused(ctx)


def _full_cdp_refused(ctx):
    tag = os.urandom(4).hex()
    made, browsers = [], []
    try:
        sealed = _profile(ctx, f"giga-{tag}-sealed", False)
        made.append(sealed)
        code, b, _ = ctx.req("POST", "/v1/browsers", {"profile_id": sealed, "cdp_access": "full", "metadata": {"giga_run": tag}},
                             timeout=60, retry_503=False)
        if isinstance(b, dict) and b.get("id"):
            browsers.append(b["id"])
            if b.get("sandbox_id"):
                ctx.adopt(b["sandbox_id"])
        if code != 403 or not isinstance(b, dict) or b.get("code") != "profile_sealed":
            raise Fail(f"create from a sealed profile with cdp_access full -> {code}: {str(b)[:200]}")
        if "s-sealed-compose" in str(b) or "t-sealed-compose" in str(b):
            raise Fail("the refusal carried the sealed profile's state")
        left = _tagged(ctx, tag)
        if left:
            browsers.extend(left)
            raise Fail(f"the refused create left browsers {left}")
        ctx.metric("sealed_full_cdp_refused", True)
    finally:
        for bid in browsers:
            ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        for pid in made:
            ctx.req("DELETE", f"/v1/browsers/profiles/{pid}")


@check("browsers.sealed_compose", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_sealed_compose(ctx):
    """A sealed profile's browser has restricted CDP and saves only into sealed profiles, after the profile is deleted too."""
    with browsers_on(ctx), failure_metric(ctx):
        _sealed_compose(ctx)


def _sealed_compose(ctx):
    tag = os.urandom(4).hex()
    made, bid = [], None
    try:
        source = _profile(ctx, f"giga-{tag}-source", False)
        made.append(source)
        ctx.reserve()
        code, b, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-{tag}", "profile_id": source}, timeout=240, retry_503=False)
        if code == 503 and isinstance(b, dict) and b.get("code") == "browser_template_unavailable":
            raise Skip("the browser template is not built on this target")
        if isinstance(b, dict) and b.get("sandbox_id"):
            ctx.adopt(b["sandbox_id"])
        if isinstance(b, dict) and b.get("id"):
            bid = b["id"]
        if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
            raise Fail(f"create from a sealed profile -> {code}: {str(b.get('code') if isinstance(b, dict) else b)[:120]}")
        if b.get("cdp_access") != "restricted":
            raise Fail(f"a sealed profile's browser was created with cdp_access {b.get('cdp_access')!r}, want restricted")
        # Its sandbox is sealed too: no file read of the profile, no command, no copy, for the run's key.
        sid = b.get("sandbox_id")
        for method, path, body in (("GET", f"/v1/sandboxes/{sid}/files?path=/var/lib/platinum-browser/profile/Default/Cookies", None),
                                   ("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": ["ls", "/var/lib/platinum-browser/profile"]}),
                                   ("POST", f"/v1/sandboxes/{sid}/fork", {})):
            code, r, _ = ctx.req(method, path, body, retry_503=False)
            if code != 403 or not isinstance(r, dict) or r.get("code") != "profile_sealed":
                raise Fail(f"{method} {path.split('?')[0]} on a sealed browser's sandbox -> {code}: {str(r)[:160]}")
        ctx.metric("sealed_sandbox_calls_refused", 3)
        code, cdp, _ = ctx.req("POST", f"/v1/browsers/{bid}/cdp-url", {"rotate": True})
        if code != 200 or not str(cdp.get("cdp_url", "")).startswith(("ws://", "wss://")):
            raise Fail(f"rotate the CDP URL -> {code}: {str(cdp)[:160]}")

        target = _profile(ctx, f"giga-{tag}-target", True, state=False)
        made.append(target)

        def refused(why):
            code, s, _ = ctx.req("POST", f"/v1/browsers/{bid}/save-profile", {"profile_id": target}, timeout=120, retry_503=False)
            if code != 403 or not isinstance(s, dict) or s.get("code") != "profile_sealed":
                raise Fail(f"save-profile into an exportable profile {why} -> {code}: {str(s)[:200]}")
            code, st, _ = ctx.req("GET", f"/v1/browsers/profiles/{target}/state")
            if code != 200 or "s-sealed-compose" in str(st) or "t-sealed-compose" in str(st):
                raise Fail(f"the exportable profile's download carries the sealed state {why} ({code})")

        refused("from a sealed profile's browser")
        sealed_target = _profile(ctx, f"giga-{tag}-sealed-target", False, state=False)
        made.append(sealed_target)
        code, s, _ = ctx.req("POST", f"/v1/browsers/{bid}/save-profile", {"profile_id": sealed_target}, timeout=120)
        if code != 200 or s.get("exportable") is not False:
            raise Fail(f"save-profile into a sealed profile -> {code}: {str(s)[:200]}")

        code, _, _ = ctx.req("DELETE", f"/v1/browsers/profiles/{source}")
        if code != 200:
            raise Fail(f"delete the sealed source -> {code}")
        made.remove(source)
        refused("after the sealed source was deleted")
        ctx.metric("sealed_browser_saves_refused", 2)
    finally:
        if bid:
            ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        for pid in made:
            ctx.req("DELETE", f"/v1/browsers/profiles/{pid}")

