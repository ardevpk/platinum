# Billing, overcommit, and contingency — production posture

> Source of truth for "how does DaytoNah actually charge for + capacity-plan + degrade-gracefully", with deltas vs. E2B / Modal / Daytona / Fly Machines / AWS Lambda / Cloudflare Workers.
>
> Updated against `apps/api/src/billing.ts`, `apps/api/src/scheduler.ts`,
> `hosts/host-agent/cmd/host-agent/cgroup.go`, `apps/api/src/reconciler.ts`,
> `apps/api/src/api/templates.ts` at writing.

---

## 0. TL;DR

| Dimension | DaytoNah today | Industry baseline | Gap |
|---|---|---|---|
| **Billing unit** | cpu-second + ram-MB-second + storage-GB-hour | same shape as Modal / Fly | ✅ |
| **Sample period** | 60 s rollup | 1 s (Lambda) – 60 s (Modal) | ✅ |
| **Per-sandbox transparency** | `GET /v1/billing/usage` rolls up org-wide | per-sandbox + per-deployment dashboards (Modal/E2B) | ⚠ no per-sbx breakdown |
| **CPU overcommit** | 20× by default (env-tunable) | 4× (AWS T-series) – 16× (Fly shared) | ⚠ documented but no SLO model |
| **RAM overcommit** | 0× (hard cap, with snapshot writeback slack) | typically 0× | ✅ |
| **Disk overcommit** | 0× tracked, but sparse + reflink → effective ~3-10× | sparse + thin-provisioned everywhere | ⚠ untracked, no over-allocate alarm |
| **Org quotas** | template count (10), template size (8 GiB) | spawn rate + concurrent sandbox + aggregate CPU/RAM | ❌ missing |
| **Host loss → recovery** | archive → S3 → cross-host unarchive (manual + auto) | replica + restore (Fly Machines), region failover | ⚠ no auto cross-host on host-lost |
| **OOM safety** | per-VM cgroup `MemoryMax = ram_mb + max(256, ram_mb/16)` | per-VM cgroup or per-process | ✅ |
| **Soft-degradation on overload** | scheduler 503; reconciler reclaims leaked cap every 10 s | rate-limit + queue + visible backpressure | ⚠ no admission-control queue |

---

## 1. The billing model, end to end

### 1.1 Units

Three orthogonal sample classes, all in **micros** (= `$0.000001`). Stored in
`billing_events` as `(event_type, size_class, quantity, unit_price_micros, ts)`.

| Class | Unit | DaytoNah price | $/hr-equivalent |
|---|---|---:|---:|
| `sandbox.uptime` · `cpu` | quantity = seconds × cpu | **10 micros / cpu-second** | **$0.036 / cpu-hour** |
| `sandbox.uptime` · `ram_mb` | quantity = seconds × ram_mb / 10, price 1 micro (scaled to fit bigint) | **1 micro / 10 MB-seconds = 0.1 micro / MB-sec** | **$0.000360 / MB-hour ≈ $0.369 / GB-hour** |
| `storage.gb_hour` | quantity = gb × hours | **200 micros / GB-hour** | **$0.0002 / GB-hour** |

> ⚠ **RAM pricing is hot.** $0.369/GB-hour is ~50× Fly's $0.0079/GB-hour and ~3× Modal's $0.000023/sec ≈ $0.083/GB-hour. Likely a placeholder during trial — needs a calibrated rate before public-launch (see §6).

### 1.2 When events fire

