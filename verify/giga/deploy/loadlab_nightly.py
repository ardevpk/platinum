#!/usr/bin/env python3
"""Nightly Load Lab battery: run every catalog preset through the Load Lab API, then compare
each with the previous night's run of the same preset.

  python3 loadlab_nightly.py            # submit all presets, wait, compare, alert
  python3 loadlab_nightly.py --dry-run  # show what would be submitted

A preset is a regression when, compared with its previous night:
  - any workflow grade got worse (✓ -> ~ or ✗, ~ -> ✗);
  - state_loss > 0, or leaked > 0 (always, regardless of the previous night);
  - a check's fail rate went up by more than 5 percentage points.
A regression raises a Better Stack event (same DSN as the prod synthetic, /etc/giga/alert.dsn);
every night writes /var/lib/giga/loadlab/nightly/<date>.json (served next to the panel data).
Runs queue on their target's lock in the engine; nothing here preempts anything.

Every preset runs on ONE target (--target, default the lane), so a night compares with the
previous night of the same preset on the same target. The twin presets move to the lane at the
knee (intensity 0.6, the twin's own level): on 2026-10-18 both twin presets ended `failed`
without starting, each after a 30 min wait, because the twin's rating queue always holds a
priority <= 0 release gate and the engine never takes the twin while one waits.

Each ✗ and each failed run carries a plain-language `why`, and `suspect` names a host that was
unhealthy when the run started (a zombie cloud-hypervisor: the engine's host_health()).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import time
import urllib.error
import urllib.request

API = os.environ.get("LOADLAB_API", "http://127.0.0.1:8090/v1")
TOKEN_FILE = os.environ.get("LOADLAB_TOKEN_FILE", "/etc/giga/loadlab.token")
OUT_DIR = "/var/lib/giga/loadlab/nightly"
RANK = {"✓": 0, "~": 1, "✗": 2}
TERMINAL = {"done", "failed", "stopped"}


def call(method, path, body=None, timeout=60):
    tok = open(TOKEN_FILE).read().strip()
    for attempt in range(6):
        req = urllib.request.Request(API + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                     headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read() or b"null")
        except urllib.error.HTTPError as e:
            if e.code != 429 or attempt == 5:   # the API's write bucket is 6 then 1 per 10 s
                raise
            time.sleep(float(e.headers.get("Retry-After") or 10))


def unwrap(x, key):
    return x.get(key, x) if isinstance(x, dict) else x


def previous(preset_id, before_id, target):
    """The latest finished nightly run of this preset on the same target that is not tonight's
    (a twin night against a lane night compares two different machines)."""
    runs = unwrap(call("GET", "/runs?limit=200"), "runs") or []
    for r in runs:
        if r.get("id") == before_id or r.get("state") != "done" or r.get("target") != target:
            continue
        if (r.get("preset") or (r.get("spec") or {}).get("preset")) == preset_id or (r.get("label") or "").startswith(f"[nightly {preset_id}]"):
            return r["id"]
    return None


def _twin_template():
    """The twin's continuity template (targets.json bench.meta.continuity_template, pt-base today)."""
    try:
        return (json.load(open(os.environ.get("GIGA_TARGETS", "/opt/giga/targets.json")))["bench"].get("meta") or {}).get("continuity_template")
    except (OSError, ValueError, KeyError):
        return "pt-base"


def for_target(spec, target):
    """The preset's spec on the nightly target. A twin preset keeps the twin's level on the lane
    (intensity 0.6 = one below the lane's own 'large' = the twin's 'knee') and the twin's small
    continuity template: with the lane's 4 vCPU / 8 GB kortix-twin boxes its four storms plus the
    victims outgrow the lane's 2 × 40 allocatable vCPU, and the victims are graded on refusals."""
    spec = dict(spec)
    if spec.get("target") != target:
        if spec.get("target") == "twin" and target == "lane":
            spec["load"] = [{**e, "intensity": min(float(e.get("intensity", 1.0)), 0.6)} if e.get("gen") != "mix" else e
                            for e in spec.get("load") or []]
            tpl = _twin_template()
            if tpl and not spec.get("template"):
                spec["template"] = tpl
        spec["target"] = target
    return spec


def _secs(ms):
    return f"{int(ms) / 1000:.1f} s"


