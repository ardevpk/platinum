#!/usr/bin/env python3
"""Rate a candidate through the exam (evalspec.py) and put it on the leaderboard.

A candidate is a spec, whoever produced it (an agent swarm, the Codex proposer,
a human, a branch):

  {"id": "bench-autoeng-57b2798", "producer": "claude", "ref": "bench/autoeng",
   "sha": "57b2798…", "pr": null, "binary": "/root/cand/<id>/host-agent",
   "env": {"PT_TEMPLATE_COMPACTION": "1"}, "app_config": {}, "note": "…"}

`binary` is a host-agent built on the bench CP (submit.sh does that from a git
ref); `env` goes into a systemd drop-in, and `app_config` into the bench CP's live
config, both for arm B only. Arm A is always prod's agent
(/usr/local/bin/host-agent.orig) with nothing set.

Blocks run ABBA… under the exam's profile. Each block starts from a pristine
template plus warm-up creates (so one-time template work lands before measuring)
and runs the twin preflight; a drifted twin makes the whole rating INVALID rather
than a wrong number. At the end prod's agent, config and template are restored.

  python3 rate.py rate --spec queue/<id>.json [--profile default] [--blocks 4]
  python3 rate.py queue            # rate the oldest queued spec if the twin is free
  python3 rate.py import-ab /root/ab_branch.jsonl --spec spec.json
  python3 rate.py rebuild          # re-sort leaderboard.json from leaderboard.jsonl
"""
from __future__ import annotations

import argparse
import datetime as dt
import fcntl
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "ascent"))
sys.path.insert(0, HERE)
from ascent.adapters.platinum_live import BenchTarget, apply_app_config, one_task, read_app_config, wait_idle  # noqa: E402
import evalspec  # noqa: E402
import suite  # noqa: E402
import twin  # noqa: E402

STATE = os.environ.get("RATE_STATE", "/var/lib/bench-suite")
LB_JSONL, LB_JSON = f"{STATE}/leaderboard.jsonl", f"{STATE}/leaderboard.json"
QUEUE = f"{STATE}/queue"
LOCK = "/run/bench-twin.lock"
TPL_FILE = "/var/platinum/data/templates/kortix-twin/rootfs.ext4"
DROPIN = "/etc/systemd/system/platinum-host-agent.service.d/bench-arm.conf"
CAND_BIN = "/usr/local/bin/host-agent.cand"
# Minutes per scenario on the twin, for the "will this collide with the suite" check.
EST_MIN = {"solo": 1.7, "burst4": 1.5, "hotgate": 3.0, "churn": 2.7, "burst6": 1.8, "churn2x": 3.0}
SUITE_HOURS = range(0, 24, 3)  # bench-suite.timer: *-*-* 00/3:15:00
ENV_KEY = re.compile(r"^[A-Z][A-Z0-9_]{0,63}$")
ENV_VAL = re.compile(r"^[A-Za-z0-9_.,:/=+-]{0,256}$")


def sh(cmd, timeout=180):
    return twin.ssh("epyc", cmd, timeout=timeout)


def next_suite_slot(now):
    for d in range(2):
        day = (now + dt.timedelta(days=d)).date()
        for h in SUITE_HOURS:
            slot = dt.datetime(day.year, day.month, day.day, h, 15, tzinfo=dt.timezone.utc)
            if slot > now:
                return slot
    return now + dt.timedelta(hours=3)


def estimate_min(profile, blocks):
    return blocks * (sum(EST_MIN[s] for s in evalspec.PROFILES[profile]) + 1.5) + 3


def check_spec(spec):
    if not re.match(r"^[a-z0-9][a-z0-9._-]{0,63}$", spec.get("id", "")):
        raise ValueError(f"bad candidate id {spec.get('id')!r}")
    for k, v in (spec.get("env") or {}).items():
        if not ENV_KEY.match(k) or not ENV_VAL.match(str(v)):
            raise ValueError(f"bad env {k}={v!r}")
    if spec.get("binary") and not os.path.isfile(spec["binary"]):
        raise ValueError(f"binary {spec['binary']} not found on the bench CP")


def arm_on(t, arm, spec, saved_cfg):
    if arm == "A":
        sh(f"sudo -n rm -f {DROPIN} && sudo -n systemctl daemon-reload && "
           "sudo -n install -m755 /usr/local/bin/host-agent.orig /usr/local/bin/host-agent")
        if spec.get("app_config"):
            apply_app_config(t, {k: saved_cfg[k] for k in spec["app_config"]})
    else:
        binary = CAND_BIN if spec.get("binary") else "/usr/local/bin/host-agent.orig"
        env = spec.get("env") or {}
        body = "[Service]\\n" + "".join(f"Environment={k}={v}\\n" for k, v in env.items())
        sh(f"sudo -n mkdir -p {os.path.dirname(DROPIN)} && printf '{body}' | sudo -n tee {DROPIN} >/dev/null && "
           f"sudo -n systemctl daemon-reload && sudo -n install -m755 {binary} /usr/local/bin/host-agent")
        if spec.get("app_config"):
            apply_app_config(t, spec["app_config"])
    sh("sudo -n systemctl restart platinum-host-agent")
    time.sleep(12)
    wait_idle(t, timeout_s=120)
    return sh("md5sum /usr/local/bin/host-agent | cut -c1-12").strip()


