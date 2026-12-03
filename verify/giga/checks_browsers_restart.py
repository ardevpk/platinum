"""A Chromium restart the create asks for: the next Chromium starts at once, and the CDP proxy is back on it.

A proxy create (and a restricted one whose policy is not in force) restarts Chromium on new launch
settings: apps/api/src/browsers/proxy.ts RESTART_CHROMIUM, image.ts RESTART_CHROMIUM_CMD. The
supervisor paused one second after every Chromium exit, and the guest's CDP proxy waited a second
before it looked for the new Chromium, so every managed-proxy create paid both (Dev, 2026-12-03,
7 restored guests: kill to the next Chromium 1365 ms p50, to a client through the CDP proxy
2249 ms). Now the restart writes /run/pt-browser/restart before it kills, the supervisor starts the
next Chromium without its pause, and the CDP proxy looks again at its poll's pace.

The check creates a browser (with the managed residential proxy when the target allows it, the
path the restart serves; a plain one otherwise), replays the create's restart in the guest, and
times, from the kill: the next Chromium's spawn, its DevTools answering, and a client through the
CDP proxy (port 3000, as the create's readiness probe asks). The spawn must come within
SPAWN_MAX_MS. Then a Chromium killed with no restart asked for must still wait the supervisor's
pause (CRASH_MIN_MS), so one that cannot start does not spin. A guest whose supervisor predates the
change (a template that serves creates while the current one builds) is reported and skipped.
"""
import os
import re

from checks_browsers import _record_browser_log, browsers_on, failure_metric
from core import Fail, Skip, check, clock

# Old supervisor: 1.0 s pause plus two process scans, 1325-1367 ms on Dev. New: 246-385 ms with the
# fork-per-process scans main still has (#3965 makes those ~5 ms). Room for a loaded lane host.
SPAWN_MAX_MS = 700
CRASH_MIN_MS = 900
PROXY_MAX_MS = 15000

# The create's restart text (proxy.ts RESTART_CHROMIUM): the mark, then every Chromium killed.
_KILL = 'for d in /proc/[0-9]*; do read -r n 2>/dev/null <$d/comm || n=; case $n in chromium*|chrome*) kill -9 ${d#/proc/} 2>/dev/null;; esac; done'
_MAIN_PID = ('for d in /proc/[0-9]*; do read -r n 2>/dev/null <$d/comm || n=; [ "$n" = chromium ] || continue; '
             'case "$(tr \'\\0\' \' \' <$d/cmdline 2>/dev/null)" in /usr/bin/chromium*) echo ${d#/proc/}; break;; esac; done')
# image.ts cdpProbeCmd's client: Browser.getVersion through the CDP proxy, tried every 50 ms.
_CLIENT = ("const end=Date.now()+15000;const f=()=>{let done=0;const w=new WebSocket('ws://127.0.0.1:3000/');"
           "const fin=(t)=>{if(done)return;done=1;clearTimeout(k);try{w.close()}catch{}if(t)process.exit(0);"
           "Date.now()<end?setTimeout(f,50):process.exit(1)};const k=setTimeout(()=>fin(),2000);"
           "w.onopen=()=>w.send(JSON.stringify({id:1,method:'Browser.getVersion'}));"
           "w.onmessage=(m)=>{let r;try{r=JSON.parse(m.data)}catch{}if(r&&r.id===1)fin(r.result&&r.result.product)};"
           "w.onerror=w.onclose=()=>fin()};f()")