| Trigger | Fires from | Event | Notes |
|---|---|---|---|
| Sandbox materialised | `apps/api/src/api/sandboxes.ts` (`emitCreate`) | one `sandbox.create` row with size class + ts | zero-priced — just a marker for "uptime starts here" |
| Sandbox running, every 60 s | `apps/api/src/billing.ts::sampleUptime` (loops, `Bun.sleep(60_000)`) | two `sandbox.uptime` rows per sandbox (cpu + ram_mb), each `quantity = 60 × cpu` and `60 × ram_mb / 10` | excludes pool VMs via `metadata->>'pool' IS DISTINCT FROM 'true'` |
| Sandbox deleted | `emitDelete` | one final `sandbox.uptime` fragment flushing residual seconds since last sample | computes elapsed since the last `sandbox.uptime` or `sandbox.create`, whichever is later |
| Volume / snapshot storage | — | **not currently sampled** — code comment promises `storage.gb_hour` but no caller emits it | gap, see §6 |

### 1.3 Transparency surface

- `GET /v1/billing/usage` (auth required) — org rollup grouped by `event_type, size_class`. Default window: 30 days. Returns:

  ```json
  {
    "since": "2026-04-20T00:00:00Z",
    "by_event": {
      "sandbox.uptime/cpu":     { "units": 12345, "micros": 123450, "rows": 207 },
      "sandbox.uptime/ram_mb":  { "units": 6291456, "micros": 6291456, "rows": 207 }
    },
    "total_micros": 6414906,
    "total_usd":   6.41
  }
  ```

- `GET /internal/admin/billing.json?hours=24` (super-admin) — per-org rollup last 24 h.

**Gaps for prod-ready transparency:**

1. **No per-sandbox breakdown.** A user can't see "which of my 30 sandboxes spent the most". Modal + E2B both ship this.
2. **No real-time meter.** The sampler is 60 s; a user querying `/usage` for the current minute sees nothing until the next tick.
3. **No projected-cost-by-current-rate.** Cube / Fly dashboards show "you're running at $0.12/hr right now". DaytoNah only shows trailing totals.
4. **No invoice / cycle boundary.** No notion of "this month's bill" — just a rolling window.
5. **Webhook for `org.billing.threshold_crossed`** is not implemented. The hooks table has the slot but no event type emits.
6. **No quota cap.** Free-tier orgs can rack up unlimited spend until the operator notices.

---

## 2. Overcommit + overprovisioning

### 2.1 The three resource dimensions

| Resource | DaytoNah accounting | Reality | Ratio |
|---|---|---|---|
| **CPU** | `cpu_total` reported as `processors × DNAH_CPU_OVERCOMMIT` (default **20×**) — see `hosts/host-agent/cmd/host-agent/main.go:hostCapacity` | Scheduler bookkeeping `(cpu_total - cpu_allocated) >= req.cpu` is logical, not physical | **20:1** logical:physical by default |
| **RAM** | `ram_total_mb` = MemTotal from `/proc/meminfo`. NOT overcommitted | Each VM gets `MemoryMax = ram_mb + max(256, ram_mb/16)` cgroup cap | **1:1** — guaranteed |
| **Disk** | `disk_total_gb` = df of `/var/dnah/data`. `disk_allocated_gb` is sum of declared `disk_gb`. Backing files are SPARSE + REFLINK on XFS | Real usage typically 30-70 % of declared (image deltas only) | **untracked**, effective ~2-5:1 |
| **GPU** | hard count; not overcommittable (VFIO passthrough is exclusive) | hard count | **1:1** |

### 2.2 Why 20× CPU is fine — most of the time

Sandbox workloads are bursty by design: an LLM-agent sandbox is idle 99 % of the
time waiting on user/network/API replies. The single-core idle steady state for a
typical Suna VM is < 2 % of one vCPU. At 20× overcommit a 6-core host advertises
120 vCPUs; if each VM idles at 0.05 of a core, 120 VMs consume 6 cores even with
all of them running. The kernel CFS scheduler + per-VM `CPUWeight` (= `cpu × 100`)
fairly time-slices when bursts collide.

**Where 20× breaks:**

- One tenant runs a CPU-heavy workload (model inference on CPU, video encode).
  Their `CPUWeight` is the same as everyone else's, so they'll get their fair
  slice — but per-VM aggregate stalls to 1/N of one core. The user sees their
  exec take 20× wall-time.
