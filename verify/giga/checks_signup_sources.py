"""Signup source privacy boundary. Org API keys never answer for a person."""
from checks_referrals import _req
from core import check

@check("signup_sources.session_boundary", "auth", kind="correctness", cost="light")
def session_boundary(ctx):
    for method in ("GET", "POST"):
        status, body, _, _ = _req(ctx, method, "/v1/signup-source", token=ctx.t.key, body={"heard_from": "ChatGPT"} if method == "POST" else None)
        assert status in (401, 403), f"org key accessed personal signup source: {status}"
