#!/usr/bin/env python3
"""lane-perf.py — create / resume / stop decomposition on the load lane, as JSON.

Runs on the bench CP (78.232.61.137), from /opt/giga (it loads giga's `lane` Target; the key is
never printed). For N kept-alive cycles it times, from the client:

    POST /v1/sandboxes?wait_for_state=running   (create)
    POST /exec ["true"]                          (first exec)
    POST /stop?wait_for_state=stopped            (stop)
    sleep 2
    POST /start?wait_for_state=running           (resume)
    POST /exec ["true"]                          (exec after resume)
    DELETE

then joins each sandbox to what the control plane and the host recorded:

    lane CP journal   [create-timing] / [start-timing] phase lines (platinum-lane-cp)
    lane CP DB        host_commands created -> picked -> finished (read-only, lane-roll-q.sh)
    lane hosts        host-agent [perf] waitGuestReady / startVM / cloneRootfs / setupTAP

Usage: lane-perf.py [N] [target] > perf.json   (N cycles, default 10; target default lane)
A target other than lane runs the client probe only (no CP / DB / host joins): the gate uses it for
the "prod now" column, which is context and never gates.
"""
import json, os, re, statistics as st, subprocess, sys, time

sys.path.insert(0, os.environ.get("GIGA_DIR", "/opt/giga"))  # the gate's staged giga, else the bench's
from core import Target  # noqa: E402

import http.client, ssl, urllib.parse  # noqa: E402

N = int(sys.argv[1]) if len(sys.argv) > 1 else 10
TARGET = sys.argv[2] if len(sys.argv) > 2 else "lane"
JOIN = TARGET == "lane"
LANE_CP = "root@78.232.61.154"
# Root's keys for the gate; a PR run (as giga-pr) passes its own lane-only copies.
CP_KEY = os.environ.get("LANE_CP_KEY", "/root/.ssh/lane_cp_ed25519")
LANE_HOSTS = ["62.210.216.178", "62.210.216.164"]
HOST_KEY = os.environ.get("LANE_HOSTS_KEY", "/root/.ssh/lane_hosts_ed25519")
SSHO = ["-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "ConnectTimeout=15"]

T = Target.load(TARGET)
U = urllib.parse.urlparse(T.api)
HDR = {"Authorization": f"Bearer {T.key}", "Content-Type": "application/json", "User-Agent": "preprod-gate/1"}


class Client:
    """One kept-alive connection; reconnects on a dropped socket."""
    def __init__(self):
        self.conn = None

    def req(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        for attempt in range(3):
            if self.conn is None:
                if U.scheme == "https":
                    self.conn = http.client.HTTPSConnection(U.hostname, U.port or 443, context=ssl.create_default_context(), timeout=120)
                else:
                    self.conn = http.client.HTTPConnection(U.hostname, U.port or 80, timeout=120)
            t0 = time.perf_counter()
            try:
                self.conn.request(method, path, body=data, headers=HDR)
                r = self.conn.getresponse()
                payload = r.read()
                ms = (time.perf_counter() - t0) * 1000
                try:
                    j = json.loads(payload or b"null")
                except ValueError:
                    j = {"raw": payload[:200].decode("utf-8", "replace")}
                return r.status, j, ms
            except (http.client.RemoteDisconnected, ConnectionResetError, BrokenPipeError):
                self.conn = None
                if attempt == 2:
                    raise
        raise RuntimeError("unreachable")


def ssh(target, key, cmd, stdin=None):
    return subprocess.run(["ssh", "-i", key, *SSHO, target, cmd], input=stdin, capture_output=True, text=True, timeout=180).stdout


def p50(v):
    return int(st.median(v)) if v else None


def p90(v):
    v = sorted(v)
    return v[min(len(v) - 1, int(len(v) * 0.9))] if v else None


def summary(v):
    return {"n": len(v), "p50": p50(v), "p90": p90(v), "min": min(v) if v else None, "max": max(v) if v else None}


started = time.time()
cl = Client()
cl.req("GET", "/v1/sandboxes?limit=1")  # warm the connection before the first timed call
cycles, errors = [], []
for i in range(N):
    body = {"template": T.template, "cpu": T.shape[0], "ram_mb": T.shape[1], "disk_gb": T.shape[2],
            "metadata": {"probe": "preprod-gate"}}
    code, j, cms = cl.req("POST", "/v1/sandboxes?wait_for_state=running", body)
    sid = j.get("id") if isinstance(j, dict) else None
    if code not in (200, 201) or not sid or j.get("state") != "running":
        errors.append(f"create {code} {str(j)[:160]}")
        continue
    c = {"sbx": sid, "create": round(cms)}
    try:
        code, _, ms = cl.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": ["true"], "timeout_ms": 30000})
        c["exec1"] = round(ms); c["exec1_ok"] = code == 200
        code, _, ms = cl.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {})
        c["stop"] = round(ms); c["stop_ok"] = code in (200, 202)
        time.sleep(2)
        code, j4, ms = cl.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {})
        c["start"] = round(ms); c["start_ok"] = code in (200, 202) and isinstance(j4, dict) and j4.get("state") == "running"
        code, _, ms = cl.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": ["true"], "timeout_ms": 30000})
        c["exec2"] = round(ms); c["exec2_ok"] = code == 200
        for k in ("exec1_ok", "stop_ok", "start_ok", "exec2_ok"):
            if not c[k]:
                errors.append(f"{k[:-3]} failed on {sid}")
    finally:
        cl.req("DELETE", f"/v1/sandboxes/{sid}")
    cycles.append(c)