- The whole host gets a synchronized burst (e.g. cron at the top of the hour
  in many VMs). Stall propagates.

**Industry comparison:**

| Provider | CPU overcommit ratio | Notes |
|---|---|---|
| Fly Machines (shared) | ~8:1 on `shared-cpu-Nx` instances | named the same way (`shared-cpu-1x`, …) |
| AWS Fargate | 1:1 (dedicated vCPU) | premium price |
| AWS Lambda | ~1:1 logical (vCPU scales with memory) | billed per ms |
| Modal | 4-8× per cluster typical (containers, not microVMs) | uses fair-share like us |
| Heroku Standard | 4:1 on Standard-1X dynos | named tiers indicate the share |
| Linode/DigitalOcean shared CPU | 4-8:1 | "shared" vs "dedicated" instance class |

**Recommendation:** keep 20× as the dev/trial default, but expose a per-host
override via DB column (`hosts.cpu_overcommit_factor`) so an operator can
configure per-host ratios for premium tenants on premium hardware. Also tier
the SLO:
- `oversubscribed` — 20× CPU, $0.036/cpu-hr (today's price)
- `guaranteed`     —  1× CPU, $0.10-0.15/cpu-hr (matches AWS Fargate-class)

### 2.3 RAM is hard-capped — and we recently learned why slack matters

The cgroup memory limit per VM is:

```
MemoryMax  = ram_mb + max(256 MiB, ram_mb/16)
MemoryHigh = MemoryMax - 64 MiB
```

This was bumped from a flat 128 MiB slack after observing 9 OOM-kills/day on h2
during 8 GiB kortix snapshots — the snapshot path dirties its destination file
as fast as the disk can absorb it and that writeback is charged to the VM's
scope. See `hosts/host-agent/cmd/host-agent/cgroup.go` for the rationale.

**Industry posture:** every microVM platform (Firecracker / Cloud Hypervisor /
Kata Containers) hard-caps memory per VM. Overcommitting RAM via memory
ballooning + zswap exists (Modal probably does this in containers) but adds
complexity AND a soft-OOM path that's hard to reason about. Sticking with
hard caps + generous slack is the right trade-off.

### 2.4 Disk is silently overcommitted

`disk_allocated_gb` is `SUM(sandboxes.disk_gb)`. But the backing files are
sparse — a 4 GiB sandbox that has written 500 MiB of deltas to its rootfs uses
500 MiB on the host. Reflinks compound this: every kortix VM cloned from the
same warm-base shares pages until the guest writes them.

**Operational risk:** if every sandbox suddenly writes its full declared disk,
the host runs out. There's no monitor for "physical free disk vs allocated
disk". Recommendation: add a reconciler check that compares
`df --total /var/dnah/data` vs `SUM(disk_gb)` and flags hosts where physical free
< 20 % of logical free.

### 2.5 KSM is the secret weapon

The host-agent enables KSM (Kernel Same-page Merging) aggressively
(`pages_to_scan=2000, sleep=20ms` per `ksm.go`). Snapshot-restored clones share
the entire snapshot's memory image via MAP_PRIVATE; KSM dedupes the residue.
Measured: ~10 MiB resident overhead per clone vs naive 256 MiB at default
settings. This is what makes a host with 60 GiB physical RAM serve dozens of
nominally-256-MiB sandboxes without thrashing.

Industry: nobody else does this for sandbox clouds — Modal can't because
they're containers (no MAP_PRIVATE on a shared image); E2B / Daytona don't ship
it in default config. Real moat.

---

## 3. Industry pricing comparison

All prices normalized to **$/hour** for a 1 vCPU, 1 GiB RAM, 10 GiB disk
sandbox running 24 × 7.

| Provider | CPU $/hr | RAM $/GB-hr | Storage $/GB-hr | Sandbox $/hr | Source |
|---|---:|---:|---:|---:|---|
| **DaytoNah today** | $0.036 | $0.369 | $0.0002 | **$0.405** | `apps/api/src/billing.ts::PRICE` |
| E2B (E2 spec) | $0.014 (per 2 vCPU sec) → $0.025 | included | included | $0.025/hr (1 vCPU equivalent) | e2b.dev/pricing |
| Modal | $0.0000125/sec/vCPU = $0.045 | $0.0000023/sec/GB = $0.0083 | $0.0001/GB-hr | **$0.054** | modal.com/pricing |
| Fly Machines (shared-cpu-1x) | $0.0079 (shared CPU, baseline) | $0.0083 ($0.0000023/sec/GB) | $0.00019/GB-hr | **$0.0164** | fly.io/docs/about/pricing/ |
| AWS Fargate Spot | $0.012 | $0.0013 (per GB-hr, on-demand $0.0044) | $0.10/GB-mo = $0.000137 | **$0.0135** | aws.amazon.com/fargate/pricing/ |
| Cloudflare Workers (KV-style) | $0.30 / 1M req + $0.000005/CPU-ms | N/A | N/A | N/A (per-req) | cloudflare.com/plans/developer-platform/ |
| Daytona (managed) | not published openly; reportedly ~$0.10/vCPU-hr + RAM | ~$0.005-0.015 | included | **~$0.105** | daytona.io |

### 3.1 Where DaytoNah's pricing is off

The CPU rate ($0.036/hr) is in-line with Modal/E2B at the cheap end. The **RAM
rate ($0.369/GB-hr) is the outlier** — almost 50× Fly's rate. This was set in
the early commit as a placeholder and never recalibrated.

A 4-CPU / 8 GiB kortix-computer sandbox running 1 hour costs at current
pricing:

- CPU: `4 × $0.036 = $0.144`
- RAM: `8 × $0.369 = $2.952`
- Storage: `4 GiB × $0.0002 = $0.0008`
- **Total: $3.10/hr**

For comparison Modal would charge ~$0.246/hr, Fly ~$0.10/hr. We're 12-30×
above market.

**Recommendation:** drop RAM to **$0.005-0.010/GB-hr** (matches Modal). New
kortix-sandbox price becomes ~$0.18-0.22/hr. Still healthy margin vs Modal,
much closer to market.

### 3.2 Pricing models worth stealing

- **Modal** offers a **"flex" tier** that's 30 % cheaper but the VM can be
  preempted on capacity pressure. We could ship the same with auto-archive
  on preempt (we already have S3 archive + cross-host restore).
- **Fly** has **"auto-stop / auto-start"** — sandbox is free when idle (just
  storage), wakes on inbound traffic. We have this lifecycle already
  (`auto_stop_minutes` on ephemeral), but DON'T discount during the stopped
  period — should add a separate `sandbox.archived_storage` event class.
- **Cloudflare Workers** ships a **per-request meter** so users see exactly
  what every request cost. Worth porting to our `/exec` + `/files` paths.

---

## 4. Contingency planning — what happens when things go wrong

### 4.1 Failure mode matrix

| Failure | Detection | Current response | Time to recovery | Gap |
|---|---|---|---:|---|
| Single CH dies (panic / OOM / kill -9) | `watchCHExit` in host-agent | publish `state=failed-start` + release cap | < 100 ms | none |
| Sandbox stuck `provisioning` > 5 min | reconciler step 1 | flip to `failed-start`, release cap | ≤ 10 s (next cycle) | none |
| Sandbox `running` but invm-agent unreachable | reconciler phantom-ping (every 5th cycle = 50 s for users; every cycle for pool) | 3 consecutive misses → flip to `failed-start` + `deleted_at = NOW()` | ~150 s for user VMs | could be faster with per-sandbox SLA tiers |
| Host loses heartbeat > 5 min | reconciler step 0 | set `hosts.state = 'lost'`, scheduler skips | 5 min + 10 s | sandboxes on lost host stay `running` until phantom-ping reclaims them — slow |
| Host hardware dies completely | none auto | sandboxes on host stay `running` forever; user must manually delete or migrate | **never** | ❌ no cross-host failover for non-archived sandboxes |
| Postgres unreachable | CP returns 503; host-agent retries; pool monitor logs `queued=` | unbounded retry; nothing is dropped (the queue is the DB itself) | when PG recovers | could add a circuit breaker on `pool.queue > 50` |
| S3 archive upload fails | host-agent emits `errorMessage` on `host_commands` | command marked `failed`; reconciler retries on `maxAttempts` | 3 attempts × backoff | none — handled |
| Disk fills on a sandbox host | nothing direct | new spawns 503 from scheduler; sandboxes start hitting ENOSPC inside the guest | depends on operator | ❌ no proactive disk monitor |
| OOM in cgroup (snapshot writeback) | kernel `oom_killer` + host-agent `watchCHExit` | publish failed-start, release cap | fast | recently fixed: cgroup slack now `max(256, ram_mb/16)` |
| KSM disabled (host misconfig) | nothing | physical RAM consumption skyrockets; eventually host OOM | none | ⚠ should alert at register time |

### 4.2 What's missing for "prod-ready"

1. **Cross-host auto-failover for `running` sandboxes on a lost host.**
   Currently the only recovery is manual: an admin notices the lost host,
   triggers `sandbox.migrate` (which fetches the archive from S3 onto a new
   host and restores). For a sandbox without an S3 archive (no `backupS3Key`),
   there's no recovery — it just stays "running" in DB while the host is gone.
   Fix: every running sandbox with `auto_archive_days > 0` should have a
   recent S3 backup that the reconciler can use to migrate after `hosts.state =
   'lost' > 10 min`.

2. **Admission control queue.** When cap is full, scheduler 503s. There's no
   queue, no "wait 30s for capacity". A burst from one tenant can starve
   everyone else. Fix: per-org token bucket + a per-host queue with a hard cap
   (drops with 429 + Retry-After). E2B and Modal both ship this.

3. **Per-host disk-fill guardrail.** As above — scan physical free vs logical
   allocated; refuse new spawns above 85 % physical.

4. **Cost-spike alarm per org.** Webhook on `org.billing.threshold_crossed`
   when monthly micros exceed a configurable budget. Same wire as the existing
   webhooks subsystem.

5. **Scheduled drain / maintenance window.** `POST
   /internal/hosts/:id/state {state: 'draining'}` exists, but there's no
   automation that triggers "drain h2 on maintenance day, migrate all sbx to
   other hosts, then take h2 down". Daytona ships this.

6. **Host-level CPU/RAM/IO pressure metrics.** Scheduler picks by absolute
   free RAM (weighted random). Doesn't consider actual load (load1, iowait).
   A host with all VMs CPU-bursting at the same time should be deprioritized
   even if it has free CPU on paper. Fix: heartbeat carries load1 + iowait%,
   scheduler weighting includes a penalty above thresholds.

7. **Graceful shutdown of the CP.** Today a `systemctl restart
   daytonah-control-plane` kicks every in-flight `await waitForCommand` —
   the host-agent's command completes but the API returns 502. Fix: trap
   SIGTERM, refuse new requests, drain in-flight (or wait up to 30 s), exit.

---

## 5. Where the bookkeeping leaks

Audit findings against the live cluster:

- **`failed-start` pool VMs accumulate.** Was 2 000 rows on prod after 2 days
  before the warm-pool GC was added (`apps/api/src/warmPool.ts`). Now hard-
  deleted past 1 h.
- **`host_commands` ghost rows.** Soft-deleted sandboxes leave their
  `host_commands` rows orphaned (no FK on `sandbox_id`). Reconciler sweeps
  every 5 min; warm-pool GC now also cleans the row before deleting the
  sandbox (avoids the 5-min ghost window).
- **`vsockCid` leaks** on `watchCHExit` were previously a slow leak (only
  released on a normal `stopVM`). Fixed by extending the cleanup path inside
  `watchCHExit` to also release IP slot + GPU assignments.
- **`audit_events`** has no TTL. Currently growing unbounded. Risk: table
  bloat past 1 yr at current rate (~20 events/sandbox-lifecycle × ~100k
  sandboxes = 2M rows). Recommendation: TTL at 90 d to a separate
  `audit_events_archive` (or just delete; this is internal-only audit).

---

## 6. Recommendation: minimum changes to call this "prod-ready"

Ordered by leverage × effort:

| # | Change | Effort | Why |
|---|---|---|---|
| 1 | **Recalibrate RAM rate** from `0.1 micros/MB-s` to `0.0028` (= $0.01/GB-hr, matches Fly+Modal) | 1 line in `billing.ts::PRICE` | Today's price is 12-30× market — biggest single embarrassment |
| 2 | **Per-org concurrent-sandbox + aggregate-CPU cap** | new table `org_quotas` + scheduler-side check | Prevents one tenant from exhausting the whole fleet; pre-req for free-tier |
| 3 | **Auto-failover on host-lost > 10 min** for any sandbox with an S3 backup | reconciler step that queues `sandbox.migrate` on stale-host hold sandboxes | Bridges the "host hardware died" gap |
| 4 | **Per-sandbox usage in `/v1/billing/usage`** | optional `?per_sandbox=true` | Modal + E2B parity; users ask "which one's spending?" |
| 5 | **`org.billing.threshold_crossed` webhook** | small cron in reconciler that checks each org's MTD against `orgs.billing_alert_micros` | Cost-spike alarm; required for any pay-as-you-go user |
| 6 | **Disk-fill guardrail** | reconciler reads `df` from heartbeat, scheduler refuses spawns > 85 % | Prevents the silent-overcommit blow-up |
| 7 | **SIGTERM-drain in the CP** | `process.on('SIGTERM', drain)` + flag for `app.use` to 503 new | Clean restarts; pre-req for zero-downtime deploys |
| 8 | **Storage class in billing** (live-vs-archived) | new size_class `archived_storage`, fires from reconciler on archive transition | Makes "auto-stop discount" real |
| 9 | **Scheduler considers host load1 + iowait** | heartbeat carries it, scheduler weight penalty | Smarter spread under burst |
| 10 | **CPU overcommit per-host override** | DB column `hosts.cpu_overcommit_factor`, used by scheduler | Lets us run "premium" hosts at 1× alongside oversubscribed ones |

Items 1, 2, 7 are the absolute floor before public-launch IMO. Items 3-6 are
the difference between "pretty good" and "industry standard".

---

## 7. Quick reference — the existing knobs

```bash
# Per-host CPU overcommit (logical vCPU / physical core). Default 20.
DNAH_CPU_OVERCOMMIT=20

# Per-org template limits. Apply to non-admin only.
DNAH_ORG_MAX_TEMPLATES=10
DNAH_ORG_MAX_TEMPLATE_MB=8192

# Postgres pool sizing (CP). Saturation alarm fires past 90 %.
DNAH_DB_POOL_MAX=64
DNAH_DB_POOL_MONITOR=1

# Auto-lifecycle (per-sandbox; can be set per-org defaults via templates):
#   auto_stop_minutes  — running → stop after N min of zero activity
#   auto_archive_days  — stopped → archive after N days
#   auto_delete_days   — archived → hard-delete after N days
# ephemeral defaults: 15 / 7 / 30
# persistent defaults: 0 / 0 / 0 (disabled)
```

---

## 8. Where this doc should evolve

- After we tier oversubscribed vs guaranteed: add the SLO table here.
- After per-org quotas land: document the limit codes (`429 quota_exceeded`,
  `503 capacity_exhausted`, etc.) so SDK clients can react cleanly.
- After cross-host auto-failover ships: add a §4.3 with the migration RTO.
- After RAM pricing recalibrates: re-pull the comparison table with new
  numbers.
