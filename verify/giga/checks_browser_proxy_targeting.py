"""Managed proxy targeting: a browser's residential exit by ISO 3166-2 state, city, ASN or the mobile pool.

browsers.proxy_targeting walks what a caller sees (apps/api/src/residentialTargeting.ts):

- A malformed state, a city with no country and a malformed ASN are 400 proxy_invalid before any
  sandbox exists, each naming the field's rule.
- A browser created with state US-CA reads the state back and runs in America/Los_Angeles from the
  start: the page's Intl timezone, read in the guest through Chromium, is the state's zone.
- A browser created with a city reports where the exit lookup placed the exit (exit_city,
  exit_region, exit_in_target, best effort: recorded as metrics, not asserted), and the page's
  timezone is the one the proxy reports (the fingerprint follows the exit).
- The mobile pool either starts (network reads "mobile") or is refused with
  residential_targeting_unsupported, whose message names each provider's limit.

Where the target refuses the managed proxy itself (no provider, an org that has not paid, the monthly
ceiling), the refusal must be one of the documented codes; the 400s above are checked either way.
"""
import json

from core import Fail, check
from checks_browsers import browsers_on, failure_metric
from checks_browser_proxy import _MEASURE_JS, _put

# The managed proxy's own documented refusals (docs/browsers.md, Errors).
REFUSED = {(400, "residential_proxy_unavailable"), (402, "residential_proxy_requires_payment"),
           (503, "residential_proxy_budget_exhausted")}
TARGETING_REFUSED = (400, "residential_targeting_unsupported")


def _page_view(ctx, sid):
    """What a page in the browser sees: its timezone and language (checks_browser_proxy._MEASURE_JS)."""
    out, _, _ = ctx.exec(sid, f"{_put('/tmp/pt-measure.js', _MEASURE_JS)} && node /tmp/pt-measure.js", timeout_ms=60000, check_rc=False)
    try:
        seen = json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        raise Fail(f"the in-guest measurement printed {out[-200:]!r}")
    if seen.get("error"):
        raise Fail(f"the in-guest measurement: {seen['error']}")
    return seen


def _create(ctx, name, proxy):
    ctx.reserve()
    code, b, ms = ctx.req("POST", "/v1/browsers", {"name": name, "proxy": proxy}, timeout=240, retry_503=False)
    b = b if isinstance(b, dict) else {}
    if code == 201 and b.get("sandbox_id"):
        ctx.adopt(b["sandbox_id"])
    return code, b, ms


@check("browsers.proxy_targeting", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_proxy_targeting(ctx):
    """A managed proxy targeted by state, city, ASN or mobile: validated, honoured where served, refused clearly where not."""
    with browsers_on(ctx), failure_metric(ctx):
        _targeting(ctx)


def _targeting(ctx):
    # Malformed targeting: 400 proxy_invalid before anything is made, naming the rule.
    for bad, says in (({"type": "managed", "country": "US", "state": "US-ZZ"}, "ISO 3166-2"),
                      ({"type": "managed", "city": "Paris"}, "city needs a country"),
                      ({"type": "managed", "country": "US", "asn": "ASX"}, "autonomous system number")):
        code, b, _ = ctx.req("POST", "/v1/browsers", {"proxy": bad}, timeout=60, retry_503=False)
        b = b if isinstance(b, dict) else {}
        if (code, b.get("code")) != (400, "proxy_invalid") or says not in str(b.get("error")):
            raise Fail(f"malformed targeting {bad} -> {code} {b.get('code')}: {str(b.get('error'))[:160]}")

    # A state: read back, and the page runs in the state's zone from the start.
    code, b, ms = _create(ctx, "giga-proxy-state", {"type": "managed", "state": "US-CA"})
    if (code, b.get("code")) in REFUSED:
        ctx.note(f"managed proxy refused here as documented: {code} {b.get('code')}")
        ctx.metric("proxy_targeting", b.get("code"))
        return
    if code != 201:
        raise Fail(f"managed proxy with state US-CA -> {code}: {str(b)[:200]}")
    try:
        p = b.get("proxy") or {}
        if (p.get("type"), p.get("country"), p.get("state"), p.get("network")) != ("managed", "US", "US-CA", "residential"):
            raise Fail(f"a state-targeted proxy reads {p}")
        ctx.time("managed_proxy_state_create", ms)
        ctx.metric("state_exit", {k: p.get(k) for k in ("exit_ip", "exit_city", "exit_region", "exit_in_target")})
        seen = _page_view(ctx, b["sandbox_id"])
        if seen.get("tz") != "America/Los_Angeles":
            raise Fail(f"a browser targeted at US-CA runs in {seen.get('tz')!r}, wanted America/Los_Angeles")
    finally:
        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)

    # A city: the exit's place is reported, and the page's zone is the one the proxy reports.
    code, b, ms = _create(ctx, "giga-proxy-city", {"type": "managed", "country": "US", "city": "New York"})
    if code != 201:
        raise Fail(f"managed proxy with city New York -> {code}: {str(b)[:200]}")
    try:
        p = b.get("proxy") or {}
        if (p.get("city"), p.get("country")) != ("New York", "US") or "exit_in_target" not in p:
            raise Fail(f"a city-targeted proxy reads {p}")
        ctx.time("managed_proxy_city_create", ms)
        ctx.metric("city_exit", {k: p.get(k) for k in ("exit_ip", "exit_city", "exit_region", "exit_in_target", "timezone")})
        if p.get("exit_ip") and p.get("timezone"):
            seen = _page_view(ctx, b["sandbox_id"])
            if seen.get("tz") != p["timezone"]:
                raise Fail(f"a city-targeted browser runs in {seen.get('tz')!r} while its proxy reports {p['timezone']!r}")
    finally:
        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)

    # The mobile pool: served, or refused naming each provider's limit.
    code, b, _ = _create(ctx, "giga-proxy-mobile", {"type": "managed", "country": "US", "network": "mobile"})
    if code == 201:
        try:
            if (b.get("proxy") or {}).get("network") != "mobile":
                raise Fail(f"a mobile proxy reads {b.get('proxy')}")
            ctx.metric("mobile", "served")
        finally:
            ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)
    elif (code, b.get("code")) == TARGETING_REFUSED:
        if "no residential provider on this deployment can target" not in str(b.get("error")):
            raise Fail(f"the mobile refusal does not say why: {str(b.get('error'))[:200]}")
        ctx.metric("mobile", "refused: " + str(b.get("error"))[:200])
    else:
        raise Fail(f"managed proxy with network mobile -> {code}: {str(b)[:200]}")
