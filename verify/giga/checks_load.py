"""Load: how much the platform takes before it bends, and what each operation costs.

BENCH ONLY. These checks fill the twin host and drive the control plane at
saturation, so they would hit real users anywhere else. They refuse to run on a
target without `meta.twin_host` and with no "destructive" in its allow list.
Run them under the twin lock so they neither disturb nor get disturbed by the
suite:

  flock -w 3600 /run/bench-twin.lock python3 giga.py run --target bench --category load --cost destructive

  load.ramp_create          concurrency 1,2,4,8,16,32 of create -> first exec -> delete:
                            TTFC p50/p90/p99, errors and creates/s per level, and the KNEE
                            (the first level where p50 doubles or errors pass 1%)
  load.sustained_prod_mix   W workers, each owning one box, replay prod's per-create op mix
                            (1 create : 7 starts : 95 execs : 400 GETs : 118 exposes) for
                            GIGA_LOAD_SUSTAIN_S: per-op latency, errors, achieved rate as a
                            multiple of prod's daily average
  load.create_storm         50 creates fired within 10 s: TTFC tail, shed (429/503) and
                            hard errors, time until all 50 run
  load.noisy_neighbour      a victim box's exec RTT, CPU loop and fsync'd write, solo and
                            with neighbours saturating every host core and the disk

Each check samples the twin host (/proc/stat, /proc/diskstats, /proc/meminfo over
ssh) and the control plane process (when the runner sits on the CP box) before and
after, so every result carries a resource cost per operation.

Deviation from prod, on purpose: prod's starts are 88% fetch-resumes (the snapshot
was evicted from the host and comes back from S3). Evicting on demand is slow and
host-invasive, so the mix uses local resumes (stop -> start on the same host). The
fetch-resume cost lives in the startkind category, not here.
"""
from __future__ import annotations

import concurrent.futures as cf
import os
import random
import re
import subprocess
import threading
import time
import urllib.parse

import gutil as g
from core import Fail, Skip, check

TPL = os.environ.get("GIGA_LOAD_TEMPLATE", "pt-base")
SHAPE = (1, 1024, 10)
# Prod, per day (2026-10): creates 2.5k, starts 17.8k, execs 238k, GET /v1/sandboxes/:id ~1M, exposes 294k.
PROD_PER_DAY = {"recreate": 2500, "restart": 17800, "exec": 238000, "get": 1000000, "expose": 294000}
PROD_OPS_PER_S = sum(PROD_PER_DAY.values()) / 86400.0
MIX = [("get", 400), ("expose", 118), ("exec", 95), ("restart", 7), ("recreate", 1)]


# ---- guards, stats --------------------------------------------------------------------
def bench_only(ctx):
    if not ctx.t.meta.get("twin_host") or "destructive" not in ctx.t.allow:
        raise Skip(f"load runs on the bench twin only; {ctx.t.name} has real users")


def pct(v, p):
    if not v:
        return None
    s = sorted(v)
    return round(s[min(len(s) - 1, int(round(p / 100.0 * (len(s) - 1))))], 1)


def dist(v):
    return {"n": len(v), "p50": pct(v, 50), "p90": pct(v, 90), "p99": pct(v, 99),
            "max": round(max(v), 1) if v else None}


# ---- resource sampling ----------------------------------------------------------------
HOST_SAMPLE = ("head -1 /proc/stat; grep -E '^(MemTotal|MemAvailable):' /proc/meminfo; cat /proc/loadavg; grep -c ^processor /proc/cpuinfo; "
               "awk '$3 ~ /^(nvme[0-9]+n[0-9]+|sd[a-z]+|vd[a-z]+)$/ {r+=$6; w+=$10} END {print \"disk\", r+0, w+0}' /proc/diskstats")


def host_sample():
    try:
        out = g.host_ssh(HOST_SAMPLE, timeout=30)
    except Exception:  # noqa: BLE001 — no twin access: the result just lacks host cost
        return None
    s = {}
    for line in out.splitlines():
        f = line.split()
        if not f:
            continue
        if f[0] == "cpu":
            v = [int(x) for x in f[1:]]
            s["total"], s["busy"] = sum(v[:8]), sum(v[:8]) - v[3] - v[4]
        elif f[0] == "MemTotal:":
            s["mem_total_mb"] = int(f[1]) // 1024
        elif f[0] == "MemAvailable:":
            s["mem_avail_mb"] = int(f[1]) // 1024
        elif f[0] == "disk":
            s["dr"], s["dw"] = int(f[1]), int(f[2])
        elif len(f) == 5 and "/" in f[3]:
            s["load1"] = float(f[0])
        elif len(f) == 1 and f[0].isdigit():
            s["cpus"] = int(f[0])
    return s if "busy" in s else None


