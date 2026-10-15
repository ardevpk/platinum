"""The exam: what every candidate is rated on. Fixed, versioned, and kept apart
from the candidates (FRAMEWORK.md §2: the loop "cannot edit its own exam").

A candidate is anything that produces a change: a code-evolving agent swarm, the
Codex proposer, a human PR, a branch, a config. However it was made, it is rated
the same way: interleaved blocks against prod's baseline on the twin, under the
same load, scored by one number with hard gates in front of it.

Bump EXAM_VERSION whenever a scenario, a weight or a gate changes. Scores compare
only within one version; the leaderboard shows the version on every row.
"""
from __future__ import annotations

import math
import statistics

EXAM_VERSION = "exam-v2"

# Load profiles. "default" is prod's shape; "max" is the stress exam (6-wide
# bursts, twice the background stop/start rate) for candidates that claim
# headroom. Sized for the 64 GB twin: 6 x 8 GB guests is its ceiling.
#
# What we optimize: the time a prod user waits for a sandbox, weighted by how
# prod's requests actually arrive (prod, 24 h, 2026-10-14/15, read-only):
#   resume   13,862 starts a day vs 3,140 creates: 82 % of the boots users wait
#            for are resumes. Weighted 0.45, not 0.82, because the twin resumes
#            from its local snapshot and prod's cross-host resumes add an S3 fetch
#            the twin does not model.
#   churn    nearly every prod create runs next to background byte-moving (backups,
#            archives, snapshot saves: ~4.6 heavy ops in flight per host at all times)
#   solo     87 % of creates are alone on their host (k = 1); the quiet-host case
#   burst*   13 % of creates overlap another create on the same host
#   hotgate  a create on a hot template while snapshot fetches hold the heavy-op gate:
#            ~3 % of creates, but 23 % of slow-create time (P9)
EXAMS = {
    "exam-v1": {  # creates only (2026-10-15 16:50)
        "profiles": {"default": ("solo", "burst4", "hotgate", "churn"),
                     "max": ("solo", "burst6", "churn2x", "hotgate")},
        "weights": {"default": {"churn": 0.55, "solo": 0.25, "burst4": 0.12, "hotgate": 0.08},
                    "max": {"churn2x": 0.45, "solo": 0.15, "burst6": 0.25, "hotgate": 0.15}},
    },
    "exam-v2": {  # + resume: the boot users wait for most
        "profiles": {"default": ("resume", "solo", "burst4", "hotgate", "churn"),
                     "max": ("resume", "solo", "burst6", "churn2x", "hotgate")},
        "weights": {"default": {"resume": 0.45, "churn": 0.30, "solo": 0.12, "burst4": 0.08, "hotgate": 0.05},
                    "max": {"resume": 0.35, "churn2x": 0.30, "solo": 0.10, "burst6": 0.15, "hotgate": 0.10}},
    },
}
PROFILES = EXAMS[EXAM_VERSION]["profiles"]
WEIGHTS = EXAMS[EXAM_VERSION]["weights"]

# Gates are feasibility-first: a red gate is a FAIL, never traded against speed.
REGRESSION_TOL = 0.05   # a scenario more than 5 % slower ...
REGRESSION_P = 0.01     # ... at Mann-Whitney p < 0.01 fails the candidate
WIN_SCORE = 0.99        # a WIN must be >= 1 % faster prod-weighted ...
WIN_P = 0.01            # ... with at least one scenario better at p < 0.01


def mwu(a, b):
    """Two-sided Mann-Whitney U p-value, normal approximation with tie correction."""
    n1, n2 = len(a), len(b)
    if not n1 or not n2:
        return 1.0
    allv = sorted([(v, 0) for v in a] + [(v, 1) for v in b])
    ranks, i, ties = [0.0] * len(allv), 0, 0.0
    while i < len(allv):
        j = i
        while j + 1 < len(allv) and allv[j + 1][0] == allv[i][0]:
            j += 1
        r = (i + j) / 2.0 + 1.0
        for k in range(i, j + 1):
            ranks[k] = r
        t = j - i + 1
        ties += t ** 3 - t
        i = j + 1
    r1 = sum(r for r, (_, g) in zip(ranks, allv) if g == 0)
    u1 = r1 - n1 * (n1 + 1) / 2.0
    n = n1 + n2
    sd = math.sqrt(n1 * n2 / 12.0 * ((n + 1) - ties / (n * (n - 1)))) if n > 1 else 0.0
    if sd == 0:
        return 1.0
    z = (abs(u1 - n1 * n2 / 2.0) - 0.5) / sd
    return math.erfc(z / math.sqrt(2.0))


def q(v, p):
    v = sorted(v)
    return v[min(len(v) - 1, int(p * (len(v) - 1)))] if v else None


def score(rows, profile="default", exam=EXAM_VERSION):
    """rows: one per (block, arm, scenario) with samples, n, verified, invalid.
    Returns the scorecard: verdict, prod-weighted score, per-scenario detail, gates."""
    w = EXAMS[exam]["weights"][profile]
    per, gates = {}, []
    invalid = sorted({r["invalid"] for r in rows if r.get("invalid")})
    for r in rows:
        if r.get("n") is not None and r.get("verified") is not None and r["verified"] < r["n"]:
            msg = f"{r['scenario']} block {r['block']} arm {r['arm']}: {r['verified']}/{r['n']} creates verified"
            # A create that fails under PROD's agent says the twin is broken, not the candidate.
            (invalid if r["arm"] == "A" else gates).append(msg)
    for name in w:
        a = [v for r in rows if r["scenario"] == name and r["arm"] == "A" and not r.get("invalid") for v in r["samples"]]
        b = [v for r in rows if r["scenario"] == name and r["arm"] == "B" and not r.get("invalid") for v in r["samples"]]
        if not a or not b:
            gates.append(f"{name}: no valid samples (A {len(a)}, B {len(b)})")
            continue
        ma, mb = statistics.median(a), statistics.median(b)
        p = mwu(b, a)
        per[name] = {"base_p50": ma, "cand_p50": mb, "ratio": mb / ma, "p": p,
                     "base_p90": q(a, .9), "cand_p90": q(b, .9), "tail_ratio": q(b, .9) / q(a, .9),
                     "n": [len(a), len(b)], "weight": w[name]}
        if mb > ma * (1 + REGRESSION_TOL) and p < REGRESSION_P:
            gates.append(f"{name}: {100 * (mb / ma - 1):+.1f}% slower at p={p:.2g}")
    if invalid:
        return {"exam": exam, "profile": profile, "verdict": "INVALID", "invalid": invalid,
                "per_scenario": per, "gates": gates}
    covered = sum(per[s]["weight"] for s in per)
    s = math.exp(sum(per[k]["weight"] * math.log(per[k]["ratio"]) for k in per) / covered) if per else None
    tail = math.exp(sum(per[k]["weight"] * math.log(per[k]["tail_ratio"]) for k in per) / covered) if per else None
    if gates:
        verdict = "FAIL"
    elif s is not None and s <= WIN_SCORE and any(v["ratio"] < 1 and v["p"] < WIN_P for v in per.values()):
        verdict = "WIN"
    else:
        verdict = "NEUTRAL"
    return {"exam": exam, "profile": profile, "verdict": verdict,
            "score": s, "speedup_pct": None if s is None else round(100 * (1 - s), 2),
            "tail_speedup_pct": None if tail is None else round(100 * (1 - tail), 2),
            "per_scenario": per, "gates": gates}
