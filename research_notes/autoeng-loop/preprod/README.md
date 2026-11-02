# Pre-prod gate: prove a release candidate on the load lane

Before a promotion to prod, put the exact commit on the load lane (CP 78.232.61.154 and two EM hosts
at prod parity), run every dynamic test against it, measure where create and resume time goes, and
compare all of it with the last release that passed. One command, one verdict, one report.

```
research_notes/autoeng-loop/preprod/preprod-gate.sh                 # the staging head, i.e. what promote-prod would ship
research_notes/autoeng-loop/preprod/preprod-gate.sh <sha>           # any commit
research_notes/autoeng-loop/preprod/preprod-gate.sh <sha> --no-roll # the lane already runs it: re-measure only
```

Exit 0 **PASS**, 1 **FAIL**, 3 **REVIEW** (no reference to compare with yet), 2 environment (prod CH hash
unreadable, lane on the wrong commit with `--no-roll`).

## What it proves

| Step | Tool | Proof |
|---|---|---|
| Release | `lane-roll.sh <sha> --proof` | host binaries built at `<sha>` as prod builds them; prod's Cloud Hypervisor (hash read off a prod host, passed as `CH_WANT`); lane CP migrated, restarted, serving `git:<sha12>`; every lane host rolled, health-gated, reporting `git:<sha12>`; prod's capacity/limits config mirrored |
| Tests | giga correctness, light (`--proof`) | every light correctness check against the lane; a failure is **new** unless it is in `known-failures.txt` or failed on the reference too |
| Stability | `ch_round.py --lane` (`--proof`) | 3 local and 2 remote resumes per host, no SIGSYS |
| Latency | `lane-perf.py` | N create, stop, resume cycles on one kept-alive connection, joined to the lane CP's `[create-timing]`/`[start-timing]` phases, the host command queue (created, picked, finished) and the host-agent boot phases (`waitGuestReady`, `startVM`, `cloneRootfs`, `setupTAP`) |

The same probe runs against prod as a **Prod now** column: context, never gating.

## Verdict

- **FAIL** when the roll or its proof fails, a correctness check newly fails, or a latency step regresses
  against the reference past *both* its ratio and its absolute margin (`LIMITS` in `report.py`; for example a
  client resume p50 over +15% and over +40 ms). Both margins keep a noisy fast step from failing a release.
- **REVIEW** when there is no reference yet. Triage the failures (add genuine lane-only ones to
  `known-failures.txt` with a reason), then rerun with `--set-reference`.
- **PASS** otherwise. A PASS becomes the reference automatically (`/var/lib/giga/preprod/REFERENCE`).

## Where things land

- Laptop: `~/.cache/platinum-preprod/<sha12>/` holds `meta.json`, `giga.jsonl`, `ch_round.json`, `perf.json`,
  `prod.json`, `metrics.json` and `report.html` (self-contained, light and dark).
- Bench CP: the same under `/var/lib/giga/preprod/<sha12>/`.

## Sharing the lane

`lane-roll.sh` and the latency step both take the lane lock (`/usr/local/bin/lane-run`,
`/run/giga-lane.lock`), so the gate waits for a Benchmaxxer cohort or a climb run instead of
cutting into it. A roll moves the lane to the candidate: a Benchmaxxer reference measured on another
commit stays valid only for that commit's cohorts (see `pr-bench/README.md`).

## Making it mandatory (later)

The gate is manual for now. To require it before `promote-prod.yml`: run it from a workflow on the
bench CP (the lane keys never leave it), publish `metrics.json` as a commit status on the candidate,
and have `promote-prod.yml` refuse a SHA without a PASS status. That needs no change here beyond
running `preprod-gate.sh` on the bench CP itself instead of the laptop.
