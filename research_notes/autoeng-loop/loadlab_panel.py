"""loadlab_panel — the panel side of the giga Load Lab (verify/giga/LOADLAB.md).

The page (`/loadlab`) builds a run spec (target, a MIX of load generators, workflows and checks
to run under it), starts it, and draws the run live from the bench-CP Load Lab API. This module
holds the page, a server-side proxy to that API, and a mock of the same contract for development.

  LOADLAB_URL         the engine's /v1 base (default http://78.232.61.137:8090/v1); "mock" serves
                      the built-in mock instead (development, render checks)
  LOADLAB_TOKEN_FILE  the bearer token file (default /root/.loadlab-token, mode 600). The token is
                      added server-side on every proxied call; it never reaches the browser or a log.

Safety: the proxy refuses any spec whose target is prod before it is forwarded (the engine refuses
it again); only /loadlab/api/<path> with a conservative character set is forwarded.
"""
from __future__ import annotations

import json
import math
import os
import random
import re
import threading
import time
import urllib.error
import urllib.request

LOADLAB_URL = os.environ.get("LOADLAB_URL", "http://78.232.61.137:8090/v1").rstrip("/")
TOKEN_FILE = os.environ.get("LOADLAB_TOKEN_FILE", "/root/.loadlab-token")
MOCK = LOADLAB_URL == "mock"
MAX_BODY = 64 * 1024

_PATH = re.compile(r"^[A-Za-z0-9_\-./]{1,200}$")
_QUERY = re.compile(r"^[A-Za-z0-9_\-.=&%:,]{0,400}$")
_tok = {"mtime": None, "value": ""}


def _token():
    try:
        st = os.stat(TOKEN_FILE)
    except OSError:
        return ""
    if _tok["mtime"] != st.st_mtime:
        try:
            with open(TOKEN_FILE) as f:
                _tok.update(value=f.read().strip(), mtime=st.st_mtime)
        except OSError:
            return ""
    return _tok["value"]


def is_prod(spec) -> bool:
    """A spec aimed at prod in any spelling (target name, an URL) is refused."""
    t = str((spec or {}).get("target", "")).strip().lower()
    return t in ("prod", "production") or t.startswith("prod") or "platinum.dev" in t


def _err(code, msg, **extra):
    return code, json.dumps({"error": msg, **extra}).encode()


