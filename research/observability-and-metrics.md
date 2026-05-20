# Observability + metrics — what we expose, what an SRE needs

> What's currently emitted, what's missing for a prod-grade SLO posture,
> and a concrete recommendation list. Source: `apps/api/src/server.ts::
> /metrics` is the only exposed surface today + scattered `console.log`.
> Pairs with `disaster-recovery.md` (DR-trigger detection) and
> `operator-handbook.md` (per-feature failure modes).

---

## 0. The "I'm running this in prod, what blows up first?" question

The honest answer today: **we'd find out from a user complaint, not from
a graph.** /metrics exposes 8 gauges and 1 counter, all DB-derived. No
RED metrics (Rate / Errors / Duration) per endpoint. No USE metrics
(Utilisation / Saturation / Errors) per resource. No per-host breakdown
on any of the 8 gauges. No alerting wiring.

That works for trial; it's a real prod-launch blocker.

---

## 1. What `/metrics` exposes today

```
dnah_hosts_healthy             gauge  hosts heartbeating in last 60s
dnah_hosts_total               gauge  hosts ever registered (counts lost too)
dnah_sandboxes{state="…"}      gauge  4 states: running, stopped, archived, failed-start
dnah_commands{status="…"}      gauge  2 statuses: pending, failed
dnah_billing_micros_last_hour  counter  total org spend last hour
```

All single-CP, no labels per-host / per-org / per-template.

Scrape pattern: assumes a private Prometheus on the CP box. No auth on
the endpoint.

---

## 2. What's missing — by category

### 2.1 RED metrics (Rate / Errors / Duration per request)

A standard service exposes:
- `http_requests_total{method, path, status}` — counter
- `http_request_duration_seconds{method, path, le}` — histogram

DaytoNah has NEITHER. We can't answer:
- "What's our /v1/sandboxes p95 latency right now?"
- "What's our 5xx rate?"
- "Is /exec slower than usual?"
- "Which endpoint is generating the most error traffic?"

Without these, every perf regression / availability dip surfaces as a
user complaint with no graph to confirm.

**Fix:** wrap the existing graceful-shutdown gate middleware (which
already has the inFlight counter) with histogram emission. Hono's
context exposes the matched route — group by route pattern, not URL,
so cardinality stays bounded.

### 2.2 USE metrics (Utilisation / Saturation / Errors per resource)

Per-host:
- CPU utilisation (% allocated vs total — exposed in
  `/internal/admin/capacity.json` but not in /metrics)