def plain(reason):
    """One engine reason in words a person reads at 9 am. None drops it (bookkeeping notes)."""
    r = reason.strip()
    if r.startswith("no baseline"):
        return None
    m = re.match(r"gap (\d+) ms > (\d+) ms budget(.*)", r)
    if m:
        return f"went silent for {_secs(m.group(1))} (budget {_secs(m.group(2))}){m.group(3)}"
    if "no capacity" in r:
        kinds = sorted(set(re.findall(r"'reason': '([a-z_]+)'", r)))
        return ("a create was refused: 503 no capacity" + (f" (hosts excluded: {', '.join(kinds)})" if kinds else "")
                + " — the client's retries (~22 s) ran out")
    if "host saturated" in r:
        what = "fork" if "fork" in r else "start/resume"
        return f"a {what} was refused: 503 host saturated — the client's retries (~22 s) ran out"
    m = re.search(r"no 200 with '[^']+' in (\d+)s", r)
    if m:
        return f"waking the stopped box through its preview URL got no answer in {m.group(1)} s"
    m = re.match(r"([\w:.]+) (\d+) ms vs C0 (\d+) ms \(> ([\d.]+)×\)", r)
    if m:
        return f"{m.group(1)} took {_secs(m.group(2))} vs {_secs(m.group(3))} with no load (> {m.group(4)}×)"
    m = re.match(r"latency p99 (\d+) ms vs C0 (\d+) ms", r)
    if m:
        return f"p99 latency {m.group(1)} ms vs {m.group(2)} ms with no load"
    return r[:180]


def explain(row, name, grade, reasons, reps, suspect):
    """'W5 interactive terminal ✗ in 3 of 3 reps: went silent for 2.1 s (budget 1.0 s) …'."""
    groups = {}   # the same kind of reason from several reps collapses to its worst instance, ×n
    for x in reasons or []:
        p = plain(x)
        if not p:
            continue
        key = re.sub(r"\s+", " ", re.sub(r"\(hosts excluded[^)]*\)", "", re.sub(r"\d+(\.\d+)?", "#", p))).strip()
        num = float((re.findall(r"\d+(?:\.\d+)?", p) or ["0"])[0])
        best, n, bnum = groups.get(key, (p, 0, -1.0))
        if num > bnum or (num == bnum and len(p) > len(best)):
            best, bnum = p, num
        groups[key] = (best, n + 1, bnum)
    words = [b + (f" (×{n})" if n > 1 else "") for b, n, _ in groups.values()]
    # what interrupted the user first, then what only slowed them down
    hard = ("refused", "silent", "no answer", "wrong", "without an echo", "never echoed", "lost", "failed")
    words.sort(key=lambda w: 0 if any(h in w for h in hard) else 1)
    n_bad = sum(1 for g in reps or [] if g == grade)
    head = f"{row} {name} {grade}" + (f" in {n_bad} of {len(reps)} reps" if reps else "")
    text = head + (": " + "; ".join(words[:3]) if words else "")
    if suspect:
        text += " — SUSPECT: " + "; ".join(suspect)[:400]
    return text


def failed_why(r):
    err = r.get("error") or ""
    m = re.match(r"gave up waiting (\d+)s for (\w+): (.*)", err)
    if m:
        return (f"never started: waited {int(m.group(1)) // 60} min for the {m.group(2)} and it never came free "
                f"({m.group(3)}) — a scheduling outcome, not a platform result")
    return "the run itself failed: " + (err[:300] or "no error recorded (see runner.log)")


def regressions(now, prev):
    out = []
    s, p = now.get("summary") or {}, (prev or {}).get("summary") or {}
    if (s.get("state_loss") or 0) > 0:
        out.append(f"state_loss {s['state_loss']}")
    if (s.get("leaked") or 0) > 0:
        out.append(f"leaked {s['leaked']}")
    for w, g in (s.get("grades") or {}).items():
        pg = (p.get("grades") or {}).get(w)
        if prev is None and g == "✗":   # the first night of a preset on a target: a ✗ is still a contract break
            out.append(f"{w} ✗ (no earlier night to compare)")
        if pg in RANK and g in RANK and RANK[g] > RANK[pg]:
            out.append(f"{w} {pg} -> {g}: {'; '.join((s.get('why') or {}).get(w) or [])[:160]}")
    for c, v in (s.get("checks") or {}).items():
        pv = (p.get("checks") or {}).get(c) or {}
        def rate(x):
            n = (x.get("pass") or 0) + (x.get("fail") or 0)
            return (x.get("fail") or 0) / n if n else 0.0
        if pv and rate(v) - rate(pv) > 0.05:
            out.append(f"check {c} fail rate {rate(pv):.0%} -> {rate(v):.0%}")
    return out


