# giga flake baseline: how often does each check disagree with itself?

A check that flips 1 run in 5 blocks good releases and waves bad ones through, so this is the eval's own reliability number. `flake.py` runs the same checks N times in a row on one target and reports each check's disagreement with its own majority.

```
# on the bench CP, against Dev (light checks, 2 at a time, 5 rounds ≈ 50 min):
python3 flake.py run --target dev --rounds 5 --parallel 2 --cost light --out /var/lib/giga/flakes/<stamp>
python3 flake.py report --in /var/lib/giga/flakes/<stamp> --json /var/lib/giga/flakes.json --md FLAKES.md
```

**Where the result goes:** `report.py` reads `/var/lib/giga/flakes.json` (or `GIGA_FLAKES`) for the same target. A check flaky in the baseline is classed FLAKY, not REGRESSION, in the per-deploy diff, from its first run on, where history alone needs ~10 runs to notice a 1-in-5 flake. The baseline is per target, so a Dev baseline never quarantines anything in the bench release gate (`flaky-bench.json` stays history-only, from baseline arms).

## Result: `20261016T1548`, Dev, 132 light checks × 5 rounds

**Only 1 of 132 checks is flaky (0.8%), and that one is a platform bug, not the harness.** 5 checks fail every round, and none of those is a flake.

| check | rounds | statuses | flake rate | a minority round said |
|---|---|---|---|---|
| `lifecycle.pause_resume` | 5 | {'fail': 1, 'pass': 4} | 20% | sbx_01M52PM5V7388TP409F94CAC51: state 'stopped' after 60s, wanted one of ['running'] |

Fail in every round (a bug or a target gap, not a flake): `env.patch_merges_and_reaches_new_exec`, `exec.deep.home_is_users_home`, `isolation.sandbox_routes_cross_org`, `process.deep.ctrl_c_and_sigint_interrupt`, `template.catalogue_lists_target_template`.

## Triage

| check | verdict | why |
|---|---|---|
| `lifecycle.pause_resume` (20%) | **platform bug** | A pause, then an immediate `/resume` answered **200**. The CP then started an async relocation to the other Dev host, because the source host failed `cantStartHere` on capacity or CPU%. The box had no published snapshot yet, so the move failed after 30 s ("has no usable cross-host snapshot") and the row went back to `stopped`. The caller never sees an error. Full trace and fix in `research_notes/autoeng-loop/giga-findings.md` ("resume: /resume answers 200, then a doomed async relocation…"). |
| `env.patch_merges_and_reaches_new_exec` (always) | platform | PATCH /env adds and changes reach the next exec, but removals don't (giga-findings.md). |
| `exec.deep.home_is_users_home` (always) | platform, fixed on main | #1621 (HOME from passwd); reaches Dev once its templates are rebuilt. |
| `process.deep.ctrl_c_and_sigint_interrupt` (always) | platform, fixed on main | #1621 (default signal dispositions). |
| `isolation.sandbox_routes_cross_org` (always) | harness, fixed since | These rounds ran an older copy of the checks that read `exit_code` as "disturbed". The deployed check reads `running` and keeps a control process. |
| `template.catalogue_lists_target_template` (always) | harness, fixed since | Dev's `pt-base` became a per-org alias mid-day; the deployed check accepts the alias, like prod. |

## Harness races removed alongside

The same pattern made `startkind.resume.local_fresh` fail on prod at 16:02 UTC: a process was backgrounded, then a fixed `sleep 0.3`, then its pid file was read on a busy box. Every instance now waits for the evidence instead (`gutil.sh_wait_file`, `gutil.sh_wait_port`):

- `checks_integrity.py`, `checks_seed.py`, `checks_startkind.py`: the seeded process's pid file;
- `checks_flows.py` `start_detached`: the pid file;
- `checks_deep_compat.py`: the preview server's port;
- `checks_deep_account.py`: the webhook receiver's port.

Fixed sleeps that stayed are followed by a poll on the same condition (`gutil.until`) or only pace load generation.
