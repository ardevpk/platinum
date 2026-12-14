"""The served admin shell: themes, navigation, focus, loading and the preview switch.

Uses the same origin/build cache as the other web checks. Admin responses are
synthetic browser interceptions, so no operator credential or mutation is needed.
The locked API browser dependency and its matching headless shell are bootstrapped when needed.
"""
from __future__ import annotations

import json
import os
import pathlib
import subprocess
import sys

import checks_web_cm as web
from core import Fail, check

ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "apps/web/scripts/browser/admin-shell-smoke.mjs"


@check("web.admin_shell", "web", kind="correctness", cost="heavy")
def web_admin_shell(ctx):
    """Exercise the actual served UI with synthetic admin data in a browser."""
    origin = web.web_origin(ctx.t.api)
    if origin:
        return assert_admin_shell(ctx, origin)
    with web._local_origin(ctx.note) as local:
        return assert_admin_shell(ctx, local)


def assert_admin_shell(ctx, origin):
    bun = web._bun()
    cli = ROOT / "apps/api/node_modules/playwright/cli.js"
    setup = []
    if not cli.is_file():
        setup.append(([bun, "install", "--frozen-lockfile", "--ignore-scripts"], ROOT / "apps/api"))
    setup.append(([bun, str(cli), "install", "chromium", "--only-shell"], ROOT))
    for command, cwd in setup:
        installed = subprocess.run(command, cwd=cwd, capture_output=True, text=True, timeout=600)
        if installed.returncode:
            raise Fail("admin browser setup failed: " + (installed.stderr or installed.stdout)[-3000:])
    result = subprocess.run(
        [bun, str(SCRIPT)], cwd=ROOT,
        env={**os.environ, "ADMIN_WEB_ORIGIN": origin},
        capture_output=True, text=True, timeout=180,
    )
    if result.returncode:
        raise Fail("admin browser smoke failed: " + (result.stderr or result.stdout)[-3000:])
    report = json.loads(result.stdout)
    if report.get("result") != "PASS":
        raise Fail("admin browser smoke did not report PASS")
    ctx.metric("admin_navigation_max_ms", round(max(report["navigationMs"]), 1))
    ctx.metric("admin_navigation_text_px", report["after"]["navFontPx"])
    ctx.note("served UI passed; synthetic API responses; desktop and mobile keyboard paths covered")


if __name__ == "__main__":
    from types import SimpleNamespace
    context = SimpleNamespace(metric=lambda name, value: print(f"{name}={value}"), note=print)
    assert_admin_shell(context, sys.argv[1])
    print("PASS web.admin_shell")