def proxy(method: str, rest: str, query: str, body: bytes | None):
    """(status, json bytes) for /loadlab/api/<rest>?<query>."""
    if not _PATH.match(rest or "") or ".." in rest or not _QUERY.match(query or ""):
        return _err(400, "bad path")
    if method == "POST":
        if body is not None and len(body) > MAX_BODY:
            return _err(413, "spec too large")
        if rest.rstrip("/") == "runs":
            try:
                spec = json.loads(body or b"{}")
            except ValueError:
                return _err(400, "spec is not JSON")
            if not isinstance(spec, dict):
                return _err(400, "spec must be an object")
            if is_prod(spec):
                return _err(400, "prod is never a Load Lab target (synthetic only, never load)")
    if MOCK:
        return MOCK_ENGINE.handle(method, rest, query, body)
    tok = _token()
    if not tok:
        return _err(503, "Load Lab token missing on the panel (LOADLAB_TOKEN_FILE)")
    url = f"{LOADLAB_URL}/{rest}" + (f"?{query}" if query else "")
    req = urllib.request.Request(url, data=(body or b"{}") if method == "POST" else None, method=method,
                                 headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json",
                                          "User-Agent": "benchboard-loadlab/1"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read() or json.dumps({"error": f"engine answered {e.code}"}).encode()
    except Exception as e:  # noqa: BLE001 — never echo the URL/token, only the failure class
        return _err(502, "Load Lab engine unreachable", detail=type(e).__name__)


# ---------------------------------------------------------------------------------------------
# Mock engine: the LOADLAB.md contract, synthetic data. For development and the render check only.
# ---------------------------------------------------------------------------------------------
_GENS = [
    ("C1", "create storm", "bursts of creates (L2)"), ("C2", "resume storm", "many stopped boxes start at once (L5)"),
    ("C3", "stop storm", "dirty-RAM boxes stop together; snapshot uploads (L6)"), ("C4", "fork storm", "fan-out forks (L11)"),
    ("C5", "cold template wave", "first creates of a fresh template (L20)"), ("C6", "tenant flood", "another org at its limits (L8)"),
    ("C7", "stream firehose", "stdin + stream output + PTYs (L7)"), ("C8", "API read saturation", "list/get/usage polling (L9)"),
    ("C9", "template build storm", "concurrent from-image builds (L10)"), ("C10", "network saturation", "egress + preview ingress (L12)"),
    ("C11", "file I/O", "parallel 200 MB uploads/downloads (L13)"), ("C12", "memory pressure", "fill to the guard (L14)"),
    ("C13", "disk pressure", "fill disks to the guard (L15)"), ("C14", "CPU noisy neighbour", "neighbours spin every core (L4)"),
    ("C15", "host-agent restart", "fault: restart the agent (L17a)"), ("C16", "CP blue-green deploy", "fault: CP swap (L17b)"),
    ("C17", "S3 latency/errors", "fault: +500 ms / 5% errors on S3 (L17d)"), ("C18", "DB latency", "fault: +20 ms DB (L17e)"),
    ("C19", "host↔CP link drop", "fault: 30 s link cut (L17f)"), ("C20", "host-agent upgrade roll", "fault: deploy-hosts style roll (L22)"),
]
_WFS = [("W1", "agent quick session", "episodic", None), ("W2", "coding session", "episodic", None),
        ("W3", "CI job", "episodic", None), ("W4", "data job 200 MB", "episodic", None),
        ("W5", "interactive terminal", "continuous", 1000), ("W6", "live preview app", "continuous", 2000),
        ("W7", "log stream", "continuous", 1000), ("W8", "long-lived agent", "episodic", None),
        ("W9", "fork fan-out", "episodic", None), ("W10", "snapshot to template", "episodic", None),
        ("W11", "docker in sandbox", "episodic", None), ("W12", "autostop and wake", "episodic", None),
        ("W13", "shared volume", "episodic", None), ("W14", "secrets over TLS", "episodic", None),
        ("W15", "compat SDKs", "episodic", None), ("W16", "idle box stays idle", "episodic", None)]
_CHECKS = [("lifecycle.create_exec_delete", "lifecycle", "light"), ("exec.rtt", "exec", "light"),
           ("files.binary_10mib_roundtrip", "files", "light"), ("network.edge_first_byte_and_keepalive", "network", "light"),
           ("integrity.stop_start_keeps_ram_process_clock", "integrity", "light"), ("startkind.resume.local_fresh", "startkind", "light")]
_OPS = ["create", "start", "exec", "get", "expose"]


class _Mock:
    def __init__(self):
        self.runs: dict[str, dict] = {}
        self.lock = threading.Lock()
        self.n = 0

    def catalog(self):
        holder = "time-soak pid=4242 since 2026-10-17T03:21Z" if int(time.time() / 600) % 2 else None
        faults = {f"C{i}" for i in range(15, 21)}
        return {"targets": [{"id": "twin", "scale": "normal", "lock": "/run/bench-twin.lock", "holder": None, "busy": False,
                             "hosts": 1, "cpus_note": "1 host, 8 CPU, prod build", "max_mix_rate_x": 4.0},
                            {"id": "lane", "scale": "large", "lock": "/run/giga-lane.lock", "holder": holder, "busy": bool(holder),
                             "hosts": 2, "cpus_note": "2 hosts + own CP, prod build", "max_mix_rate_x": 8.0},
                            {"id": "dev", "scale": "small", "lock": None, "holder": None, "busy": False,
                             "hosts": 2, "cpus_note": "Development, 2 hosts, shared with the team: small scale only", "max_mix_rate_x": 1.0}],
                "generators": [{"id": g, "name": n, "what": w, "kind": "fault" if g in faults else "load",
                                "dangerous": g in ("C12", "C13"),
                                "targets": ["lane"] if g in ("C16", "C19") else (["twin", "lane"] if g in faults | {"C12", "C13"} else ["twin", "lane", "dev"]),
                                "intensity": {"min": 0.1, "max": 1.0, "default": 1.0}} for g, n, w in _GENS] +
                              [{"id": "mix", "name": "prod mix (L3 open loop)", "what": "prod's op mix as Poisson arrivals at rate_x × prod's average rate",
                                "kind": "load", "targets": ["twin", "lane", "dev"],
                                "rate_x": {"min": 0.1, "default": 1.0, "max": {"twin": 4.0, "lane": 8.0, "dev": 1.0}}}],
                "workflows": [{"id": w, "name": n, "kind": k, "gap_budget_ms": g} for w, n, k, g in _WFS],
                "checks": [{"id": c, "category": cat, "cost": cost, "kind": "correctness"} for c, cat, cost in _CHECKS],
                "presets": [{"id": "prod-mix-2x-interactive", "name": "prod mix 2× + terminal/preview/log victims",
                             "spec": {"target": "lane", "duration_s": 600, "label": "prod mix 2× vs terminal / preview / log",
                                      "load": [{"gen": "mix", "rate_x": 2.0}], "workflows": ["W5", "W6", "W7"], "checks": ["exec.rtt"], "reps": 3}}],
                "limits": {"max_duration_s": 1800, "max_warmup_s": 120, "max_generators": 6, "max_workflows": 8, "max_checks": 10, "reps": [1, 5]},
                "mock": True}

    def start(self, spec):
        with self.lock:
            self.n += 1
            rid = time.strftime("%Y%m%dT%H%M%S", time.gmtime()) + f"-mock{self.n:02d}"
            self.runs[rid] = {"id": rid, "spec": spec, "created": time.time(), "stopped": None}
        return {"id": rid, "state": "queued"}

    def _phase(self, r, now=None):
        now = now or time.time()
        sp = r["spec"]
        q = r["created"] + 4
        w = q + min(int(sp.get("warmup_s", 30)), 15)
        e = w + min(int(sp.get("duration_s", 300)), 240)
        if r["stopped"] and now >= r["stopped"]:
            return "stopped", q, w, min(e, r["stopped"])
        if now < q - 2:
            return "queued", q, w, e
        if now < q:
            return "launching", q, w, e
        if now < w:
            return "warmup", q, w, e
        if now < e:
            return "running", q, w, e
        if now < e + 5:
            return "cooldown", q, w, e
        return "done", q, w, e

    def _point(self, r, t):
        sp = r["spec"]
        noh = sp.get("target") == "dev"  # the engine has no host SSH on Dev: host {} means "not measured"
        rng = random.Random(f"{r['id']}{int(t)}")
        intensity = sum(float(g.get("intensity", g.get("rate_x", 1.0))) for g in sp.get("load") or []) or 0.2
        wave = 1 + 0.35 * math.sin(t / 37.0)
        by = {o: round(max(0.0, base * intensity * wave * rng.uniform(0.8, 1.2)), 2)
              for o, base in zip(_OPS, (0.6, 2.4, 22.0, 9.0, 1.5))}
        cpu = min(0.995, 0.25 + 0.3 * intensity * wave + rng.uniform(-0.04, 0.04))
        hosts = {h: {"cpu": round(min(0.999, cpu * (1.0 if i == 0 else 0.82)), 3), "mem_used": round(0.55 + 0.1 * intensity, 3),
                     "iowait": round(max(0.0, 0.05 * intensity * wave + rng.uniform(-0.02, 0.02)), 3),
                     "disk_busy": round(min(1.0, 0.2 * intensity * wave), 3), "net_rx_mbs": round(60 * intensity * wave, 1),
                     "net_tx_mbs": round(18 * intensity, 1), "vms": 20 + int(10 * intensity)}
                 for i, h in enumerate(["195.154.103.233", "195.154.103.228"][: (2 if sp.get("target") == "lane" else 1)])}
        if noh:
            hosts = {}
        hot = cpu > 0.9
        victims = {}
        for w in sp.get("workflows") or []:
            bad = hot and rng.random() < (0.35 if w in ("W5", "W7") else 0.08)
            victims[w] = {"ok": not bad, "gap_ms": int(rng.uniform(80, 260) * (8 if bad else 1))}
        st = self._phase(r, t)[0]
        return {"t": int(t), "phase": st, "host_access": not noh, "load": {"ops_s": round(sum(by.values()), 2), "by_op": by,
                                      "p50_ms": {"exec": int(9 + 6 * cpu), "start": int(380 + 400 * cpu), "create": int(900 + 700 * cpu)},
                                      "p99_ms": {"exec": int(30 + 300 * cpu ** 3), "start": int(900 + 2500 * cpu ** 3), "create": int(1800 + 3000 * cpu ** 3)},
                                      "shed_s": {"429": round(max(0.0, 0.4 * intensity - 0.3), 2), "503": round(1.5 if hot else 0.0, 2)},
                                      "err_s": round(0.05 if hot and rng.random() < 0.2 else 0.0, 2)},
                "host": hosts, "cp": {"loop_lag_ms": int(3 + 30 * cpu ** 4), "rss_mb": 600 + int(intensity * 40),
                                      "db_conns": 10 + int(8 * intensity), "req_s": round(sum(by.values()) * 1.3, 1)},
                "victims": victims}

    def detail(self, rid):
        r = self.runs.get(rid)
        if not r:
            return None
        st, q, w, e = self._phase(r)
        noh = r["spec"].get("target") == "dev"
        out = {"id": rid, "label": r["spec"].get("label") or "", "target": r["spec"].get("target"), "spec": r["spec"],
               "state": st, "phase": ("load" if st == "warmup" else None), "created": r["created"], "started": q,
               "running_since": w if st not in ("queued", "launching", "warmup") else None,
               "ended": e if st in ("done", "stopped") else None, "holder": None, "host_access": not noh,
               "hosts": [] if noh else ["195.154.103.233", "195.154.103.228"][: (2 if r["spec"].get("target") == "lane" else 1)],
               "host_note": "no host access: Dev hosts are not reachable from the bench CP (CP-side metrics only)" if noh else None}
        if st in ("done", "stopped"):
            out["summary"] = self.summary(r, q, e)
        return out

    def summary(self, r, start, end):
        pts = [self._point(r, t) for t in range(int(start), int(end))]
        grades, why = {}, {}
        for w in r["spec"].get("workflows") or []:
            bad = [p for p in pts if not p["victims"].get(w, {}).get("ok", True)]
            grades[w] = "✗" if len(bad) > 3 else ("~" if bad else "✓")
            if bad:
                why[w] = [f"gap {bad[0]['victims'][w]['gap_ms']} ms at {time.strftime('%H:%M:%S', time.gmtime(bad[0]['t']))} (host cpu {max(h['cpu'] for h in bad[0]['host'].values()):.2f})"]
        checks = {c: {"pass": len(pts) // 15, "fail": 1 if c == "lifecycle.create_exec_delete" else 0} for c in r["spec"].get("checks") or []}
        ops = [p["load"]["ops_s"] for p in pts] or [0]
        noh = r["spec"].get("target") == "dev"
        hosts = {}
        for p in pts:
            for h, v in p["host"].items():
                m = hosts.setdefault(h, {"cpu": 0, "mem_used": 0, "iowait": 0, "disk_busy": 0, "vms": 0})
                for k in m:
                    m[k] = max(m[k], v.get(k) or 0)
        p50 = {o: int(min(p["load"]["p50_ms"].get(o, 9e9) for p in pts)) for o in ("exec", "start", "create")} if pts else {}
        p99 = {o: int(max(p["load"]["p99_ms"].get(o, 0) for p in pts)) for o in ("exec", "start", "create")} if pts else {}
        slow = [{"t": int(start) + 40, "op": "create", "code": 201, "ms": 7420, "attempt_ms": 1910, "client_wait": True},
                {"t": int(start) + 90, "op": "get", "code": 200, "ms": 11499, "attempt_ms": 11499, "client_wait": False}]
        return {"grades": grades, "why": why, "checks": checks,
                "load": {"achieved_ops_s": round(sum(ops) / len(ops), 1), "shed_pct": 2.7, "err_pct": 0.0,
                         "p50_ms": p50, "p99_ms": p99, "max_ms": {o: v * 2 for o, v in p99.items()},
                         "n": {o: 40 * len(pts) // 60 + 1 for o in p50}, "slow": slow},
                "peaks": {"host_cpu": None if noh else max((h["cpu"] for h in hosts.values()), default=0),
                          "cp_loop_lag_ms": max((p["cp"]["loop_lag_ms"] for p in pts), default=0),
                          "hosts": hosts, "window": "whole run"},
                "host_access": not noh,
                "host_note": "no host access: Dev hosts are not reachable from the bench CP (CP-side metrics only)" if noh else None,
                "state_loss": [], "leaked": 0}

    def series(self, rid, since):
        r = self.runs.get(rid)
        if not r:
            return None
        st, q, w, e = self._phase(r)
        hi = min(time.time(), e)
        lo = max(q, since + 1 if since else q)
        return {"points": [self._point(r, t) for t in range(int(lo), int(hi))]}

    def events(self, rid, since):
        r = self.runs.get(rid)
        if not r:
            return None
        st, q, w, e = self._phase(r)
        ev = [{"t": int(q), "type": "phase", "state": "warmup", "phase": "setup", "target": r["spec"].get("target")}]
        if time.time() >= w:
            ev.append({"t": int(w), "type": "phase", "state": "running", "until": int(e)})
        for g in r["spec"].get("load") or []:
            ev.append({"t": int(q) + 1, "type": "generator", "gen": g.get("gen"), "status": "started"})
        for t in range(int(w), int(min(time.time(), e)), 12):
            for c in r["spec"].get("checks") or []:
                ok = not (c == "lifecycle.create_exec_delete" and t % 96 == 0)
                ev.append({"t": t, "type": "check", "check": c, "status": "pass" if ok else "fail", "wall_ms": 900,
                           **({} if ok else {"detail": "create -> 503 host saturated"})})
            for wf in r["spec"].get("workflows") or []:
                if wf in ("W1", "W8") and t % 36 == 0:
                    ev.append({"t": t, "type": "workflow", "row": wf, "rep": 1 + (t // 36) % 3, "status": "pass"})
            if t % 60 == 0 and len(r["spec"].get("load") or []) > 1:
                ev.append({"t": t, "type": "shed_burst", "sheds_s": 7, "codes": [503]})
            if t % 84 == 0:
                ev.append({"t": t, "type": "slow_request", "source": "load", "op": "create", "code": 201, "ms": 7420,
                           "attempt_ms": 1910, "backoff_ms": 5400, "started": t - 7.4})
            if t % 96 == 0:
                ev.append({"t": t, "type": "slow_request", "source": "victim", "op": "get", "code": 200, "ms": 11499,
                           "attempt_ms": 11499, "backoff_ms": 0, "started": t - 11.5})
        if st in ("done", "stopped"):
            ev.append({"t": int(e), "type": "phase", "state": st})
        return {"events": [x for x in ev if x["t"] > (since or 0)]}

    def handle(self, method, rest, query, body):
        q = dict(kv.split("=", 1) for kv in (query or "").split("&") if "=" in kv)
        parts = rest.strip("/").split("/")
        if method == "GET" and parts == ["catalog"]:
            return 200, json.dumps(self.catalog()).encode()
        if parts == ["runs"]:
            if method == "POST":
                spec = json.loads(body or b"{}")
                if spec.get("target") not in ("twin", "lane", "dev"):
                    return _err(400, "unknown target")
                return 201, json.dumps({**self.start(spec), "warnings": [], "spec": spec}).encode()
            runs = []
            for k in sorted(self.runs, reverse=True)[: int(q.get("limit", 50))]:
                d = self.detail(k)
                full = d.get("summary")
                short = None if not full else {"grades": full["grades"], "shed_pct": full["load"]["shed_pct"], "err_pct": full["load"]["err_pct"],
                                               "achieved_ops_s": full["load"]["achieved_ops_s"], "state_loss": len(full["state_loss"]),
                                               "leaked": full["leaked"], "checks": {c: {"pass": v["pass"], "fail": v["fail"]} for c, v in full["checks"].items()}}
                runs.append({k2: d.get(k2) for k2 in ("id", "label", "target", "state", "created", "started", "ended", "error")} | {"summary": short})
            return 200, json.dumps({"runs": runs}).encode()
        if len(parts) >= 2 and parts[0] == "runs":
            rid = parts[1]
            if rid not in self.runs:
                return _err(404, "no such run")
            if len(parts) == 2:
                return 200, json.dumps(self.detail(rid)).encode()
            if parts[2] == "series":
                return 200, json.dumps(self.series(rid, float(q.get("since", 0) or 0))).encode()
            if parts[2] == "events":
                return 200, json.dumps(self.events(rid, float(q.get("since", 0) or 0))).encode()
            if parts[2] == "stop" and method == "POST":
                self.runs[rid]["stopped"] = time.time()
                return 200, json.dumps({"id": rid, "state": "stopping"}).encode()
        if parts == ["compare"]:
            a, b = self.detail(q.get("a", "")), self.detail(q.get("b", ""))
            if not a or not b:
                return _err(404, "no such run")
            sa, sb = a.get("summary") or {}, b.get("summary") or {}
            if not sa or not sb:
                return _err(404, "both runs need a summary")
            d = lambda x, y: round(y - x, 3) if isinstance(x, (int, float)) and isinstance(y, (int, float)) else None
            la, lb = sa.get("load") or {}, sb.get("load") or {}
            delta = {k: d(la.get(k), lb.get(k)) for k in ("achieved_ops_s", "shed_pct", "err_pct")}
            delta["host_cpu_peak"] = d((sa.get("peaks") or {}).get("host_cpu"), (sb.get("peaks") or {}).get("host_cpu"))
            wf = set(sa.get("grades") or {}) | set(sb.get("grades") or {})
            delta["grades"] = {r: [(sa.get("grades") or {}).get(r), (sb.get("grades") or {}).get(r)] for r in sorted(wf)}
            return 200, json.dumps({"a": sa, "b": sb, "delta": delta}).encode()
        return _err(404, "not found")


MOCK_ENGINE = _Mock()


# ---------------------------------------------------------------------------------------------
# The page. Self-contained: inline CSS/JS, hand-drawn SVG charts, no external scripts (Geist from
# Google Fonts, system font when it does not load). Same tokens as the bench panel: pure black,
# hairline borders, neutral series colours; green/amber/red/blue only ever mean ok/warn/fail/running.
# ---------------------------------------------------------------------------------------------
HTML = r"""<!doctype html><html lang=en><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1">
<title>Load Lab</title>
<link rel=preconnect href="https://fonts.googleapis.com"><link rel=preconnect href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500&display=swap" rel=stylesheet>
<style>
:root{color-scheme:dark;--bg:#000;--card:#0a0a0a;--line:#1f1f1f;--ring:#27272a;--fg:#fafafa;--mut:#a1a1aa;--dim:#71717a;--in:#09090b;
 --ok:#22c55e;--bad:#ef4444;--warn:#f59e0b;--run:#3b82f6;--r:8px;
 --sans:Geist,Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;--mono:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,monospace}
*{box-sizing:border-box}
html,body{background:var(--bg)}
body{margin:0;color:var(--fg);font:14px/1.5 var(--sans);-webkit-font-smoothing:antialiased;font-variant-numeric:tabular-nums}
a{color:var(--fg);text-decoration:none}a:hover{text-decoration:underline}
header{position:sticky;top:0;z-index:10;background:rgba(0,0,0,.9);border-bottom:1px solid var(--line)}
.bar{max-width:1440px;margin:0 auto;padding:0 24px;height:52px;display:flex;align-items:center;gap:12px}
.brand{font-weight:600;font-size:14px}
.env{font:12px var(--mono);color:var(--mut);border:1px solid var(--line);border-radius:6px;padding:1px 8px;display:inline-flex;align-items:center;gap:6px}
.upd{margin-left:auto;color:var(--dim);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
nav{max-width:1440px;margin:0 auto;padding:0 16px;display:flex;gap:4px;overflow-x:auto}
nav a{color:var(--mut);font-size:13px;padding:8px 8px 10px;border-bottom:1px solid transparent;white-space:nowrap}
nav a:hover{color:var(--fg);text-decoration:none}nav a.on{color:var(--fg);border-bottom-color:var(--fg)}
main{max-width:1440px;margin:0 auto;padding:24px;display:grid;grid-template-columns:340px minmax(0,1fr);gap:24px;align-items:start}
@media(max-width:1060px){main{grid-template-columns:minmax(0,1fr)}}
@media(max-width:720px){.bar,main{padding-left:16px;padding-right:16px}.upd{display:none}}
h2{font-size:14px;font-weight:600;margin:0}
.h{display:flex;align-items:center;gap:12px;margin:0 0 12px;min-height:28px}.h .s{color:var(--dim);font-size:12px}.h .end{margin-left:auto}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);min-width:0}
.sub{color:var(--dim);font-size:12px}.mut{color:var(--mut)}
.mono,code{font-family:var(--mono);font-size:12px}code{color:var(--mut)}
.dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:#3f3f46;flex:none;vertical-align:middle}
.badge{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:20px;padding:0 8px;border:1px solid var(--line);border-radius:6px;color:var(--mut);white-space:nowrap}
/* builder */
.sec{padding:16px;border-bottom:1px solid var(--line)}.sec:last-child{border-bottom:0}
.sec h3{margin:0 0 12px;font-size:13px;font-weight:600;display:flex;align-items:center;gap:8px}.sec h3 .sub{font-weight:400;margin-left:auto}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.tgts{display:flex;flex-direction:column;gap:6px}
.tgt{border:1px solid var(--line);border-radius:6px;padding:7px 10px;cursor:pointer;min-width:0;display:flex;align-items:center;gap:8px}
.tgt:hover{border-color:var(--ring)}.tgt.sel{border-color:#71717a;background:#111}
.tgt b{font-size:13px;font-weight:500}.tgt .sub{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.tgt .lk{margin-left:auto;display:flex;align-items:center;gap:6px;flex:none}
.gen{border:1px solid var(--line);border-radius:6px;padding:10px 12px;margin-top:8px}
.gen .gh{display:flex;justify-content:space-between;gap:8px;align-items:baseline;font-size:13px}
.gen .gd{color:var(--dim);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin:2px 0 6px}
.gen .warnl{color:var(--warn);font-size:12px;margin-bottom:6px}
.gen .row{flex-wrap:nowrap}.gen .val{font-size:12px;color:var(--mut);min-width:68px;text-align:right;white-space:nowrap}
input[type=range]{width:100%;accent-color:#fafafa;height:16px;margin:0}
button{background:transparent;color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:5px 12px;font:13px var(--sans);cursor:pointer}
button:hover{border-color:var(--ring);background:#111}button:disabled{opacity:.45;cursor:not-allowed;background:transparent}
button.primary{background:#fafafa;border-color:#fafafa;color:#09090b;font-weight:500;width:100%;padding:8px 12px}
button.primary:hover{background:#e4e4e7}button.primary:disabled{background:#27272a;border-color:#27272a;color:var(--dim);opacity:1}
button.stop{color:var(--bad)}
button.x{border:0;padding:0 4px;color:var(--dim);background:none;font-size:14px;line-height:1}button.x:hover{color:var(--fg)}
select,input[type=text],input[type=number],input[type=search]{background:var(--in);color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:6px 10px;font:13px var(--sans);outline:none;min-width:0}
select:focus,input:focus{border-color:#52525b}
.field{display:flex;flex-direction:column;gap:6px;font-size:12px;color:var(--mut)}
.f2{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:12px}
.chips{display:flex;flex-wrap:wrap;gap:6px}
.chip{border:1px solid var(--line);border-radius:6px;padding:2px 8px;cursor:pointer;font-size:12px;color:var(--mut);user-select:none;white-space:nowrap}
.chip:hover{border-color:var(--ring)}.chip.on{color:var(--fg);border-color:#71717a;background:#111}
.lst{max-height:168px;overflow:auto;border:1px solid var(--line);border-radius:6px;padding:4px 0;margin-top:8px}
.lst label{display:flex;gap:8px;align-items:center;font-size:12px;padding:3px 10px;cursor:pointer}.lst label:hover{background:#111}
.lst label .sub{margin-left:auto;white-space:nowrap}.lst label .mono{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lst label input{flex:none}
input[type=checkbox]{accent-color:#fafafa;margin:0}
.err{border:1px solid #7f1d1d;color:#fca5a5;border-radius:6px;padding:8px 10px;margin-top:8px;font-size:12px;display:none}
.empty{color:var(--dim);padding:32px 16px;text-align:center;font-size:13px}
/* live */
.status{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.status .state{font-size:20px;font-weight:600;display:flex;align-items:center;gap:10px}.status .state .dot{width:8px;height:8px}
.status .ttl{font-size:14px;color:var(--mut);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.meta{color:var(--dim);font-size:12px;margin-top:4px}
.prog{height:2px;background:var(--line);border-radius:2px;overflow:hidden;margin-top:12px}.prog>i{display:block;height:100%}
.stats{display:flex;gap:32px;flex-wrap:wrap;margin-top:16px}
.stat .l{font-size:12px;color:var(--dim)}.stat .v{font-size:20px;font-weight:600}
.grades{display:flex;gap:6px;flex-wrap:wrap;margin-top:16px}
.g{display:inline-flex;align-items:center;gap:4px;font-size:12px;line-height:20px;padding:0 8px;border:1px solid var(--line);border-radius:6px;color:var(--mut);white-space:nowrap}
.g.ok{color:var(--ok)}.g.mid{color:var(--warn)}.g.bad{color:var(--bad)}.g.na{color:var(--dim)}
.charts{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:12px;margin-top:24px}
#c_hosts{display:contents}
.ch{position:relative;background:var(--card);border:1px solid var(--line);border-radius:var(--r);padding:12px 12px 8px;min-width:0}
.ch .t{font-size:13px;font-weight:500;display:flex;justify-content:space-between;gap:8px;align-items:baseline}.ch .t .sub{font-weight:400}
.leg{display:flex;flex-wrap:wrap;gap:2px 12px;font-size:12px;color:var(--dim);margin:4px 0 6px}
.leg span{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}.leg b{color:var(--mut);font-weight:500}
.leg i{display:inline-block;width:10px;height:0;border-top:1.5px solid}.leg i.d{border-top-style:dashed}
svg{display:block;width:100%}
.tip{position:absolute;pointer-events:none;background:#0a0a0a;border:1px solid var(--ring);border-radius:6px;padding:6px 8px;font-size:12px;z-index:5;white-space:nowrap;display:none}
.tip .v{font-weight:600;color:var(--fg)}
.tip i{display:inline-block;width:10px;height:0;border-top:1.5px solid;vertical-align:middle;margin-right:6px}
table{width:100%;border-collapse:collapse}
th,td{text-align:left;padding:8px 12px;border-bottom:1px solid var(--line);font-size:13px;vertical-align:middle}
th{color:var(--dim);font-weight:500;font-size:12px;white-space:nowrap}
tbody tr:last-child td{border-bottom:0}td.n,th.n{text-align:right}
tr.click{cursor:pointer}tr.click:hover td{background:#0f0f0f}tr.cur td{background:#111}
.board td{padding:7px 12px}.board td.name{white-space:nowrap}.board td.strip{width:42%;min-width:140px}
.board td.det{color:var(--dim);font-size:12px;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
details{border:1px solid var(--line);border-radius:var(--r);background:var(--card);margin-top:12px}
details>summary{cursor:pointer;padding:10px 16px;font-size:13px;color:var(--mut);list-style:none;display:flex;gap:8px}
details>summary::-webkit-details-marker{display:none}
details>summary::after{content:"+";margin-left:auto;color:var(--dim)}details[open]>summary::after{content:"\2212"}
details[open]>summary{border-bottom:1px solid var(--line);color:var(--fg)}
.ev{max-height:280px;overflow:auto;font-size:12px}
.ev div{padding:4px 16px;border-bottom:1px solid #141414;display:flex;gap:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ev .k{min-width:84px;color:var(--dim)}.ev .tm{color:var(--dim);font-family:var(--mono)}
.scroll{overflow-x:auto}
.mt{margin-top:32px}
</style></head><body>
<header><div class=bar><span class=brand>Platinum</span><span class=env id=eng>engine …</span><span class=upd id=tagline>Targets: twin · lane · dev. Prod is never a target.</span></div>
<nav id=nav><a data-h="#overview" href="/#overview">Overview</a><a data-h="#wins" href="/#wins">Wins</a><a data-h="#eval" href="/#eval">Eval</a><a class=on href="/loadlab">Load Lab</a><a data-h="#twin" href="/#twin">Twin</a></nav></header>
<main>
 <aside class="card form">
  <div class=sec><h3>Target</h3><div class=tgts id=targets></div></div>
  <div class=sec><h3>Load <span class=sub>several run together as a mix</span></h3><select id=addgen style="width:100%"></select>
   <div id=gens></div></div>
  <div class=sec><h3>Workflows &amp; checks</h3>
   <div class=sub style="margin-bottom:8px">Workflows under load <span id=wfsel></span></div><div class=chips id=wfs></div>
   <div class=sub id=wfhint style="margin-top:8px">Continuous workflows (terminal, preview, log stream) are sampled every 100 ms against their gap budget.</div>
   <div class=sub style="margin:16px 0 8px">Checks looped under load <span id=cksel></span></div>
   <input type=search id=ckq placeholder="Filter checks" style="width:100%">
   <div class=lst id=cks></div></div>
  <div class=sec><h3>Settings</h3>
   <label class=field>Label<input type=text id=label placeholder="What is this run for"></label>
   <label class=field style="margin-top:12px"><span style="display:flex;justify-content:space-between">Duration <b id=durv style="color:var(--fg);font-weight:500"></b></span><input type=range id=dur min=60 max=1800 step=30 value=300></label>
   <div class=f2><label class=field>Reps<input type=number id=reps min=1 max=5 value=3></label><label class=field>Warmup, s<input type=number id=warm min=0 max=120 value=30></label></div>
   <div class=sub style="margin:16px 0 8px">Presets</div><div class=chips id=presets></div></div>
  <div class=sec><button class=primary id=start>Start</button>
   <div class=sub id=why style="margin-top:8px"></div>
   <div class=err id=starterr></div></div>
 </aside>
 <div style="min-width:0">
  <div class=h><h2>Run</h2><span class=end><button class=stop id=stop style="display:none">Stop</button></span></div>
  <div id=live><div class="card empty">Start a run, or pick one from the history.</div></div>
  <div class="h mt"><h2>History</h2><span class=s>select two to compare</span><span class=end><button id=cmp disabled>Compare</button></span></div>
  <div id=hist class="card scroll"><div class=empty>Loading…</div></div><div id=cmpout></div>
 </div>
</main>
<script>
const $=id=>document.getElementById(id);
const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
// Series colours are neutral; green/amber/red/blue are kept for state.
const PAL=['#fafafa','#60a5fa','#a78bfa','#71717a'];
const ST={good:'#22c55e',warn:'#f59e0b',serious:'#f59e0b',crit:'#ef4444',idle:'#52525b',run:'#3b82f6'};
const MAXPTS=2400;
var OPENS={};
let CAT=null, RUNS=[], SEL=null, RUN=null, SER=[], EVT=[], lastT=0, lastE=0, CMP=new Set();
const spec={target:null,duration_s:300,label:'',load:[],workflows:[],checks:[],reps:3,warmup_s:30};

async function api(path,opt){
  const r=await fetch('/loadlab/api/'+path,opt); const tx=await r.text(); let j; try{j=JSON.parse(tx)}catch(e){j={raw:tx}}
  if(!r.ok){const e=new Error((j&&j.error)||('HTTP '+r.status)); e.status=r.status; e.body=j; throw e;} return j;}
const post=(p,b)=>api(p,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b||{})});
const fmtT=t=>t?new Date(t*1000).toISOString().slice(11,19):'—';
const dur=s=>{s=Math.max(0,Math.round(s));return (s>=3600?Math.floor(s/3600)+'h':'')+String(Math.floor(s%3600/60)).padStart(s>=3600?2:1,'0')+':'+String(s%60).padStart(2,'0')};
const rng=o=>{if(!o)return{min:0.1,max:1,default:1}; if(Array.isArray(o))return{min:+o[0],max:+o[1],default:+(o[2]??1)}; return{min:+(o.min??0.1),max:(typeof o.max==='object'?o.max:+(o.max??1)),default:+(o.default??1)}};
const genKey=g=>(g&&g.rate_x!=null&&g.intensity==null)?'rate_x':'intensity';
const gradeCls=g=>g==='✓'?'ok':g==='~'?'mid':g==='✗'?'bad':'na';
const ACTIVE=['queued','launching','waiting','warmup','running','cooldown'];
const holderOf=t=>t&&(t.lock_holder||t.holder)||null; const busyOf=t=>!!(t&&(t.busy||holderOf(t)));
const LIM=k=>CAT&&((CAT.limits&&CAT.limits[k]!=null)?CAT.limits[k]:CAT[k]);
const nLoss=x=>Array.isArray(x)?x.length:(x|0);
const dot=c=>`<span class=dot style="background:${c}"></span>`;
const keep=(k)=>`${OPENS[k]?'open':''} ontoggle="OPENS['${k}']=this.open"`;
function normEvent(e){const k=e.kind||e.type||''; const o=Object.assign({},e,{kind:k}); o.name=e.name||e.check||e.row||e.gen||'';
  const st=e.status||e.state;
  if(e.ok===undefined){ if(k==='check'||(k==='workflow'&&st&&st!=='up')) o.ok=st==='pass'?true:st==='skip'?null:false;
    if(k==='state_loss'||k==='error'||k==='brake') o.ok=false; }
  if(!o.msg) o.msg=e.message||e.detail||e.why||(k==='phase'?[e.state,e.phase,e.holder].filter(Boolean).join(' · '):'')||
    (k==='generator'?[st,e.errors?JSON.stringify(e.errors):'',e.why].filter(Boolean).join(' '):'')||
    (k==='shed_burst'?`${e.sheds_s}/s shed (${(e.codes||[]).join(',')})`:'')||(k==='workflow'?`${st||''}${e.rep?' rep '+e.rep:''}`:'')||
    (k==='check'?`${st||''}${e.wall_ms?' · '+e.wall_ms+' ms':''}`:'')||(k==='note'?(e.warnings||[]).join('; '):'')||
    (k==='slow_request'?`${e.source||''} ${e.op||''} → ${e.code??'?'} in ${Math.round(e.ms||0)} ms (last attempt ${Math.round(e.attempt_ms||0)} ms${e.backoff_ms?', client back-off '+Math.round(e.backoff_ms)+' ms':''})`:'')||st||'';
  if(k==='slow_request'){o.name=e.op||''; o.clientWait=(e.backoff_ms||0)>(e.ms||0)/2;}
  return o;}
function stateColor(st,sum){if(st==='done')return (sum&&(nLoss(sum.state_loss)>0||Object.values(sum.grades||{}).includes('✗')))?ST.crit:ST.good;
  if(st==='failed')return ST.crit; if(st==='stopped')return ST.idle; if(st==='waiting'||st==='queued'||st==='launching')return ST.warn; return ST.run;}
function stateLabel(st,sum){const s=String(st||'unknown'); const l=s.charAt(0).toUpperCase()+s.slice(1);
  return st==='done'&&stateColor(st,sum)===ST.crit?l+', with failures':l;}

// ---------------- builder ----------------
function renderTargets(){const ts=(CAT&&CAT.targets)||[];
  $('targets').innerHTML=ts.map(t=>{const busy=busyOf(t), h=holderOf(t); return `<div class="tgt ${spec.target===t.id?'sel':''}" data-t="${esc(t.id)}" title="${esc(t.note||t.cpus_note||'')}${h?' · busy: '+esc(h):''}">`+
   `<b>${esc(t.id)}</b><span class=sub>${esc(t.scale||'')}</span><span class="sub lk">${dot(busy?ST.warn:ST.good)}${busy?'busy':'free'}${t.queued?' · '+t.queued+' queued':''}</span></div>`;}).join('')||'<span class=sub>No targets.</span>';
  document.querySelectorAll('.tgt').forEach(el=>el.onclick=()=>{spec.target=el.getAttribute('data-t');renderTargets();renderGenPicker();renderGens();renderStart();});}
const genOK=d=>!d||!Array.isArray(d.targets)||!spec.target||d.targets.includes(spec.target);
const rmax=(r)=>typeof r.max==='object'&&r.max?(+(r.max[spec.target]??Math.max(...Object.values(r.max)))):r.max;
function genDef(id){return ((CAT&&CAT.generators)||[]).find(g=>g.id===id)}
function renderGenPicker(){const gs=(CAT&&CAT.generators)||[];
  const grp={load:'Load',fault:'Faults, restored after',scenario:'Load scenarios'};
  $('addgen').innerHTML='<option value="">Add a load generator</option>'+Object.entries(grp).map(([k,lab])=>{const xs=gs.filter(g=>(g.kind||'load')===k); return xs.length?
    `<optgroup label="${esc(lab)}">${xs.map(g=>`<option value="${esc(g.id)}" ${genOK(g)?'':'disabled'}>${esc(g.id)} · ${esc(g.name||'')}${g.dangerous?' (pushes host guards)':''}${genOK(g)?'':' (not on '+esc(spec.target)+')'}</option>`).join('')}</optgroup>`:'';}).join('');
  $('addgen').onchange=e=>{const id=e.target.value; if(!id)return; const d=genDef(id)||{}; const k=genKey(d); const r=rng(d[k]);
    spec.load.push({gen:id,[k]:Math.min(r.default,rmax(r)||r.default)}); e.target.value=''; renderGens(); renderStart();};}
function renderGens(){
  if(!spec.load.length){$('gens').innerHTML='<div class=sub style="margin-top:8px">No load yet. Workflows and checks can also run alone.</div>';return;}
  $('gens').innerHTML=spec.load.map((g,i)=>{const d=genDef(g.gen)||{}; const k=g.rate_x!=null?'rate_x':'intensity'; const r=rng(d[k]); const mx=rmax(r); const v=Math.min(g[k],mx); g[k]=v;
    const warn=!genOK(d)?`<div class=warnl>Not allowed on ${esc(spec.target)}. Allowed: ${esc((d.targets||[]).join(', '))}</div>`:(d.dangerous?`<div class=warnl>Pushes host guards (memory, disk). Runs with an emergency brake.</div>`:'');
    return `<div class=gen><div class=gh><span><b style="font-weight:500">${esc(d.name||g.gen)}</b> <span class=sub>${esc(g.gen)}${d.kind==='fault'?' · fault':''}</span></span><button class=x data-rm="${i}" title="Remove">×</button></div>`+
     `<div class=gd title="${esc(d.what||'')}">${esc(d.what||'')}</div>${warn}<div class=row><input type=range data-i="${i}" data-k="${k}" min="${r.min}" max="${mx}" step="0.1" value="${v}">`+
     `<span class=val><b id="gv${i}" style="color:var(--fg);font-weight:500">${(+v).toFixed(1)}</b>${k==='rate_x'?'× prod':''}</span></div></div>`;}).join('');
  document.querySelectorAll('#gens input[type=range]').forEach(el=>el.oninput=()=>{const i=+el.getAttribute('data-i');const k=el.getAttribute('data-k');
    spec.load[i][k]=+el.value; const o=$('gv'+i); if(o)o.textContent=(+el.value).toFixed(1);});
  document.querySelectorAll('#gens [data-rm]').forEach(el=>el.onclick=()=>{spec.load.splice(+el.getAttribute('data-rm'),1);renderGens();renderStart();});}
function renderWfs(){const ws=(CAT&&CAT.workflows)||[];
  $('wfs').innerHTML=ws.map(w=>`<span class="chip ${spec.workflows.includes(w.id)?'on':''}" data-w="${esc(w.id)}" title="${esc(w.id)} · ${esc(w.name)} · ${esc(w.kind||'')}${w.gap_budget_ms?' · gap budget '+w.gap_budget_ms+' ms':''}">${esc(w.name||w.id)}</span>`).join('');
  $('wfsel').textContent=spec.workflows.length?'· '+spec.workflows.length+' selected':'';
  document.querySelectorAll('#wfs .chip').forEach(el=>el.onclick=()=>{const id=el.getAttribute('data-w');const i=spec.workflows.indexOf(id);
    if(i<0)spec.workflows.push(id);else spec.workflows.splice(i,1); renderWfs(); renderStart();});}
function renderChecks(){const q=($('ckq').value||'').toLowerCase(); const cs=((CAT&&CAT.checks)||[]).filter(c=>!q||c.id.toLowerCase().includes(q)||(c.category||'').includes(q));
  $('cks').innerHTML=cs.slice(0,300).map(c=>`<label title="${esc(c.category||'')} · ${esc(c.cost||'')}"><input type=checkbox data-c="${esc(c.id)}" ${spec.checks.includes(c.id)?'checked':''}>`+
    `<span class=mono>${esc(c.id)}</span><span class=sub>${esc(c.cost||'')}</span></label>`).join('')||'<div class=sub style="padding:4px 10px">No match.</div>';
  $('cksel').textContent=spec.checks.length?'· '+spec.checks.length+' selected':'';
  document.querySelectorAll('#cks input').forEach(el=>el.onchange=()=>{const id=el.getAttribute('data-c');const i=spec.checks.indexOf(id);
    if(el.checked&&i<0)spec.checks.push(id); if(!el.checked&&i>=0)spec.checks.splice(i,1); $('cksel').textContent=spec.checks.length?'· '+spec.checks.length+' selected':''; renderStart();});}
const PRESETS=[
 {name:'prod mix 2× + terminal/preview/log', s:{load:[{gen:'mix',rate_x:2}],workflows:['W5','W6','W7'],checks:['exec.rtt']}},
 {name:'resume storm vs everything', s:{load:[{gen:'C2',intensity:1}],workflows:['W1','W5','W6','W7','W8','W12'],checks:['lifecycle.create_exec_delete']}},
 {name:'CP deploy under load', s:{load:[{gen:'mix',rate_x:1},{gen:'C16',intensity:1}],workflows:['W5','W6','W7'],checks:['exec.rtt']}},
 {name:'noisy neighbour vs interactive', s:{load:[{gen:'C14',intensity:1}],workflows:['W5','W7','W1'],checks:['exec.rtt']}},
 {name:'release continuity subset', s:{load:[{gen:'C1',intensity:1},{gen:'C2',intensity:1},{gen:'C3',intensity:1},{gen:'C6',intensity:1}],workflows:['W1','W5','W6','W7','W8'],checks:[]}},
];
function renderPresets(){const cp=((CAT&&CAT.presets)||[]).map(p=>({name:p.name||p.id,s:p.spec||p})); const ps=cp.length?cp:PRESETS;
  $('presets').innerHTML=ps.map((p,i)=>`<span class=chip data-p="${i}">${esc(p.name)}</span>`).join('');
  document.querySelectorAll('#presets .chip').forEach(el=>el.onclick=()=>{const p=ps[+el.getAttribute('data-p')].s;
    const known=new Set(((CAT&&CAT.generators)||[]).map(g=>g.id));
    spec.load=(p.load||[]).filter(g=>!known.size||known.has(g.gen)).map(g=>Object.assign({},g));
    spec.workflows=(p.workflows||[]).slice(); spec.checks=(p.checks||[]).slice(); if(p.target)spec.target=p.target;
    if(!$('label').value)$('label').value=ps[+el.getAttribute('data-p')].name;
    renderGens(); renderWfs(); renderChecks(); renderStart();});}
function readForm(){spec.label=$('label').value.trim(); spec.duration_s=+$('dur').value; spec.reps=Math.max(1,Math.min(5,+$('reps').value||1));
  spec.warmup_s=Math.max(0,Math.min(120,+$('warm').value||0)); $('durv').textContent=dur(spec.duration_s);}
function blockers(){readForm(); const b=[]; const t=((CAT&&CAT.targets)||[]).find(x=>x.id===spec.target);
  if(!CAT)b.push('engine offline'); if(!spec.target)b.push('pick a target'); else if(/^prod/i.test(spec.target))b.push('prod is never a target');
  if(busyOf(t))b.push(spec.target+' is busy: '+(holderOf(t)||'lock held'));
  if(!spec.load.length&&!spec.workflows.length&&!spec.checks.length)b.push('add load, workflows or checks');
  const bad=spec.load.filter(g=>!genOK(genDef(g.gen))).map(g=>g.gen); if(bad.length)b.push(bad.join(', ')+' not allowed on '+spec.target);
  const lim=[['max_generators',spec.load.length,'generators'],['max_workflows',spec.workflows.length,'workflows'],['max_checks',spec.checks.length,'checks']];
  for(const [k,n,lab] of lim){const m=LIM(k); if(m!=null&&n>m)b.push(`max ${m} ${lab}`);}
  const mx=LIM('max_duration_s')||1800; if(spec.duration_s>mx)b.push('max '+dur(mx)); return b;}
function renderStart(){const b=blockers(); $('start').disabled=b.length>0; $('why').textContent=b.length?b.join(' · '):`${spec.target} · ${spec.load.length} load · ${spec.workflows.length} workflows · ${spec.checks.length} checks · ${dur(spec.duration_s)}`;
  $('start').textContent='Start run';}
async function startRun(){const e=$('starterr'); e.style.display='none'; readForm(); if(blockers().length)return;
  $('start').disabled=true; $('start').textContent='Starting…';
  try{const r=await post('runs',JSON.parse(JSON.stringify(spec))); if(r.warnings&&r.warnings.length){e.textContent='The engine adjusted the spec: '+r.warnings.join('; '); e.style.display='block'; e.style.borderColor='#78350f'; e.style.color='#fcd34d';}
    await select(r.id); await loadRuns();}
  catch(x){e.textContent='Refused: '+x.message+(x.body&&x.body.detail?' ('+x.body.detail+')':''); e.style.display='block';}
  renderStart();}

// ---------------- charts ----------------
function niceMax(v){if(!(v>0))return 1; const p=Math.pow(10,Math.floor(Math.log10(v))); for(const m of [1,2,2.5,5,10])if(v<=m*p)return m*p; return 10*p;}
function lastVal(sr){for(let i=sr.pts.length-1;i>=0;i--){if(sr.pts[i][1]!=null)return sr.pts[i][1];} return null;}
function peakVal(sr){let m=null; for(const p of sr.pts)if(p[1]!=null&&(m==null||p[1]>m))m=p[1]; return m;}
var LEGEND='now';  // a live run's legend shows the latest value; a finished run's shows its peak
function bucket(pts,t0,t1,n,agg){if(pts.length<=n*1.25)return pts; const w=(t1-t0)/n, out=[]; let cur=-1,ts=0,vs=[],c=0;
  const flush=()=>{if(c){const v=vs.length?(agg==='max'?Math.max(...vs):vs.reduce((a,b)=>a+b,0)/vs.length):null; out.push([ts/c,v]);}};
  for(const [t,v] of pts){const b=Math.floor((t-t0)/w); if(b!==cur){flush(); cur=b; ts=0; vs=[]; c=0;} ts+=t; c++; if(v!=null)vs.push(v);} flush(); return out;}
function chartHTML(el,o){ // o: {title, unit, series:[{name,color,dash,pts}] (at most 4), log, max, pct, agg}
  const W=Math.max(300,el.clientWidth||640), H=o.h||124, L=38, R=6, T=6, B=18, iw=W-L-R, ih=H-T-B;
  const t0=o.t0, t1=Math.max(o.t1, t0+10); const X=t=>L+(t-t0)/(t1-t0)*iw; const gap=Math.max(5,2.5*(t1-t0)/(o.n||160));
  o.series=o.series.map(sr=>Object.assign({},sr,{pts:bucket(sr.pts,t0,t1,o.n||160,o.agg)}));
  let vmax=o.max!=null?o.max:niceMax(Math.max(0,...o.series.flatMap(s=>s.pts.map(p=>p[1]))));
  const lg=!!o.log, lo=lg?Math.log10(Math.max(1,o.lmin||1)):0, hi=lg?Math.log10(Math.max(10,vmax)):vmax;
  const Y=v=>{const y=lg?Math.log10(Math.max(1,v)):v; return T+ih-(Math.max(lo,Math.min(hi,y))-lo)/((hi-lo)||1)*ih;};
  let ticks; if(lg){const d=[];for(let e=Math.floor(lo);e<=Math.ceil(hi);e++)if(e<=hi+1e-9)d.push(Math.pow(10,e)); ticks=d.length<=3?d:[d[0],d[Math.floor(d.length/2)],d[d.length-1]];}
  else ticks=[0,vmax/2,vmax];
  const fv=v=>o.pct?Math.round(v*100)+'%':(v>=1000?(v/1000).toFixed(v>=10000?0:1)+'k':(+v).toFixed(v<10&&v%1?1:0));
  let s=`<svg viewBox="0 0 ${W} ${H}" height=${H} preserveAspectRatio=none>`;
  for(const v of ticks){const y=Y(v).toFixed(1); s+=`<line x1=${L} x2=${W-R} y1=${y} y2=${y} stroke="#1a1a1a" stroke-width=1 /><text x=${L-8} y=${(+y+4).toFixed(1)} fill="#71717a" font-size=11 text-anchor=end>${fv(v)}</text>`;}
  for(let i=0;i<=2;i++){const t=t0+(t1-t0)*i/2; s+=`<text x=${X(t).toFixed(1)} y=${H-3} fill="#71717a" font-size=11 text-anchor=${i===0?'start':i===2?'end':'middle'}>${fmtT(t)}</text>`;}
  (o.marks||[]).forEach(m=>{const x=X(m.t).toFixed(1); s+=`<line x1=${x} x2=${x} y1=${T} y2=${T+ih} stroke="#3f3f46" stroke-dasharray="2 3" /><text x=${(+x+4)} y=${T+10} fill="#71717a" font-size=10>${esc(m.label)}</text>`;});
  for(const sr of o.series){ if(!sr.pts.length)continue; let d=''; let prev=null;
    for(const [t,v] of sr.pts){ if(v==null){prev=null;continue;} d+=(prev==null||t-prev>gap?'M':'L')+X(t).toFixed(1)+','+Y(v).toFixed(1); prev=t;}
    s+=`<path d="${d}" fill=none stroke="${sr.color}" stroke-width=1.5 ${sr.dash?'stroke-dasharray="4 3"':''} stroke-linejoin=round stroke-linecap=round vector-effect=non-scaling-stroke />`;}
  s+=`<line class=xh x1=0 x2=0 y1=${T} y2=${T+ih} stroke="#52525b" stroke-width=1 style="display:none" /><rect x=${L} y=${T} width=${iw} height=${ih} fill=transparent class=hit /></svg>`;
  el._chart={o,X,t0,t1,L,iw,W,fv,gap};
  const legend=`<div class=leg><span>${LEGEND}</span>${o.series.map(sr=>{const v=LEGEND==='peak'?peakVal(sr):lastVal(sr);return `<span><i class="${sr.dash?'d':''}" style="border-top-color:${sr.color}"></i>${esc(sr.name)}${v!=null?` <b>${fv(v)}</b>`:''}</span>`;}).join('')}</div>`;
  return `<div class=t><span>${esc(o.title)}</span><span class=sub>${esc(o.unit||'')}</span></div>${legend}${s}<div class=tip></div>`;}
function bindHover(el){ if(el._hb)return; el._hb=1;
  el.addEventListener('pointermove',ev=>{const c=el._chart; if(!c)return; const svg=el.querySelector('svg'); const tip=el.querySelector('.tip'); if(!svg||!tip)return;
    const r=svg.getBoundingClientRect(); const px=(ev.clientX-r.left)/r.width*c.W; if(px<c.L||px>c.L+c.iw){tip.style.display='none';return;}
    const t=c.t0+(px-c.L)/c.iw*(c.t1-c.t0); const rows=[]; let tt=null;
    for(const sr of c.o.series){let best=null,bd=1e9; for(const p of sr.pts){const d=Math.abs(p[0]-t); if(d<bd){bd=d;best=p;}} if(best&&bd<=c.gap){tt=best[0]; rows.push([sr,best[1]]);}}
    const xh=svg.querySelector('.xh'); if(tt==null){tip.style.display='none'; if(xh)xh.style.display='none'; return;}
    if(xh){const x=c.X(tt).toFixed(1); xh.setAttribute('x1',x); xh.setAttribute('x2',x); xh.style.display='';}
    tip.innerHTML=`<div class=sub style="margin-bottom:2px">${fmtT(tt)}</div>`+rows.map(([sr,v])=>`<div><i style="border-top-color:${sr.color}"></i><span class=v>${v==null?'—':c.fv(v)}</span> <span class=sub>${esc(sr.name)}</span></div>`).join('');
    tip.style.display='block'; const lx=ev.clientX-el.getBoundingClientRect().left; tip.style.left=Math.max(4,Math.min(lx+12,el.clientWidth-tip.offsetWidth-4))+'px'; tip.style.top='34px';});
  el.addEventListener('pointerleave',()=>{const tip=el.querySelector('.tip'); if(tip)tip.style.display='none'; const xh=el.querySelector('.xh'); if(xh)xh.style.display='none';});}
function drawChart(id,o){const el=$(id); if(!el)return; const any=o.series.some(sr=>sr.pts.some(p=>p[1]!=null));
  if(!any){el._chart=null; el.innerHTML=`<div class=t><span>${esc(o.title)}</span><span class=sub>${esc(o.unit||'')}</span></div><svg viewBox="0 0 300 20" height=20></svg><div class=empty style="padding:24px 8px">No data from this target yet.</div>`; return;}
  el.innerHTML=chartHTML(el,o); bindHover(el);}

// ---------------- live run ----------------
function seriesOf(f){return SER.map(p=>{let v; try{v=f(p)}catch(e){v=null} return [p.t, v==null||isNaN(v)?null:+v];});}
function keysOf(f){const s=new Set(); for(const p of SER){try{Object.keys(f(p)||{}).forEach(k=>s.add(k))}catch(e){}} return [...s].sort();}
function sumOf(keys,f){return seriesOf(p=>{let a=null; for(const k of keys){const v=+((f(p)||{})[k]); if(!isNaN(v)&&(f(p)||{})[k]!=null)a=(a||0)+v;} return a;});}
function runWindow(){const sp=(RUN&&RUN.spec)||{}; const t0=(RUN&&RUN.started)||(SER[0]&&SER[0].t)||Date.now()/1000;
  const plan=t0+(+sp.warmup_s||0)+(+sp.duration_s||300); const last=SER.length?SER[SER.length-1].t:t0;
  if(RUN&&RUN.ended) return [t0, Math.max(RUN.ended, last)];
  // live: the axis grows with the run (at least 2 min, never past the planned end) so early data is readable
  return [t0, Math.min(plan, Math.max(t0+120, last+20))];}
function renderLive(){
  if(!RUN){$('live').innerHTML='<div class="card empty">Start a run, or pick one from the history.</div>'; $('stop').style.display='none'; return;}
  const st=RUN.state, sum=RUN.summary, sp=RUN.spec||{}; const [t0,t1]=runWindow(); const now=Date.now()/1000;
  const planned=(+sp.warmup_s||0)+(+sp.duration_s||0); const el=Math.max(0,(RUN.ended||Math.min(now,t0+planned+3600))-t0);
  const col=stateColor(st,sum); LEGEND=ACTIVE.includes(st)?'now':'peak';
  $('stop').style.display=ACTIVE.includes(st)?'':'none';
  try{if(history&&history.replaceState)history.replaceState(null,'','/loadlab?run='+encodeURIComponent(RUN.id));}catch(e){}
  const gens=(sp.load||[]).map(g=>`${esc(g.gen)} ${g.rate_x!=null?g.rate_x+'×':(+g.intensity).toFixed(1)}`).join(' + ');
  let h=`<div class=status><span class=state>${dot(col)}${esc(stateLabel(st,sum))}</span><span class=ttl>${esc(RUN.label||sp.label||RUN.id)}</span><span class=sub style="margin-left:auto">${dur(el)} / ${dur(planned)}</span></div>`+
    `<div class=meta><span class=mono>${esc(RUN.id)}</span> · ${esc(RUN.target||sp.target)} · ${gens||'no load'}${(RUN.holder||RUN.lock_holder)?' · waiting for '+esc(RUN.holder||RUN.lock_holder):''}${RUN.phase?' · phase '+esc(RUN.phase):''}${st==='launching'?' · handing to systemd':''}</div>`+
    `<div class=prog><i style="width:${Math.min(100,planned?100*el/planned:0).toFixed(1)}%;background:${col}"></i></div>`;
  if(RUN.error)h+=`<div class=err style="display:block">${esc(RUN.error)}</div>`;
  if(sum){const g=sum.grades||{}, Ls=sum.load||{}, sl=nLoss(sum.state_loss);
    const stv=[['Ops/s',Ls.achieved_ops_s??'—',''],['Shed',(Ls.shed_pct??'—')+'%',''],['Errors',(Ls.err_pct??'—')+'%',(+Ls.err_pct>1)?'var(--bad)':''],
      ['State loss',sl,sl?'var(--bad)':''],['Leaked',nLoss(sum.leaked),nLoss(sum.leaked)?'var(--warn)':''],
      ['Peak host CPU',sum.peaks&&sum.peaks.host_cpu!=null?Math.round(100*sum.peaks.host_cpu)+'%':(sum.host_access===false?'not measured':'—'),'']];
    h+=`<div class=stats>${stv.map(([l,v,c])=>`<div class=stat><div class=l>${l}</div><div class=v style="${c?'color:'+c:''}" ${l==='State loss'&&Array.isArray(sum.state_loss)?`title="${esc(sum.state_loss.join('\n'))}"`:''}>${esc(v)}</div></div>`).join('')}</div>`+
      (Object.keys(g).length?`<div class=grades>${Object.entries(g).map(([w,v])=>`<span class="g ${gradeCls(v)}" title="${esc((sum.why||{})[w]||'')}">${esc(v)} ${esc(w)}</span>`).join('')}</div>`:'');}
  h+=`<div class=charts><div class=ch id=c_load></div><div class=ch id=c_shed></div><div class=ch id=c_lat></div><div class=ch id=c_lag></div><div class=ch id=c_db></div><div class=ch id=c_net></div><div id=c_hosts></div></div>`;
  h+=`<div class="h mt"><h2>Workflows &amp; checks</h2><span class=s>dot = now · strip = the run, red = failed, amber = over its gap budget</span></div><div class="card scroll" id=board></div>`;
  if(sum&&sum.load&&(sum.load.n||sum.load.p99_ms)){const L=sum.load; const ops2=Object.keys(L.n||L.p99_ms||{}).sort((a,b)=>((L.n||{})[b]||0)-((L.n||{})[a]||0));
    const slow=L.slow||[]; const pk=(sum.peaks||{}); const ph=pk.hosts||{}; const pc=x=>x==null?'—':Math.round(100*x)+'%';
    h+=`<details ${keep('req')}><summary>Requests <span class=sub>${ops2.length} ops · successful only, ms</span></summary><div class=scroll><table><thead><tr><th>Op</th><th class=n>n</th><th class=n>p50</th><th class=n>p99</th><th class=n>max</th></tr></thead><tbody>`+
      ops2.map(o=>`<tr><td class=mono>${esc(o)}</td><td class=n>${esc((L.n||{})[o]??'—')}</td><td class=n>${esc((L.p50_ms||{})[o]??'—')}</td><td class=n>${esc((L.p99_ms||{})[o]??'—')}</td><td class=n>${esc((L.max_ms||{})[o]??'—')}</td></tr>`).join('')+`</tbody></table></div></details>`+
      `<details ${keep('slow')}><summary>Slow requests, 5 s or more <span class=sub>${slow.length?slow.length+' shown':'none'}</span></summary>`+
      (slow.length?`<div class=scroll><table><thead><tr><th>When</th><th>Op</th><th>Code</th><th class=n>Total ms</th><th class=n>Last attempt</th><th>What it was</th></tr></thead><tbody>`+slow.map(x=>`<tr><td class="sub mono">${fmtT(x.t)}</td><td class=mono>${esc(x.op)}</td><td>${esc(x.code)}</td><td class=n>${Math.round(x.ms||0)}</td><td class=n>${Math.round(x.attempt_ms||0)}</td>`+
        `<td>${x.client_wait?`<span class="g mid" title="most of the time was the client's 429/503 back-off">client back-off</span>`:`<span class="g bad" title="one slow response from the platform">slow response</span>`}</td></tr>`).join('')+`</tbody></table></div>`:'<div class=empty style="padding:16px">No request took 5 s or more.</div>')+`</details>`+
      `<details ${keep('peaks')}><summary>Peaks <span class=sub>${esc(pk.window||'')} · CP event-loop lag peak ${esc(pk.cp_loop_lag_ms??'—')} ms</span></summary>`+
      (Object.keys(ph).length?`<div class=scroll><table><thead><tr><th>Host</th><th class=n>CPU</th><th class=n>Memory</th><th class=n>iowait</th><th class=n>Disk busy</th><th class=n>VMs</th></tr></thead><tbody>`+Object.entries(ph).map(([hh,v])=>`<tr><td class=mono>${esc(hh)}</td><td class=n style="${(v.cpu||0)>=.9?'color:var(--bad)':''}">${pc(v.cpu)}</td><td class=n>${pc(v.mem_used)}</td><td class=n>${pc(v.iowait)}</td><td class=n>${pc(v.disk_busy)}</td><td class=n>${esc(v.vms??'—')}</td></tr>`).join('')+`</tbody></table></div>`:
        `<div class=empty style="padding:16px;${sum.host_access===false?'color:var(--warn)':''}">${esc(sum.host_access===false?(sum.host_note||'no host access on this target'):'No host peaks recorded.')}</div>`)+`</details>`;}
  h+=`<details ${keep('ev')}><summary>Events <span class=sub id=evn></span></summary><div class=ev id=evlog></div></details>`;
  $('live').innerHTML=h;
  const marks=[]; const lon=RUN.running_since||RUN.warmup_until; if(lon)marks.push({t:lon,label:'load on'});
  EVT.filter(e=>e.kind==='fault'||e.kind==='inject').forEach(e=>marks.push({t:e.t,label:e.name||'fault'}));
  const vol={}; for(const p of SER)for(const [o,v] of Object.entries((p.load&&p.load.by_op)||{}))vol[o]=(vol[o]||0)+(+v||0);
  const byVol=Object.keys(vol).sort((a,b)=>vol[b]-vol[a]); const top=byVol.slice(0,2), rest=byVol.slice(2);
  // at most 4 series per chart: the total, the two busiest ops, everything else
  const oser=top.map((o,i)=>({name:o,color:PAL[i+1],pts:seriesOf(p=>p.load.by_op[o])}));
  if(rest.length)oser.push({name:'other '+rest.length,color:PAL[3],pts:sumOf(rest,p=>p.load.by_op)});
  drawChart('c_load',{title:'Load',unit:'ops/s',t0,t1,marks,series:[{name:'total',color:PAL[0],pts:seriesOf(p=>p.load.ops_s)}].concat(oser)});
  const sheds=keysOf(p=>p.load.shed_s), sv={}; for(const p of SER)for(const [k,v] of Object.entries((p.load&&p.load.shed_s)||{}))sv[k]=(sv[k]||0)+(+v||0);
  const sTop=sheds.sort((a,b)=>(sv[b]||0)-(sv[a]||0)).slice(0,2), sRest=sheds.filter(k=>!sTop.includes(k));
  drawChart('c_shed',{title:'Refusals and errors',unit:'per s',agg:'max',t0,t1,marks,series:sTop.map((k,i)=>({name:'shed '+k,color:ST.warn,dash:i>0,pts:seriesOf(p=>p.load.shed_s[k])}))
    .concat(sRest.length?[{name:'shed other',color:PAL[3],pts:sumOf(sRest,p=>p.load.shed_s)}]:[]).concat([{name:'errors',color:ST.crit,pts:seriesOf(p=>p.load.err_s)}])});
  const lk=keysOf(p=>Object.assign({},p.load.p99_ms,p.load.p50_ms)); const lops=lk.sort((a,b)=>(vol[b]||0)-(vol[a]||0)).slice(0,2);
  drawChart('c_lat',{title:'Latency',unit:'ms, log · p99 solid, p50 dashed',log:1,agg:'max',t0,t1,marks,series:lops.flatMap((o,i)=>[{name:o+' p99',color:PAL[i+1],pts:seriesOf(p=>p.load.p99_ms[o])},{name:'p50',color:PAL[i+1],dash:1,pts:seriesOf(p=>p.load.p50_ms[o])}])});
  const lastP=SER[SER.length-1]||{}; const noHost=RUN.host_access===false||(sum&&sum.host_access===false)||lastP.host_access===false;
  const hnote=RUN.host_note||(sum&&sum.host_note)||'no host access on this target';
  const hosts=noHost?[]:keysOf(p=>p.host);
  $('c_hosts').innerHTML=noHost?`<div class=ch><div class=t><span>Hosts</span><span class=sub>no host access</span></div><div class=empty style="padding:20px 8px;color:var(--warn)">${esc(hnote)}</div><div class=sub style="padding:0 4px 4px">Host charts are hidden on purpose: an empty host here means not measured, never idle.</div></div>`:
    (hosts.map((hh,i)=>`<div class=ch id=c_h${i}></div>`).join('')||'<div class=ch><div class=t><span>Hosts</span></div><div class=empty>No host telemetry yet.</div></div>');
  const HM=[['cpu','cpu'],['mem_used','memory'],['iowait','iowait'],['disk_busy','disk busy']];
  hosts.forEach((hh,i)=>drawChart('c_h'+i,{title:'Host '+hh,unit:'% · '+((SER.length&&SER[SER.length-1].host[hh]||{}).vms??'—')+' VMs',pct:1,max:1,t0,t1,marks,
    series:HM.map(([k,n],j)=>({name:n,color:PAL[j],pts:seriesOf(p=>p.host[hh][k])}))}));
  if(noHost){const el=$('c_net'); if(el)el.innerHTML=`<div class=t><span>Network</span><span class=sub>MB/s</span></div><div class=empty style="padding:24px 8px">Not measured: ${esc(hnote)}</div>`;}
  else if(hosts.length<=2) drawChart('c_net',{title:'Network',unit:'MB/s · rx solid, tx dashed',t0,t1,series:hosts.flatMap((hh,i)=>[{name:hh+' rx',color:PAL[i],pts:seriesOf(p=>p.host[hh].net_rx_mbs)},{name:'tx',color:PAL[i],dash:1,pts:seriesOf(p=>p.host[hh].net_tx_mbs)}])});
  else drawChart('c_net',{title:'Network',unit:'MB/s · all '+hosts.length+' hosts',t0,t1,series:[{name:'rx',color:PAL[0],pts:sumOf(hosts,p=>Object.fromEntries(Object.entries(p.host||{}).map(([k,v])=>[k,v.net_rx_mbs])))},{name:'tx',color:PAL[0],dash:1,pts:sumOf(hosts,p=>Object.fromEntries(Object.entries(p.host||{}).map(([k,v])=>[k,v.net_tx_mbs])))}]});
  drawChart('c_lag',{title:'CP event-loop lag',unit:'ms',agg:'max',t0,t1,marks,series:[{name:'loop lag',color:PAL[0],pts:seriesOf(p=>p.cp.loop_lag_ms)}]});
  drawChart('c_db',{title:'CP DB connections',unit:'connections',t0,t1,series:[{name:'connections',color:PAL[0],pts:seriesOf(p=>p.cp.db_conns)}]});
  renderBoard(t0,t1); renderEvents();}
function renderBoard(t0,t1){const sp=(RUN&&RUN.spec)||{}; const sum=RUN&&RUN.summary; const rows=[];
  const W=420,H=12; const X=t=>((t-t0)/((t1-t0)||1)*W);
  const wfdef=id=>((CAT&&CAT.workflows)||[]).find(w=>w.id===id)||{};
  const svgS=s=>`<svg viewBox="0 0 ${W} ${H}" height=${H} preserveAspectRatio=none style="background:#111;border-radius:2px">${s}</svg>`;
  for(const w of sp.workflows||[]){const pts=SER.filter(p=>p.victims&&p.victims[w]); const last=pts[pts.length-1]; const budget=wfdef(w).gap_budget_ms;
    let strip=''; for(const p of pts){const v=p.victims[w]; if(v.ok==null&&v.gap_ms==null)continue; const bad=v.ok===false; const gap=budget&&v.gap_ms>budget;
      strip+=`<rect x=${X(p.t).toFixed(1)} y=${bad||gap?0:4} width=${Math.max(1.5,W/((t1-t0)||1)).toFixed(1)} height=${bad||gap?H:4} fill="${bad?ST.crit:gap?ST.warn:ST.good}" opacity=${bad||gap?1:.45} />`;}
    for(const e of EVT.filter(e=>e.name===w)) strip+=`<rect x=${X(e.t).toFixed(1)} y=0 width=2 height=${H} fill="${e.ok===false?ST.crit:ST.good}" />`;
    const g=sum&&sum.grades?sum.grades[w]:null; const lv=last&&last.victims[w]; const dc=!lv||lv.ok==null?ST.idle:(lv.ok===false?ST.crit:ST.good);
    const det=lv?[lv.gap_ms!=null?'gap '+lv.gap_ms+' ms':'',lv.ttfb_p99_ms!=null?'ttfb p99 '+lv.ttfb_p99_ms+' ms':'',lv.running?'rep '+lv.rep+' running':'',lv.last&&!lv.running?'rep '+lv.rep+' '+lv.last:''].filter(Boolean).join(' · ')||'—':'—';
    rows.push(`<tr><td class=name>${dot(dc)} <span style="margin-left:6px">${esc(wfdef(w).name||w)}</span> <span class="sub mono">${esc(w)}</span></td>`+
      `<td>${g?`<span class="g ${gradeCls(g)}">${esc(g)}</span>`:'<span class=sub>live</span>'}</td><td class=det title="${esc(det)}">${esc(det)}</td><td class=strip>${svgS(strip)}</td></tr>`);}
  for(const c of sp.checks||[]){const ev=EVT.filter(e=>e.kind==='check'&&e.name===c); const last=ev[ev.length-1]; const s=sum&&sum.checks?sum.checks[c]:null;
    const pass=s?s.pass:ev.filter(e=>e.ok===true).length, fail=s?s.fail:ev.filter(e=>e.ok===false).length;
    let strip=''; for(const e of ev) strip+=`<rect x=${X(e.t).toFixed(1)} y=${e.ok===false?0:3} width=2.5 height=${e.ok===false?H:6} fill="${e.ok===false?ST.crit:ST.good}" opacity=${e.ok===false?1:.6} />`;
    const dc=!last?ST.idle:(last.ok===false?ST.crit:ST.good);
    const det=`${pass} pass · ${fail} fail${s&&s.last_fail?' · last: '+String(s.last_fail).slice(0,90):(last&&last.ok===false&&last.msg?' · last: '+String(last.msg).slice(0,90):'')}`;
    rows.push(`<tr><td class=name>${dot(dc)} <span class=mono style="margin-left:6px">${esc(c)}</span></td>`+
      `<td><span class="g ${fail?'bad':pass?'ok':'na'}">${fail?'✗':pass?'✓':'·'}</span></td><td class=det title="${esc(det)}">${esc(det)}</td><td class=strip>${svgS(strip)}</td></tr>`);}
  $('board').innerHTML=rows.length?`<table class=board><tbody>${rows.join('')}</tbody></table>`:'<div class=empty>No workflows or checks in this run.</div>';}
function renderEvents(){const ev=EVT.slice(-300).reverse();
  $('evn').textContent=EVT.length?EVT.length+' events':'';
  $('evlog').innerHTML=ev.map(e=>{const c=e.ok===false||e.kind==='error'||e.kind==='state_loss'||e.kind==='brake'||(e.kind==='slow_request'&&!e.clientWait)?ST.crit:e.kind==='fault'||e.kind==='inject'||e.kind==='shed_burst'||e.kind==='slow_request'?ST.warn:'';
    return `<div title="${esc((e.name||'')+' '+(e.msg||''))}"><span class=tm>${fmtT(e.t)}</span><span class=k>${esc(e.kind||'')}</span><span style="${c?'color:'+c:''}">${esc(e.name||'')} <span class=mut>${esc(e.msg||'')}</span></span></div>`;}).join('')||'<div class=sub>No events yet.</div>';}
function ingestSeries(r){const pts=(r&&(r.points||r.series))||(Array.isArray(r)?r:[]); for(const p of pts){if(p&&p.t>lastT){SER.push(p);lastT=p.t;}}
  if(SER.length>MAXPTS)SER=SER.slice(-MAXPTS);}
function ingestEvents(r){const ev=(r&&r.events)||(Array.isArray(r)?r:[]); for(const e of ev){if(e&&e.t>=lastE){EVT.push(normEvent(e));}} if(ev.length)lastE=Math.max(lastE,...ev.map(e=>e.t||0))+0.001;
  if(EVT.length>5000)EVT=EVT.slice(-5000);}
async function select(id){SEL=id; SER=[]; EVT=[]; lastT=0; lastE=0; RUN=null; try{localStorage.setItem('ll_sel',id)}catch(e){} await refreshRun(); renderHist();}
async function refreshRun(){if(!SEL)return;
  try{RUN=await api('runs/'+encodeURIComponent(SEL));
    const [s,e]=await Promise.all([api(`runs/${encodeURIComponent(SEL)}/series?since=${lastT}`).catch(()=>null),api(`runs/${encodeURIComponent(SEL)}/events?since=${Math.floor(lastE)}`).catch(()=>null)]);
    if(s)ingestSeries(s); if(e)ingestEvents(e);}
  catch(x){if(x.status===404){SEL=null;RUN=null;}}
  renderLive();}
async function stopRun(){if(!SEL||!confirm('Stop this run? Cleanup runs either way.'))return; try{await post('runs/'+encodeURIComponent(SEL)+'/stop');}catch(x){alert('stop refused: '+x.message);} refreshRun();}

// ---------------- history + compare ----------------
async function loadRuns(){try{const r=await api('runs?limit=50'); RUNS=(r&&r.runs)||(Array.isArray(r)?r:[]);}catch(x){RUNS=null;} renderHist();}
function renderHist(){if(RUNS===null){$('hist').innerHTML='<div class=empty>Engine offline.</div>';return;}
  if(!RUNS.length){$('hist').innerHTML='<div class=empty>No runs yet.</div>';return;}
  $('hist').innerHTML=`<table><thead><tr><th></th><th>State</th><th>Run</th><th>Target</th><th>Started</th><th>Grades</th><th class=n>Checks</th><th class=n>Ops/s · shed</th></tr></thead><tbody>`+
   RUNS.map(r=>{const s=r.summary||{}; const g=s.grades||{}; const ck=Object.values(s.checks||{}); const cp=ck.reduce((a,c)=>a+(c.pass|0),0), cf=ck.reduce((a,c)=>a+(c.fail|0),0);
    return `<tr class="click ${r.id===SEL?'cur':''}" data-r="${esc(r.id)}" title="${esc(r.error||'')}"><td style="width:28px"><input type=checkbox data-cmp="${esc(r.id)}" ${CMP.has(r.id)?'checked':''}></td>`+
     `<td style="white-space:nowrap">${dot(stateColor(r.state,r.summary))} <span style="margin-left:4px">${esc(stateLabel(r.state,r.summary))}</span></td><td>${esc(r.label||'')}<div class="sub mono">${esc(r.id)}</div></td>`+
     `<td>${esc(r.target||'')}</td><td class=sub style="white-space:nowrap">${r.started?new Date(r.started*1000).toLocaleString([], {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}):'—'}</td>`+
     `<td><span style="display:inline-flex;gap:4px;flex-wrap:wrap">${Object.entries(g).map(([w,v])=>`<span class="g ${gradeCls(v)}" title="${esc(w)}">${esc(v)} ${esc(w)}</span>`).join('')||'<span class=sub>—</span>'}</span></td>`+
     `<td class=n style="white-space:nowrap">${ck.length?`${cp} <span class=sub>pass</span> · <span style="${cf?'color:var(--bad)':''}">${cf}</span> <span class=sub>fail</span>`:'<span class=sub>—</span>'}</td><td class=n style="white-space:nowrap">${(()=>{const o=s.achieved_ops_s??(s.load||{}).achieved_ops_s,sh=s.shed_pct??(s.load||{}).shed_pct;return o==null&&sh==null?'<span class=sub>—</span>':`${esc(o??'—')} · ${esc(sh??'—')}%`;})()}${nLoss(s.state_loss)?`<div style="color:var(--bad);font-size:12px">${nLoss(s.state_loss)} state loss</div>`:''}</td></tr>`;}).join('')+`</tbody></table>`;
  document.querySelectorAll('#hist tr.click').forEach(tr=>tr.onclick=ev=>{if(ev.target&&ev.target.getAttribute&&ev.target.getAttribute('data-cmp'))return; select(tr.getAttribute('data-r'));});
  document.querySelectorAll('#hist [data-cmp]').forEach(cb=>cb.onchange=()=>{const id=cb.getAttribute('data-cmp'); if(cb.checked){CMP.add(id); if(CMP.size>2)CMP.delete([...CMP][0]);} else CMP.delete(id); $('cmp').disabled=CMP.size!==2; renderHist();});
  $('cmp').disabled=CMP.size!==2;}
async function compare(){const [a,b]=[...CMP]; $('cmpout').innerHTML='<div class=sub style="margin-top:12px">Comparing…</div>';
  try{const r=await api(`compare?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`); const A=r.a||{}, B=r.b||{}; const sa=A.summary||A, sb=B.summary||B;
   const la=(RUNS||[]).find(x=>x.id===a)||{}, lb=(RUNS||[]).find(x=>x.id===b)||{};
   const wf=[...new Set(Object.keys(sa.grades||{}).concat(Object.keys(sb.grades||{})))].sort();
   const d=r.delta||{}; const num=v=>typeof v==='number'?(v>0?'+':'')+(+v).toFixed(2):'—';
   const val=(s,k)=>{const L=s.load||{}, P=s.peaks||{}; if(k in L)return L[k]; if(k==='host_cpu_peak')return P.host_cpu; if(k==='cp_loop_lag_ms_peak')return P.cp_loop_lag_ms; if(k==='state_loss')return nLoss(s.state_loss); return null;};
   const rows=[];
   wf.forEach(w=>{const ga=(sa.grades||{})[w], gb=(sb.grades||{})[w]; rows.push(`<tr><td>${esc(w)}</td><td><span class="g ${gradeCls(ga)}">${esc(ga||'—')}</span></td><td><span class="g ${gradeCls(gb)}">${esc(gb||'—')}</span></td><td class=n>${ga===gb?'<span class=sub>same</span>':'<span style="color:var(--warn)">changed</span>'}</td></tr>`);});
   for(const [k,v] of Object.entries(d)){ if(k==='grades')continue;
     if(v&&typeof v==='object'&&!Array.isArray(v)){ for(const [op,dv] of Object.entries(v)) rows.push(`<tr><td>${esc(k)} · ${esc(op)}</td><td>${esc(((sa.load||{})[k]||{})[op]??'—')}</td><td>${esc(((sb.load||{})[k]||{})[op]??'—')}</td><td class=n>${num(dv&&typeof dv==='object'?dv.delta:dv)}</td></tr>`);}
     else rows.push(`<tr><td>${esc(k)}</td><td>${esc(v&&v.a!=null?v.a:(val(sa,k)??'—'))}</td><td>${esc(v&&v.b!=null?v.b:(val(sb,k)??'—'))}</td><td class=n>${num(v&&typeof v==='object'?v.delta:v)}</td></tr>`);}
   $('cmpout').innerHTML=`<div class="card scroll" style="margin-top:12px"><table><thead><tr><th></th><th>${esc(la.label||a)}<div class="sub mono">${esc(a)}</div></th><th>${esc(lb.label||b)}<div class="sub mono">${esc(b)}</div></th><th class=n>Δ (b − a)</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`;}
  catch(x){$('cmpout').innerHTML=`<div class=err style="display:block">Compare failed: ${esc(x.message)}</div>`;}}

// ---------------- boot ----------------
async function loadCatalog(){try{CAT=await api('catalog'); $('eng').innerHTML=`${dot(CAT.mock?ST.warn:ST.good)}Load Lab · ${CAT.mock?'mock engine':'engine online'}`;
   if(!spec.target){const t=(CAT.targets||[]).find(x=>!busyOf(x))||(CAT.targets||[])[0]; if(t)spec.target=t.id;}}
  catch(x){CAT=null; $('eng').innerHTML=`${dot(ST.crit)}Load Lab · engine offline: ${esc(x.message)}`;}
  renderTargets(); renderGenPicker(); renderGens(); renderWfs(); renderChecks(); renderPresets(); renderStart();}
async function tick(){await loadCatalog(); await loadRuns(); let s=null; try{s=localStorage.getItem('ll_sel')}catch(e){}
  let q=null; try{q=new URLSearchParams(location.search).get('run')}catch(e){}
  if(!SEL){const act=(RUNS||[]).find(r=>r.state==='running')||(RUNS||[]).find(r=>ACTIVE.includes(r.state)); SEL=q||(act&&act.id)||s||((RUNS||[])[0]||{}).id||null;} await refreshRun();}
try{const qs=String(location.search||'').replace(/([?&])run=[^&]*&?/,'$1').replace(/[?&]$/,''); document.querySelectorAll('#nav a[data-h]').forEach(a=>a.setAttribute('href','/'+qs+a.getAttribute('data-h')));}catch(e){}
$('start').onclick=startRun; $('stop').onclick=stopRun; $('cmp').onclick=compare; $('ckq').oninput=renderChecks;
['label','dur','reps','warm'].forEach(id=>$(id).oninput=renderStart);
let n=0; setInterval(async()=>{n++; if(RUN&&ACTIVE.includes(RUN.state))await refreshRun(); if(n%3===0)await loadRuns(); if(n%8===0)await loadCatalog();},2000);
tick();
</script></body></html>"""
