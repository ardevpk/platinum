# Load Lab: start any load, see what breaks, live

From the panel, a user:
1. picks a target, one or more load generators (a mix) and any set of user workflows / checks to run under that load;
2. presses Start;
3. watches live graphs of the load and the platform, plus a pass/fail board for every workflow and check, as it runs.

When the run ends it is saved and comparable with earlier runs.

Building blocks that already exist:
- `loadkit.py`: OpenLoop/ClosedLoop, Telemetry, Orgs, sweep.
- `aggressors.py`: C1–C20 as context managers.
- `checks_continuity.py`: victim workflows W1–W16 and grading.
- `checks_load_*.py`: the scenarios.

The Load Lab is a **runner + API on the bench CP** and **a page in the panel**.

## Safety rules (hard)

- **Targets:** `twin`, `lane` and `dev` (small scale) only. **Never `prod`**: the API rejects it, and the runner refuses it again.
- **Locks:** every run takes its lane's lock (`twin-run` / `lane-run`) with a bounded wait. It never preempts a rating, the suite or another run. A queued run shows as `waiting for <lock holder>`.
- **Duration:** capped at 30 min per run. The runner enforces it with SIGINT, then SIGKILL after 2 min, and the cleanup always runs.
- **Cleanup:** every sandbox is tagged `giga_run=<run id>` and swept at the end. Chaos faults (C15–C20) restore the environment in `finally`.
- **Intensity:** bounded per target (`scale`: small for Dev, normal for the twin, large for the lane). The API clamps it.
- **Auth:** a bearer token from `/etc/giga/loadlab.token` (mode 600) on the bench CP. The panel backend holds it and proxies; the browser never sees it. Requests are rate-limited, and every start/stop is written to an audit log (`/var/lib/giga/loadlab/audit.jsonl`).

## Run spec (what the panel POSTs)

```json
{
  "target": "lane",
  "duration_s": 600,
  "label": "resume storm + tenant flood vs terminal",
  "load": [
    {"gen": "C2", "intensity": 1.0},
    {"gen": "C6", "intensity": 0.5},
    {"gen": "mix", "rate_x": 2.0}
  ],
  "workflows": ["W1", "W5", "W6", "W7", "W8"],
  "checks": ["lifecycle.create_exec_delete", "exec.rtt"],
  "reps": 3,
  "warmup_s": 30
}
```

- **`load[].gen`:**
  - any aggressor `C1`–`C20` (CONTINUITY.md columns);
  - `mix`: the prod-mix open loop (L3), sized by `rate_x` × prod's average rate;
  - `scenario:<id>`: any `load.*` check run as a generator.

  Several generators run **at the same time**: that is how a mixed load is made.
- **`workflows`:** victims W1–W16, graded ✓ / ~ / ✗ against a no-load baseline measured in the same window. The baseline is skipped if one was measured on that target within the last 2 h.
- **`checks`:** any giga correctness check id, repeated in a loop while the load runs. Each pass or fail is timestamped.

## API (bench CP, `loadlab.py`, HTTP on :8090, bearer token)

| method | path | returns |
|---|---|---|
| GET | `/v1/catalog` | targets with their scale and lock; generators (id, name, what it does, intensity range); workflows (id, name, kind, gap budget); checks (id, category, cost) |
| POST | `/v1/runs` | body: run spec → `{id, state: "queued"}`. 400 if the spec is invalid or targets prod |
| GET | `/v1/runs?limit=50` | runs: id, label, target, state (`queued`/`waiting`/`warmup`/`running`/`cooldown`/`done`/`failed`/`stopped`), started, ended, summary |
| GET | `/v1/runs/{id}` | spec, state, lock holder if waiting, timestamps, summary (see Results) |
| GET | `/v1/runs/{id}/series?since=<ts>` | live time series since `ts`, 1 point per second (see Series), for polling every 2 s |
| GET | `/v1/runs/{id}/events?since=<ts>` | discrete events: workflow step done/failed, check pass/fail, shed bursts, fault injected/restored, phase changes |
| POST | `/v1/runs/{id}/stop` | graceful stop: SIGINT → cleanup |
| GET | `/v1/compare?a=<id>&b=<id>` | side-by-side summaries plus a per-metric delta |

### Series (one point per second)

```json
{"t": 1792200000,
 "load":   {"ops_s": 41.2, "by_op": {"create": 0.4, "start": 2.1, "exec": 30.5, "get": 8.2},
            "p50_ms": {"exec": 11, "start": 520}, "p99_ms": {"exec": 240, "start": 2100},
            "shed_s": {"429": 0.3, "503": 1.1}, "err_s": 0.0},
 "host":   {"<host>": {"cpu": 0.86, "mem_used": 0.71, "iowait": 0.12, "disk_busy": 0.4, "net_rx_mbs": 120, "net_tx_mbs": 30, "vms": 31}},
 "cp":     {"loop_lag_ms": 4, "rss_mb": 610, "db_conns": 18, "req_s": 55},
 "victims":{"W5": {"ok": true, "gap_ms": 120}, "W6": {"ok": true, "ttfb_p99_ms": 41}}}
```

### Results (run summary)

```json
{"grades": {"W1": "~", "W5": "✓", "W6": "✓", "W7": "✗", "W8": "✓"},
 "why":    {"W7": ["gap 1.6 s > 1 s budget at 12:03:41 (host cpu 0.99)"]},
 "checks": {"exec.rtt": {"pass": 41, "fail": 0}, "lifecycle.create_exec_delete": {"pass": 18, "fail": 2, "last_fail": "..."}},
 "load":   {"achieved_ops_s": 40.8, "p99_ms": {...}, "shed_pct": 2.7, "err_pct": 0.0},
 "peaks":  {"host_cpu": 0.99, "cp_loop_lag_ms": 38},
 "state_loss": 0, "leaked": 0}
```

## Storage

Each run lives under `/var/lib/giga/loadlab/<id>/`:
- `spec.json`, `status.json`;
- `series.jsonl`: one line per second, the shape above;
- `events.jsonl`, `summary.json`;
- `giga.jsonl`: raw result rows, so `giga.py report` works on a run.

## Panel page ("Load Lab" tab)

- **Builder:**
  - a target picker;
  - generators as add-able cards, each with an intensity slider, so several make a mix;
  - workflow and check multi-selects with the catalog descriptions;
  - duration and reps;
  - Start, which is disabled while the target lock is busy and shows the holder.
- **Live view:**
  - stacked time-series graphs, refreshed every 2 s:
    1. load: ops/s by op, sheds and errors;
    2. latency: p50/p99 per op;
    3. host: CPU, memory, iowait, disk and network per host;
    4. CP: event-loop lag and DB connections;
  - a workflow/check board, one row each, with a live status dot and a timeline strip of passes/fails and gaps;
  - an event log;
  - a Stop button.
- **Runs:** a history table with grades, and Compare for any two runs.
- **Presets:** one-click specs, e.g.:
  - "prod mix 2× + terminal/preview/log victims";
  - "resume storm vs everything";
  - "CP deploy under load";
  - "noisy neighbour vs interactive";
  - "the release continuity subset".
