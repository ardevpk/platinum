#!/usr/bin/env python3
"""hedge_e2e.py — on the load lane: one of the CP's database connections goes silent (its packets
dropped both ways, the prod failure mode of 2026-11-02), under steady GET /v1/sandboxes/:id load.
How long do the reads routed to it wait?

  lane-run hedge-e2e --wait 3600 -- python3 -I hedge_e2e.py > result.json

Run it on the bench CP from a giga checkout (GIGA_DIR). Phases, each SECONDS long, at
CONCURRENCY parallel clients:
  baseline   no fault
  silent     one established CP -> 127.0.0.1:5432 connection dropped with iptables (both
             directions). A systemd timer on the lane CP deletes the rules after 120 s whatever
             happens here, and this script deletes them as soon as the phase ends.
Prints JSON: per phase n, p50/p90/p99/max ms, how many waited over 5 s and over 10 s, errors.
"""
import json, os, statistics as st, subprocess, sys, threading, time, urllib.error, urllib.request

sys.path.insert(0, os.environ.get("GIGA_DIR", "/opt/giga"))
from core import Target  # noqa: E402

T = Target.load("lane")
CP = "root@78.232.61.154"
CP_KEY = "/root/.ssh/lane_cp_ed25519"
SSHO = ["-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "ConnectTimeout=15"]
SECONDS = int(os.environ.get("SECONDS_PER_PHASE", "40"))
CONCURRENCY = int(os.environ.get("CONCURRENCY", "16"))
SILENCE = int(os.environ.get("SILENCE", "5"))   # how many of the CP's DB connections go silent


def cp(cmd):
    return subprocess.run(["ssh", "-i", CP_KEY, *SSHO, CP, cmd], capture_output=True, text=True, timeout=60).stdout


def api(method, path, body=None, timeout=90):
    r = urllib.request.Request(T.api + path, data=json.dumps(body).encode() if body is not None else None, method=method,
                               headers={"Authorization": f"Bearer {T.key}", "Content-Type": "application/json", "User-Agent": "hedge-e2e/1"})
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(r, timeout=timeout) as x:
            raw = x.read()
            return x.status, json.loads(raw or b"null"), (time.perf_counter() - t0) * 1000
    except urllib.error.HTTPError as e:
        return e.code, None, (time.perf_counter() - t0) * 1000
    except Exception:  # noqa: BLE001
        return 0, None, (time.perf_counter() - t0) * 1000


def load(path, seconds):
    lat, errors, stop = [], [], time.time() + seconds
    lock = threading.Lock()

    def worker():
        while time.time() < stop:
            code, _, ms = api("GET", path)
            with lock:
                (lat if code == 200 else errors).append(ms if code == 200 else code)
    ts = [threading.Thread(target=worker) for _ in range(CONCURRENCY)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    v = sorted(lat)
    q = lambda p: round(v[min(len(v) - 1, int(len(v) * p))]) if v else None
    return {"n": len(v), "p50": round(st.median(v)) if v else None, "p90": q(0.9), "p99": q(0.99), "max": round(v[-1]) if v else None,
            "over_5s": sum(1 for x in v if x > 5000), "over_10s": sum(1 for x in v if x > 10000),
            "answered_5_to_8s": sum(1 for x in v if 5000 < x <= 8000), "errors": len(errors),
            "error_codes": sorted(set(errors))[:5]}


out = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "seconds": SECONDS, "concurrency": CONCURRENCY}
sid = None
rules = []
try:
    out["lane_version"] = api("GET", "/")[1].get("sourceVersion")
    code, s, _ = api("POST", "/v1/sandboxes?wait_for_state=running",
                     {"template": T.template, "cpu": T.shape[0], "ram_mb": T.shape[1], "disk_gb": T.shape[2], "metadata": {"probe": "hedge-e2e"}}, timeout=180)
    sid = (s or {}).get("id")
    if not sid:
        raise RuntimeError(f"create failed: {code}")
    path = f"/v1/sandboxes/{sid}"
    out["baseline"] = load(path, SECONDS)
    print(f"baseline {out['baseline']}", file=sys.stderr)
    pid = cp("systemctl show -p MainPID --value platinum-lane-cp").strip()
    # `ss state established` drops the State column: Recv-Q Send-Q Local Peer Process.
    rows = [l.split() for l in cp(f"ss -tnp state established '( dport = :5432 )' | grep 'pid={pid},'").splitlines() if l.strip()]
    ports = sorted({r[2].rsplit(":", 1)[1] for r in rows if len(r) >= 4 and r[3].endswith(":5432") and r[2].startswith("127.0.0.1:")})
    if len(ports) < 2:
        raise RuntimeError(f"found {len(ports)} CP -> 127.0.0.1:5432 connections; need at least 2")
    chosen = ports[:: max(1, len(ports) // SILENCE)][:SILENCE]
    for port in chosen:
        rules += [f"OUTPUT -o lo -p tcp --sport {port} --dport 5432 -j DROP", f"OUTPUT -o lo -p tcp --sport 5432 --dport {port} -j DROP"]
    undo = "; ".join(f"iptables -D {r} 2>/dev/null" for r in rules)
    cp(f"systemd-run --quiet --collect --on-active=120 /bin/sh -c '{undo}'")   # the safety net
    for r in rules:
        cp(f"iptables -I {r}")
    out["silenced"] = {"ports": chosen, "of_connections": len(ports)}
    print(f"silenced {len(chosen)} of {len(ports)} CP DB connections: {chosen}", file=sys.stderr)
    out["silent"] = load(path, SECONDS)
    # Before the rules come off: which silenced sockets are still established. A socket the CP
    # ended (recycleSilent) is gone from the list; one nobody ended is still there.
    est = cp(f"ss -tnpH state established '( dport = :5432 )' | grep 'pid={pid},' || true")
    alive = sorted({p for p in chosen if f"127.0.0.1:{p} " in est})
    out["silenced_still_established"] = {"ports": alive, "count": len(alive), "of": len(chosen)}
    # Prove the fault was real: the DROP rules must have dropped packets.
    counts = cp("iptables -L OUTPUT -v -n -x | awk '/DROP/ && /5432/ {s+=$1} END {print s+0}'").strip()
    out["dropped_packets"] = int(counts or 0)
    if not out["dropped_packets"]:
        out["error"] = "fault not applied: the DROP rules matched no packet"
    print(f"silent {out['silent']}", file=sys.stderr)
    # journald drops a unit's lines past its rate limit ("Suppressed N messages"): every
    # [req] line counts, so under this load the counts below are a floor.
    log = cp("journalctl -u platinum-lane-cp --since '-3min' --no-pager -o cat | grep -E '\\[db\\.(hedge|silent)\\]|Suppressed' || true")
    out["hedge_log_lines"] = sum(1 for l in log.splitlines() if "[db.hedge]" in l)
    out["silent_recycled_log_lines"] = sum(1 for l in log.splitlines() if "[db.silent]" in l)
    out["journald_suppressed"] = sum(int(w) for l in log.splitlines() if "Suppressed" in l for w in l.split() if w.isdigit())
except Exception as e:  # noqa: BLE001
    out["error"] = f"{type(e).__name__}: {str(e)[:300]}"
finally:
    for r in rules:
        cp(f"iptables -D {r} 2>/dev/null; true")
    out["rules_removed"] = bool(rules) and not any(r.split()[0] for r in rules if cp(f"iptables -C {r} 2>/dev/null && echo still"))
    if sid:
        api("DELETE", f"/v1/sandboxes/{sid}")
    print(json.dumps(out, indent=1))
