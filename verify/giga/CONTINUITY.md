# Continuity: which user workflows stay uninterrupted under load

[LOAD.md](LOAD.md) measures the platform under load: throughput, sheds, cost. This file
asks the question a user asks: **while other tenants hammer the platform, does *my*
workflow keep working, and how much slower does it get?**

The answer is a matrix. Each row is a real workflow, run as a *victim* in its own org.
Each column is a *load condition* from LOAD.md, run as an *aggressor* in other orgs,
alongside the victim. Each cell is graded:

| grade | meaning |
|---|---|
| ✓ **uninterrupted** | every step correct; no step error; no gap above the workflow's gap budget; every step's latency ≤ its budget × the no-load baseline |
| ~ **degraded** | every step correct and nothing interrupted, but at least one step took longer than its latency budget |
| ✗ **interrupted** | any of: a step failed or returned a wrong result; a continuous workflow had a gap over its gap budget; state was lost (RAM, process, files, clock); the workflow could not start (shed past the client's retry budget) |
| — | not applicable (e.g. a fault that cannot reach the victim's host) |

A cell is never graded on one run. It needs ≥3 repetitions:
- ✗ if any repetition is interrupted;
- ~ if the median is degraded.

The evidence (step timings, gaps, error bodies) is kept per cell.

## Victim workflows

Each workflow is a sequence of real steps, each verified. **Continuous** workflows run
the whole time the aggressor runs and are sampled every 100 ms. Their gap budget is the
longest silence a user would tolerate before thinking it broke.

| id | workflow | steps (each verified) | kind | gap budget | latency budget |
|---|---|---|---|---|---|
| **W1** | agent quick session | create → exec → write file → run → serve on a port → expose → fetch through the edge → stop → start → fetch again | episodic | — | 1.5× per step |
| **W2** | coding session | create 2c/2 GB → pip install → start dev server → expose → stop → start → server still serving, same PID | episodic | — | 1.5× |
| **W3** | CI job | create → apt install git → clone → install deps → run 300 tests → pack artifact → download | episodic | — | 1.5× |
| **W4** | data job | upload 200 MB in parts → sha + gzip in guest → download → sha matches | episodic | — | 1.5× (MB/s ≥ 0.66× baseline) |
| **W5** | interactive terminal | PTY: type a line every 200 ms, the echo must come back; run `top` streaming | **continuous** | 1 s | echo p99 ≤ 2× |
| **W6** | live preview app | a guest web app answers 20 req/s through the edge; 4 WebSockets echo every 500 ms | **continuous** | 2 s (HTTP), 1 s (WS) | TTFB p99 ≤ 2× |
| **W7** | log stream | a process prints a numbered line every 50 ms; the client follows the stream and checks no number is missing or out of order | **continuous** | 1 s | — |
| **W8** | long-lived agent | a process holds 1 GB of state in RAM and ticks a counter. The box is stopped and resumed 3 times while the aggressor runs; the counter and the RAM sha survive every resume | episodic | — | resume ≤ 2× |
| **W9** | fork fan-out | parent with a 1 GB working set forks 5 children; each sees the parent's files and runs a job | episodic | — | 2× |
| **W10** | snapshot to template | snapshot a configured box → template → create 3 from it → each has the config | episodic | — | 2× |
| **W11** | docker in sandbox | dockerd up → `docker run` a small image → container output correct | episodic | — | 2× |
| **W12** | autostop and wake | box idles until autostop → a preview request wakes it → the process survives | episodic | — | wake ≤ 2× |
| **W13** | shared volume | two boxes mount one volume; one writes and the other reads it after commit/pull | episodic | — | 2× |
| **W14** | secrets over TLS | exec `curl https://echo` through the egress proxy with a secret binding; the header is injected, and TLS verifies | episodic | — | 2× |
| **W15** | compat SDKs | the real E2B and Daytona SDKs: create → run code → files → kill | episodic | — | 2× |
| **W16** | idle box stays idle | a stopped box is untouched for the whole run; afterwards it resumes with its state | episodic | — | resume ≤ 2× |

## Aggressor conditions (columns)

The aggressors come from LOAD.md, run in ≥4 other orgs.
- **Placement:**
  - *Same host*: the victim is pinned to the aggressor's host. This is the twin, and the worst case.
  - *Fleet*: placement decides. This is the 2-host load lane, where placement *should* protect the victim.
- **Intensity:** each aggressor runs at the level where LOAD.md shows it reaching the host's knee: storms at their burst size, floods at their limit.

| col | aggressor | from |
|---|---|---|
| C0 | none (baseline) | — |
| C1 | create storm | L2 |
| C2 | resume storm (remote + local) | L5 |
| C3 | stop storm (snapshot uploads) | L6 |
| C4 | fork storm | L11 |
| C5 | cold template wave | L20 |
| C6 | tenant flood at org limits | L8 |
| C7 | stream / stdin firehose | L7 |
| C8 | API read saturation | L9 |
| C9 | template build storm | L10 |
| C10 | network saturation | L12 |
| C11 | file I/O saturation | L13 |
| C12 | memory pressure up to the guard | L14 |
| C13 | disk pressure up to the guard | L15 |
| C14 | CPU noisy neighbour | L4 |
| C15 | host-agent restart | L17a |
| C16 | CP blue-green deploy | L17b |
| C17 | S3 latency / errors | L17d |
| C18 | DB latency | L17e |
| C19 | host↔CP link drop for 30 s | L17f |
| C20 | host-agent upgrade roll | L22 |

## Expected matrix (the contract)

What we promise, to be proven cell by cell.

- **Every cell must be ✓ or ~, except:**
  - C12 and C13 on the *same host*, where a victim whose own create is refused fast with a code counts as ✓;
  - C15–C19, where the per-cell rule in LOAD.md L17 applies: in-flight steps either complete or fail with a retryable code, and the workflow completes on retry.
- **No cell may ever lose state.** A W8 or W16 cell that loses RAM, the process or files is a **SEVERITY-1 ✗** regardless of column.
- **Continuous workflows W5, W6 and W7 under C16 (CP deploy) must be ✓.** A deploy that drops users' terminals, previews or streams is a release blocker.

## How it runs

- `checks_continuity.py`:
  - `continuity.matrix` runs a chosen subset of rows × columns, with ≥3 repetitions per cell.
  - `continuity.cell` runs one cell (a row, a column, the placement) for debugging.
- The victim and the aggressor start together. The aggressor warms up for 30 s, the victim then runs for the aggressor's duration, and both stop together.
- The no-load baseline (C0) for every workflow is measured in the same window. Budgets compare against it, not against yesterday.
- **Output:**
  - one row per cell: grade, reasons, step timings (victim), gap histogram (continuous), the aggressor's achieved intensity, and host/CP telemetry;
  - `giga.py report` renders the matrix;
  - the per-deploy diff flags any cell that got worse.
- **Where:**
  - twin (*same host*);
  - load lane (*same host* via pinning, and *fleet*);
  - Dev for a reduced matrix after every deploy: W1, W5, W6, W7, W8 × C0, C1, C2, C6 and C16 when a deploy happens.
- **Release gate:** a candidate that turns a ✓ or ~ cell into ✗ fails. The gated cells are W1, W5, W6, W7 and W8 × C1, C2, C3 and C6 on the twin.
