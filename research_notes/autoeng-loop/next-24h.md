# Next 24 h: rollout sequencing (written 2026-10-17 ~14:40 UTC)

Rule: one change to prod hosts at a time. Each change gets its own measured canary.
Control hosts must not change while a canary is being measured.

1. **2026-10-18 00:17 UTC: train 3 canary at 24 h** (`e4ebc8cd8` on .122 since 00:17).
   - Measure with `prod_effect.py --treated 51.158.248.122 --at '2026-10-17 00:17' --hours 24` for fetch, warm, restore and create.
   - Collect `canary_counts.sh` on every host (`ssh … 'bash -s -- "2026-10-17 00:17"' < canary_counts.sh`).
   - Append one calibration row per PR in the build (trains 1+2+3; `hours: 24`).
   - Gate (ship.py applies it):
     - primary metric CI upper ≤ +2%;
     - secondary metric point ≤ +3% and CI upper ≤ +15%;
     - correctness ≤ the worst control host;
     - the canary build is still the prod head.
   - PASS → full roll of the prod head: `deploy-hosts.yml --ref prod --sha <head> environment=Production`, all hosts.
   - FAIL → no roll; investigate the failing metric.
2. **S3 key rotation, first after the fleet roll (SECURITY).** Every prod host and the CP hold an org-admin user API key (Administrators + Billing Administrators). The least-privilege replacement `platinum-prod-hosts-s3` (S3-only, project platinum-prod) is verified; its secret is only at `/etc/platinum/prod-hosts-s3.env` on the CI controller.
   - Steps: canary one host (swap via stdin, restart via deploy-hosts), watch 1 h, roll the fleet, then the CP via dotenvx, then revoke the old key after 24 h with 0 403s. Plan: `s3-key-rotation.md`.
   - A credential swap does not change performance, so it can sit between the fleet roll and the train 4 canary.
3. **After the fleet roll: promote main** (train 4: #1643 S3 hedge, #1649 cold-boot signal, #1651 restart claims, #1654 memory guard, #1656 start admission (flag off), #1657 stdin budget, #1648/#1650 CP halves) through staging, then prod.
   - Promote only when the exact SHA's Dev deploy is green and the smoke passes.
   - Then queue the release gate `release-prod-<sha7>` at priority -1.
   - When it is WIN or NEUTRAL with no gates, canary on .122.
   - #1657 (stdin) is CP-only: it goes live with the prod CP deploy. Re-measure prod 429s (171,989 per 7 days before, 99.3% stdin).
4. **Kernel 6.8.0-124 canary on .125** (plan: `kernel-upgrade-plan.md`). This is the root fix for the zombie and wedged VMs behind 220 silent cold boots per week and 141 timed-out commands.
   - Start only after the train 4 host canary has a clean 24 h, or exclude .125 from train 4's control set.
   - Rollback goes through the Scaleway rescue console. One-shot GRUB is not a rollback: /boot is on md RAID.
   - The host is back only once a create has been verified on it.
5. **Hugepages reclaim** (PR #1659 for new hosts) (8 GiB unused per host): set `vm.nr_hugepages=0` at runtime on the canary first, after it is verified unused.
6. **#1656 start admission:** flip `flags`/app_config on the canary only after the lane proof shows refusals going to ~0 with no state loss. Measure the canary's `/start` 503 share against the control hosts.
7. **#1673 free-page reporting** (flag, default off; twin rating at priority 0). On the lane, freed guest RAM leaves the snapshot: 5.6 GiB → 0.6 GiB, 2nd stop 10.1 → 0.75 s, remote resume 1,883 → 843 ms, 16/16 state checks. Rollout: flag on for the canary only, after train 4 (one change at a time). Measure stop and fetch DiD for 24 h, then the fleet.
8. **#1605 CH patch 0005:** blocked by the owner's guardrail. Not merged, not rolled.

Eval and bench meanwhile: the load plans run on the twin and the lane, and the Dev regression timer runs per deploy. The prod synthetic runs every 15 min (pulse) and hourly (journey).