def guest_script():
    """One exec: which supervisor runs, then a requested restart and an unrequested exit, each timed
    in the guest from its kill. The bracket keeps the supervisor pattern off this exec's own shell."""
    ms = 'echo $(( ($(date +%s%N) - t) / 1000000 ))'
    wait_new = (f'i=0; while :; do p=$({_MAIN_PID}); [ -n "$p" ] && [ "$p" != "$old" ] && break; '
                'i=$((i+1)); [ $i -gt 1000 ] && break; sleep 0.01; done')
    return (
        "if grep -qae 'r[m] $R/restart' /proc/[0-9]*/cmdline 2>/dev/null; then echo sup=new; else echo sup=old; fi\n"
        f"i=0; until [ -n \"$({_MAIN_PID})\" ] && curl -sf -m 1 http://127.0.0.1:9222/json/version >/dev/null 2>&1; do i=$((i+1)); [ $i -gt 750 ] && break; sleep 0.02; done\n"
        f"old=$({_MAIN_PID}); t=$(date +%s%N)\n"
        f": >/run/pt-browser/restart 2>/dev/null; {_KILL}\n"
        f"( node -e \"{_CLIENT}\" && echo \"proxy_ms=$({ms})\" >/tmp/giga-restart-pp ) &\n"
        f"pc=$!\n{wait_new}; echo \"spawn_ms=$({ms})\"\n"
        f"i=0; until curl -sf -m 1 http://127.0.0.1:9222/json/version >/dev/null 2>&1; do i=$((i+1)); [ $i -gt 750 ] && break; sleep 0.02; done; echo \"devtools_ms=$({ms})\"\n"
        "wait $pc; cat /tmp/giga-restart-pp 2>/dev/null; rm -f /tmp/giga-restart-pp\n"
        f"old=$p; t=$(date +%s%N); {_KILL}\n"
        f"{wait_new}; echo \"crash_spawn_ms=$({ms})\"\n"
        "[ -e /run/pt-browser/restart ] && echo mark=left || echo mark=gone"
    )


def parse(out):
    got = {}
    for line in str(out).splitlines():
        m = re.fullmatch(r"\s*(sup|mark|spawn_ms|devtools_ms|proxy_ms|crash_spawn_ms)=(\S+)\s*", line)
        if m:
            got[m.group(1)] = int(m.group(2)) if m.group(2).isdigit() else m.group(2)
    return got


@check("browsers.restart_on_request", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_restart_on_request(ctx):
    """A restart the create asks for starts the next Chromium at once and the CDP proxy is back on it; a crash still pauses."""
    with browsers_on(ctx), failure_metric(ctx):
        ctx.reserve()
        name = f"giga-restart-{os.urandom(4).hex()}"
        t0 = clock()
        code, made, _ = ctx.req("POST", "/v1/browsers", {"name": name, "proxy": {"type": "managed", "country": "US"}},
                                timeout=240, retry_503=False)
        proxied = code == 201
        if code in (400, 402, 403):
            # No residential provider here, or the org may not use it: the restart is the same without.
            code, made, _ = ctx.req("POST", "/v1/browsers", {"name": name}, timeout=240, retry_503=False)
        if code == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable":
            raise Skip("the browser template is not ready on this target")
        sid = made.get("sandbox_id") if isinstance(made, dict) else None
        if sid:
            ctx.adopt(sid)
        if code != 201 or not isinstance(made, dict) or made.get("status") != "running" or not sid:
            raise Fail(f"create -> {code}: {str(made)[:200]}")
        ctx.time("browser_create", (clock() - t0) * 1000)
        ctx.metric("managed_proxy", proxied)
        try:
            out, _, _ = ctx.exec(sid, guest_script(), timeout_ms=60000)
            t = parse(out)
            for k in ("spawn_ms", "devtools_ms", "proxy_ms", "crash_spawn_ms"):
                if k in t:
                    ctx.metric(k, t[k])
            if t.get("sup") != "new":
                raise Skip(f"served by a template from before the restart mark (next Chromium {t.get('spawn_ms')} ms after "
                           "the kill); the current template is still building")
            if "spawn_ms" not in t or "proxy_ms" not in t:
                raise Fail(f"the restart was not seen through: {str(out).strip()[:300]!r}")
            if t["spawn_ms"] > SPAWN_MAX_MS:
                raise Fail(f"the next Chromium started {t['spawn_ms']} ms after a requested restart, over {SPAWN_MAX_MS} ms")
            if t["proxy_ms"] > PROXY_MAX_MS:
                raise Fail(f"a client got through the CDP proxy {t['proxy_ms']} ms after the restart, over {PROXY_MAX_MS} ms")
            if t.get("mark") != "gone":
                raise Fail("the restart mark was left behind: the next crash would skip the pause")
            if t.get("crash_spawn_ms", 0) < CRASH_MIN_MS:
                raise Fail(f"a Chromium that exited by itself was started again after {t.get('crash_spawn_ms')} ms, "
                           f"under the supervisor's {CRASH_MIN_MS} ms pause")
        except Fail:
            _record_browser_log(ctx, sid)
            raise
        finally:
            ctx.req("DELETE", f"/v1/browsers/{made['id']}", timeout=120)