- RAM utilisation
- Disk utilisation (physical free vs allocated logical — see
  `storage-and-dedup.md` §6, today there's NO disk-fill alarm)
- Heartbeat age
- Scheduled-out events (when scheduler skipped this host)
- VMs running on this host (per-host gauge, vs the global one we expose)

Per-CP-process:
- DB pool: `pool_active`, `pool_queued`, `pool_max` — only logged at
  warn level, not exposed as gauges
- Event-loop lag — Bun doesn't expose this trivially; can be sampled
  via `setImmediate` round-trip

Per-host-agent:
- vms[] size, by template
- ch-remote in-flight count
- snapshot-template builds running
- backup uploads running

### 2.3 SLI / SLO metrics

To define an SLO ("99.9% of /exec returns 200 under 100ms p95") you need:
- A `dnah_sli_exec_success_total` counter (successful execs)
- A `dnah_sli_exec_under_100ms_total` counter (fast ones)
- The ratio over a window IS the SLI; the SLO target compares against it

None exists. Recommendation: pick 3-4 user-facing SLIs (warm-claim
success, exec latency, sandbox uptime, restore-from-backup RTO) and
emit them explicitly.

### 2.4 Workflow / business metrics

- Warm-pool hit rate: % of /v1/sandboxes that warm-claimed vs cold-spawned
- Warm-pool refill latency: snapshot-template build time per host
- Snapshot completion rate (vs 504/timeout)
- Backup completion rate per sandbox
- Auto-stop / auto-archive / auto-delete trigger counts (the lifecycle
  reconciler fires; we don't count)

These tell us "is the product behaving as designed".

### 2.5 Cost metrics (operator-side)

Already partially exposed (`dnah_billing_micros_last_hour`). Missing:
- Per-template cost (kortix-computer vs dnah-base)
- Per-org cost rate (= "alert me when this org exceeds $X/hour")
- S3 storage usage (live archives + backups, by class)
- Disk usage (logical allocated vs physical used per host)

### 2.6 Security metrics

- Auth failure rate (login + token verify)
- Bootstrap-token usage (admin minted N, M used, K expired-unused)
- Rate-limit triggers (signup IP throttle)
- Token revocation rate
- Egress-policy violation hits (nft chain counters)

Today: scattered `console.warn` and audit rows. Not aggregated.

---

## 3. What an incident WOULD have caught

Concrete bugs from this session that better metrics would have caught faster:

| Bug | Metric that would have shouted | When we noticed |
|---|---|---|
| Snapshot OOM (9 kills/day) | `dnah_oom_kills_total{cgroup="dnah-vm-*"}` derived from `memory.events::oom_kill` | Hit by user `/snapshot` returning 500; took dmesg grep to find |
| recoverRunningVMs hang (17 min) | `dnah_host_agent_recover_duration_seconds` histogram | Found by ssh + ps; no graph existed |
| Warm-pool template build timeout | `dnah_warmpool_build_duration_seconds{template}` histogram | Found by reading reconciler logs |
| Scheduler retry using deterministic order | `dnah_scheduler_burst_skew_ratio` (host-load Gini coefficient) | Wouldn't have caught easily; needs a synthetic burst-load probe |
| Edge proxy 5 s revocation poll | `dnah_db_queries_total{statement="select * from token_revocations"}` | pg_stat_statements caught it, but only because we explicitly grep'd |
| LISTEN/NOTIFY failure | `dnah_pg_listen_alive{channel}` gauge | Brand-new path; not yet monitored |
| Orphan jaildir leak (3915 dirs) | `dnah_host_disk_allocated_vs_physical_ratio` | Found by `du` exploration; no automated alarm |

---

## 4. Industry baseline

A typical microservice running in a real org exposes:

- `up` (Prometheus self-scrape proof) — we don't, but Caddy + systemd
  cover it from outside
- `process_cpu_seconds_total`, `process_resident_memory_bytes` — Bun
  doesn't auto-emit; we'd need to read `process.cpuUsage()` etc.
- `http_*` RED metrics
- Application-specific gauges
- A `/healthz` (different from `/health` — `healthz` indicates "deep
  health: DB pool OK, S3 reachable, etc.")

Prometheus + Grafana on the CP box gets you 80% of the way. We'd just
need to:

1. Install Prometheus + Grafana on a separate box (or one of the
   existing CP boxes; cheap)
2. Add scrape config for `:3000/metrics` on each CP
3. Add scrape config for `:18048/metrics` on each host-agent (we don't
   expose this yet — it's a small Go server already, add a handler)
4. Build dashboards from the metrics we ship below

---

## 5. Concrete recommendation: the minimum prod-ready /metrics

Add these to `/metrics` (the existing endpoint) on the CP. Effort: ~150
lines of TypeScript across server.ts + a new `metrics.ts` helper.

```
# HOST-LEVEL (replace today's gauges with per-host labels)
dnah_host_cpu_total{host_id, region}                      gauge
dnah_host_cpu_allocated{host_id}                          gauge
dnah_host_ram_total_mb{host_id}                           gauge
dnah_host_ram_allocated_mb{host_id}                       gauge
dnah_host_disk_total_gb{host_id}                          gauge
dnah_host_disk_allocated_gb{host_id}                      gauge
dnah_host_heartbeat_age_seconds{host_id}                  gauge
dnah_host_state{host_id, state}                           gauge  (1 for the active state, 0 others)
dnah_host_sandbox_count{host_id, state}                   gauge

# SANDBOX-LEVEL aggregates (with template label)
dnah_sandboxes{state, template_name}                      gauge

# COMMAND QUEUE (RED for the async path)
dnah_commands_total{op, status}                           counter  (increment on commands/complete)
dnah_command_duration_seconds{op, le}                     histogram (finished_at - picked_at)
dnah_commands_in_flight{op, host_id}                      gauge

# RED FOR /v1 and /internal API endpoints
dnah_http_requests_total{route, method, status}           counter
dnah_http_request_duration_seconds{route, method, le}     histogram
dnah_http_in_flight                                       gauge

# DATABASE
dnah_db_pool_active                                       gauge
dnah_db_pool_queued                                       gauge
dnah_db_pool_max                                          gauge

# WARM POOL
dnah_warmpool_size{template}                              gauge
dnah_warmpool_claim_total{template, outcome}              counter (outcome=hit|miss|err)
dnah_warmpool_build_duration_seconds{template, le}        histogram

# S3
dnah_s3_upload_bytes_total{kind, host_id}                 counter (kind=archive|backup)
dnah_s3_download_bytes_total{kind, host_id}               counter
dnah_s3_op_duration_seconds{kind, op, le}                 histogram
dnah_s3_op_errors_total{kind, op}                         counter

# BILLING (extend existing)
dnah_billing_micros_last_hour                             counter (KEEP)
dnah_billing_micros_per_org{org_id}                       gauge  (CARDINALITY: cap to top-N to bound)

# SECURITY
dnah_auth_failures_total{kind}                            counter  (kind=session|apikey|admin)
dnah_signup_throttled_total                               counter
```

And on the host-agent (new endpoint at `:18048/metrics`):

```
dnah_ha_recover_duration_seconds                          gauge   (last boot's recoverRunningVMs time)
dnah_ha_vms_in_map                                        gauge
dnah_ha_orphan_reap_total{kind}                           counter (kind=ch|tap|jaildir)
dnah_ha_ksm_pages_sharing                                 gauge   (read from /sys/kernel/mm/ksm/)
dnah_ha_ksm_pages_shared                                  gauge
dnah_ha_disk_loop_used_bytes                              gauge   (df-derived)
dnah_ha_oom_kills_total{cgroup}                           counter (parse memory.events::oom_kill across VM scopes)
dnah_ha_ch_remote_in_flight                               gauge
```

That's ~40 metrics total. Doable in a few hours.

---

## 6. Alerting recommendation (the absolute floor)

These are the alerts an SRE would want page-able:

| Alert | Threshold | Severity | Acts on |
|---|---|---|---|
| Host heartbeat lost | `dnah_host_heartbeat_age_seconds > 300` | warning | DR auto-failover after another 5 min |
| Host disk filling | `dnah_host_disk_allocated_gb / dnah_host_disk_total_gb > 0.85` | warning | drain that host |
| Commands queue backing up | `dnah_commands_in_flight > 50` for 2 min | warning | scheduler pressure |
| 5xx rate spike | `rate(dnah_http_requests_total{status=~"5.."}[5m]) > 0.05` | critical | wake someone |
| DB pool saturated | `dnah_db_pool_queued > 10` for 1 min | critical | DB or app issue |
| Snapshot OOM | `rate(dnah_ha_oom_kills_total[1h]) > 0` | warning | cgroup slack too tight again |
| S3 errors | `rate(dnah_s3_op_errors_total[5m]) > 0.01` | warning | archive/backup degraded |
| Warm-pool miss rate | `rate(dnah_warmpool_claim_total{outcome="miss"}[5m]) / rate(dnah_warmpool_claim_total[5m]) > 0.5` | warning | pool empty / template-build broken |
| Per-org cost spike | `dnah_billing_micros_per_org > org's monthly budget * threshold` | warning | budget overrun, contact user |

These are NOT shipped today. Each is a Prometheus alert rule (~5 lines
of YAML each).

---

## 7. Logging gaps

We have `console.log` / `console.warn` / `console.error` scattered. No
structured logging — no JSON, no trace IDs, no consistent field set.

For prod we want:
- JSON logging (every line a parsable object)
- A `request_id` flowing through every log line for one HTTP request
- Levels (debug / info / warn / error) — currently we mostly use `log`
  (info) and `warn` for errors

Won't make us "prod-ready" today, but absent any structured logging,
debugging a real incident means grep + eyeball, which is slow.

---

## 8. Tracing

OpenTelemetry would be ideal — one trace from API call → CP handler →
host-agent command → guest invm-agent and back. Big lift; defer for v1.

The closest thing today is the `audit_events` table which records
state transitions with `commandId` linking back to host_commands. It's
NOT a real distributed trace but does let an operator reconstruct a
sandbox's history.

---

## 9. The bottom line

A first-class prod metrics surface is ~half a day of code (~150 LOC TS
+ ~80 LOC Go for the host-agent endpoint), zero infrastructure beyond
adding Prometheus + Grafana to the deploy.

Without it, every incident is a debugging adventure. With it, the
graph tells you what's broken before the user does.

Recommended P0s from this doc:
1. Add `dnah_http_*` RED metrics on CP (catches every API regression)
2. Add per-host gauges with `host_id` label (catches every host issue)
3. Add `dnah_commands_in_flight` + `dnah_command_duration_seconds`
   (catches every async-op slowdown)
4. Wire Prometheus + Grafana into the deploy stack
5. Define 3 SLIs + their SLOs (warm-claim success, exec p95, restore-
   from-backup RTO)
