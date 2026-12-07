"""Computer use (apps/api/src/computer/actions.ts): POST /v1/sandboxes/:id/computer/action and
/computer/screenshot drive a pt-desktop sandbox's screen; a sandbox without a desktop answers
409 desktop_unavailable. Per org, off by default (limits.org_overrides[org].computerUse,
flags.computer_use).

Driven on org B (meta.other_key_file) with the operator key (meta.admin_key_file), so org A's
checks never see the setting change; org B's previous value is put back. Skips without both
keys, or when the environment has no ready pt-desktop template (scripts/desktop-template.ts
builds it).
"""
from __future__ import annotations

import base64
import json
import os

import gutil as g
from core import Fail, Skip, check, request_pause

SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
TASKBAR_TERMINAL = [14, 784]  # the first launcher on the 1280x800 desktop's taskbar


def _key(ctx, meta_key, env=None):
    k = os.environ.get(env, "") if env else ""
    p = ctx.t.meta.get(meta_key)
    if not k and p and os.path.exists(os.path.expanduser(p)):
        k = open(os.path.expanduser(p)).read().strip()
    return k or None


def _as(ctx, key, method, path, body=None, timeout=120):
    code, b = g.raw(ctx, method, path, data=json.dumps(body).encode() if body is not None else None, auth=False,
                    timeout=timeout, headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
    return code, g.jbody(b) or {}


def _png(body, what):
    shot = (body or {}).get("screenshot") or {}
    raw = base64.b64decode(shot.get("data") or "")
    if not raw.startswith(PNG_MAGIC):
        raise Fail(f"{what}: no PNG in the answer: {str(body)[:200]}")
    return raw


@check("computer.drive_desktop", "computer", kind="correctness", cost="heavy", needs=("fleet",))
def drive_desktop(ctx):
    """A pt-desktop sandbox: the screenshot is a 1280x800 PNG, a click on the taskbar opens a terminal, typed
    text and Return run in it (the file it writes is there), and the screen changed. A pt-base sandbox answers
    409 desktop_unavailable."""
    admin = _key(ctx, "admin_key_file")
    kb = _key(ctx, "other_key_file", "GIGA_OTHER_KEY")
    if not admin or not kb:
        raise Skip("needs the operator key (meta.admin_key_file) and org B's key (meta.other_key_file)")
    code, tpls = _as(ctx, kb, "GET", "/v1/templates")
    rows = tpls if isinstance(tpls, list) else (tpls.get("templates") or tpls.get("data") or [])
    if not any(r.get("name") == "pt-desktop" and r.get("state") == "ready" for r in rows if isinstance(r, dict)):
        raise Skip("no ready pt-desktop template on this environment (apps/api/scripts/desktop-template.ts)")
    code, me = _as(ctx, kb, "GET", "/v1/me")
    org = me.get("orgId") if code == 200 else None
    if not org:
        raise Fail(f"GET /v1/me as org B -> {code}")
    code, res = _as(ctx, admin, "PATCH", f"/internal/admin/org-overrides/{org}", {"set": {"computerUse": True}})
    if code != 200:
        raise Fail(f"PATCH org-overrides computerUse -> {code}: {str(res)[:200]}")
    old = (res.get("old") or {}).get("computerUse")
    made = []
    try:
        request_pause(ctx, SETTLE_S)
        code, b = _as(ctx, kb, "POST", "/v1/sandboxes?wait_for_state=running&wait_timeout_ms=90000",
                      {"template": "pt-desktop", "metadata": {"giga_run": ctx.run_id}}, timeout=150)
        sid = b.get("id")
        if code not in (200, 201) or not sid:
            raise Fail(f"create pt-desktop as org B -> {code}: {str(b)[:200]}")
        made.append(sid)
        code, b = _as(ctx, kb, "POST", f"/v1/sandboxes/{sid}/computer/screenshot", {})
        if code != 200:
            raise Fail(f"screenshot -> {code}: {str(b)[:200]}")
        before = _png(b, "screenshot")
        ctx.metric("screenshot_png_bytes", len(before))
        ctx.metric("screenshot_ms", b.get("duration_ms"))
        if b.get("display") != {"width": 1280, "height": 800}:
            raise Fail(f"display {b.get('display')}, wanted 1280x800")
        marker = f"giga-cu-{ctx.run_id}"[:60]
        for step in ({"action": "left_click", "coordinate": TASKBAR_TERMINAL, "settle_ms": 1500},
                     {"action": "type", "text": f"echo {marker} > /tmp/giga-cu.txt", "screenshot": False},
                     {"action": "key", "text": "Return"}):
            code, b = _as(ctx, kb, "POST", f"/v1/sandboxes/{sid}/computer/action", step)
            if code != 200:
                raise Fail(f"{step['action']} -> {code}: {str(b)[:200]}")
        after = _png(b, "key Return")
        if after == before:
            raise Fail("the screen did not change after opening a terminal and typing in it")
        code, b = _as(ctx, kb, "POST", f"/v1/sandboxes/{sid}/exec", {"cmd": ["cat", "/tmp/giga-cu.txt"]})
        out = (b.get("result") or {}).get("stdout", "") if isinstance(b, dict) else ""
        if marker not in out:
            raise Fail(f"typed command did not run: /tmp/giga-cu.txt -> {code} {out[:120]!r}")
        code, b = _as(ctx, kb, "POST", "/v1/sandboxes?wait_for_state=running&wait_timeout_ms=60000",
                      {"template": ctx.t.template, "metadata": {"giga_run": ctx.run_id}})
        plain = b.get("id")
        if code not in (200, 201) or not plain:
            raise Fail(f"create {ctx.t.template} as org B -> {code}: {str(b)[:200]}")
        made.append(plain)
        code, b = _as(ctx, kb, "POST", f"/v1/sandboxes/{plain}/computer/screenshot", {})
        if code != 409 or b.get("code") != "desktop_unavailable":
            raise Fail(f"screenshot of a sandbox with no desktop -> {code} {b.get('code')}, wanted 409 desktop_unavailable")
    finally:
        for sid in made:
            _as(ctx, kb, "DELETE", f"/v1/sandboxes/{sid}")
        back = {"set": {"computerUse": old}} if isinstance(old, bool) else {"unset": ["computerUse"]}
        _as(ctx, admin, "PATCH", f"/internal/admin/org-overrides/{org}", back)
