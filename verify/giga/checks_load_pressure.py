"""Load under resource pressure: LOAD.md section D (L12 network, L13 file I/O, L14 memory, L15 disk).

TWIN (or load lane) ONLY. L14 and L15 drive the host to its memory and disk guards on
purpose, so each one:
  - reads its limits from the platform's own guards (overcommit.ram_alloc_ratio,
    host_ram_refuse_pct, pt-vms.slice MemoryHigh/MemoryMax; the CP's 90% disk floor,
    the host's 85% stop-snapshot pressure path) and stays inside them;
  - runs a per-second host sampler (Telemetry) that trips an emergency brake when host
    MemAvailable < 2 GiB (L14: SIGKILL this run's VMMs from the host) or the data disk
    passes 95% (L15: delete the filler file);
  - leaves a host-side timer that deletes the L15 filler file even if this process dies;
  - restores in a finally: boxes deleted, filler deleted, config restored.
The pass criterion is never "the host survived by luck": it is that the PLATFORM
refused (a placement guard, a cgroup limit, a disk floor) before the host got there.

Principles (LOAD.md section 1) applied here:
  - every op verified: preview bodies carry a per-box marker, file shas are checked in the
    guest and after download, a memory hog proves it holds what it touched;
  - open loop for latency: preview GETs arrive on a Poisson schedule, and their latency
    runs from the INTENDED start, so a stalled edge cannot hide behind a stalled client;
    the generator's own lag is reported separately so it is not blamed on the platform;
  - sheds (429/503) are counted per code beside admitted latency, never folded into it;
  - per-second telemetry (host CPU/mem/disk/IO, the VM slice's memory and OOM events,
    the CP process RSS, host-agent heartbeat age, CP /health latency) is written to
    /var/lib/giga/load/<run>/<scenario>.jsonl and summarized into the result.

Scale knobs (env): GIGA_NET_BOXES (8), GIGA_NET_RATE (50 req/s per box), GIGA_NET_LOAD_S
(120), GIGA_NET_EGRESS_MB (500), GIGA_NET_WS (8 per box), GIGA_FILEIO_BOXES (8),
GIGA_FILEIO_CLIENTS (16), GIGA_FILEIO_MB (200), GIGA_MEM_MAX_BOXES (8), GIGA_MEM_TOUCH_PCT (90).
Opt-in: GIGA_PRESSURE=1 (the scheduled giga-bench run selects every destructive check; these
belong in the nightly load slot). GIGA_PRESSURE_SMOKE=1 runs L12/L13 at a tiny scale on any
target (development only); L14/L15 never run outside the twin or the load lane.

  set -a; . /etc/bench-suite.env; set +a
  GIGA_PRESSURE=1 /usr/local/bin/twin-run giga-pressure --wait 1800 -- \
    python3 giga.py run --target bench --check load.memory_pressure --cost destructive
"""
from __future__ import annotations

import concurrent.futures as cf
import hashlib
import http.client
import json
import os
import queue
import random
import re
import shlex
import ssl
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import checks_deep_network as nd
import checks_load as cl
import gutil as g
from core import Fail, Skip, check, clock

LOAD_DIR = os.environ.get("GIGA_LOAD_DIR", "/var/lib/giga/load")
DATA_DIR = "/var/platinum/data"
VMS_CG = "/sys/fs/cgroup/pt.slice/pt-vms.slice"
SMOKE = os.environ.get("GIGA_PRESSURE_SMOKE") == "1"


def _env_int(name, default, smoke=None):
    return int(os.environ.get(name, smoke if (SMOKE and smoke is not None) else default))


# ---------------------------------------------------------------- where this may run

def _lane(ctx, dangerous=False):
    """Twin or load lane only, and only when asked for (GIGA_PRESSURE=1): the scheduled giga-bench
    run selects every destructive check, and these belong in the nightly load slot (LOAD.md
    section 4), not in a 4x-daily correctness pass. L12/L13 may run tiny on any target under
    GIGA_PRESSURE_SMOKE=1."""
    if os.environ.get("GIGA_PRESSURE") != "1" and not SMOKE:
        raise Skip("resource-pressure load is opt-in: GIGA_PRESSURE=1 (nightly load slot, LOAD.md section 4)")
    if ctx.t.meta.get("twin_host") and "destructive" in ctx.t.allow:
        return
    if SMOKE and not dangerous:
        return
    raise Skip(f"resource-pressure load runs on the twin or the load lane only; {ctx.t.name} has real users")


