"""Helpers shared by the correctness catalog (not a check file: no @check here).

Everything goes through the target's public API with the target's key, the way a
user's client would; host-side helpers (twin only) are opt-in through env vars and
make the check Skip when absent.
"""
from __future__ import annotations

import concurrent.futures as cf
import json
import os
import socket
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request

from core import Fail, Skip


def raw(ctx, method, path, data=None, headers=None, timeout=60, auth=True, absolute=False):
    """(status, body bytes) for any request: raw bodies, no JSON coercion, no retries."""
    url = path if absolute else ctx.t.api + path
    h = {"User-Agent": "giga-eval/1", **(headers or {})}
    if auth:
        h["Authorization"] = f"Bearer {ctx.t.key}"
    req = urllib.request.Request(url, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()
    except Exception as e:  # noqa: BLE001
        return 0, str(e).encode()[:300]


def jbody(b):
    try:
        return json.loads(b or b"null")
    except ValueError:
        return None


def q(path):
    return urllib.parse.quote(path, safe="/")


def raw_retry(ctx, method, path, tries=6, **kw):
    """raw(), retrying a 429/503 the way a user's client does (the org write limit says
    "retry shortly"); any other answer is returned as is."""
    for i in range(tries):
        code, body = raw(ctx, method, path, **kw)
        if code not in (429, 503) or i == tries - 1:
            return code, body
        ctx.note(f"{method} {path.split('?')[0]} answered {code}; retried")
        time.sleep(min(8.0, 0.5 * 2 ** i))
    return code, body


def put_file(ctx, sid, path, data: bytes, timeout=120):
    code, body = raw_retry(ctx, "PUT", f"/v1/sandboxes/{sid}/files?path={q(path)}", data=data,
                           headers={"Content-Type": "application/octet-stream"}, timeout=timeout)
    if code not in (200, 201, 204):
        raise Fail(f"PUT file {path} -> HTTP {code}: {body[:160]!r}")


def get_file(ctx, sid, path, timeout=120, expect=200):
    code, body = raw_retry(ctx, "GET", f"/v1/sandboxes/{sid}/files?path={q(path)}", timeout=timeout)
    if expect is not None and code != expect:
        raise Fail(f"GET file {path} -> HTTP {code} (wanted {expect}): {body[:160]!r}")
    return code, body


def sh_wait_file(path, tries=100):
    """Shell that waits up to tries x 50 ms for a non-empty file. A backgrounded process
    writes it; a fixed sleep races a busy guest (prod resume.local_fresh, 2026-10-16)."""
    return f"i=0; while [ ! -s {path} ] && [ $i -lt {tries} ]; do sleep 0.05; i=$((i+1)); done"


def sh_wait_port(port, tries=100):
    """Shell that waits up to tries x 100 ms until 127.0.0.1:port accepts. Uses python3,
    which every guest server started this way already needs."""
    probe = ("python3 -c 'import socket,sys; s=socket.socket(); s.settimeout(0.3); "
             f"sys.exit(s.connect_ex((\"127.0.0.1\",{port})))'")
    return f"i=0; until {probe} 2>/dev/null || [ $i -ge {tries} ]; do sleep 0.1; i=$((i+1)); done"


def until(fn, timeout, step=1.0, what="condition"):
    """Poll fn() until it returns truthy; Fail with the last value on timeout."""
    end, last = time.time() + timeout, None
    while time.time() < end:
        last = fn()
        if last:
            return last
        time.sleep(step)
    raise Fail(f"{what} not reached in {timeout}s (last={str(last)[:160]})")


def state_of(ctx, sid):
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
    return (b or {}).get("state") if code == 200 and isinstance(b, dict) else None


def stop(ctx, sid, timeout=180):
    ctx.req("POST", f"/v1/sandboxes/{sid}/stop", {}, timeout=120)
    return ctx.wait_state(sid, {"stopped"}, timeout=timeout, step=0.5)


def start(ctx, sid, timeout=300):
    """POST /start, retrying the 409 a still-'stopping' row answers (e2e-deep's race)."""
    for _ in range(5):
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start", {}, timeout=180)
        if code in (200, 201, 202):
            break
        if code != 409:
            raise Fail(f"start -> HTTP {code}: {str(b)[:160]}")
        time.sleep(2)
    return ctx.wait_state(sid, {"running"}, timeout=timeout, step=0.2)


HOLD_STOPPED_S = 3.0


def arm_freeze_witness(ctx, sid):
    """A guest process that stamps the wall clock every 100 ms. A real stop freezes the
    whole VM, so after start its stamps show a gap at least as long as the box was held
    stopped; a stop the API only claimed (the VM kept running) shows none. RAM, processes
    and disk all survive a stop that never happened, so only this can tell (mutation
    stop_lie, verify/giga/MUTATION.md)."""
    ctx.exec(sid, "setsid sh -c 'while :; do date +%s.%N; sleep 0.1; done >> /dev/shm/giga-tick' "
                  "</dev/null >/dev/null 2>&1 & sleep 0.4")


def hold_stopped():
    """Keep a stopped box stopped long enough that its freeze is unmistakable."""
    time.sleep(HOLD_STOPPED_S)


def verify_froze(ctx, sid, what):
    out = ctx.exec(sid, "awk 'NR>1{d=$1-p; if(d>m)m=d} {p=$1} END{printf \"%.3f\", m+0}' /dev/shm/giga-tick",
                   check_rc=False)[0].strip()
    try:
        gap = float(out)
    except ValueError:
        raise Fail(f"{what}: the freeze witness left no clock stamps ({out[:60]!r})")
    ctx.metric("freeze_gap_s", round(gap, 3))
    if gap < HOLD_STOPPED_S * 0.66:
        raise Fail(f"{what}: the guest never froze: its longest pause between 100 ms clock stamps is "
                   f"{gap:.2f}s though it was held stopped {HOLD_STOPPED_S:.0f}s, so the VM kept running through the 'stop'")


def has(ctx, sid, binary):
    out, rc, _ = ctx.exec(sid, f"command -v {binary} >/dev/null 2>&1 && echo yes || echo no", check_rc=False)
    return out.strip() == "yes"


def need(ctx, sid, binary):
    if not has(ctx, sid, binary):
        raise Skip(f"template {ctx.t.template} has no {binary}")


def serve_http(ctx, sid, port, root="/root"):
    """Start a detached HTTP server in the guest (python3, else busybox httpd). exec
    kills its process group on return, so setsid + a short sleep (giga/suite lesson)."""
    cmd = (f"cd {root} && if command -v python3 >/dev/null 2>&1; then "
           f"setsid python3 -m http.server {port} --bind 0.0.0.0 </dev/null >/tmp/giga-http.log 2>&1 & "
           f"elif command -v busybox >/dev/null 2>&1; then setsid busybox httpd -p {port} -f -h {root} </dev/null >/tmp/giga-http.log 2>&1 & "
           f"else echo NO_SERVER; exit 0; fi; sleep 1; echo READY")
    out, _, _ = ctx.exec(sid, cmd, check_rc=False)
    if "NO_SERVER" in out:
        raise Skip("no python3 or busybox in the guest to serve HTTP")
    until(lambda: ctx.exec(sid, f"(command -v wget >/dev/null && wget -qO- http://127.0.0.1:{port}/ >/dev/null && echo up) || "
                                f"(command -v curl >/dev/null && curl -sf http://127.0.0.1:{port}/ >/dev/null && echo up) || "
                                f"(python3 -c \"import urllib.request;urllib.request.urlopen('http://127.0.0.1:{port}/',timeout=2);print('up')\" 2>/dev/null)",
                                check_rc=False)[0].strip().endswith("up"), 20, 0.5, f"guest HTTP server on {port}")


def url_with_path(url, path):
    """A minted preview URL may carry its token in the query: splice the path before it."""
    base, sep, query = url.partition("?")
    return base.rstrip("/") + "/" + path.lstrip("/") + (sep + query if sep else "")


def resolvable(url):
    host = urllib.parse.urlparse(url).hostname
    try:
        socket.getaddrinfo(host, 443)
        return True
    except OSError:
        return False


def parallel(n, fn):
    with cf.ThreadPoolExecutor(n) as ex:
        return list(ex.map(lambda i: fn(i), range(n)))


def admin_token():
    """The bench's admin token for read-only capacity checks (twin only)."""
    tok = os.environ.get("BENCH_ADMIN_TOKEN") or os.environ.get("GIGA_ADMIN_TOKEN")
    path = os.environ.get("GIGA_ADMIN_TOKEN_FILE")
    if not tok and path and os.path.exists(path):
        tok = open(path).read().strip()
    if not tok:
        raise Skip("no admin token (BENCH_ADMIN_TOKEN / GIGA_ADMIN_TOKEN[_FILE]) for capacity side-checks")
    return tok


def host_ssh(cmd, timeout=120):
    """Run on the twin host (TWIN_HOST/TWIN_KEY from /etc/bench-suite.env). Destructive checks only."""
    host, key = os.environ.get("TWIN_HOST"), os.environ.get("TWIN_KEY")
    if not host or not key:
        raise Skip("no TWIN_HOST/TWIN_KEY: host-side check runs on the bench only")
    r = subprocess.run(["ssh", "-i", key, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, cmd],
                       capture_output=True, text=True, timeout=timeout)
    return r.stdout