def alert(title, body):
    """Better Stack via the prod synthetic's sender (/opt/giga/alert.py send(), DSN in /etc/giga/alert.dsn)."""
    import sys
    sys.path.insert(0, "/opt/giga")
    try:
        import alert as giga_alert
        giga_alert.send(title, level="error", tags={"kind": "loadlab-nightly"}, extra={"detail": body[:4000]})
    except Exception as e:  # noqa: BLE001 — a failed alert must not hide the report
        print(f"[nightly] alert failed: {e}", flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--wait-h", type=float, default=10.0)
    ap.add_argument("--target", default=os.environ.get("LOADLAB_NIGHTLY_TARGET", "lane"),
                    help="run every preset here (default lane); 'preset' keeps each preset's own target")
    ap.add_argument("--rebuild", metavar="DATE", help="re-derive that night's report from its runs (no alert)")
    ap.add_argument("--suspect", action="append", default=[], help="with --rebuild: a confounder to attach to every finished run")
    a = ap.parse_args()
    if a.rebuild:
        return rebuild(a.rebuild, a.suspect)
    cat = unwrap(call("GET", "/catalog"), "catalog")
    presets = cat.get("presets") or []
    names = {w["id"]: w.get("name", w["id"]) for w in cat.get("workflows") or []}
    date = time.strftime("%Y-%m-%d", time.gmtime())
    jobs = []
    for p in presets:
        spec = for_target(p["spec"], p["spec"]["target"] if a.target == "preset" else a.target)
        spec["label"] = f"[nightly {p['id']}] " + spec.get("label", p["id"])
        spec["preset"] = p["id"]
        spec["wait_s"] = max(int(spec.get("wait_s") or 0), 3600)   # the engine's cap: outwait a lane plan item
        if a.dry_run:
            print("would submit", p["id"], spec["target"], spec.get("duration_s"), spec.get("template"), [(e["gen"], e.get("intensity")) for e in spec["load"]])
            continue
        r = unwrap(call("POST", "/runs", spec), "run")
        moved = p["spec"]["target"] != spec["target"]
        jobs.append({"preset": p["id"], "id": r["id"], "target": spec["target"],
                     **({"note": f"preset target {p['spec']['target']}, run on {spec['target']}"} if moved else {})})
        print(f"[nightly] {p['id']} -> {r['id']} ({spec['target']})", flush=True)
    if a.dry_run:
        return 0
    deadline = time.time() + a.wait_h * 3600
    pending = {j["id"] for j in jobs}
    while pending and time.time() < deadline:
        for rid in list(pending):
            r = unwrap(call("GET", f"/runs/{rid}"), "run")
            if r.get("state") in TERMINAL:
                pending.discard(rid)
        time.sleep(60)
    report, bad = build_report(date, jobs, names)
    if pending:
        report["unfinished"] = sorted(pending)
        bad.append(f"{len(pending)} run(s) did not finish within {a.wait_h} h")
    write_report(report, date)
    if bad:
        alert(f"giga Load Lab nightly: {len(bad)} regression(s) {date}", "\n".join(bad))
    return 1 if bad else 0


def build_report(date, jobs, names, extra_suspect=None):
    report = {"date": date, "ts": time.time(), "runs": []}
    bad = []
    for j in jobs:
        r = unwrap(call("GET", f"/runs/{j['id']}"), "run")
        prev_id = previous(j["preset"], j["id"], j["target"])
        prev = unwrap(call("GET", f"/runs/{prev_id}"), "run") if prev_id else None
        s = r.get("summary") or {}
        suspect = (s.get("suspect") or r.get("suspect") or []) + (list(extra_suspect or []) if r.get("state") == "done" else [])
        why = {}
        if r.get("state") == "done":
            regs = regressions(r, prev)
            for w, g in (s.get("grades") or {}).items():
                if g == "✗":
                    why[w] = explain(w, names.get(w, ""), g, (s.get("why") or {}).get(w), (s.get("rep_grades") or {}).get(w), suspect)
            if suspect and not why:
                why["run"] = "no ✗, but SUSPECT: " + "; ".join(suspect)[:400]
        else:
            regs = [f"run ended {r.get('state')}"]
            why["run"] = failed_why(r)
        report["runs"].append({**{k: v for k, v in j.items() if k in ("preset", "id", "target", "note")},
                               "state": r.get("state"), "previous": prev_id,
                               "grades": s.get("grades"), "why": why, "suspect": suspect, "regressions": regs})
        if regs:
            bad.append(f"{j['preset']} ({j['id']} vs {prev_id}): " + "; ".join(regs)
                       + ("".join(f"\n  {t}" for t in why.values())))
    return report, bad


def write_report(report, date):
    os.makedirs(OUT_DIR, exist_ok=True)
    json.dump(report, open(f"{OUT_DIR}/{date}.json", "w"), indent=1, ensure_ascii=False)
    json.dump(report, open(f"{OUT_DIR}/latest.json", "w"), indent=1, ensure_ascii=False)
    print(json.dumps(report, indent=1, ensure_ascii=False)[:6000])


def rebuild(date, extra_suspect):
    """Re-derive a night's report from its runs (new fields, no alert): --rebuild 2026-10-18."""
    old = json.load(open(f"{OUT_DIR}/{date}.json"))
    cat = unwrap(call("GET", "/catalog"), "catalog")
    names = {w["id"]: w.get("name", w["id"]) for w in cat.get("workflows") or []}
    jobs = [{k: r[k] for k in ("preset", "id", "target", "note") if k in r} for r in old.get("runs") or []]
    report, _ = build_report(date, jobs, names, extra_suspect)
    report["ts"] = old.get("ts", report["ts"])
    report["rebuilt"] = time.time()
    if extra_suspect:
        report["suspect_note"] = list(extra_suspect)
    write_report(report, date)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