def cp_pid(ctx):
    """The API process when the runner sits on the CP box (bench: api on 127.0.0.1)."""
    u = urllib.parse.urlparse(ctx.t.api)
    if u.hostname not in ("127.0.0.1", "localhost"):
        return None
    try:
        out = subprocess.run(["ss", "-ltnpH", f"sport = :{u.port or 80}"], capture_output=True, text=True, timeout=10).stdout
    except Exception:  # noqa: BLE001
        return None
    m = re.search(r"pid=(\d+)", out)
    return int(m.group(1)) if m else None


def cp_sample(pid):
    try:
        f = open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()
        box = [int(x) for x in open("/proc/stat").readline().split()[1:9]]
        return {"proc": (int(f[11]) + int(f[12])) / 100.0, "box_busy": (sum(box) - box[3] - box[4]) / 100.0}
    except Exception:  # noqa: BLE001
        return None


class Meter:
    """Host + CP CPU/disk between start() and stop(), divided by an op count."""

    def __init__(self, ctx):
        self.pid = cp_pid(ctx)
        self.base_busy_per_s = None

    def baseline(self, seconds=15):
        """The host's own busy rate with no load from us (the twin keeps a warm pool and
        other tenants), so per-op cost can be reported net of it."""
        a = host_sample()
        time.sleep(seconds)
        b = host_sample()
        if a and b:
            self.base_busy_per_s = (b["busy"] - a["busy"]) / 100.0 / seconds
        return self

    def start(self):
        self.h0, self.c0, self.t0 = host_sample(), self.pid and cp_sample(self.pid), time.time()
        return self

    def stop(self, ops):
        h1, c1, wall = host_sample(), self.pid and cp_sample(self.pid), time.time() - self.t0
        r = {"wall_s": round(wall, 1), "ops": ops}
        if self.h0 and h1:
            busy, tot = h1["busy"] - self.h0["busy"], h1["total"] - self.h0["total"]
            r.update(host_cpu_s=round(busy / 100.0, 1), host_cpu_util=round(busy / max(tot, 1), 3),
                     host_cpu_s_per_op=round(busy / 100.0 / max(ops, 1), 3),
                     host_idle_busy_cores=None if self.base_busy_per_s is None else round(self.base_busy_per_s, 2),
                     host_cpu_s_net_per_op=None if self.base_busy_per_s is None else
                     round(max(0.0, busy / 100.0 - self.base_busy_per_s * wall) / max(ops, 1), 3),
                     host_disk_w_mb=round((h1["dw"] - self.h0["dw"]) * 512 / 1e6),
                     host_disk_r_mb=round((h1["dr"] - self.h0["dr"]) * 512 / 1e6),
                     host_disk_w_mb_per_op=round((h1["dw"] - self.h0["dw"]) * 512 / 1e6 / max(ops, 1), 2),
                     host_mem_avail_mb=h1.get("mem_avail_mb"), host_mem_total_mb=h1.get("mem_total_mb"),
                     host_load1=h1.get("load1"), host_cpus=h1.get("cpus"))
        if self.c0 and c1:
            r.update(cp_proc_cpu_s=round(c1["proc"] - self.c0["proc"], 1),
                     cp_proc_cpu_ms_per_op=round((c1["proc"] - self.c0["proc"]) * 1000 / max(ops, 1), 1),
                     cp_box_cpu_s=round(c1["box_busy"] - self.c0["box_busy"], 1))
        return r


