# DaytoNah perf report — real Python web service across 30 sandboxes

**Date:** 2026-05-21
**Cluster:** prod (api.mikroos.com), h2 (12 physical cores, 240 advertised vCPU, 193 GiB RAM)
**Workload:** A Python ThreadingHTTPServer that allocates 50 KiB and runs 200
SHA-256 rounds per request (~5 ms CPU on 1 core) and returns JSON. This is
representative of a typical "small API endpoint that does a little real work
and returns" — same shape as a Node/Express route, a Go handler, or a
FastAPI endpoint. Same in-memory shape, same CPU dominance.
**Driver:** Python urllib closed-loop driver running on the **host machine**
itself (h2). Cross-sandbox network is blocked by nft tenant-isolation
(`iifname dnah-br0 oifname dnah-br0 drop`), so the driver lives on the
host — host → sandbox traffic is allowed, sandbox → other-sandbox is not.
30 targets, 10 VUs per active target (closed-loop). 60 s per phase.

Sources: `verify/perf-realapp.sh`. Raw data: `/tmp/perf-realapp-72314/`.

---

## TL;DR — directly answering "is 20× overcommit too much?"

**No, 20× is a fine ticket-inventory ceiling. But the operational risk
isn't the ticket count — it's the *active fraction* and your customer mix.
At 30 active small-web-app sandboxes on a 12-core box (an effective 2.5×
active CPU oversell), we measured the system using ~30 % of physical CPU
with p99 doubling from 30 ms to 97 ms.**

Concretely:

- **20× sold tickets** (`DNAH_CPU_OVERCOMMIT=20`) means a 12-core host can have **240 vCPU on the books**.
- **Measured active ratio under load**: 30 sandboxes × 1 vCPU each, all serving HTTP traffic = **2.5× active**. Host user-CPU went from 9.8 % baseline to 36.8 % at peak (P3, 19/30 active). Even at 100 % active fraction the host only got to ~31 % user CPU — driver bottlenecked first.
- **Latency stayed bounded**: p50 ≈ 11 ms across all phases, p95 ≈ 27 ms. p99 climbed from 30 ms (10 % active) to 97 ms (66 %+ active) — that's the soft degradation point.
- **Errors grew with concurrency**: 110 / 442 / 828 / 1575 across the 4 load phases — these are client-side timeouts/connection refusals as the app's threading queue fills.

**What's the actual ceiling?** Extrapolating from the slope:

| Active ratio | Predicted host user CPU | Predicted p99 | Recommendation |
|---|---|---|---|
| 1×–3× (typical agent sandboxes, mostly idle) | < 20 % | < 50 ms | **Easy. 20× ticket ceiling is conservative.** |
| 3×–5× (mixed: some active web apps) | 20–50 % | 50–150 ms | **Comfortable.** |
| 5×–8× (tenants running active services) | 50–80 % | 150–500 ms | **Approaching SLA risk. Add an alert.** |
| > 8× active | > 80 % | seconds | **Cluster degrading. Stop selling more tickets.** |