def fresh_template(t, label):
    sh(f"sudo -n sh -c 'rm -f {TPL_FILE} {TPL_FILE}.manifest-etag {TPL_FILE}.manifest-sha256 "
       f"{TPL_FILE}.prepared.tmp {TPL_FILE}.grown-* {TPL_FILE}.compact*'")
    outs = []
    for i in range(2):
        w = one_task(t, suite.TPL, *suite.SHAPE, f"rate-{label}-warm{i}", hold_s=1.0, ready_timeout=240.0, retries=8)
        outs.append(w.get("outcome"))
        time.sleep(25 if i == 0 else 5)  # one-time template jobs (compaction, journal, variant) land after the first
    return outs


def run_scenario(t, name):
    if name in ("solo", "burst4", "hotgate", "churn"):
        return suite.scenario(t, name)
    wait_idle(t)
    bg = None
    if name == "burst6":
        plan = [(i * 45.0, 6) for i in range(2)]
    elif name == "churn2x":
        bg = twin.Churn(t, suite.TPL, suite.SHAPE, pool=4, stops_per_min=12.0)
        bg.start()
        plan = [(i * 8.0, 1) for i in range(12)]
    else:
        raise ValueError(name)
    since = twin.ssh("epyc", "date '+%Y-%m-%d %H:%M:%S'").strip()
    try:
        recs, ids = suite.run_creates(t, name, plan)
    finally:
        if bg:
            bg.stop()
    time.sleep(3)
    p = suite.perf_for(since, ids)
    verified = sum(1 for r in recs if r.get("outcome") == "verified")
    out = {"n": len(recs), "verified": verified, "phases": {k: v for k, v in p.items() if not k.startswith("_")},
           "samples": p["_total_samples"], "bg": getattr(bg, "ops", None)}
    if max(n for _, n in plan) > 1:
        out["stat"] = {"name": "burst_mean_p50", "value": suite.burst_stat(recs, p["_per"])}
    if p["total"]["n"] < verified:
        out["invalid"] = f"{verified - p['total']['n']}/{verified} verified creates not on the twin"
    return out


def rate(t, spec, profile="default", blocks=4, ledger=None):
    check_spec(spec)
    t0 = time.time()
    scen = evalspec.PROFILES[profile]
    if spec.get("binary"):
        subprocess.run(["scp", "-q", "-i", twin.KEY, spec["binary"], f"{twin.HOSTS['epyc']}:/tmp/host-agent.cand"], check=True)
        sh(f"sudo -n install -m755 /tmp/host-agent.cand {CAND_BIN} && rm -f /tmp/host-agent.cand")
    saved_cfg = {}
    if spec.get("app_config"):
        live = read_app_config(t)
        # Restore to the live value, or the registry default when the key was never set.
        saved_cfg = {k: (live.get(k) or {}).get("value", (live.get(k) or {}).get("default")) for k in spec["app_config"]}
    ledger = ledger or f"{STATE}/rate-{spec['id']}.jsonl"
    rows, md5s = [], {}
    order = ("A", "B", "B", "A", "A", "B", "B", "A")[:blocks]
    try:
        with open(ledger, "a") as led:
            for i, arm in enumerate(order):
                md5s[arm] = arm_on(t, arm, spec, saved_cfg)
                warm = fresh_template(t, f"{spec['id']}-{arm}{i}")
                pf = suite.preflight(t)
                for name in scen:
                    res = run_scenario(t, name)
                    inv = res.get("invalid") or ("; ".join(pf["invalid"]) if pf.get("invalid") else None)
                    row = {"block": i, "arm": arm, "md5": md5s[arm], "scenario": name, "warm": warm,
                           "n": res.get("n"), "verified": res.get("verified"), "samples": res.get("samples") or [],
                           "stat": (res.get("stat") or {}).get("value") or res["phases"]["total"]["p50"],
                           "phases": res.get("phases"), "invalid": inv, "bg": res.get("bg")}
                    rows.append(row)
                    led.write(json.dumps(row) + "\n")
                    led.flush()
                    print(f"[rate {spec['id']}] block {i} {arm} {name:8s} {row['verified']}/{row['n']} stat {row['stat']}"
                          f"{' INVALID ' + inv if inv else ''}", flush=True)
    finally:
        arm_on(t, "A", spec, saved_cfg)
        fresh_template(t, "restore")
        sh(f"sudo -n rm -f {CAND_BIN}")
    card = evalspec.score(rows, profile)
    return publish(spec, card, md5s, blocks, time.time() - t0)