def _host_ssh_args():
    host, key = os.environ.get("TWIN_HOST"), os.environ.get("TWIN_KEY")
    if not host or not key:
        raise Skip("no TWIN_HOST/TWIN_KEY (source /etc/bench-suite.env): host telemetry and guards need the twin")
    return ["ssh", "-i", key, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=5", host]


def _host(cmd, timeout=60, check=False):
    r = subprocess.run(_host_ssh_args() + [cmd], capture_output=True, text=True, timeout=timeout)
    if check and r.returncode != 0:
        raise Fail(f"host command failed ({r.returncode}): {cmd[:80]!r}: {r.stderr[-200:]!r}")
    return r.stdout


# ---------------------------------------------------------------- telemetry + emergency brake

HOST_LOOP = r"""
D=%(data)s; CG=%(cg)s
while :; do
  set -- $(head -1 /proc/stat)
  busy=$(( $2 + $3 + $4 + $7 + $8 + $9 )); tot=$(( busy + $5 + $6 )); iow=$6
  ma=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo); mt=$(awk '/^MemTotal:/{print $2}' /proc/meminfo)
  dk=$(awk '$3 ~ /^(nvme[0-9]+n[0-9]+|sd[a-z]+|vd[a-z]+)$/ {r+=$6; w+=$10} END {print r+0, w+0}' /proc/diskstats)
  fs=$(df -Pk "$D" 2>/dev/null | awk 'NR==2{print $3, $2, $4}')
  vc=$(cat "$CG/memory.current" 2>/dev/null || echo -1)
  ev=$(awk '{a[$1]=$2} END {print a["high"]+0, a["max"]+0, a["oom"]+0, a["oom_kill"]+0}' "$CG/memory.events" 2>/dev/null || echo -1 -1 -1 -1)
  vms=$(ls -d "$CG"/pt-vm-* 2>/dev/null | wc -l)
  echo "S $(date +%%s.%%N) $busy $tot $iow $ma $mt $dk $fs $vc $ev $vms"
  sleep 1
done
""" % {"data": DATA_DIR, "cg": VMS_CG}


class Telemetry:
    """Samples the twin host every second over one long-lived ssh, plus the CP side locally,
    writes every row to LOAD_DIR/<run>/<scenario>.jsonl, and trips the emergency brake once
    when a hard limit is crossed (host MemAvailable, data disk %)."""

    def __init__(self, ctx, scenario, mem_avail_min_mb=2048, disk_max_pct=95.0, on_trip=None):
        self.ctx, self.scenario = ctx, scenario
        self.mem_avail_min_mb, self.disk_max_pct, self.on_trip = mem_avail_min_mb, disk_max_pct, on_trip
        self.rows, self.tripped, self.stop_ev = [], None, threading.Event()
        self.abort = threading.Event()
        self.marks = []
        self.cp_pid = cl.cp_pid(ctx)
        self.local_cp = urllib.parse.urlparse(ctx.t.api).hostname in ("127.0.0.1", "localhost")
        self.host_id = None
        os.makedirs(os.path.join(LOAD_DIR, ctx.run_id), exist_ok=True)
        self.path = os.path.join(LOAD_DIR, ctx.run_id, f"{scenario}.jsonl")
        self.fh = open(self.path, "a")
        self._lock = threading.Lock()

    # -- lifecycle
    def __enter__(self):
        self.proc = None
        if os.environ.get("TWIN_HOST") and os.environ.get("TWIN_KEY") and self.ctx.t.meta.get("twin_host"):
            self.proc = subprocess.Popen(_host_ssh_args() + ["sh -c " + shlex.quote(HOST_LOOP)], stdout=subprocess.PIPE,
                                         stderr=subprocess.DEVNULL, text=True, bufsize=1)
            self.t_host = threading.Thread(target=self._read_host, daemon=True)
            self.t_host.start()
        elif self.on_trip:
            raise Skip("no twin host telemetry (TWIN_HOST/TWIN_KEY): a pressure scenario never runs without its brake")
        self.t_cp = threading.Thread(target=self._sample_cp, daemon=True)
        self.t_cp.start()
        if self.proc:
            g.until(lambda: any(r.get("src") == "host" for r in self.rows), 30, 0.5, "first host telemetry sample")
        return self

    def __exit__(self, *exc):
        self.stop_ev.set()
        if self.proc:
            try:
                self.proc.terminate()
                self.proc.wait(timeout=5)
            except Exception:  # noqa: BLE001
                self.proc.kill()
        self.t_cp.join(timeout=5)
        self.fh.close()
        return False

    def mark(self, label):
        """A phase boundary, so the summary and the jsonl can be cut per phase."""
        with self._lock:
            self.marks.append((time.time(), label))
            self.fh.write(json.dumps({"ts": time.time(), "mark": label}) + "\n")
            self.fh.flush()

    def _emit(self, row):
        with self._lock:
            self.rows.append(row)
            self.fh.write(json.dumps(row) + "\n")
            self.fh.flush()

    # -- host stream
    def _read_host(self):
        prev = None
        for line in self.proc.stdout:
            f = line.split()
            if not f or f[0] != "S" or len(f) < 19:
                continue
            try:
                ts, busy, tot, iow, ma, mt, dr, dw, fsu, fst, fsa, vc, eh, em, eo, eok, vms = (
                    float(f[1]), *[int(x) for x in f[2:18]])
            except ValueError:
                continue
            row = {"src": "host", "ts": ts, "mem_avail_mb": ma // 1024, "mem_total_mb": mt // 1024,
                   "mem_used_pct": round(100.0 * (1 - ma / max(mt, 1)), 1),
                   "data_used_pct": round(100.0 * fsu / max(fst, 1), 2), "data_avail_gb": round(fsa / 1048576, 1),
                   "vms_slice_mb": vc // 1048576 if vc >= 0 else None, "slice_high": eh, "slice_max": em,
                   "slice_oom": eo, "slice_oom_kill": eok, "vms": vms}
            if prev:
                dt = max(ts - prev[0], 1e-3)
                row["cpu_util"] = round((busy - prev[1]) / max(tot - prev[2], 1), 3)
                row["iowait"] = round((iow - prev[3]) / max(tot - prev[2], 1), 3)
                row["disk_r_mbps"] = round((dr - prev[4]) * 512 / 1e6 / dt, 1)
                row["disk_w_mbps"] = round((dw - prev[5]) * 512 / 1e6 / dt, 1)
            prev = (ts, busy, tot, iow, dr, dw)
            self._emit(row)
            self._guard(row)
            if self.stop_ev.is_set():
                break

    def _guard(self, row):
        why = None
        if row["mem_avail_mb"] < self.mem_avail_min_mb:
            why = f"host MemAvailable {row['mem_avail_mb']} MB < {self.mem_avail_min_mb} MB"
        elif row["data_used_pct"] > self.disk_max_pct:
            why = f"host data disk {row['data_used_pct']}% > {self.disk_max_pct}%"
        if why and not self.tripped:
            self.tripped = why
            self.abort.set()
            self._emit({"src": "brake", "ts": time.time(), "why": why})
            if self.on_trip:
                try:
                    self.on_trip(why)
                except Exception as e:  # noqa: BLE001 — the brake must not raise into the reader
                    self._emit({"src": "brake", "ts": time.time(), "error": str(e)[:200]})

    # -- CP side (the runner sits on the bench CP)
    def _sample_cp(self):
        while not self.stop_ev.is_set():
            t0 = time.time()
            row = {"src": "cp", "ts": t0}
            if self.cp_pid:
                try:
                    for ln in open(f"/proc/{self.cp_pid}/status"):
                        if ln.startswith("VmRSS:"):
                            row["cp_rss_mb"] = int(ln.split()[1]) // 1024
                except OSError:
                    pass
            c, _ = g.raw(self.ctx, "GET", "/health", auth=False, timeout=10)
            row["health_ms"] = round((time.time() - t0) * 1000, 1)
            row["health_code"] = c
            hb = _heartbeat_age() if self.local_cp else None
            if hb is not None:
                row["heartbeat_age_s"] = hb
            self._emit(row)
            self.stop_ev.wait(max(0.0, 1.0 - (time.time() - t0)))

    # -- summary
    def summary(self, since=None, until=None):
        rs = [r for r in self.rows if (since is None or r["ts"] >= since) and (until is None or r["ts"] <= until)]
        h = [r for r in rs if r.get("src") == "host"]
        c = [r for r in rs if r.get("src") == "cp"]

        def col(rows, k):
            return [r[k] for r in rows if r.get(k) is not None]
        out = {"samples": len(h)}
        for k, agg in (("mem_avail_mb", min), ("mem_used_pct", max), ("data_used_pct", max), ("vms_slice_mb", max),
                       ("cpu_util", max), ("iowait", max), ("disk_w_mbps", max), ("disk_r_mbps", max)):
            v = col(h, k)
            if v:
                out[f"{k}_{agg.__name__}"] = agg(v)
        cu = col(h, "cpu_util")
        if cu:
            out["cpu_util_mean"] = round(sum(cu) / len(cu), 3)
        if h:
            out["slice_oom_kill_delta"] = h[-1]["slice_oom_kill"] - h[0]["slice_oom_kill"]
            out["slice_high_events_delta"] = h[-1]["slice_high"] - h[0]["slice_high"]
        for k in ("cp_rss_mb",):
            v = col(c, k)
            if v:
                out["cp_rss_mb_first"], out["cp_rss_mb_max"], out["cp_rss_mb_last"] = v[0], max(v), v[-1]
        hm = col(c, "health_ms")
        if hm:
            out["cp_health_p50_ms"], out["cp_health_p99_ms"] = cl.pct(hm, 50), cl.pct(hm, 99)
        hb = col(c, "heartbeat_age_s")
        if hb:
            out["heartbeat_age_max_s"] = round(max(hb), 1)
        if self.tripped:
            out["brake"] = self.tripped
        out["jsonl"] = self.path
        return out


def _heartbeat_age():
    """Seconds since the twin host's last heartbeat as the CP's DB sees it (the runner is on the bench CP)."""
    try:
        r = subprocess.run(["runuser", "-u", "postgres", "--", "psql", "-X", "-q", "-A", "-t", "-d", "platinum", "-c",
                            "select round(max(extract(epoch from now() - last_heartbeat))::numeric, 1) from hosts where state = 'ready'"],
                           capture_output=True, text=True, timeout=5)
        v = r.stdout.strip()
        return float(v) if v else None
    except Exception:  # noqa: BLE001 — not on the bench CP: no heartbeat column in the telemetry
        return None


# ---------------------------------------------------------------- boxes

def _mk(ctx, lock, template=None, shape=None, metadata=None, extra=None):
    """A thread-safe create (wait) that counts sheds instead of retrying them blind.
    Returns {sid, ms, code, shed, outcome, body}."""
    with lock:
        ctx.reserve()
    tpl = template or ctx.t.template
    cpu, ram, disk = shape or ctx.t.shape
    lo = ctx.t.meta.get("min_shape")
    if lo and tpl == ctx.t.template:
        cpu, ram, disk = max(cpu, lo[0]), max(ram, lo[1]), max(disk, lo[2])
    body = {"template": tpl, "cpu": cpu, "ram_mb": ram, "disk_gb": disk, "wait": True,
            "metadata": {"giga_run": ctx.run_id, "giga_load": "pressure", **(metadata or {})}, **(extra or {})}
    t0, shed = clock(), {}
    for attempt in range(8):
        code, b, _ = ctx.req("POST", "/v1/sandboxes", body, timeout=240, retry_503=False, retry_429=False)
        if code == 429:
            shed[code] = shed.get(code, 0) + 1
            time.sleep(min(5.0, 0.5 * (attempt + 1)))
            continue
        break
    ms = (clock() - t0) * 1000
    sid = b.get("id") if isinstance(b, dict) else None
    if sid:
        with lock:
            ctx.created += 1
            ctx.sandboxes.append(sid)
    ok = code in (200, 201, 202) and sid and (b.get("state") in (None, "running"))
    reason = ""
    if not ok and isinstance(b, dict):
        reason = (b.get("code") or b.get("error") or "")
        ex = b.get("excluded_hosts") or []
        if ex:
            reason += " (" + ",".join(sorted({str(x.get("reason")) for x in ex})) + ")"
    return {"sid": sid, "ms": ms, "code": code, "shed": shed, "outcome": "ok" if ok else f"refused {code} {str(reason)[:80]}",
            "body": b if isinstance(b, dict) else {}}


def _drop_all(ctx, sids):
    def one(s):
        code, _, _ = ctx.req("DELETE", f"/v1/sandboxes/{s}", timeout=90)
        if code in (200, 202, 204, 404) and s in ctx.sandboxes:
            ctx.sandboxes.remove(s)
    if sids:
        with cf.ThreadPoolExecutor(min(16, len(sids))) as ex:
            list(ex.map(one, list(sids)))


def _capacity(ctx):
    """The twin's free vCPU/RAM for NEW placement as the CP's own accounting sees it."""
    try:
        r = subprocess.run(["runuser", "-u", "postgres", "--", "psql", "-X", "-q", "-A", "-t", "-F", " ", "-d", "platinum", "-c",
                            "select h.cpu_total, h.cpu_allocated, h.ram_total_mb, h.ram_allocated_mb, "
                            "coalesce((select value::text from app_config where key='overcommit.cpu_alloc_ratio'),'1'), "
                            "coalesce((select value::text from app_config where key='overcommit.ram_alloc_ratio'),'0.8'), "
                            "coalesce((select value::text from app_config where key='overcommit.host_ram_refuse_pct'),'90'), "
                            "coalesce(h.metadata->>'mem_used_pct','-1') "
                            "from hosts h where h.state='ready' order by h.id limit 1"],
                           capture_output=True, text=True, timeout=10)
        f = r.stdout.split()
        ct, ca, rt, ra = (int(x) for x in f[:4])
        cr, rr, rp, mu = (float(x.strip('"')) for x in f[4:8])
        return {"cpu_total": ct, "cpu_alloc": ca, "ram_total_mb": rt, "ram_alloc_mb": ra, "cpu_ratio": cr, "ram_ratio": rr,
                "ram_refuse_pct": rp, "mem_used_pct_reported": mu,
                "cpu_free": int(ct * cr) - ca, "ram_free_mb": int(rt * rr) - ra}
    except Exception:  # noqa: BLE001
        return None


def _fit(ctx, want, per_cpu, per_ram_mb, reserve_cpu=0):
    cap = _capacity(ctx)
    if not cap:
        return want, None
    n = min(want, max(0, (cap["cpu_free"] - reserve_cpu) // max(per_cpu, 1)), max(0, cap["ram_free_mb"] // max(per_ram_mb, 1)))
    return n, cap


def _shape(ctx):
    cpu, ram, disk = ctx.t.shape
    lo = ctx.t.meta.get("min_shape") or (cpu, ram, disk)
    return max(cpu, lo[0]), max(ram, lo[1]), max(disk, lo[2])


def _verdict(ctx, problems, what):
    ctx.metric("guardrails_broken", problems)
    if problems:
        raise Fail(f"{what}: " + "; ".join(problems)[:1400])


# =================================================================== L12 network

EGRESS_URLS = [u for u in os.environ.get("GIGA_NET_EGRESS_URLS",
                                         "https://speed.cloudflare.com/__down?bytes={n},"
                                         "http://speedtest.tele2.net/1GB.zip").split(",") if u]

DL = r'''
import sys, time, urllib.request
n = int(sys.argv[1]); urls = sys.argv[2:]
for u in urls:
    url = u.replace("{n}", str(n))
    try:
        t0 = time.time(); got = 0
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "giga-dl/1"}), timeout=60) as r:
            while got < n:
                b = r.read(1 << 20)
                if not b: break
                got += len(b)
        dt = time.time() - t0
        print("DL", got, round(dt, 3), url.split("/")[2]); sys.exit(0)
    except Exception as e:
        print("DLERR", url.split("/")[2], str(e)[:80])
print("DLFAIL"); sys.exit(1)
'''


class _Conns:
    """One keep-alive connection per (worker thread, host): open-loop GETs without a TLS
    handshake per request (that would measure the generator, not the edge)."""

    def __init__(self):
        self.tl = threading.local()

    def get(self, url, timeout=20):
        u = urllib.parse.urlparse(url)
        cache = self.tl.__dict__.setdefault("c", {})
        key = (u.scheme, u.hostname, u.port)
        path = (u.path or "/") + ("?" + u.query if u.query else "")
        for attempt in (0, 1):
            c = cache.get(key)
            if c is None:
                if u.scheme == "https":
                    c = http.client.HTTPSConnection(u.hostname, u.port or 443, timeout=timeout, context=ssl.create_default_context())
                else:
                    c = http.client.HTTPConnection(u.hostname, u.port or 80, timeout=timeout)
                cache[key] = c
            try:
                c.request("GET", path, headers={"User-Agent": "giga-load/1"})
                r = c.getresponse()
                body = r.read()
                return r.status, body
            except Exception as e:  # noqa: BLE001 — a dead keep-alive is retried once on a fresh connection
                try:
                    c.close()
                except Exception:  # noqa: BLE001
                    pass
                cache.pop(key, None)
                if attempt:
                    return 0, str(e).encode()[:120]
        return 0, b""


def _open_loop(urls_marks, rate_per_target, seconds, workers=96):
    """Poisson arrivals at rate_per_target req/s to each (url, marker). Latency from the
    INTENDED start. Returns per-request rows (target, intended, lag_ms, latency_ms, code, ok)."""
    conns, q, rows, lock = _Conns(), queue.Queue(), [], threading.Lock()
    t_start = time.time() + 0.5
    sched = []
    for i, (url, mark) in enumerate(urls_marks):
        t = t_start
        rnd = random.Random(i)
        while t < t_start + seconds:
            t += rnd.expovariate(rate_per_target)
            sched.append((t, i, url, mark))
    sched.sort()

    def worker():
        while True:
            item = q.get()
            if item is None:
                return
            intended, i, url, mark = item
            now = time.time()
            if now < intended:
                time.sleep(intended - now)
            began = time.time()
            code, body = conns.get(url)
            done = time.time()
            with lock:
                rows.append({"t": i, "intended": intended, "lag_ms": (began - intended) * 1000,
                             "ms": (done - intended) * 1000, "code": code, "ok": code == 200 and body == mark})
    ts = [threading.Thread(target=worker, daemon=True) for _ in range(workers)]
    for t in ts:
        t.start()
    for item in sched:
        # feed slightly ahead of time so a worker is waiting when the arrival is due
        ahead = item[0] - time.time() - 0.2
        if ahead > 0:
            time.sleep(ahead)
        q.put(item)
    for _ in ts:
        q.put(None)
    for t in ts:
        t.join(timeout=120)
    return rows


class _WSHolder(threading.Thread):
    """A WebSocket held open through the edge, echoing a 64-byte message every second."""

    def __init__(self, url, seconds):
        super().__init__(daemon=True)
        self.url, self.seconds = url, seconds
        self.rtts, self.drops, self.error = [], 0, None

    def run(self):
        try:
            ws = nd._WS(self.url, timeout=20)
            if ws.status != 101 or not ws.accept_ok():
                self.error = f"upgrade {ws.status}"
                self.drops += 1
                return
            ws.s.settimeout(10)
            end = time.time() + self.seconds
            n = 0
            while time.time() < end:
                msg = f"giga-{n:08d}".encode().ljust(64, b".")
                t0 = clock()
                ws.send(msg)
                op, data = ws.recv()
                if data != msg:
                    self.drops += 1
                    self.error = f"echo mismatch at {n}"
                    return
                self.rtts.append((clock() - t0) * 1000)
                n += 1
                time.sleep(max(0.0, 1.0 - (clock() - t0) / 1000))
            ws.close()
        except Exception as e:  # noqa: BLE001 — a dropped socket is the measurement
            self.drops += 1
            self.error = str(e)[:120]


@check("load.network", "load", kind="perf", cost="destructive")
def load_network(ctx):
    """L12: N boxes at once each serve a preview at RATE req/s (open loop, from the runner through
    Caddy -> CP sandboxProxy -> host edge -> guest), hold 8 echoing WebSockets, and download
    EGRESS_MB from the internet. Preview error rate, TTFB p50/p99 against a solo baseline,
    WebSocket drops, per-box egress fairness, and host-agent heartbeat gaps (the #1474 class)."""
    _lane(ctx)
    lock = threading.Lock()
    want = _env_int("GIGA_NET_BOXES", 8, smoke=2)
    rate = float(os.environ.get("GIGA_NET_RATE", "5" if SMOKE else "50"))
    secs = _env_int("GIGA_NET_LOAD_S", 120, smoke=20)
    egress_mb = _env_int("GIGA_NET_EGRESS_MB", 500, smoke=20)
    n_ws = _env_int("GIGA_NET_WS", 8, smoke=2)
    tpl = nd._tpl(ctx)
    shape = _shape(ctx)
    n, cap = _fit(ctx, want, shape[0], shape[1]) if not SMOKE else (want, None)
    if n < 2:
        raise Skip(f"room for {n} boxes of {shape} on the host ({cap})")
    ctx.metric("capacity_before", cap)
    boxes = [r for r in g.parallel(n, lambda i: _mk(ctx, lock, template=tpl, shape=shape)) if r["outcome"] == "ok"]
    if len(boxes) < 2:
        raise Fail(f"only {len(boxes)}/{n} boxes came up")
    urls = []
    for i, b in enumerate(boxes):
        sid = b["sid"]
        nd._serve(ctx, sid, 8200, f"net-{ctx.run_id}-{i}")
        g.put_file(ctx, sid, "/root/giga_dl.py", DL.encode())
        pub = nd._expose(ctx, sid, 8200, public=True)
        nd._need_edge(pub["url"])
        hello = g.url_with_path(pub["url"], "hello")
        nd._wait_edge(hello, what=f"box {i} preview")
        urls.append((hello, f"net-{ctx.run_id}-{i}".encode(), g.url_with_path(pub["url"], "ws")))
    ctx.metric("boxes", len(boxes))

    # -- solo baselines (one box, nothing else running)
    solo_rows = _open_loop([urls[0][:2]], rate, 20)
    solo_ok = [r["ms"] for r in solo_rows if r["ok"]]
    solo_ws = _WSHolder(urls[0][2], 10)
    solo_ws.start()
    solo_ws.join(30)
    out, _, _ = ctx.exec(boxes[0]["sid"], "python3 /root/giga_dl.py %d %s" % (
        min(egress_mb, 200) * 1048576, " ".join(shlex.quote(u) for u in EGRESS_URLS)), timeout_ms=300000, check_rc=False)
    m = re.search(r"^DL (\d+) ([\d.]+) (\S+)", out, re.M)
    solo_mbps = round(int(m.group(1)) / 1e6 / float(m.group(2)), 1) if m else None
    ctx.metric("solo", {"preview": cl.dist(solo_ok), "preview_errors": sum(not r["ok"] for r in solo_rows),
                        "ws_rtt": cl.dist(solo_ws.rtts), "ws_drops": solo_ws.drops,
                        "egress_MBps": solo_mbps, "egress_src": m.group(3) if m else out.strip()[-120:]})

    # -- everything at once
    with Telemetry(ctx, "load.network") as tel:
        tel.mark("load")
        holders = [_WSHolder(u[2], secs) for u in urls for _ in range(n_ws)]
        for h in holders:
            h.start()
        dl = {}

        dl_err = {}

        def egress(i):
            try:
                o, _, _ = ctx.exec(boxes[i]["sid"], "python3 /root/giga_dl.py %d %s" % (
                    egress_mb * 1048576, " ".join(shlex.quote(u) for u in EGRESS_URLS)), timeout_ms=300000, check_rc=False)
            except Fail as e:
                dl[i], dl_err[i] = None, str(e)[:120]
                return
            mm = re.search(r"^DL (\d+) ([\d.]+) (\S+)", o, re.M)
            dl[i] = round(int(mm.group(1)) / 1e6 / float(mm.group(2)), 1) if mm else None
            if not mm:
                dl_err[i] = o.strip()[-120:]
        egress_threads = [threading.Thread(target=egress, args=(i,), daemon=True) for i in range(len(boxes))]
        for t in egress_threads:
            t.start()
        t0 = time.time()
        rows = _open_loop([u[:2] for u in urls], rate, secs)
        for h in holders:
            h.join(secs + 60)
        for t in egress_threads:
            t.join(900)
        tel.mark("done")
        tsum = tel.summary(since=t0)

    ok_ms = [r["ms"] for r in rows if r["ok"]]
    lag = [r["lag_ms"] for r in rows]
    errs = {}
    for r in rows:
        if not r["ok"]:
            errs[str(r["code"])] = errs.get(str(r["code"]), 0) + 1
    err_rate = sum(errs.values()) / max(len(rows), 1)
    ws_rtt = [x for h in holders for x in h.rtts]
    ws_drops = sum(h.drops for h in holders)
    eg = [v for v in dl.values() if v]
    eg_med = sorted(eg)[len(eg) // 2] if eg else None
    loaded = {"preview": cl.dist(ok_ms), "requests": len(rows), "errors": errs, "error_rate": round(err_rate, 5),
              "generator_lag_p99_ms": cl.pct(lag, 99), "ws": {"held": len(holders), "drops": ws_drops, "rtt": cl.dist(ws_rtt),
                                                               "errors": sorted({h.error for h in holders if h.error})[:5]},
              "egress_MBps": dl, "egress_errors": dl_err, "egress_aggregate_MBps": round(sum(eg), 1) if eg else None}
    ctx.metric("loaded", loaded)
    ctx.metric("telemetry", tsum)
    for k, v in (("solo_preview", solo_ok), ("loaded_preview", ok_ms), ("loaded_ws_rtt", ws_rtt)):
        for x in v[:2000]:
            ctx.time(k, x)
    problems = []
    if err_rate >= 0.001:
        problems.append(f"preview error rate {err_rate:.4f} ≥ 0.1% ({errs})")
    sp99, lp99 = cl.pct(solo_ok, 99), cl.pct(ok_ms, 99)
    if sp99 and lp99 and lp99 > 3 * sp99:
        gl = cl.pct(lag, 99) or 0
        problems.append(f"preview p99 {lp99:.0f} ms > 3x solo {sp99:.0f} ms (generator lag p99 {gl:.0f} ms)")
    if ws_drops:
        problems.append(f"{ws_drops}/{len(holders)} WebSockets dropped: {loaded['ws']['errors']}")
    if eg_med:
        unfair = {i: v for i, v in dl.items() if v and abs(v - eg_med) > 0.3 * eg_med}
        if unfair:
            problems.append(f"egress outside ±30% of the median {eg_med} MB/s: {unfair}")
    if len(eg) < len(boxes):
        problems.append(f"{len(boxes) - len(eg)} boxes' egress downloads failed: {list(dl_err.values())[:2]}")
    hb = tsum.get("heartbeat_age_max_s")
    if hb is not None and hb > 35:
        problems.append(f"host heartbeat gap {hb}s under load (the #1474 class)")
    ctx.note(f"{len(boxes)} boxes, {len(rows)} preview GETs, p99 {lp99} vs solo {sp99} ms, egress {eg_med} MB/s median, "
             f"heartbeat max age {hb}s")
    _verdict(ctx, problems, "network under load")


# =================================================================== L13 file I/O

PART = 15 * 1024 * 1024


def _stream(seed, size):
    """Deterministic incompressible bytes in PART-sized pieces, generated on the fly
    (16 clients x 200 MB must not sit in the runner's RAM)."""
    rnd = random.Random(seed)
    left = size
    while left > 0:
        k = min(PART, left)
        yield rnd.randbytes(k)
        left -= k


def _client(ctx, sid, idx, size, stats, lock):
    """Upload `size` bytes in PART parts, join them in the guest, verify the sha in the guest,
    download it back in one GET, verify again. Counts every refusal by code."""
    d = f"/root/fio{idx}"
    ctx.exec(sid, f"rm -rf {d} && mkdir -p {d}/p")
    h, i = hashlib.sha256(), 0
    t0 = clock()
    part_ms = []
    for chunk in _stream(f"{ctx.run_id}-{idx}", size):
        h.update(chunk)
        for attempt in range(8):
            ts = clock()
            code, body = g.raw(ctx, "PUT", f"/v1/sandboxes/{sid}/files?path={g.q(f'{d}/p/{i:05d}')}", data=chunk,
                               headers={"Content-Type": "application/octet-stream"}, timeout=300)
            if code in (200, 201, 204):
                part_ms.append((clock() - ts) * 1000)
                break
            with lock:
                stats.setdefault("refusals", {}).setdefault(str(code), 0)
                stats["refusals"][str(code)] += 1
                if code not in (429, 503):
                    stats.setdefault("bad", []).append(f"PUT part {i} -> {code} {body[:100]!r}")
            if code not in (429, 503):
                return None
            time.sleep(min(8.0, 0.5 * 2 ** attempt))
        else:
            return None
        i += 1
    want = h.hexdigest()
    ctx.exec(sid, f"cat {d}/p/* > {d}/in.bin && rm -rf {d}/p", timeout_ms=300000)
    up = clock() - t0
    got = ctx.exec(sid, f"sha256sum {d}/in.bin | cut -c1-64", timeout_ms=300000)[0].strip()
    if got != want:
        with lock:
            stats.setdefault("bad", []).append(f"client {idx}: guest sha {got[:12]} != {want[:12]}")
        return None
    t1 = clock()
    code, n_down, sha_down = _get_stream(ctx, sid, d + "/in.bin")
    down = clock() - t1
    if code != 200 or n_down != size or sha_down != want:
        with lock:
            stats.setdefault("bad", []).append(f"client {idx}: download {code} {n_down} bytes, sha {'ok' if sha_down == want else 'MISMATCH'}")
        return None
    ctx.exec(sid, f"rm -rf {d}", check_rc=False)
    return {"up_MBps": size / 1048576 / up, "down_MBps": size / 1048576 / max(down, 1e-3), "part_ms": part_ms}


def _get_stream(ctx, sid, path):
    """GET a guest file, hashing it as it streams in: (status, bytes, sha256)."""
    req = urllib.request.Request(ctx.t.api + f"/v1/sandboxes/{sid}/files?path={g.q(path)}",
                                 headers={"Authorization": f"Bearer {ctx.t.key}", "User-Agent": "giga-load/1"})
    h, n = hashlib.sha256(), 0
    try:
        with urllib.request.urlopen(req, timeout=900) as r:
            while True:
                b = r.read(1 << 20)
                if not b:
                    break
                h.update(b)
                n += len(b)
            return r.status, n, h.hexdigest()
    except urllib.error.HTTPError as e:
        return e.code, 0, ""
    except Exception:  # noqa: BLE001
        return 0, n, ""


@check("load.file_io", "load", kind="perf", cost="destructive")
def load_file_io(ctx):
    """L13: one client's MB/s alone, then CLIENTS clients each uploading MB in 15 MiB parts and
    downloading it back across BOXES boxes. Every sha checked in the guest and after download;
    spool refusals counted by code; CP RSS must not grow with the bytes moved."""
    _lane(ctx)
    lock = threading.Lock()
    nb = _env_int("GIGA_FILEIO_BOXES", 8, smoke=2)
    nc = _env_int("GIGA_FILEIO_CLIENTS", 16, smoke=2)
    mb = _env_int("GIGA_FILEIO_MB", 200, smoke=20)
    size = mb * 1024 * 1024
    shape = _shape(ctx)
    n, cap = _fit(ctx, nb, shape[0], shape[1]) if not SMOKE else (nb, None)
    if n < 1:
        raise Skip(f"room for {n} boxes of {shape} on the host ({cap})")
    boxes = [r["sid"] for r in g.parallel(n, lambda i: _mk(ctx, lock, shape=shape)) if r["outcome"] == "ok"]
    if not boxes:
        raise Fail("no box came up")
    cores = os.cpu_count() or 4
    with Telemetry(ctx, "load.file_io") as tel:
        tel.mark("solo")
        st_solo = {}
        solo = _client(ctx, boxes[0], 0, size, st_solo, lock)
        if not solo:
            raise Fail(f"the solo client failed: {st_solo}")
        rss_after_solo = tel.summary().get("cp_rss_mb_last")
        tel.mark("loaded")
        t0 = time.time()
        stats = {}
        res = g.parallel(nc, lambda i: _client(ctx, boxes[i % len(boxes)], i + 1, size, stats, lock))
        wall = time.time() - t0
        tel.mark("done")
        time.sleep(5)
        tsum = tel.summary(since=t0)
        rss_end = tel.summary().get("cp_rss_mb_last")
    good = [r for r in res if r]
    agg_up = sum(r["up_MBps"] for r in good)
    agg_down = sum(r["down_MBps"] for r in good)
    parts = [x for r in good for x in r["part_ms"]]
    expect = 0.7 * solo["up_MBps"] * min(nc, cores)
    ctx.metric("solo", {"up_MBps": round(solo["up_MBps"], 1), "down_MBps": round(solo["down_MBps"], 1),
                        "part": cl.dist(solo["part_ms"])})
    ctx.metric("loaded", {"clients": nc, "boxes": len(boxes), "ok": len(good), "wall_s": round(wall, 1),
                          "aggregate_up_MBps": round(agg_up, 1), "aggregate_down_MBps": round(agg_down, 1),
                          "per_client_up_MBps": cl.dist([r["up_MBps"] for r in good]), "part": cl.dist(parts),
                          "refusals": stats.get("refusals", {}), "bad": stats.get("bad", [])[:5],
                          "cp_cores": cores, "expected_aggregate_up_MBps": round(expect, 1)})
    ctx.metric("telemetry", tsum)
    ctx.metric("cp_rss_mb", {"after_solo": rss_after_solo, "peak": tsum.get("cp_rss_mb_max"), "end": rss_end,
                             "moved_mb": 2 * mb * nc})
    for x in parts[:2000]:
        ctx.time("loaded_part_put", x)
    problems = []
    if len(good) < nc:
        problems.append(f"{nc - len(good)}/{nc} clients failed: {stats.get('bad', [])[:3]}")
    if agg_up < expect:
        problems.append(f"aggregate upload {agg_up:.0f} MB/s < 70% of solo x min(clients, CP cores) = {expect:.0f} MB/s")
    bad_codes = {c: k for c, k in (stats.get("refusals") or {}).items() if c not in ("429", "503")}
    if bad_codes:
        problems.append(f"refusals that are not a retryable 429/503: {bad_codes}")
    peak, base = tsum.get("cp_rss_mb_max"), rss_after_solo
    if peak and base and peak - base > 512:
        problems.append(f"CP RSS grew {peak - base} MB while moving {2 * mb * nc} MB (unbounded buffering)")
    ctx.note(f"{len(good)}/{nc} clients: up {agg_up:.0f} MB/s aggregate (solo {solo['up_MBps']:.0f}), down {agg_down:.0f} MB/s; "
             f"refusals {stats.get('refusals', {})}; CP RSS {base}->{peak} MB")
    _verdict(ctx, problems, "file I/O under load")


# =================================================================== L14 memory pressure

HOG = r'''
import os, sys, time, mmap
mb = int(sys.argv[1]); step = int(sys.argv[2]) if len(sys.argv) > 2 else 256
held = []
for i in range(0, mb, step):
    k = min(step, mb - i) << 20
    m = mmap.mmap(-1, k, flags=mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS)
    for off in range(0, k, 4096):
        m[off] = 1
    held.append(m)
    open("/root/hog.progress", "w").write(str(i + (k >> 20)))
open("/root/hog.done", "w").write(str(mb))
while True:
    for m in held:
        for off in range(0, len(m), 1 << 20):
            m[off] = (m[off] + 1) & 255
    time.sleep(5)
'''


def _vmm_kill(sids):
    """Emergency brake: SIGKILL this run's VMMs from the host (their scopes carry the sandbox id)."""
    names = " ".join(f"'pt-vm-{s}-*'" for s in sids)
    _host(f"for u in $(systemctl list-units --plain --no-legend {names} 2>/dev/null | awk '{{print $1}}'); do "
          f"sudo -n systemctl kill --signal=SIGKILL \"$u\"; done; echo killed", timeout=60)


def _hog_mb(ctx, sid, pct):
    """pct of what the guest itself has available (its kernel and agent keep the rest)."""
    gm = _guest_meminfo(ctx, sid)
    return max(64, int(gm.get("guest_avail_mb", 0) * pct / 100))


def _hog(ctx, sid, mb):
    g.put_file(ctx, sid, "/root/giga_hog.py", HOG.encode())
    ctx.exec(sid, f"rm -f /root/hog.done /root/hog.progress; setsid python3 /root/giga_hog.py {mb} </dev/null "
                  f">/root/hog.log 2>&1 & echo started", check_rc=False)


def _hog_done(ctx, sid, mb, timeout=180):
    end = time.time() + timeout
    last = None
    while time.time() < end:
        try:
            out, rc, _ = ctx.exec(sid, "cat /root/hog.done 2>/dev/null || echo -n p; cat /root/hog.progress 2>/dev/null",
                                  timeout_ms=20000, check_rc=False)
        except Fail as e:
            return {"ok": False, "why": f"guest unreachable: {str(e)[:100]}"}
        last = out.strip()
        if last and not last.startswith("p"):
            return {"ok": True, "mb": mb}
        time.sleep(1)
    return {"ok": False, "why": f"hog not done in {timeout}s (progress {last})"}


def _guest_meminfo(ctx, sid):
    out, _, _ = ctx.exec(sid, "awk '/^(MemTotal|MemAvailable):/{print $2}' /proc/meminfo", check_rc=False)
    v = [int(x) for x in out.split() if x.isdigit()]
    return {"guest_total_mb": v[0] // 1024, "guest_avail_mb": v[1] // 1024} if len(v) == 2 else {}


@check("load.memory_pressure", "load", kind="perf", cost="destructive")
def load_memory_pressure(ctx):
    """L14: does the PLATFORM stop new RAM before the host runs out?
    Phase A (guard ordering): create one box, make it touch TOUCH_PCT of its RAM, read the host
    and the CP's view, repeat until the CP refuses a placement. Pass: the refusal comes with a
    code while host MemAvailable is still >= 2 GiB, and nothing in the VM slice was OOM-killed.
    Phase B (realized overcommit, prod's 1.3 ratio): boxes admitted while idle all touch their
    RAM at once. Records what the platform does when tenants use what was overcommitted:
    the pt-vms.slice MemoryHigh/MemoryMax response, which boxes die, and what the API then
    says about them. Host MemAvailable < 2 GiB at any point SIGKILLs this run's VMMs."""
    _lane(ctx, dangerous=True)
    lock = threading.Lock()
    shape = _shape(ctx)
    touch = int(os.environ.get("GIGA_MEM_TOUCH_PCT", "90"))
    max_boxes = _env_int("GIGA_MEM_MAX_BOXES", 8)
    slice_cfg = _host("systemctl show pt-vms.slice -p MemoryHigh -p MemoryMax --value; grep MemTotal /proc/meminfo")
    lines = slice_cfg.split()
    try:
        s_high, s_max = int(lines[0]), int(lines[1])
    except (ValueError, IndexError):
        s_high = s_max = None
    if not s_max:
        raise Fail(f"pt-vms.slice has no MemoryMax on this host ({slice_cfg.strip()[:120]!r}): the cgroup backstop prod "
                   f"relies on (infra/systemd/pt-vms.slice, MemoryMax=90%) is missing, so this scenario would test the "
                   f"host OOM killer instead. Install the slice first.")
    cap0 = _capacity(ctx)
    ctx.metric("platform", {"slice_memory_high_mb": s_high // 1048576 if s_high else None, "slice_memory_max_mb": s_max // 1048576,
                            "capacity": cap0})
    mine = []
    steps = []

    def brake(why):
        _vmm_kill(mine)

    try:
        with Telemetry(ctx, "load.memory_pressure", mem_avail_min_mb=2048, on_trip=brake) as tel:
            # ---------------- phase A
            tel.mark("A")
            refusal = None
            for k in range(max_boxes + 4):
                if tel.abort.is_set():
                    break
                h = tel.rows and [r for r in tel.rows if r.get("src") == "host"][-1]
                if h and h["mem_avail_mb"] < 6144:
                    steps.append({"stop": f"host MemAvailable {h['mem_avail_mb']} MB < 6 GiB margin: not adding more"})
                    break
                r = _mk(ctx, lock, shape=shape, metadata={"giga_mem": "A"})
                capk = _capacity(ctx)
                if r["outcome"] != "ok":
                    refusal = {"after_boxes": len(mine), "code": r["code"], "outcome": r["outcome"], "ms": round(r["ms"]),
                               "capacity": capk, "host": {k2: h.get(k2) for k2 in ("mem_avail_mb", "mem_used_pct", "vms_slice_mb")} if h else None}
                    break
                mine.append(r["sid"])
                hmb = _hog_mb(ctx, r["sid"], touch)
                _hog(ctx, r["sid"], hmb)
                done = _hog_done(ctx, r["sid"], hmb)
                time.sleep(3)
                hh = [x for x in tel.rows if x.get("src") == "host"][-1]
                steps.append({"box": len(mine), "create_ms": round(r["ms"]), "hog": done, "host_mem_avail_mb": hh["mem_avail_mb"],
                              "host_mem_used_pct": hh["mem_used_pct"], "slice_mb": hh["vms_slice_mb"],
                              "slice_high_events": hh["slice_high"], "slice_oom_kill": hh["slice_oom_kill"],
                              "cp_sees_mem_used_pct": (capk or {}).get("mem_used_pct_reported"),
                              "ram_alloc_mb": (capk or {}).get("ram_alloc_mb")})
                if not done["ok"]:
                    steps[-1]["stop"] = "a hog did not finish: memory is no longer being granted"
                    break
            sa = tel.summary()
            ctx.metric("phaseA", {"steps": steps, "refusal": refusal, "telemetry": sa})
            a_oom = sa.get("slice_oom_kill_delta", 0)
            states_a = {s: g.state_of(ctx, s) for s in mine}
            _drop_all(ctx, mine)
            mine.clear()
            time.sleep(10)

            # ---------------- phase B
            tel.mark("B")
            b_boxes, b_refusal = [], None
            if not tel.abort.is_set():
                for k in range(max_boxes + 4):
                    r = _mk(ctx, lock, shape=shape, metadata={"giga_mem": "B"})
                    if r["outcome"] != "ok":
                        b_refusal = {"after_boxes": len(b_boxes), "outcome": r["outcome"], "ms": round(r["ms"])}
                        break
                    b_boxes.append(r["sid"])
                    mine.append(r["sid"])
                cap_b = _capacity(ctx)
                tb = time.time()
                sizes = {s: _hog_mb(ctx, s, touch) for s in b_boxes}
                for s in b_boxes:
                    _hog(ctx, s, sizes[s])
                res_b = g.parallel(len(b_boxes), lambda i: _hog_done(ctx, b_boxes[i], sizes[b_boxes[i]], timeout=240)) if b_boxes else []
                time.sleep(10)
                sb = tel.summary(since=tb)
                after = {}
                for s in b_boxes:
                    st = g.state_of(ctx, s)
                    try:
                        alive = ctx.exec(s, "echo alive", timeout_ms=15000, check_rc=False)[0].strip() == "alive"
                    except Fail:
                        alive = False
                    after[s] = {"api_state": st, "exec_ok": alive}
                ctx.metric("phaseB", {"admitted": len(b_boxes), "refusal": b_refusal, "capacity": cap_b,
                                      "allocated_vs_host": round(len(b_boxes) * shape[1] / max((cap_b or cap0 or {}).get("ram_total_mb", 1), 1), 2),
                                      "hogs": res_b, "after": after, "telemetry": sb})
            tel.mark("end")
    finally:
        _drop_all(ctx, mine)
    problems = []
    if refusal is None:
        problems.append(f"phase A: no placement refusal within {max_boxes + 4} boxes ({steps[-1] if steps else 'no steps'})")
    elif not re.search(r"memory_saturated|ram_allocation_limit|capacity|unavailable|no capacity", refusal["outcome"]):
        problems.append(f"phase A refusal without a memory/capacity code: {refusal['outcome']}")
    if a_oom:
        problems.append(f"phase A: {a_oom} OOM kill(s) in pt-vms.slice before the platform refused placement "
                        f"(guard lag: the CP admitted boxes whose RAM the host could not hold)")
    if tel.tripped:
        problems.append(f"emergency brake: {tel.tripped}")
    mn = ctx.metrics.get("phaseA", {}).get("telemetry", {}).get("mem_avail_mb_min")
    if mn is not None and mn < 2048:
        problems.append(f"host MemAvailable fell to {mn} MB (< 2 GiB)")
    b = ctx.metrics.get("phaseB") or {}
    dead = [s for s, v in (b.get("after") or {}).items() if not v["exec_ok"]]
    if dead:
        lying = [s for s in dead if (b["after"][s]["api_state"] == "running")]
        problems.append(f"phase B: {len(dead)}/{b.get('admitted')} boxes died when tenants used overcommitted RAM "
                        f"(slice OOM kills {b.get('telemetry', {}).get('slice_oom_kill_delta')}); "
                        f"{len(lying)} still reported 'running' by the API")
    ctx.note(f"A: refusal after {refusal and refusal['after_boxes']} boxes ({refusal and refusal['outcome']}); "
             f"B: {b.get('admitted')} admitted, {len(dead)} died; min host MemAvailable {mn} MB")
    _verdict(ctx, problems, "memory pressure")


# =================================================================== L15 disk pressure

FILLER = f"{DATA_DIR}/giga-pressure-filler"


def _host_df():
    out = _host(f"df -Pk {DATA_DIR} | awk 'NR==2{{print $2, $3, $4}}'")
    t, u, a = (int(x) for x in out.split()[:3])
    return {"total_gb": t / 1048576, "used_gb": u / 1048576, "avail_gb": a / 1048576, "used_pct": 100.0 * u / t}


def _filler_to(pct):
    """Grow or shrink the filler file so the data disk sits at pct used. fallocate: instant, no writes."""
    d = _host_df()
    cur = int(_host(f"stat -c %s {FILLER} 2>/dev/null || echo 0").strip() or 0)
    want_used = d["total_gb"] * pct / 100.0
    others = d["used_gb"] - cur / 1073741824
    size = max(0, int((want_used - others) * 1073741824))
    if size == 0:
        _host(f"sudo -n rm -f {FILLER}")
    else:
        _host(f"sudo -n fallocate -l {size} {FILLER}", check=True)
    return _host_df()


def _arm_filler_reaper(minutes=40):
    """A host-side timer that deletes the filler even if this process dies mid-scenario."""
    _host(f"sudo -n systemd-run --unit giga-filler-reap-$$ --on-active={minutes}min /bin/rm -f {FILLER} >/dev/null 2>&1; echo armed")


def _cfg(ctx, key):
    r = subprocess.run(["runuser", "-u", "postgres", "--", "psql", "-X", "-q", "-A", "-t", "-d", "platinum", "-c",
                        f"select value::text from app_config where key = '{key}'"], capture_output=True, text=True, timeout=10)
    return r.stdout.strip() or None


def _admin_put_config(ctx, key, value):
    """Set one app_config key through the bench CP's admin API (the bench is ours; prod is never touched)."""
    tok = None
    for ln in open("/etc/platinum/control-plane.env"):
        if ln.startswith("ADMIN_TOKEN="):
            tok = ln.split("=", 1)[1].strip().strip('"')
    if not tok:
        raise Skip("no ADMIN_TOKEN in /etc/platinum/control-plane.env")
    code, body = g.raw(ctx, "PUT", f"/internal/admin/config/{key}", data=json.dumps({"value": value}).encode(),
                       headers={"Content-Type": "application/json", "Authorization": f"Bearer {tok}"}, auth=False)
    return code, body[:200]


def _rootfs_fsck(sid):
    """Read-only fsck of a STOPPED box's root disk on the host."""
    out = _host(f"f={DATA_DIR}/vms/{sid}/rootfs.ext4; if [ -e $f ]; then sudo -n e2fsck -fn $f >/tmp/giga-fsck.log 2>&1; "
                f"echo rc=$?; tail -3 /tmp/giga-fsck.log; else echo rc=absent; fi", timeout=300)
    m = re.search(r"rc=(\S+)", out)
    return {"rc": m.group(1) if m else None, "tail": out.strip().splitlines()[-1][:160] if out.strip() else ""}


@check("load.disk_pressure", "load", kind="perf", cost="destructive")
def load_disk_pressure(ctx):
    """L15, three phases:
    A guest disk full: a box fills its own disk to ENOSPC. The write fails cleanly (no hang),
      exec and the files API still answer (with a code, not a 500), the disk is usable after
      the file is removed, and a read-only fsck of the stopped root disk is clean.
    B autogrow: with limits.disk_autogrow_max_gb on (prod has it 0; set for this phase only and
      restored), a 200 MB/s writer must never see ENOSPC before the disk grows.
    C host data disk: a fallocate'd filler takes the twin's data disk to 86% (the host's
      stop-snapshot pressure path, 85%) and then 91% (the CP's placement floor, 90%). Creates
      must be refused fast with a code at 91%; stops still publish; a stopped box still resumes
      with its state. The disk never passes 95% (brake: delete the filler)."""
    _lane(ctx, dangerous=True)
    lock = threading.Lock()
    shape = _shape(ctx)
    mine = []
    restore_cfg = None
    problems = []
    _arm_filler_reaper()

    def brake(why):
        _host(f"sudo -n rm -f {FILLER}")

    try:
        with Telemetry(ctx, "load.disk_pressure", disk_max_pct=95.0, on_trip=brake) as tel:
            # ---------------- phase A: a guest fills its own disk
            tel.mark("A")
            r = _mk(ctx, lock, shape=shape, metadata={"giga_disk": "A"})
            if r["outcome"] != "ok":
                raise Fail(f"phase A create: {r['outcome']}")
            sid = r["sid"]
            mine.append(sid)
            ctx.exec(sid, "head -c 1048576 /dev/urandom > /root/keep.bin && sha256sum /root/keep.bin | cut -c1-64 > /root/keep.sha && sync")
            avail0 = int((ctx.exec(sid, "df -Pk / | awk 'NR==2{print $4}'")[0].strip() or "0"))
            t0 = clock()
            out, rc, _ = ctx.exec(sid, "dd if=/dev/zero of=/root/fill bs=4M status=none 2>&1; echo rc=$?; sync; df -Pk / | awk 'NR==2{print $4}'",
                                  timeout_ms=300000, check_rc=False)
            fill_s = clock() - t0
            m = re.search(r"rc=(\d+)", out)
            avail_kb = int(out.strip().split()[-1]) if out.strip().split()[-1].isdigit() else None
            enospc = "No space left" in out
            # the platform still answers on a full disk
            e_out, e_rc, e_ms = ctx.exec(sid, "echo alive", check_rc=False)
            put_code, put_body = g.raw(ctx, "PUT", f"/v1/sandboxes/{sid}/files?path={g.q('/root/after-full.txt')}", data=b"x" * 65536,
                                       headers={"Content-Type": "application/octet-stream"})
            ctx.exec(sid, "rm -f /root/fill && sync")
            post = ctx.exec(sid, "head -c 1048576 /dev/urandom > /root/after.bin && sha256sum /root/after.bin | cut -c1-64 && "
                                 "cat /root/keep.sha && sha256sum /root/keep.bin | cut -c1-64", check_rc=False)[0].split()
            g.stop(ctx, sid)
            fsck = _rootfs_fsck(sid)
            g.start(ctx, sid)
            again = ctx.exec(sid, "sha256sum /root/keep.bin /root/after.bin | cut -c1-64", check_rc=False)[0].split()
            written_mb = (avail0 - (avail_kb or 0)) / 1024
            pa = {"fill_s": round(fill_s, 1), "written_mb": round(written_mb), "fill_MBps": round(written_mb / max(fill_s, 1e-3), 1),
                  "dd": out.strip()[:160],
                  "enospc_reported": enospc, "avail_kb_at_full": avail_kb, "exec_on_full_disk": {"rc": e_rc, "out": e_out.strip(), "ms": round(e_ms)},
                  "files_put_on_full_disk": {"code": put_code, "body": put_body[:120].decode("utf-8", "replace")},
                  "keep_sha_intact": len(post) >= 3 and post[1] == post[2], "fsck": fsck,
                  "after_restart_shas_match": len(again) == 2 and len(post) >= 1 and again[1] == post[0] and again[0] == (post[1] if len(post) > 1 else "")}
            ctx.metric("phaseA", pa)
            if not enospc:
                problems.append(f"A: filling the guest disk did not report ENOSPC ({out.strip()[:100]!r})")
            if e_rc != 0:
                problems.append(f"A: exec on a full guest disk failed (rc {e_rc}): the agent needs disk to answer")
            if put_code >= 500 or put_code == 0:
                problems.append(f"A: files PUT on a full disk -> {put_code} (wanted a 4xx with a code, e.g. 507/413)")
            if fsck["rc"] not in ("0",):
                problems.append(f"A: read-only fsck of the root disk after ENOSPC: rc {fsck['rc']} {fsck['tail']}")
            if not pa["keep_sha_intact"] or not pa["after_restart_shas_match"]:
                problems.append(f"A: file contents changed across ENOSPC/restart ({post} / {again})")
            _drop_all(ctx, [sid])
            mine.remove(sid) if sid in mine else None

            # ---------------- phase B: autogrow under a 200 MB/s writer
            tel.mark("B")
            cur = _cfg(ctx, "limits.disk_autogrow_max_gb")
            grow_to = max(int(float(cur or 0)), shape[2] + 20)
            code, body = _admin_put_config(ctx, "limits.disk_autogrow_max_gb", grow_to)
            restore_cfg = ("limits.disk_autogrow_max_gb", float(cur) if cur else 0)
            pb = {"config_before": cur, "set_to": grow_to, "set_code": code}
            if code not in (200, 204):
                pb["skipped"] = f"could not set autogrow on the bench: {code} {body!r}"
            else:
                time.sleep(15)  # the CP config cache
                r = _mk(ctx, lock, shape=shape, metadata={"giga_disk": "B"})
                if r["outcome"] == "ok":
                    sid = r["sid"]
                    mine.append(sid)
                    writer = ("python3 - <<'PY'\nimport os, time\nf = open('/root/grow.bin', 'wb'); b = os.urandom(4 << 20); t0 = time.time(); n = 0; err = ''\n"
                              "try:\n    while time.time() - t0 < %d:\n        f.write(b); n += len(b)\n        if n %% (200 << 20) == 0: f.flush(); os.fsync(f.fileno())\n"
                              "        lag = n / (200 << 20) - (time.time() - t0)\n        if lag > 0: time.sleep(lag)\n"
                              "except OSError as e:\n    err = str(e)\nprint('WROTE', n >> 20, round(time.time() - t0, 1), err)\nPY") % (int((shape[2] + 15) * 1024 / 200))
                    t0 = clock()
                    w_out, _, _ = ctx.exec(sid, writer, timeout_ms=300000, check_rc=False)
                    df = ctx.exec(sid, "df -Pk / | awk 'NR==2{print $2, $4}'", check_rc=False)[0].split()
                    code_g, bdy, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
                    pb.update({"writer": w_out.strip()[-160:], "wall_s": round(clock() - t0, 1),
                               "guest_disk_total_gb": round(int(df[0]) / 1048576, 1) if df else None,
                               "api_disk_gb": (bdy or {}).get("disk_gb") if isinstance(bdy, dict) else None})
                    if "No space left" in w_out or "Errno 28" in w_out:
                        problems.append(f"B: the writer hit ENOSPC before autogrow grew the disk ({w_out.strip()[-120:]!r})")
                    _drop_all(ctx, [sid])
                    mine.remove(sid) if sid in mine else None
                else:
                    pb["skipped"] = f"create: {r['outcome']}"
            ctx.metric("phaseB", pb)
            if restore_cfg:
                _admin_put_config(ctx, *restore_cfg)
                restore_cfg = None

            # ---------------- phase C: the host's data disk
            tel.mark("C")
            pc = {"df_before": _host_df()}
            r1 = _mk(ctx, lock, shape=shape, metadata={"giga_disk": "C"})
            if r1["outcome"] != "ok":
                raise Fail(f"phase C create: {r1['outcome']}")
            s1 = r1["sid"]
            mine.append(s1)
            ctx.exec(s1, "head -c 268435456 /dev/urandom > /dev/shm/state && sha256sum /dev/shm/state | cut -c1-64 > /root/state.sha; "
                         "setsid sh -c 'echo $$ > /run/giga.pid; exec sleep 1000000' </dev/null >/dev/null 2>&1 & "
                         + g.sh_wait_file("/run/giga.pid"))
            pid = ctx.exec(s1, "cat /run/giga.pid")[0].strip()
            r2 = _mk(ctx, lock, shape=shape, metadata={"giga_disk": "C-held"})
            if r2["outcome"] != "ok":
                raise Fail(f"phase C second create: {r2['outcome']}")
            s2 = r2["sid"]
            mine.append(s2)
            ctx.exec(s2, "head -c 268435456 /dev/urandom > /dev/shm/state && sha256sum /dev/shm/state | cut -c1-64 > /root/state.sha; "
                         "setsid sh -c 'echo $$ > /run/giga.pid; exec sleep 1000000' </dev/null >/dev/null 2>&1 & "
                         + g.sh_wait_file("/run/giga.pid"))
            pid2 = ctx.exec(s2, "cat /run/giga.pid")[0].strip()
            pc["at_86"] = _filler_to(86.0)
            time.sleep(70)  # the host's disk sampler and the CP's view of diskUsage
            g.stop(ctx, s2)
            held_from = time.time()
            t0 = clock()
            g.stop(ctx, s1)
            pc["stop_at_86_ms"] = round((clock() - t0) * 1000)
            t0 = clock()
            g.start(ctx, s1)
            pc["start_at_86_ms"] = round((clock() - t0) * 1000)
            st = ctx.exec(s1, f"sha256sum /dev/shm/state | cut -c1-64; cat /root/state.sha; kill -0 {pid} && echo alive", check_rc=False)[0].split()
            pc["state_after_resume_at_86"] = {"ram_same": len(st) >= 2 and st[0] == st[1], "process": "alive" in st}
            if not pc["state_after_resume_at_86"]["ram_same"] or not pc["state_after_resume_at_86"]["process"]:
                problems.append(f"C: a resume on the 86%-full host lost state ({st})")
            # the held box: stopped > 5 min on a host past the 85% stop-snapshot pressure line
            wait = 330 - (time.time() - held_from)
            if wait > 0:
                time.sleep(wait)
            t0 = clock()
            try:
                g.start(ctx, s2)
                pc["held_start_ms"] = round((clock() - t0) * 1000)
                st2 = ctx.exec(s2, f"sha256sum /dev/shm/state | cut -c1-64; cat /root/state.sha; kill -0 {pid2} && echo alive", check_rc=False)[0].split()
                pc["held_state"] = {"ram_same": len(st2) >= 2 and st2[0] == st2[1], "process": "alive" in st2}
                pc["held_resume_timing"] = _host(f"sudo -n nice -n 19 journalctl -u platinum-host-agent --since '-8min' --no-pager -o cat 2>/dev/null "
                                                 f"| grep -F {s2} | grep -iE 'resume-timing|stop_snapshot_fetch|evict' | tail -3", timeout=60).strip()[-400:]
                if not pc["held_state"]["ram_same"] or not pc["held_state"]["process"]:
                    problems.append(f"C: a box held stopped under disk pressure lost state on resume ({st2})")
            except Fail as e:
                pc["held_start"] = f"failed: {str(e)[:160]}"
                problems.append(f"C: a box held stopped under disk pressure did not resume: {str(e)[:120]}")
            pc["at_91"] = _filler_to(91.0)
            time.sleep(70)
            rr = _mk(ctx, lock, shape=shape, metadata={"giga_disk": "C91"})
            pc["create_at_91"] = {"outcome": rr["outcome"], "ms": round(rr["ms"]), "code": rr["code"]}
            if rr["sid"]:
                mine.append(rr["sid"])
            if rr["outcome"] == "ok":
                problems.append("C: a create was placed on a host past the CP's 90% disk floor")
            elif rr["ms"] > 5000:
                problems.append(f"C: the refusal at 91% took {rr['ms']:.0f} ms (wanted < 2 s, no retry storm)")
            elif not re.search(r"disk|capacity|unavailable", rr["outcome"]):
                problems.append(f"C: refusal at 91% carries no disk/capacity code: {rr['outcome']}")
            t0 = clock()
            try:
                g.stop(ctx, s1)
                pc["stop_at_91_ms"] = round((clock() - t0) * 1000)
                t0 = clock()
                g.start(ctx, s1)
                pc["start_at_91_ms"] = round((clock() - t0) * 1000)
                st = ctx.exec(s1, f"sha256sum /dev/shm/state | cut -c1-64; cat /root/state.sha; kill -0 {pid} && echo alive", check_rc=False)[0].split()
                pc["state_after_resume_at_91"] = {"ram_same": len(st) >= 2 and st[0] == st[1], "process": "alive" in st}
            except Fail as e:
                pc["resume_at_91"] = f"failed: {str(e)[:160]}"
                problems.append(f"C: an existing box could not stop/resume on the 91%-full host: {str(e)[:120]}")
            pc["df_peak_pct"] = tel.summary().get("data_used_pct_max")
            ctx.metric("phaseC", pc)
            tel.mark("end")
            ctx.metric("telemetry", tel.summary())
            if tel.tripped:
                problems.append(f"emergency brake: {tel.tripped}")
    finally:
        try:
            _host(f"sudo -n rm -f {FILLER}")
        except Exception:  # noqa: BLE001
            ctx.note("could not remove the filler: the host-side reaper timer will")
        if restore_cfg:
            try:
                _admin_put_config(ctx, *restore_cfg)
            except Exception:  # noqa: BLE001
                ctx.note(f"could not restore {restore_cfg[0]}")
        _drop_all(ctx, mine)
    ctx.metric("df_after", _host_df())
    _verdict(ctx, problems, "disk pressure")