# ---- one timed lifecycle ----------------------------------------------------------------
def create_ttfc(ctx, lock, shape=SHAPE, template=None):
    """Create (wait) -> first exec, counting 429/503 sheds instead of hiding them in a retry.
    Returns {sid, ttfc, create_ms, outcome: ok|budget|error:<why>, shed}."""
    with lock:
        if ctx.created >= ctx.t.budget_sandboxes:
            return {"sid": None, "outcome": "budget", "shed": 0}
        ctx.created += 1
    body = {"template": template or TPL, "cpu": shape[0], "ram_mb": shape[1], "disk_gb": shape[2], "wait": True,
            "metadata": {"giga_run": ctx.run_id, "giga_load": "1"}}
    t0, shed = time.perf_counter(), 0
    for attempt in range(10):
        code, b, _ = ctx.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=False, retry_429=False)
        if code not in (429, 503):
            break
        shed += 1
        time.sleep(min(5.0, 0.5 * (attempt + 1)))
    sid = b.get("id") if isinstance(b, dict) else None
    if sid:
        with lock:
            ctx.sandboxes.append(sid)
    create_ms = (time.perf_counter() - t0) * 1000
    if code not in (200, 201, 202) or not sid:
        err = (b.get("error") or b.get("code") or "") if isinstance(b, dict) else ""
        why = ",".join(sorted({x.get("reason", "?") for x in (b.get("excluded_hosts") or [])})) if isinstance(b, dict) else ""
        return {"sid": sid, "outcome": f"error:create {code} {str(err)[:60]}{' (' + why + ')' if why else ''}",
                "shed": shed, "create_ms": create_ms}
    for attempt in range(10):
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": "true", "timeout_ms": 30000}, timeout=90, retry_503=False, retry_429=False)
        if code not in (429, 503):
            break
        shed += 1
        time.sleep(min(5.0, 0.5 * (attempt + 1)))
    ttfc = (time.perf_counter() - t0) * 1000
    rc = ((b.get("result") or b) if isinstance(b, dict) else {}).get("exit_code")
    if code != 200 or rc != 0:
        return {"sid": sid, "outcome": f"error:first-exec {code} rc={rc}", "shed": shed, "create_ms": create_ms, "ttfc": ttfc}
    return {"sid": sid, "outcome": "ok", "shed": shed, "create_ms": create_ms, "ttfc": ttfc}


def drop(ctx, sid, lock):
    code, _, ms = ctx.req("DELETE", f"/v1/sandboxes/{sid}", timeout=90)
    if code in (200, 202, 204, 404):
        with lock:
            if sid in ctx.sandboxes:
                ctx.sandboxes.remove(sid)
    return code, ms


def errs_of(rs):
    out = {}
    for r in rs:
        if r["outcome"].startswith("error"):
            out[r["outcome"]] = out.get(r["outcome"], 0) + 1
    return out


# ---------------------------------------------------------------------------------------
@check("load.ramp_create", "load", kind="perf", cost="destructive")
def ramp_create(ctx):
    """Concurrency ramp of create -> first exec -> delete. The knee is the first level where
    TTFC p50 doubles over the solo level or more than 1% of cycles fail."""
    bench_only(ctx)
    levels = [int(x) for x in os.environ.get("GIGA_LOAD_LEVELS", "1,2,4,8,16,32").split(",")]
    lock, meter, table = threading.Lock(), Meter(ctx).baseline(), []
    for c in levels:
        n = max(6, 2 * c)
        meter.start()
        t0 = time.perf_counter()

        def cycle(_):
            r = create_ttfc(ctx, lock)
            if r.get("sid"):
                r["delete_ms"] = drop(ctx, r["sid"], lock)[1]
            return r
        with cf.ThreadPoolExecutor(c) as ex:
            rs = list(ex.map(cycle, range(n)))
        wall = time.perf_counter() - t0
        ok = [r for r in rs if r["outcome"] == "ok"]
        bad = [r for r in rs if r["outcome"].startswith("error")]
        cost = meter.stop(len(ok))
        row = {"c": c, "n": n, "ok": len(ok), "errors": len(bad), "err_rate": round(len(bad) / max(1, len(ok) + len(bad)), 3),
               "shed": sum(r["shed"] for r in rs), "budget_skipped": sum(r["outcome"] == "budget" for r in rs),
               "ttfc": dist([r["ttfc"] for r in ok]), "create": dist([r["create_ms"] for r in ok]),
               "delete": dist([r["delete_ms"] for r in rs if "delete_ms" in r]),
               "cycles_per_s": round(len(ok) / wall, 2), "err_kinds": errs_of(rs), **cost}
        table.append(row)
        for r in ok:
            ctx.time(f"ttfc_c{c}", r["ttfc"])
        ctx.note(f"c={c}: ttfc p50 {row['ttfc']['p50']} p99 {row['ttfc']['p99']} ms, {row['cycles_per_s']}/s, "
                 f"err {row['errors']}/{n}, shed {row['shed']}, host cpu {cost.get('host_cpu_util')}")
        if row["budget_skipped"]:
            ctx.note(f"budget reached at c={c}")
            break
        time.sleep(5)       # let deletes settle so levels do not bleed into each other
    ctx.metric("ramp", table)
    base = table[0]["ttfc"]["p50"] if table and table[0]["ok"] else None
    knee = next((r["c"] for r in table if r["err_rate"] > 0.01 or (base and r["ttfc"]["p50"] and r["ttfc"]["p50"] > 2 * base)), None)
    good = [r for r in table if knee is None or r["c"] < knee]
    ctx.metric("knee_concurrency", knee)
    ctx.metric("max_cycles_per_s_below_knee", max((r["cycles_per_s"] for r in good), default=None))
    ctx.metric("solo_ttfc_p50", base)
    if not base:
        raise Fail(f"no create -> first exec succeeded even solo: {table[0]['err_kinds'] if table else 'no levels'}")
    low = [r for r in table if r["c"] <= 4 and r["errors"]]
    if low:
        raise Fail(f"creates fail at low concurrency (c={low[0]['c']}): {low[0]['err_kinds']}")