ids = [c["sbx"] for c in cycles]
since = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(started - 60))

# Control-plane phase lines for exactly these sandboxes.
phases = {"create-timing": {}, "start-timing": {}}
if ids and JOIN:
    pat = "|".join(ids)
    out = ssh(LANE_CP, CP_KEY, f"journalctl -u platinum-lane-cp --since '{since}' --no-pager -o cat | grep -E '{pat}' | grep -E '\\[(create|start)-timing\\]'")
    for tag in phases:
        d = {}
        for line in out.splitlines():
            if f"[{tag}]" in line:
                for k, v in re.findall(r" (\w+)=(\d+)(?= |$)", line):
                    d.setdefault(k, []).append(int(v))
        phases[tag] = {k: p50(v) for k, v in d.items()}
        phases[tag]["_n"] = len(d.get("total", []))

# Host command queue and execution time, read-only.
host_cmds = {}
if ids and JOIN:
    inlist = ",".join(f"'{i}'" for i in ids)
    sql = (f"BEGIN READ ONLY; SELECT op, round(1000*extract(epoch from picked_at-created_at)), "
           f"round(1000*extract(epoch from finished_at-picked_at)) FROM host_commands "
           f"WHERE sandbox_id IN ({inlist}) AND op IN ('sandbox.create','sandbox.start','sandbox.stop') "
           f"AND finished_at IS NOT NULL; ROLLBACK;\n")
    rows = ssh(LANE_CP, CP_KEY, "/root/lane-roll-q.sh", stdin=sql)
    acc = {}
    for line in rows.splitlines():
        p = line.split("|")
        if len(p) == 3 and p[1] and p[2]:
            acc.setdefault(p[0], {"pick": [], "exec": []})
            acc[p[0]]["pick"].append(float(p[1])); acc[p[0]]["exec"].append(float(p[2]))
    host_cmds = {op: {"pick_p50": p50(v["pick"]), "exec_p50": p50(v["exec"]), "n": len(v["exec"])} for op, v in acc.items()}

# Host-agent boot phases for these sandboxes, on every lane host.
boot = {}
if ids and JOIN:
    pat = "|".join(ids)
    for h in LANE_HOSTS:
        out = ssh(f"ubuntu@{h}", HOST_KEY,
                  f"sudo journalctl -u platinum-host-agent --since '{since}' --no-pager -o cat | grep -E '{pat}' | grep -F '[perf]'")
        for k, v in re.findall(r"(waitGuestReady|startVM|cloneRootfs|setupTAP|materialize)=(\d+)ms", out):
            boot.setdefault(k, []).append(int(v))
boot = {k: p50(v) for k, v in boot.items()}

ver = {}
try:
    code, j, _ = cl.req("GET", "/")
    ver = {"sourceVersion": j.get("sourceVersion")} if isinstance(j, dict) else {}
except Exception as e:  # noqa: BLE001
    ver = {"error": str(e)[:120]}

print(json.dumps({
    "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(started)),
    "target": TARGET, "api": T.api, "template": T.template, "shape": list(T.shape), "n_planned": N,
    "version": ver,
    "client": {k: summary([c[k] for c in cycles if k in c]) for k in ("create", "exec1", "stop", "start", "exec2")},
    "cp": phases, "host_commands": host_cmds, "boot": boot,
    "errors": errors, "cycles": cycles,
}, indent=1))
