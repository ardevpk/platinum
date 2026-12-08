"""An org's default browser region (config.ts browserRegionFor; limits.org_overrides[org].browserRegion; unset by
default), api/browsers.ts POST /v1/browsers.

A browser create that names no region lands in the org's browserRegion, as if it had named it: a region this
control plane serves is made here, any other is forwarded whole to the region's API. A region the create names
wins, and a default the org may not use is no default. Before it, a create naming no region always landed in the
browser template's region, so a client that never sends one (a published SDK adapter) got the home region
whatever its org was set up for.

The check, with the operator key (meta.admin_key_file), on its own org:
1. Baseline: a create naming no region, and the region it answers with.
2. browserRegion set to another region GET /v1/regions lists, and the org granted it (the admin PATCH takes only
   configured region keys): a create naming no region is routed there. Prod lands it there; a one-CP lane that lists
   the default region map answers the forward with a 5xx. Made here in the baseline region means no default.
3. A default the org may not use (a region name no deployment lists, never granted): the create lands as in 1.
With one listed region nothing tells a default from the baseline: Skip. Every browser is deleted and both fields
are put back as read (or unset), pass or fail.
"""
from __future__ import annotations

import os

import gutil as g
from checks_browsers import browsers_on
from core import Fail, Skip, check, request_pause

SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node
FIELD = "browserRegion"
NOWHERE = "zz-nowhere"  # a region name no deployment lists, so no org may use it


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None


@check("browsers.region_default", "browsers", kind="correctness", cost="heavy", serial=True)
def region_default(ctx):
    """A create naming no region is routed by the org's browserRegion (granted: to the other listed region, landing
    there or forwarded there); one the org may not use changes nothing; both fields put back."""
    admin = _admin(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file): the setting is per org and unset by default")
    code, regions, _ = ctx.req("GET", "/v1/regions")
    listed = sorted(r.get("region") for r in regions if isinstance(r, dict) and r.get("region")) if code == 200 and isinstance(regions, list) else []
    if not listed:
        raise Fail(f"GET /v1/regions -> {code}: lists no region: {str(regions)[:200]}")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: named no orgId")

    def patch(body):
        c, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, timeout=30, retry_503=False,
                          headers={"Authorization": f"Bearer {admin}"})
        if c != 200 or not isinstance(b, dict) or not b.get("ok"):
            raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {c}: {str(b)[:200]}")
        return b

    def answer():
        ctx.reserve()
        c, b, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-region-{os.urandom(4).hex()}"}, timeout=240, retry_503=False)
        if c == 503 and isinstance(b, dict) and b.get("code") == "browser_template_unavailable":
            raise Skip("the browser template is still being built on this target")
        if isinstance(b, dict) and b.get("id"):
            made.append(b["id"])
        return c, b

    with browsers_on(ctx):
        made = []
        c, b = answer()
        if c not in (200, 201) or not isinstance(b, dict) or not b.get("id"):
            raise Fail(f"baseline browser create -> {c}: {str(b)[:200]}")
        baseline = b.get("region")
        # The org's grant as stored, read first so no step ever drops a region it has.
        c, cfg, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False,
                            headers={"Authorization": f"Bearer {admin}"})
        rows = (cfg or {}).get("config") if isinstance(cfg, dict) else None
        ov = next((r.get("value") for r in rows or [] if isinstance(r, dict) and r.get("key") == "limits.org_overrides"), None)
        if c != 200 or rows is None:
            raise Fail(f"GET /internal/admin/config.json -> {c}: {str(cfg)[:160]}")
        stored = ((ov or {}).get(org) or {}).get("regions") if isinstance(ov, dict) else None
        granted = [r for r in (stored if isinstance(stored, list) else []) if isinstance(r, str)]
        other = next((r for r in listed if r != baseline), None)
        if not other:
            raise Skip(f"GET /v1/regions lists only {listed}: a default region cannot be told from the baseline here")
        old = patch({"set": {FIELD: other, "regions": sorted(set(granted + [other]))}}).get("old") or {}
        old_default, old_regions = old.get(FIELD), old.get("regions")
        try:
            # 2. Granted and set to the other listed region: the create naming no region is routed there. Where a
            # control plane serves it (Prod: us-east) it lands there; where none does (a one-CP lane that lists the
            # default region map), the forward itself answers 5xx (region_loop or an unreachable peer). Made here, in
            # the baseline region, is the one answer that means the default was not applied.
            request_pause(ctx, SETTLE_S)
            c, b = answer()
            landed = c in (200, 201) and (b or {}).get("region") == other
            forwarded = c in (502, 503, 504)
            if not (landed or forwarded):
                raise Fail(f"browserRegion {other!r} (granted): a create naming no region answered {c} region "
                           f"{(b or {}).get('region')!r}: {str(b)[:200]}; with no default it lands in {baseline!r}")
            ctx.metric("region_default_routed", "landed" if landed else f"forwarded {c} {(b or {}).get('code')}")
            # 3. A default the org may not use (a region name no deployment lists, never granted): no default.
            patch({"set": {FIELD: NOWHERE, "regions": old_regions if isinstance(old_regions, list) else granted}})
            request_pause(ctx, SETTLE_S)
            c, b = answer()
            if c not in (200, 201) or (b or {}).get("region") != baseline:
                raise Fail(f"browserRegion {NOWHERE!r}, which the org may not use: a create naming no region answered "
                           f"{c} region {(b or {}).get('region')!r}, not {baseline!r} as with no default")
        finally:
            with ctx.cleanup_phase():
                for bid in made:
                    ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
                for sid in list(ctx.sandboxes):
                    ctx.delete(sid)
                patch({"set": {FIELD: old_default}} if isinstance(old_default, str) else {"unset": [FIELD]})
                patch({"set": {"regions": old_regions}} if isinstance(old_regions, list) else {"unset": ["regions"]})