@check("load.sustained_prod_mix", "load", kind="perf", cost="destructive")
def sustained_prod_mix(ctx):
    """Replay prod's per-create op mix closed-loop from W workers, each owning one box, for
    GIGA_LOAD_SUSTAIN_S. Fails when more than 1% of operations hard-fail."""
    bench_only(ctx)
    workers = int(os.environ.get("GIGA_LOAD_WORKERS", "8"))
    duration = int(os.environ.get("GIGA_LOAD_SUSTAIN_S", "600"))
    lock = threading.Lock()
    lat = {k: [] for k, _ in MIX}
    lat["stop"] = []
    errs, shed, samples = {}, {}, {}
    names, weights = [k for k, _ in MIX], [w for _, w in MIX]

    def err(op, why, body=None):
        with lock:
            errs[f"{op}:{why}"] = errs.get(f"{op}:{why}", 0) + 1
            samples.setdefault(f"{op}:{why}", str(body)[:200])

    def call(op, method, path, body=None, timeout=60):
        for attempt in range(6):
            code, b, ms = ctx.req(method, path, body, timeout=timeout, retry_503=False, retry_429=False)
            if code not in (429, 503):
                return code, b, ms
            with lock:
                shed[f"{op}:{code}"] = shed.get(f"{op}:{code}", 0) + 1
                samples.setdefault(f"shed {op}:{code}", str(b)[:200])
            time.sleep(min(5.0, 0.5 * (attempt + 1)))
        return code, b, ms

    boxes = list(g.parallel(workers, lambda _: create_ttfc(ctx, lock)))
    if any(b["outcome"] != "ok" for b in boxes):
        raise Fail(f"could not stand up the {workers}-box pool: {errs_of(boxes)}")
    meter = Meter(ctx).baseline()
    end = time.time() + duration
    meter.start()
    done = [0]

    def worker(i):
        sid, rng, n = boxes[i]["sid"], random.Random(f"{ctx.run_id}-{i}"), 0
        while time.time() < end:
            op = rng.choices(names, weights)[0]
            t0 = time.perf_counter()
            b = None
            if op == "get":
                code, b, _ = call(op, "GET", f"/v1/sandboxes/{sid}", timeout=30)
                ok = code == 200
            elif op == "expose":
                code, b, _ = call(op, "POST", f"/v1/sandboxes/{sid}/expose", {"port": 8080, "public": True})
                ok = code in (200, 201)
            elif op == "exec":
                code, b, _ = call(op, "POST", f"/v1/sandboxes/{sid}/exec", {"cmd": "echo ok", "timeout_ms": 30000}, timeout=60)
                ok = code == 200 and "ok" in str(b)
            elif op == "restart":
                code, _, _ = call(op, "POST", f"/v1/sandboxes/{sid}/stop", {}, timeout=120)
                try:
                    ctx.wait_state(sid, {"stopped"}, timeout=180, step=0.25)
                except Fail:
                    err(op, f"stop {code} never stopped")
                    continue
                with lock:
                    lat["stop"].append((time.perf_counter() - t0) * 1000)
                t0 = time.perf_counter()
                code, b, _ = call(op, "POST", f"/v1/sandboxes/{sid}/start", {}, timeout=180)
                try:
                    ctx.wait_state(sid, {"running"}, timeout=240, step=0.1)
                    ok = ctx.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": "true", "timeout_ms": 30000}, timeout=60)[0] == 200
                except Fail:
                    ok = False
            else:  # recreate: a fresh box replaces this worker's box
                r = create_ttfc(ctx, lock)
                if r["outcome"] == "budget":
                    continue
                ok, code, b = r["outcome"] == "ok", r["outcome"], None
                if ok:
                    drop(ctx, sid, lock)
                    sid = r["sid"]
                elif r.get("sid"):
                    drop(ctx, r["sid"], lock)
            ms = (time.perf_counter() - t0) * 1000
            if ok:
                with lock:
                    lat[op].append(ms)
            else:
                err(op, str(code)[:60], b)
            n += 1
        with lock:
            done[0] += n
    g.parallel(workers, worker)
    cost = meter.stop(done[0])
    total_ok = sum(len(v) for k, v in lat.items() if k != "stop")
    hard = sum(errs.values())
    rate = total_ok / max(1, cost["wall_s"])
    ctx.metric("per_op", {k: dist(v) for k, v in lat.items()})
    ctx.metric("ops_ok", total_ok)
    ctx.metric("hard_errors", errs)
    ctx.metric("shed", shed)
    ctx.metric("samples", samples)
    ctx.metric("ops_per_s", round(rate, 1))
    ctx.metric("x_prod_daily_average", round(rate / PROD_OPS_PER_S, 2))
    ctx.metric("creates_per_s", round(len(lat["recreate"]) / max(1, cost["wall_s"]), 3))
    ctx.metric("starts_per_s", round(len(lat["restart"]) / max(1, cost["wall_s"]), 3))
    ctx.metric("cost", cost)
    for k, v in lat.items():
        for ms in v[:400]:
            ctx.time(k, ms)
    ctx.note(f"{workers} workers x {duration}s: {rate:.1f} ops/s = {rate / PROD_OPS_PER_S:.1f}x prod's daily average, "
             f"{hard} hard errors, shed {shed}, host cpu {cost.get('host_cpu_util')}")
    if hard > 0.01 * max(1, total_ok + hard):
        raise Fail(f"{hard} of {total_ok + hard} prod-mix operations failed (>1%): {dict(sorted(errs.items(), key=lambda kv: -kv[1])[:5])}")


