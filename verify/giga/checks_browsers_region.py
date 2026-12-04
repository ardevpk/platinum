"""A managed-proxy browser's region: where a create that names none lands, and that it serves.

browsers.region_near_exit: a create with {"proxy": {"type": "managed", "country": "US"}} and no
region. With browsers.region_near_exit off (the default) it lands where every create lands today;
on, for an org granted the region browsers.exit_regions names for US, it lands there
(apps/api/src/browsers/regionNearExit.ts), and a region that refuses leaves it here. Either way the
create must succeed, report a region the org may use (GET /v1/regions), answer CDP on the URL it
returned, and its first navigation through the exit must commit. The same create naming the region
the first one landed in lands there: an explicit region always wins. Measured: the create, create
to first CDP answer, and the first navigation to example.com inside the guest (its Chromium on
127.0.0.1:9222, so the client's own distance is not in it).
"""
import json
import time

from core import Fail, Skip, check
from checks_browsers import browsers_on, failure_metric, _cdp_version

# In the browser's guest: one navigation of the existing page to example.com, timed to
# DOMContentLoaded, over Chromium's own DevTools port.
_GOTO_JS = r'''
(async () => {
  const tabs = await (await fetch('http://127.0.0.1:9222/json/list')).json();
  const page = tabs.find((t) => t.type === 'page');
  if (!page) { console.log(JSON.stringify({ error: 'no page' })); process.exit(0); }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pend = new Map(); let dcl = null;
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.method === 'Page.domContentEventFired') dcl && dcl(); if (pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } };
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Page.enable');
  const t0 = Date.now();
  const done = new Promise((r) => { dcl = r; setTimeout(r, 30000); });
  const nav = await send('Page.navigate', { url: 'https://example.com/' });
  if (nav.result && nav.result.errorText) { console.log(JSON.stringify({ error: nav.result.errorText })); process.exit(0); }
  await done;
  console.log(JSON.stringify({ ms: Date.now() - t0 })); process.exit(0);
})().catch((e) => { console.log(JSON.stringify({ error: String(e) })); process.exit(0); });
'''
MANAGED_US = {"type": "managed", "country": "US"}


def _managed_create(ctx, extra):
    """A managed US browser, or Skip when this target has no residential proxy for the org."""
    ctx.reserve()
    t0 = time.monotonic()
    code, b, ms = ctx.req("POST", "/v1/browsers", {"name": "giga-region", "proxy": MANAGED_US, **extra},
                          timeout=240, retry_503=False)
    if (code, (b or {}).get("code") if isinstance(b, dict) else None) in (
            (400, "residential_proxy_unavailable"), (402, "residential_proxy_requires_payment")):
        raise Skip(f"no managed proxy for this org here: {code} {b.get('code')}")
    if code == 503 and isinstance(b, dict) and b.get("code") == "browser_template_unavailable":
        raise Skip("the browser template is still being built on this target")
    if isinstance(b, dict) and b.get("sandbox_id"):
        ctx.adopt(b["sandbox_id"])
    if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
        raise Fail(f"managed create {extra or ''} -> {code}: {str(b)[:200]}")
    return b, ms, t0


@check("browsers.region_near_exit", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_region_near_exit(ctx):
    with browsers_on(ctx), failure_metric(ctx):
        code, regions, _ = ctx.req("GET", "/v1/regions")
        if code != 200 or not isinstance(regions, list) or not regions:
            raise Fail(f"GET /v1/regions -> {code}: {str(regions)[:200]}")
        usable = {r.get("region") for r in regions if isinstance(r, dict)}
        ctx.metric("org_regions", sorted(usable))

        made = []
        try:
            b, ms, t0 = _managed_create(ctx, {})
            made.append(b["id"])
            region = b.get("region")
            ctx.metric("managed_us_region", region)
            ctx.time("region_create", ms)
            if region not in usable:
                raise Fail(f"a managed US create with no region landed in {region!r}, not one of the org's {sorted(usable)}")
            if (b.get("proxy") or {}).get("country") != "US":
                raise Fail(f"the browser reads proxy {b.get('proxy')}")
            _cdp_version(b["cdp_url"])
            ctx.time("region_create_to_first_cdp", (time.monotonic() - t0) * 1000)
            out, _, _ = ctx.exec(b["sandbox_id"], "cat > /tmp/goto.js <<'JS'\n" + _GOTO_JS + "\nJS\nnode /tmp/goto.js",
                                 timeout_ms=60000, check_rc=False)
            seen = json.loads((out.strip().splitlines() or ["{}"])[-1])
            if "ms" not in seen:
                raise Fail(f"the first navigation through the exit did not commit: {seen.get('error')!r}")
            ctx.time("region_first_goto", seen["ms"])

            # An explicit region always wins: the same create naming the region it landed in.
            b2, _, _ = _managed_create(ctx, {"region": region})
            made.append(b2["id"])
            if b2.get("region") != region:
                raise Fail(f"a create naming region {region!r} landed in {b2.get('region')!r}")
            _cdp_version(b2["cdp_url"])
        finally:
            for bid in made:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
