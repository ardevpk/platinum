#!/usr/bin/env python3
"""The wins pipeline: every candidate that beat prod on the eval, walked to prod.

A WIN on the twin is worth nothing until users feel it. For each tracked PR this
reads, from the systems of record (never from memory):

  rated     the eval's verdict and effect (leaderboard on the bench CP)
  confirmed the BAAB re-run of a WIN, when one finished
  pr        draft/ready, the Platinum CI checks, merged (gh)
  promoted  the merge commit on gh/staging, gh/prod (git)
  live      prod hosts whose agent build contains it / the prod CP's build (prod DB + CP, read-only)
  measured  the prod effect recorded in calibration.jsonl (prod_effect.py)

and names ONE next action per PR. The stage a PR stalls at is the machine's
bottleneck; `--json FILE` writes the table for the panel's WINS card.

  python3 ship.py                 # table
  python3 ship.py --json /tmp/wins.json
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import os
import subprocess
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "../.."))
BENCH = "http://78.232.61.137:8080"
GH = "kortix-ai/platinum"
KEY = os.path.expanduser("~/.ssh/platinum_prod_ed25519")
CP = "ubuntu@51.158.243.127"
CALIB = os.path.join(HERE, "calibration.jsonl")
TRACK = os.path.join(HERE, "ship_track.json")  # {"<pr>": {"note": ..., "measure": "<prod metric/command>"}}
PROD_WAIT_S_PER_DAY = 130_000  # evalspec exam-v4: the prod user-wait the score is a share of


def sh(*cmd, timeout=60):
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, cwd=REPO)
    return r.returncode, r.stdout


def is_ancestor(a, b):
    return bool(a and b) and sh("git", "merge-base", "--is-ancestor", a, b)[0] == 0


def has_commit(sha):
    return sh("git", "cat-file", "-e", f"{sha}^{{commit}}")[0] == 0


def prod_versions():
    """{host_id: agent sha12} and the CP's source sha, read-only."""
    q = ("SET default_transaction_read_only=on; BEGIN READ ONLY; "
         "SELECT id || ' ' || coalesce(agent_version,'') FROM hosts WHERE state NOT IN ('deleted','retired'); COMMIT;")
    cmd = ("sudo -n bash -c 'set -a; . /etc/platinum.env; set +a; psql \"$DATABASE_URL\" -X -A -t -q' <<'SQL'\n" + q +
           "\nSQL\nsudo -n grep -oE '^PT_SOURCE_VERSION=git:[0-9a-f]+' /etc/platinum.env")
    _, out = sh("ssh", "-i", KEY, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", CP, cmd, timeout=60)
    hosts, cp = {}, None
    for line in out.splitlines():
        if line.startswith("PT_SOURCE_VERSION="):
            cp = line.split("git:")[1]
        elif line.startswith("host_") and "git:" in line:
            hid, ver = line.split(" ", 1)
            hosts[hid] = ver.split("git:")[1].strip()
    return hosts, cp


def pr_view(n):
    _, out = sh("gh", "pr", "view", str(n), "-R", GH, "--json",
                "number,title,state,isDraft,mergedAt,mergeCommit,headRefName,headRefOid,files,statusCheckRollup")
    try:
        return json.loads(out)
    except ValueError:
        return None


def ci_of(p):
    checks = [c for c in p.get("statusCheckRollup") or [] if str(c.get("name") or c.get("context") or "").startswith("Platinum /")]
    if not checks:
        return "none"
    st = [(c.get("name") or c.get("context"), (c.get("conclusion") or c.get("state") or c.get("status") or "").upper()) for c in checks]
    bad = [n.split("/ ", 1)[-1] for n, s in st if s in ("FAILURE", "ERROR", "CANCELLED", "TIMED_OUT")]
    if bad:
        return "red: " + ",".join(bad[:3])
    if any(s not in ("SUCCESS", "SKIPPED", "NEUTRAL") for _, s in st):
        return "running"
    return "green"


def kind_of(p):
    paths = [f["path"] for f in p.get("files") or []]
    k = set()
    for x in paths:
        if x.startswith("hosts/host-agent/"):
            k.add("agent")
        elif x.startswith(("apps/api/", "packages/")):
            k.add("cp")
        elif x.startswith(("hosts/invm-agent/", "infra/guest", "hosts/pt-init", "infra/scripts/build-guest")):
            k.add("guest")
    return k or {"other"}


def bench_rows(lb, n, head):
    """The eval's entries for PR n: by pr field, or by the head sha in the id."""
    es = [e for e in lb.get("entries") or [] if e.get("pr") == n or (head and head[:7] in (e.get("id") or ""))]
    first = [e for e in es if not e.get("confirm_of")]
    conf = [e for e in es if e.get("confirm_of")]
    now = lb.get("now") or {}
    pending = (lb.get("queue") or []) + ([{"id": now["id"], "pr": None}] if now.get("state") == "rating" and now.get("id") else [])
    queued = [q for q in pending if q.get("pr") == n or (head and head[:7] in (q.get("id") or ""))]
    return first, conf, queued


def stage(n, p, lb, hosts, cp, calib, track):
    head = p.get("headRefOid")
    first, conf, queued = bench_rows(lb, n, head)
    best = sorted(first, key=lambda e: (e.get("exam") or "", e.get("ts") or 0))[-1] if first else None
    kinds = kind_of(p)
    merge = (p.get("mergeCommit") or {}).get("oid")
    row = {"pr": n, "title": p.get("title", "")[:70], "kind": "+".join(sorted(kinds)), "state": p.get("state"),
           "draft": p.get("isDraft"), "ci": ci_of(p), "merged": bool(p.get("mergedAt")), "note": track.get("note")}
    if best:
        sp = best.get("speedup_pct")
        row["eval"] = {"id": best["id"], "exam": best.get("exam"), "verdict": best.get("verdict"), "speedup_pct": sp,
                       "ci_pct": best.get("ci_pct")}
        if best.get("exam") == "exam-v4" and sp is not None:
            row["eval"]["user_h_per_day"] = round(sp / 100 * PROD_WAIT_S_PER_DAY / 3600, 2)
    if conf:
        row["confirm"] = sorted(conf, key=lambda e: e.get("ts") or 0)[-1].get("verdict")
    if queued:
        row["queued"] = [q["id"] for q in queued]
    on = {"staging": False, "prod": False}
    if merge:
        sh("git", "fetch", "-q", "gh", "staging", "prod", timeout=120) if not getattr(stage, "_fetched", False) else None
        stage._fetched = True
        on = {b: is_ancestor(merge, f"gh/{b}") for b in on}
    row.update({f"on_{b}": v for b, v in on.items()})
    live = {}
    if merge and "agent" in kinds:
        known = {h: v for h, v in hosts.items() if has_commit(v)}
        live["agent_hosts"] = f"{sum(is_ancestor(merge, v) for v in known.values())}/{len(hosts)}"
        if len(known) < len(hosts):
            live["agent_unknown"] = len(hosts) - len(known)
    if merge and "cp" in kinds and cp:
        live["cp"] = is_ancestor(merge, cp) if has_commit(cp) else None
    row["live"] = live
    meas = [c for c in calib if c.get("pr") == n]
    if meas:
        row["measured"] = meas[-1]

    # ONE next action: the first stage that is not done.
    v = (row.get("eval") or {}).get("verdict")
    agent_all = live.get("agent_hosts", "").split("/")
    agent_done = len(agent_all) == 2 and agent_all[0] == agent_all[1]
    if p.get("state") == "CLOSED":
        nxt = "closed — nothing to ship"
    elif not best and not queued and kinds & {"agent", "guest"}:
        nxt = "rate it: pae submit gh/" + p.get("headRefName", "?") + f" --pr {n} --base prod"
    elif queued and not best:
        nxt = "wait: rating queued"
    elif v in ("INVALID", "FAIL", "FAILED") or (v == "NEUTRAL" and not track.get("ship_anyway")):
        nxt = f"eval said {v}: fix or drop, do not ship"
    elif v == "WIN" and not conf and not row["merged"]:
        nxt = "wait: confirmation re-run" if any("confirm" in q for q in row.get("queued", [])) else "queue the BAAB confirmation"
    elif conf and row.get("confirm") not in ("CONFIRMED", "WIN") and not row["merged"]:
        nxt = f"confirmation said {row['confirm']}: do not ship on this evidence"
    elif p.get("isDraft"):
        nxt = "mark ready + label ready-for-test"
    elif row["ci"] != "green" and not row["merged"]:
        nxt = "CI " + row["ci"]
    elif not row["merged"]:
        nxt = "merge to main"
    elif not on["staging"]:
        nxt = "promote main -> staging"
    elif not on["prod"]:
        nxt = "promote staging -> prod"
    elif "agent" in kinds and not agent_done:
        nxt = f"roll prod hosts (deploy-hosts.yml): live on {live.get('agent_hosts')}"
    elif "cp" in kinds and live.get("cp") is False:
        nxt = "deploy-cp to prod: the CP is behind"
    elif not meas:
        nxt = "measure on prod: " + (track.get("measure") or "prod_effect.py (DiD vs a control host)")
    else:
        nxt = "done: shipped and measured"
    row["next"] = nxt
    return row


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", help="write the table here (the panel's WINS card)")
    ap.add_argument("--prs", help="comma-separated PRs (default: ship_track.json + every PR the leaderboard names)")
    a = ap.parse_args()
    lb = json.loads(urllib.request.urlopen(BENCH + "/leaderboard.json", timeout=20).read())
    track = json.load(open(TRACK)) if os.path.exists(TRACK) else {}
    prs = {int(x) for x in a.prs.split(",")} if a.prs else (
        {int(k) for k in track} | {e["pr"] for e in lb.get("entries") or [] if e.get("pr")}
        | {q["pr"] for q in lb.get("queue") or [] if q.get("pr")})
    calib = [json.loads(x) for x in open(CALIB)] if os.path.exists(CALIB) else []
    sh("git", "fetch", "-q", "gh", "main", "staging", "prod", timeout=180)
    stage._fetched = True
    with cf.ThreadPoolExecutor(8) as ex:
        fut_v = ex.submit(prod_versions)
        views = dict(zip(sorted(prs), ex.map(pr_view, sorted(prs))))
        hosts, cp = fut_v.result()
    rows = [stage(n, p, lb, hosts, cp, calib, track.get(str(n), {})) for n, p in sorted(views.items()) if p]
    order = ["mark ready", "CI", "merge", "promote", "roll", "deploy", "measure", "queue", "wait", "rate", "eval said",
             "confirmation said", "closed", "done"]
    rows.sort(key=lambda r: next((i for i, k in enumerate(order) if r["next"].startswith(k)), 99))
    for r in rows:
        ev = r.get("eval") or {}
        eff = f"{ev.get('verdict', '-'):8s} {ev.get('speedup_pct') if ev.get('speedup_pct') is not None else '-':>6}% [{(ev.get('exam') or '-')[-2:]}]"
        uh = f" {ev['user_h_per_day']} user-h/d" if ev.get("user_h_per_day") is not None else ""
        live = " ".join(f"{k}={v}" for k, v in r["live"].items())
        print(f"#{r['pr']:<5} {r['kind']:9s} {eff}{uh:>14}  ci={r['ci'][:14]:14s} {'M' if r['merged'] else '-'}"
              f"{'S' if r['on_staging'] else '-'}{'P' if r['on_prod'] else '-'} {live:22s} -> {r['next']}")
    shipped = sum(1 for r in rows if r["on_prod"])
    print(f"{len(rows)} PRs tracked · {shipped} on prod · prod CP {cp} · host agents {sorted(set(hosts.values()))}")
    if a.json:
        json.dump({"ts": time.time(), "rows": rows, "cp": cp, "hosts": hosts}, open(a.json, "w"))


if __name__ == "__main__":
    main()