@check("load.create_storm", "load", kind="perf", cost="destructive")
def create_storm(ctx):
    """50 creates fired within 10 s (one every 200 ms, nobody waits for the previous one):
    TTFC tail, sheds, and the time until all admitted boxes run. A create the fleet refuses
    with 503 "no capacity" after ~30 s of retries is counted as capacity (the bench is one
    host), not as an error; anything else failing above 2% fails the check."""
    bench_only(ctx)
    n, window = int(os.environ.get("GIGA_STORM_N", "50")), float(os.environ.get("GIGA_STORM_WINDOW_S", "10"))
    lock, meter = threading.Lock(), Meter(ctx).baseline().start()
    t0 = time.perf_counter()

    def fire(i):
        time.sleep(max(0.0, t0 + i * window / n - time.perf_counter()))
        r = create_ttfc(ctx, lock)
        r["done_at"] = time.perf_counter() - t0
        return r
    with cf.ThreadPoolExecutor(n) as ex:
        rs = list(ex.map(fire, range(n)))
    ok = [r for r in rs if r["outcome"] == "ok"]
    full = [r for r in rs if "no capacity" in r["outcome"]]      # the fleet said so, after ~30 s of retries
    bad = [r for r in rs if r["outcome"].startswith("error") and r not in full]
    cost = meter.stop(len(ok))
    sids = list(ctx.sandboxes)
    k = min(16, max(1, len(sids)))
    g.parallel(k, lambda i: [drop(ctx, s, lock) for s in sids[i::k]])
    for r in ok:
        ctx.time("storm_ttfc", r["ttfc"])
    ctx.metric("ttfc", dist([r["ttfc"] for r in ok]))
    ctx.metric("all_running_s", round(max((r["done_at"] for r in ok), default=0), 1))
    ctx.metric("ok", len(ok))
    ctx.metric("refused_no_capacity", len(full))
    ctx.metric("hard_errors", errs_of([r for r in rs if r not in full]))
    ctx.metric("shed", sum(r["shed"] for r in rs))
    ctx.metric("cost", cost)
    ctx.note(f"storm {n} in {window:.0f}s: {len(ok)} ok, ttfc p50 {pct([r['ttfc'] for r in ok], 50)} "
             f"p99 {pct([r['ttfc'] for r in ok], 99)} ms, shed {sum(r['shed'] for r in rs)}, errors {errs_of(rs)}")
    if len(bad) > 0.02 * n:
        raise Fail(f"{len(bad)}/{n} storm creates hard-failed: {errs_of(rs)}")