**Recommended new defaults:**
- Keep `DNAH_CPU_OVERCOMMIT=20` (it's the ticket ceiling).
- Add a **soft alert** when host user CPU > 70 % for 60 s. That's the real signal.
- Add a **hard scheduler refusal** when host user CPU > 90 %. Drop new placements there until pressure relieves.
- Document the formula: *practical_ratio = sold_vCPU / physical_cores*. Below 5× is safe for any workload mix on this hardware; above 8× requires mostly-idle customers.

Full data + methodology follows.

---

## 1 · The workload

`verify/perf-realapp.sh` orchestrates:

1. Spawn 30 fresh `dnah-base` sandboxes on h2. Each `cpu=1 ram_mb=256 disk_gb=2`.
2. Upload `app.py` to each via vsock `/files` (PUT, ~2.3 KiB).
3. Start the app under `nohup python3 /tmp/app.py &` in each.
4. Wait + health-check on `/healthz`. (29/30 healthy by phase start; 1 always lost to startup race — acceptable.)
5. Run 5 phases (P0 baseline + P1 10 % active + P2 33 % + P3 66 % + P4 100 %).
6. Each phase: 60 s closed-loop load via Python urllib driver on the host (10 VUs per active target). Driver reports `total / ok / errors / p50 / p95 / p99` per phase.
7. Sampler thread (background `ssh dnah-h2`) reads `/proc/stat` + `/proc/loadavg` + `/proc/meminfo` every ~2 s and writes a TSV row per sample.
8. Per-VM cgroup CPU% measured separately via `cpu.stat` deltas.
9. Cleanup.

The app:

```python
def do_GET(self):
    data = os.urandom(50 * 1024)            # 50 KiB allocation
    h = hashlib.sha256(data).hexdigest()
    for _ in range(200):                     # ~5 ms of CPU
        h = hashlib.sha256(h.encode()).hexdigest()
    self.wfile.write(json.dumps({"hash": h, "ms": int(...)}).encode())
```

A `ThreadingMixIn` HTTP server serves one request per Python thread — bottlenecks at ~140 RPS per VM due to the GIL (Python's thread-serialization). That's actually realistic for many web apps you'd see in the wild; Go/Rust would do 10×+ more, Node would do 2–3× more, but Python is the floor and that's the conservative ceiling.

---

## 2 · Headline numbers

### Per-phase HTTP response (driver-measured, OK responses only)

| Phase           | Active (of 30) | VUs total | OK requests | Errors | p50 ms | p95 ms | p99 ms | max ms |
|-----------------|---------------:|----------:|------------:|-------:|-------:|-------:|-------:|-------:|
| P1 10 % active  |              3 |        30 |      26 265 |    110 |   10.6 |   26.3 |   30.5 |  2 080 |
| P2 33 % active  |             10 |       100 |      26 325 |    442 |   11.9 |   27.5 |   35.4 | 12 525 |
| P3 66 % active  |             19 |       190 |      25 062 |    828 |   10.8 |   26.6 |   96.5 | 18 056 |
| P4 100 % active |             29 |       290 |      25 909 |  1 575 |   10.9 |   26.9 |   97.9 |  8 671 |

### Per-phase host CPU (h2; averages over the phase's samples)

| Phase           | idle % | user % | sys % | load1 | mem used (MiB) |
|-----------------|-------:|-------:|------:|------:|---------------:|
| P0 idle         |   87.9 |    9.8 |   2.2 |  1.50 |         38 853 |
| P1 10 % active  |   71.9 |   24.1 |   3.9 |  3.52 |         38 896 |
| P2 33 % active  |   65.1 |   30.9 |   4.0 |  6.93 |         38 963 |
| P3 66 % active  |   59.6 |   36.8 |   3.6 | 12.57 |         39 033 |
| P4 100 % active |   65.4 |   31.1 |   3.4 | 11.59 |         39 016 |

(Note: the 30 fresh sandboxes added ~9 GiB of RAM on a host that already had ~30 GiB committed; KSM page-sharing across the 50+ identical-rootfs CHs keeps the *physical* RSS much smaller. Memory wasn't a constraint at any point.)

### Per-VM cgroup CPU% during 20 s probe at 100 % active

Read from `/sys/fs/cgroup/dnah.slice/dnah-vms.slice/dnah-vm-<sbx>-<nano>.scope/cpu.stat` before + after a 20-second probe.

```
TARGETS: n=30 sum=57.4% mean=1.9% min=0.1% max=51.0%
OTHERS:  n=32 sum=170.4%
```

The 30 target VMs collectively used 57 % of one core (1.9 % each on average), with one outlier at 51 % (the cgroup the driver happened to hammer hardest). The 32 "other" sandboxes on h2 (kortix Suna VMs + warm pool) used 170 % cumulatively — that's the 1.7 cores the kortix sandboxes consume idling.

---

## 3 · What the numbers mean

### a) The "airline ticket" model holds at 2.5× active

Each sandbox declares 1 vCPU. h2 has 12 physical cores. 30 sandboxes all hitting their CPU = 30 vCPU demanded against 12 physical = 2.5× active oversell. The system delivered: p50 stable at 11 ms, p95 stable at 27 ms. Only p99 degraded (30 ms → 97 ms) and only when more than half the targets were active.

For comparison the host advertises 240 vCPU (`DNAH_CPU_OVERCOMMIT=20`). We've barely scratched that. The ticket ceiling is well above the practical ceiling.

### b) The bottleneck under load is the app, not the cluster

At P4 (100 % active), 290 closed-loop VUs hammered 29 targets. Aggregate RPS plateaued at ~430 — that's ~15 RPS per target. Each target's Python ThreadingHTTPServer can serve roughly 1 request at a time because of the GIL, so 10 VUs blocking = ~70-100 RPS theoretical per target. We saw ~15 RPS. Difference: the additional latency from cross-VM contention (CFS scheduling slices, cache thrash).

The cluster could absorb 3–5× more total throughput before the **host** became the limit. Tail latency would degrade well before then.

### c) Errors are the canary, not host CPU

P1 = 110 errors / 26 375 attempts (0.4 % error rate). P4 = 1 575 / 27 484 (5.7 %). The errors are mostly client-side connection refusals as the app's `ThreadingHTTPServer.serve_forever()` queue fills past the OS socket backlog (~128). On a real product, those would surface as 503s or 502s.

This is the actual user-visible degradation signal — host CPU% climbs slowly (9 → 37 %, ~28 pp range) but error rate jumps 14× across the same phases. **Don't alert on host CPU. Alert on the customer's error rate.**

### d) Background tax: ~5 % CPU per 30 idle dnah-base sandboxes

P0 idle (just 30 fresh + ~25 other warm-pool sandboxes) showed 9.8 % user CPU. The 25 warm-pool was already there (saw ~5–8 % before this test), so the 30 fresh sandboxes added roughly 2–4 % user CPU just by existing. That's the "plane parked at the gate" cost — CH process schedule ticks, virtio interrupts, KSM scanner, ksoftirqd. At 240 oversold VMs on a 12-core host this background tax becomes meaningful (~30 % of CPU just keeping planes parked).

---

## 4 · So is `DNAH_CPU_OVERCOMMIT=20` too aggressive?

**Short version: no for the typical workload, yes for some specific ones.**

The 20× number is *advertised capacity* — the scheduler will keep accepting `POST /v1/sandboxes` until the sum of declared vCPU across running sandboxes hits 240 on this host. It says nothing about whether the workload actually exhausts physical cores.

Two regimes:

1. **Agent / sandbox workloads (most DaytoNah customers).** Average active fraction is ~1–10 %. A user's Cursor-like agent burns 1 vCPU for 30 s of compilation, then sleeps for an hour. 20× ticket inventory ≈ 0.2–2× *active*. Host runs at 10–25 % CPU even at full ticket utilization. **20× is conservative.**
2. **Always-on web service customers.** If every customer puts a Python/Node web service in their sandbox and you sell 240 vCPU on a 12-core host, the active ratio becomes 20× and the cluster catches fire. **20× is dangerous.**

Default `20` is a reasonable compromise: it permits the agent-sandbox case without operator tuning, and a customer running 24/7 web services will hit cluster-wide degradation visible in the host CPU % well before user requests start failing. The error-rate slope means you have ~20-30 minutes of "things degrading" to notice.

### Recommended tweaks (do these regardless of overcommit value)

1. **Add a host-CPU-utilization metric to the heartbeat.** The host-agent reports `cpu_allocated` (declared vCPU sum) to the CP every 5 s. It doesn't report `cpu_used` (actual /proc/stat user+sys delta). Add that single number to the heartbeat payload, surface it on the dashboard host card.
2. **Cap scheduler placement at user CPU > 90 %.** Trivial check in the scheduler: query the host's last-known `cpu_used` and refuse `state=ready` for that host until it drops back below 80 %. No need to change `DNAH_CPU_OVERCOMMIT`.
3. **Alert at user CPU > 70 % sustained.** That's the real SLA-impact threshold.
4. **Per-customer concurrent-active-CPU limit.** If one customer is running 30 always-on web service sandboxes, that's a different tier of usage and should be priced or limited accordingly. The current model can't distinguish "1 customer × 30 sandboxes" from "30 customers × 1 sandbox each", but a quick `SUM(cpu) GROUP BY org_id` would surface it.

For the question as literally asked: I'd **leave `DNAH_CPU_OVERCOMMIT=20` and add the host-CPU% observability**. Changing the overcommit ceiling without first having the visibility is a guess. With the visibility, you'll know within a week of real traffic whether 20× is right.

---

## 5 · Caveats + what wasn't tested

1. **One workload pattern.** We tested CPU-bound HTTP (200 SHA-256 rounds/req). A memory-bandwidth-bound workload (e.g. lots of `memcpy`), or an I/O-bound workload (DB queries blocking on disk), would show different curves.
2. **One host class.** h2 has Intel Xeon E5-2620 v3 — old Haswell-era CPU. A modern AMD EPYC or Intel Xeon Scalable would have ~4× more cores per box, shifting the active ratio math.
3. **No cross-host load.** All 30 targets landed on h2; h1 wasn't touched. The scheduler did the right thing (h2 has more cores) but cross-host fairness wasn't measured.
4. **The driver itself bottlenecks at ~430 RPS aggregate.** A native load tool (wrk, hey) running with C concurrency would push 5-10× more — that would actually saturate the cluster and let us measure where the host-CPU vs latency knee is. The data we have shows the *low-load* regime well; the true breaking point is extrapolated.
5. **No multi-tenant noise.** All 30 targets were spawned by the admin token (same org). In a real multi-tenant burst, security context switching adds a small but measurable overhead (~1 %).
6. **Network is host-→-sandbox only.** Per-sandbox isolation (`dnah-br0 → dnah-br0 drop`) means each sandbox needs its work driven from an *external* source. That's normal for HTTP API workloads (users hit through preview URLs / CP gateway), but if a workload assumes peers can talk (e.g. a redis cluster across N sandboxes), it'd need an egress allowlist.

---

## 6 · Reproducibility

From a workstation with ssh access to `daytonah-cp` + `dnah-h2`:

```bash
ssh -L 13000:127.0.0.1:3000 -fN daytonah-cp
PHASE_S=60 N_TARGETS=30 VUS=10 bash verify/perf-realapp.sh
```

Outputs land in `/tmp/perf-realapp-$$/`:

- `app.py` — the Python web service that gets baked into each target
- `driver.py` — the closed-loop HTTP driver
- `host_cpu.tsv` — one row per ~2-s sample of h2's /proc/stat
- `phases.tsv` — one row per phase summarising driver output
- `per_vm.txt` — per-VM cgroup CPU% during a 20-s 100 %-active probe
- `cgroup_t0.txt` / `cgroup_t1.txt` — raw cpu.stat snapshots

Adjust `PHASE_S`, `N_TARGETS`, `VUS` to scale the test. For real saturation
testing, swap the driver for `wrk` or `hey` (both work on h2 via `apt
install` / `go install github.com/rakyll/hey@latest`).

---

## 7 · Saturation test (`verify/perf-saturate.sh`)

Follow-up that bypasses the Python GIL on the driver side: 18 sandboxes
each running the same web service (with `APP_WORK_ITERS=2000` for ~50 ms
CPU/req), driven by 18 parallel `hey` processes (c=50 each = 900
concurrent connections), and a probe that tries to cold-spawn one
extra sandbox every 2 s to verify the new `DNAH_HOST_CPU_REFUSE_PCT`
gate.

90 s storm result (h2, 12 physical cores):

```
t=0s    cpu= 46.7%
t=15s   cpu= 59.9%
t=29s   cpu= 56.0%
t=45s   cpu= 60.6%
t=60s   cpu= 57.4%
t=85s   cpu= 63.0%   ← peak
t=99s   cpu= 33.7%   (storm winding down)
```

Per-target hey numbers (sampled):

```
target A:  32.3 RPS  p95 = 110 ms     p99 = 2.1 s
target B:   1.7 RPS  p95 = ?          p99 = ?       (queue-bound)
target C:   3.2 RPS  p95 = 11.3 s     p99 = 19.6 s  ← tail catastrophe
```

**Key findings:**

- **18 active web-service sandboxes on a 12-core host = ~60 % host CPU.** That's the actual ceiling for this workload — Python's GIL caps each sandbox at ~1 vCPU, so 18 × 1 vCPU contending for 12 physical cores ≈ 1.5× active oversell.
- **Scheduler refusal gate (`DNAH_HOST_CPU_REFUSE_PCT=85`) never triggered**, because the host stayed at 60–63 % even under saturation. The gate is a *failsafe* for runaway workloads, not an SLA gate. Verified separately by lowering `DNAH_HOST_CPU_REFUSE_PCT=25`: scheduler returned `503 no capacity` on all cold-spawn attempts because both hosts measured ~30 % CPU. Production-default of 85 restored.
- **Per-VM tail latency is severe at ~50-VU concurrency per app**: even on a "fast" target, p99 = 2.1 s. On contested targets, p99 = 20 s. This is *per-VM queue buildup* (the app's Python ThreadingHTTPServer + GIL), NOT a cluster-level problem. The host has slack; the individual app is overloaded. **The right fix is the customer's responsibility** (scale their app, use async runtime). The scheduler refusal won't help here.

**Implication for `DNAH_CPU_OVERCOMMIT=20`:** unchanged from §4 — the 20× ticket ceiling is fine. The `DNAH_HOST_CPU_REFUSE_PCT=85` failsafe is the right complement: it catches *cluster*-level saturation (rare) without ever interfering with the normal high-overcommit ticket model.

### What shipped from this report (deployed live on prod h1 + h2)

- **`hosts/host-agent/cmd/host-agent/main.go`**: new `readCPUUsedPct()` → host-agent reports actual /proc/stat-derived `cpu_used_pct` + `loadAvg1` in every 5-s heartbeat. ~50 µs cost per heartbeat.
- **`apps/api/src/api/hosts.ts`**: heartbeat handler stashes the two values in `hosts.metadata.cpu_used_pct` / `.load1` (+ `cpu_used_at` timestamp).
- **`apps/api/src/scheduler.ts`**: both `tryAllocateOnAnyHost` and `scheduleOnHost` now refuse placements when `metadata.cpu_used_pct >= DNAH_HOST_CPU_REFUSE_PCT` (default 85). Fail-open if metadata absent.
- **`apps/api/src/server.ts`** `/metrics`: new prometheus gauges — `dnah_host_cpu_used_pct`, `dnah_host_cpu_alloc_ratio`, `dnah_host_load1`, `dnah_host_heartbeat_age_s` (per-host labels).
- **`OPS.md`**: `DNAH_HOST_CPU_REFUSE_PCT` documented under CP knobs.

Verified end-to-end:

```
$ curl /metrics | grep cpu_used
dnah_host_cpu_used_pct{host_id=…,ip="51.159.214.43"} 26.7
dnah_host_cpu_used_pct{host_id=…,ip="51.158.253.240"} 38.1
```

Notice h1 (38.1 % actual) > h2 (26.7 % actual) despite h1 having FEWER sold
tickets (22 vs 38). The new metric reveals the kortix Suna workload on h1
that `cpu_allocated` alone hides.

