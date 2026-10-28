# Benchmaxxer on the load lane: the operator recipe

Benchmaxxer is the PR benchmark bot (`.github/workflows/pr-benchmark.yml`, `verify/giga/pr_benchmark_*.py`).
A label on a PR asks the worker on the bench CP (78.232.61.137) to run one immutable 65-run cohort
on the load lane (CP 78.232.61.154 + two hosts) against that PR's exact commit. Labels never deploy:
the lane must already run the commit, and the worker must run the same benchmark code (instrument)
as main. These scripts do that part.

| Script | Where it runs | What it does |
|---|---|---|
| `bench-candidate.sh <pr> <test-live\|benchmark\|prepare>` | laptop | roll the lane to the PR's commit with a proof, refuse unless the proof is clean, record the lane environment (benchmark: refuse if it differs from the reference's), upgrade the worker if the instrument changed, add the label |
| `upgrade-worker.sh <sha> <tar-sha256> <prev-sha> <prev-sha256>` | bench CP | new worker release + loadlab epoch from lane-roll's `tree.tar`, guarded swap |
| `set-reference.sh <job> <release-sha>` | laptop | when a cohort's 8 native loads are final, write them to `reference_run_ids` only if every one passed, and make the job's lane environment the reference's |
| `lane-env.sh` | bench CP (piped) | the lane's performance-relevant facts, sorted: CP size, host rows, template kernels, placement/overcommit/limits config, host kernel, cores, governor, cmdline, disk scheduler, egress shaper, whitelisted `host.env` keys |
| `reference-probe.sh <job> <release-sha>` | laptop | export a cohort's 8 native runs as a reference, offline, to see whether they qualify |
| `watch-runs.sh <job> <epoch-loadlab-dir>` | laptop | one line per finished run: verdict and FAIL reasons |
| `preview-decision.sh <job> <release-sha>` | laptop | once a benchmark cohort's 8 native loads are final, the speed decision the bot will post at the end, computed now by the installed `benchmark_receipts.decide()` with persistence disabled. Exit 0 win, 4 loss, 3 not decidable |
| `stop-remaining.sh <job> <release-sha>` | laptop | after a loss, stop the cohort's unfinished runs (benchmark cohorts only); the coordinator stays up and still posts the regression |

## Order

1. **Baseline.** Merge to main, then `bench-candidate.sh <that PR> test-live`. Run
   `set-reference.sh pr-<n>-<sha> <sha>` in the background; it sets the reference only if all 8
   native loads pass.
2. **Hillclimb.** For a candidate PR with the same benchmark code: `bench-candidate.sh <pr> benchmark`.
   The bot compares each load's W1 p95 with the reference; a worst-load ratio above 1.00 fails.
   It posts that only after all 65 runs (~20 h), but the decision reads only the 8 native loads
   (~4.4 h): run `preview-decision.sh` then. On exit 4 (loss) run `stop-remaining.sh` and start the
   next candidate; the bot still publishes the regression. On exit 0 (win) let the correctness runs
   finish, because `benchmark` success also requires the full correctness battery.
3. **Benchmark code changed** (`verify/giga/*.py`, `benchmark_catalog.json`, `deploy/loadlab_nightly.py`):
   the old reference is void by design. Merge it, then go back to step 1.

## Rules that are easy to break

- Do not merge benchmark-code changes to main while a cohort runs: the controller hashes main's
  benchmark code, and a mismatch publishes the running cohort's comment as `instrument_policy_mismatch`.
- One attempt per PR and commit. A failed cohort needs a new commit.
- The lane CP serves `git:<sha12>` like prod (lane-roll.sh). The CP-served host installer refuses a
  bundle otherwise, and since #2054 the worker accepts the short form of the exact candidate.
- The loadlab API admits one POST every 10 s; stopping many runs needs ~11 s spacing or it answers 429.
- A baseline holds only for the lane it was measured on. Each job's environment is kept in
  `/var/lib/giga/pr-bench/lane-env/<job>.txt` on the bench CP, the reference's in
  `/etc/giga/pr-benchmark-lane-env.ref`. Changing the lane (hosts, shaper, scheduler, kernel, app_config
  limits) voids the reference the same way a benchmark-code change does: run a new test-live baseline.
- The lane nightly skips while a `platinum-pr-bench-*` coordinator is active (#2033, `ExecCondition`).

## Lane state (2026-10-27)

- CP: `pt-load-cp`, STANDARD3-X4C-16G (prod's type). DEV1-L lost 33–36% of its CPU to steal under
  `api-read-pressure`. Scaleway rewrites root's `authorized_keys` at boot, so the bench CP's
  `lane_cp_ed25519` lives in `/root/.ssh/authorized_keys2`.
- Hosts: `pt-load-h3` 62.210.216.178 and `pt-load-h4` 62.210.216.164, EM-I420E-NVME (EPYC 8324P,
  32 cores), kernel 6.8.0-88 pinned (from Launchpad; the Ubuntu index dropped it), hardened cmdline.
  The 8-core EM-I120E hosts reached 100% CPU under `stop-snapshot-churn`, where clone/fork placement
  is refused by design. Auto-teardown: `lane-h34-teardown.timer` on the bench CP
  (`touch /root/KEEP-lane-h34` to keep).
- Hosts run the opt-in public egress shaper, `PT_PUBLIC_EGRESS_MBIT=950` in `/etc/platinum/host.env`
  (#1687/#1703), and mq-deadline (#2063). EM public egress is policed at 1 Gb/s; without the shaper a
  stop storm's S3 uploads filled it and interactive streams waited out TCP timeouts (preview p99
  1,040 ms, WebSocket p99 208 ms, 5.2% retransmits). With it, `stop-snapshot-churn` passes (preview p99
  20-29 ms). The lane CP talks to its hosts over the public IP; prod uses a private VLAN for that.
- The lane nightly is paused (`/root/NIGHTLY-PAUSED-lane-upgrade.txt` on the bench CP) while the lane is
  used for baselines; it compares against pre-upgrade nights.
- Lane hosts run with `apt-daily.timer` and `apt-daily-upgrade.timer` disabled (prod keeps them). On
  2026-10-28 unattended-upgrades replaced systemd on both hosts mid-cohort; its re-exec dropped the
  scope request of a resuming VM ("Message recipient disconnected from message bus without replying"),
  the resume failed and resume-burst went INVALID. Patch the lane deliberately between cohorts; the
  package-set hash is part of `lane-env.sh`, so a patched lane needs a new baseline.
- Templates `pt-base` and `kortix-twin` were rebuilt on the new hosts: guest kernel 6.8.0-88 like all
  six prod hosts (placement requires template and host guest kernels to match), current invm-agent.
- To add a host: set the lane CP to serve `git:<sha12>`, mint a token
  (`/root/lane-admin.sh POST /v1/admin/hosts/bootstrap-tokens` on the lane CP), run the CP-served
  `install.sh` detached on the host, then `lane-roll.sh`.