VICTIM_CPU = "i=0; while [ $i -lt 300000 ]; do i=$((i+1)); done"
VICTIM_IO = "dd if=/dev/zero of=/root/victim.bin bs=1M count=256 conv=fsync 2>&1 | tail -1; rm -f /root/victim.bin"


def victim_profile(ctx, sid):
    rtt = [ctx.exec(sid, "true")[2] for _ in range(20)]
    cpu = [ctx.exec(sid, VICTIM_CPU, timeout_ms=120000)[2] for _ in range(3)]
    io = [ctx.exec(sid, VICTIM_IO, timeout_ms=180000)[2] for _ in range(2)]
    return {"exec_rtt_p50": pct(rtt, 50), "exec_rtt_p90": pct(rtt, 90), "cpu_loop_ms": pct(cpu, 50),
            "fsync_write_256mb_ms": pct(io, 50)}


@check("load.noisy_neighbour", "load", kind="perf", cost="destructive")
def noisy_neighbour(ctx):
    """Isolation: a 1-vCPU victim's exec RTT, a fixed CPU loop and a 256 MB fsync'd write,
    measured solo and again while neighbour boxes spin every host core and rewrite their
    disks. The slowdown ratios are the metric. (Cross-org control-plane fairness needs a
    second org's key in GIGA_NEIGHBOUR_KEY_FILE; without it that half is reported as not run.)"""
    bench_only(ctx)
    lock = threading.Lock()
    v = create_ttfc(ctx, lock)
    if v["outcome"] != "ok":
        raise Fail(f"victim create: {v['outcome']}")
    solo = victim_profile(ctx, v["sid"])
    h = host_sample() or {}
    cpus = h.get("cpus") or 32
    per = 4
    count = min(int(os.environ.get("GIGA_NEIGHBOURS_MAX", "16")), -(-cpus // per))
    ns = g.parallel(count, lambda _: create_ttfc(ctx, lock, shape=(per, 1024, 10)))
    live = [r["sid"] for r in ns if r["outcome"] == "ok"]
    if len(live) < max(1, count // 2):
        raise Fail(f"only {len(live)}/{count} neighbours came up: {errs_of(ns)}")
    burn = (f"for i in $(seq 1 {per}); do setsid sh -c 'while :; do :; done' </dev/null >/dev/null 2>&1 & done; "
            "setsid sh -c 'while :; do dd if=/dev/zero of=/root/noise bs=1M count=512 conv=fsync 2>/dev/null; done' "
            "</dev/null >/dev/null 2>&1 & sleep 0.5; echo started")
    g.parallel(len(live), lambda i: ctx.exec(live[i], burn, check_rc=False))
    time.sleep(10)
    meter = Meter(ctx).start()
    noisy = victim_profile(ctx, v["sid"])
    t0 = time.perf_counter()
    c = create_ttfc(ctx, lock)
    noisy["create_ttfc_ms"] = round(c.get("ttfc") or (time.perf_counter() - t0) * 1000, 1)
    noisy["create_outcome"] = c["outcome"]
    cost = meter.stop(1)
    g.parallel(len(live), lambda i: drop(ctx, live[i], lock))
    ratio = {k: round(noisy[k] / solo[k], 2) for k in solo if solo.get(k) and noisy.get(k)}
    ctx.metric("solo", solo)
    ctx.metric("noisy", noisy)
    ctx.metric("slowdown", ratio)
    ctx.metric("neighbours", {"boxes": len(live), "vcpus_each": per, "host_cpus": cpus, "host_cpu_util": cost.get("host_cpu_util"),
                              "host_disk_w_mb": cost.get("host_disk_w_mb")})
    ctx.metric("cross_org", "not run: no GIGA_NEIGHBOUR_KEY_FILE" if not os.environ.get("GIGA_NEIGHBOUR_KEY_FILE") else "todo")
    for k in solo:
        ctx.time(f"solo_{k}", solo[k])
        ctx.time(f"noisy_{k}", noisy[k])
    ctx.note(f"{len(live)}x{per} vCPU neighbours on {cpus} host cpus (util {cost.get('host_cpu_util')}): slowdown {ratio}")
