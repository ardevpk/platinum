# Pre-prod gate: prove a release candidate on the load lane

Before a promotion to prod, put the exact commit on the load lane (CP 78.232.61.154 and two EM hosts
at prod parity), run every dynamic test against it, measure where create and resume time goes, and
compare all of it with the last release that passed. One command, one verdict, one report.

```
research_notes/autoeng-loop/preprod/preprod-gate.sh                 # the staging head, i.e. what promote-prod would ship
research_notes/autoeng-loop/preprod/preprod-gate.sh <sha>           # any commit
research_notes/autoeng-loop/preprod/preprod-gate.sh <sha> --no-roll # the lane already runs it: re-measure only
research_notes/autoeng-loop/preprod/preprod-gate.sh <sha> --quick   # light tier only (~10 min); never a full PASS
```

A full run takes about 35 minutes: roll and light tier ~8, latency ~2, heavy ~15, destructive ~10.
The checks run from `verify/giga` at the gate checkout's own commit, staged once per commit under
`/var/lib/giga/preprod/giga/<rev>/` on the bench CP (with `/opt/giga/targets.json`), and the report names
that commit. Every step uses it: the roll's light tier, the latency probe, heavy and destructive. The
bench's shared `/opt/giga` is never touched (on 2026-11-02 it was still the 10-18 code: `giga-sync.sh`
had not run since). `GIGA_DIR=/path/on/bench` runs another copy.

Exit 0 **PASS**, 1 **FAIL**, 3 **REVIEW** (no reference to compare with yet, or a `--quick` run), 2 environment (prod CH hash
unreadable, lane on the wrong commit with `--no-roll`).

## What it proves

| Step | Tool | Proof |
|---|---|---|
| Release | `lane-roll.sh <sha> --proof` | host binaries built at `<sha>` as prod builds them; prod's Cloud Hypervisor (hash read off a prod host, passed as `CH_WANT`); lane CP migrated, restarted, serving `git:<sha12>`; every lane host rolled, health-gated, reporting `git:<sha12>`; prod's capacity/limits config mirrored |
| Tests, light | giga correctness, light (`--proof`) | the 142 light correctness checks against the lane |
| Tests, heavy + destructive | `giga.py run --target lane --cost heavy` (parallel 2), then `--cost destructive` (alone) | the other 72: archive and backup round trips, remote resume after a published snapshot and an eviction, disk-only cold start, capacity returning after create/delete. Runs after the latency probe so a forced eviction never touches the numbers |
| Stability | `ch_round.py --lane` (`--proof`) | 3 local and 2 remote resumes per host, no SIGSYS |
| Latency | `lane-perf.py` | N create, stop, resume cycles on one kept-alive connection, joined to the lane CP's `[create-timing]`/`[start-timing]` phases, the host command queue (created, picked, finished) and the host-agent boot phases (`waitGuestReady`, `startVM`, `cloneRootfs`, `setupTAP`) |

The same probe runs against prod as a **Prod now** column: context, never gating.

A failure is **new** unless it is in `known-failures.txt` or failed on the reference too. A check a run
header planned but no result reports (a run that died, a `run budget` skip) is **not run** and fails the
Tests gate: a hole is never a pass. The lane lock is released between steps, so every giga header and the
latency probe must have seen `git:<sha12>`; if any saw another commit the Release gate fails.

**Prod parity** (informational): the guest kernel hash and every `PT_GUEST_*` / `PT_TEMPLATE_COMPACTION`
setting, read off one prod host and one lane host, plus each side's probe template. Where they differ the
lane cannot catch a regression in that path, and its absolute times are not prod's.

## Verdict

- **FAIL** when the roll or its proof fails, the lane moved off the candidate, a correctness check newly
  fails or did not run, or a latency step regresses
  against the reference past *both* its ratio and its absolute margin (`LIMITS` in `report.py`; for example a
  client resume p50 over +15% and over +40 ms). Both margins keep a noisy fast step from failing a release.
- **REVIEW** when there is no reference yet. Triage the failures (add genuine lane-only ones to
  `known-failures.txt` with a reason), then rerun with `--set-reference`.
- **PASS** otherwise. A PASS becomes the reference automatically (`/var/lib/giga/preprod/REFERENCE`).

## Where things land

- Laptop: `~/.cache/platinum-preprod/<sha12>-<UTC time>/` (one dir per run) holds `meta.json`, `giga.jsonl`, `giga-full.jsonl`,
  `ch_round.json`, `perf.json`, `prod.json`, `parity.json`, `metrics.json` and `report.html`
  (self-contained, light and dark).
- Bench CP: the same under `/var/lib/giga/preprod/<sha12>-<UTC time>/`. `REFERENCE` there names the
  reference run; only a full run (not `--quick`) becomes it.

## Sharing the lane

The lane has one queue, `lane-run` (`/run/giga-lane.lock`; `cat /run/giga-lane.owner` and
`ls /run/giga-lane.waiters/` show who holds and who waits; background plans such as `more-*`,
`storm-*`, `loadcp-*` yield to any other waiter). A gate run takes it **once**: the roll, its light
tier and CH round, the latency probe and the heavy + destructive tiers all run inside the roll's own
hold (`lane-roll.sh` `LANE_STEPS`), so a Benchmaxxer cohort, a climb or another agent queues behind the
whole gate and can never roll the lane between its steps. `--no-roll` takes one hold for the same
steps. The prod probe and the report run outside the lock (they never touch the lane). A roll moves
the lane to the candidate: a Benchmaxxer reference measured on another commit stays valid only for
that commit's cohorts (see `pr-bench/README.md`).

`relocate_e2e.py` is the lane e2e for #2486 (a stopped box with a real drive mount on a full host):
`lane-run relocate-e2e --wait 3600 -- python3 -I relocate_e2e.py`, from a giga checkout (`GIGA_DIR`).

## Feature evidence

`metrics.json` (`"schema": "platinum.preprod-gate/v1"`) is what a feature's evidence file cites: on main,
`python3 evidence/gate_eval.py <run dir>/metrics.json` prints the `eval` block, and `evidence/check.py` refuses a
run that is not PASS, left a check unrun, or regressed a latency step (AGENTS.md, evidence/README.md).

## Making it mandatory (later)

The gate is manual for now. To require it before `promote-prod.yml`: run it from a workflow on the
bench CP (the lane keys never leave it), publish `metrics.json` as a commit status on the candidate,
and have `promote-prod.yml` refuse a SHA without a PASS status. That needs no change here beyond
running `preprod-gate.sh` on the bench CP itself instead of the laptop.