def publish(spec, card, md5s, blocks, secs):
    entry = {"id": spec["id"], "ts": time.time(), "producer": spec.get("producer"), "ref": spec.get("ref"),
             "sha": spec.get("sha"), "pr": spec.get("pr"), "env": spec.get("env") or {},
             "app_config": spec.get("app_config") or {}, "note": spec.get("note"),
             "md5": md5s, "blocks": blocks, "duration_min": round(secs / 60, 1), **card}
    os.makedirs(STATE, exist_ok=True)
    with open(LB_JSONL, "a") as f:
        f.write(json.dumps(entry) + "\n")
    rebuild()
    print(f"[rate {spec['id']}] {card['verdict']} prod-weighted speedup {card.get('speedup_pct')}% "
          f"tail {card.get('tail_speedup_pct')}% gates {card.get('gates')}", flush=True)
    return entry


def rebuild():
    rows = [json.loads(x) for x in open(LB_JSONL)] if os.path.exists(LB_JSONL) else []
    rank = {"WIN": 0, "NEUTRAL": 1, "FAIL": 2, "INVALID": 3}
    rows.sort(key=lambda r: (r.get("exam") != evalspec.EXAM_VERSION, rank.get(r.get("verdict"), 9), r.get("score") or 9))
    queued = [json.load(open(p)) for p in sorted(glob.glob(f"{QUEUE}/*.json"))]
    out = {"exam": evalspec.EXAM_VERSION, "weights": evalspec.WEIGHTS, "profiles": evalspec.PROFILES,
           "gates": {"regression_tol": evalspec.REGRESSION_TOL, "regression_p": evalspec.REGRESSION_P,
                     "win_score": evalspec.WIN_SCORE, "win_p": evalspec.WIN_P},
           "entries": rows, "queue": [{k: q.get(k) for k in ("id", "producer", "ref", "pr", "note")} for q in queued],
           "updated": time.time()}
    tmp = LB_JSON + ".tmp"
    json.dump(out, open(tmp, "w"))
    os.replace(tmp, LB_JSON)


def queue_once(t, force=False, profile="default", blocks=4):
    specs = sorted(glob.glob(f"{QUEUE}/*.json"))
    if not specs:
        return None
    now = dt.datetime.now(dt.timezone.utc)
    need = estimate_min(profile, blocks)
    slot = next_suite_slot(now)
    if not force and now + dt.timedelta(minutes=need + 5) > slot:
        print(f"[rate] waiting: next suite run {slot:%H:%M} UTC is closer than the {need:.0f} min a rating needs", flush=True)
        return None
    lock = open(LOCK, "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("[rate] the twin is busy (lock held)", flush=True)
        return None
    path = specs[0]
    spec = json.load(open(path))
    os.makedirs(f"{QUEUE}/done", exist_ok=True)
    os.makedirs(f"{QUEUE}/failed", exist_ok=True)
    try:
        entry = rate(t, spec, spec.get("profile", profile), spec.get("blocks", blocks))
        shutil.move(path, f"{QUEUE}/done/{os.path.basename(path)}")
        return entry
    except Exception as e:
        print(f"[rate] {spec.get('id')} errored: {e!r}", flush=True)
        shutil.move(path, f"{QUEUE}/failed/{os.path.basename(path)}")
        raise
    finally:
        rebuild()


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("rate")
    r.add_argument("--spec", required=True)
    r.add_argument("--profile", default="default", choices=sorted(evalspec.PROFILES))
    r.add_argument("--blocks", type=int, default=4)
    qp = sub.add_parser("queue")
    qp.add_argument("--force", action="store_true")
    im = sub.add_parser("import-ab")
    im.add_argument("ledger")
    im.add_argument("--spec", required=True)
    im.add_argument("--profile", default="default")
    sub.add_parser("rebuild")
    a = ap.parse_args()
    if a.cmd == "rebuild":
        return rebuild()
    if a.cmd == "import-ab":
        spec = json.load(open(a.spec))
        rows = [json.loads(x) for x in open(a.ledger)]
        md5s = {r["arm"]: r.get("md5") for r in rows}
        return publish(spec, evalspec.score(rows, a.profile), md5s, len({r["block"] for r in rows}), 0)
    t = BenchTarget()
    if a.cmd == "rate":
        with open(LOCK, "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            rate(t, json.load(open(a.spec)), a.profile, a.blocks)
    else:
        queue_once(t, a.force)


if __name__ == "__main__":
    main()
