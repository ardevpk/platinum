# giga eval deployment (bench CP 78.232.61.137)

| unit | when | what |
|---|---|---|
| `giga-prod.timer` | every 15 min (`*:02/15`) | `run.sh prod`: 4 light checks against api.platinum.dev, 4 sandboxes, dedicated key `giga-eval synthetic` (Kortix-owned workspace; scopes sandboxes:read,write + templates:read; `/etc/giga/prod.key`, mode 600) |
| `giga-bench.timer` | 01/07/13/19:05 UTC | `run.sh bench`: every check, all cost classes, under `/run/bench-twin.lock` (waits up to 30 min, else skips). `rate.py` reserves these slots. |

- **Code:** `/opt/giga` = `verify/giga` from `gh/feat/giga-eval` (`research_notes/autoeng-loop/giga-sync.sh`), plus `/opt/giga/targets.json` (not in git).
- **Results:** `/var/lib/giga/results.jsonl`. `giga.py summary` writes `/var/lib/giga/summary.json` and copies it to `/var/lib/bench-suite/giga-summary.json`, which `bench-suite-http` serves on :8080. The panel's GIGA EVAL card and `pae status` read it.
- **Alerts:** `alert.py` (installed as `/opt/giga/alert.py`). A prod correctness check failing in two consecutive runs raises a Better Stack event (the same DSN prod's alert-cron raises into, `/etc/giga/alert.dsn`, mode 600), re-raised every 6 h. It always writes `/var/lib/giga/watch.txt`, served as `:8080/giga-watch.txt`.
- **Release gate:** `rate.py` runs `giga.py run --target bench --only correctness --cost light,heavy` once per arm inside every rating. `evalspec` FAILs a candidate that breaks a check the baseline passes; a check failing on both arms is recorded as pre-existing.
