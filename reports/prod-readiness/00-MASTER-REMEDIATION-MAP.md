# Platinum — Master Remediation Map (Single Source of Truth)

**Owner:** Head of Infrastructure
**Date:** 2026-07-22
**Bar:** run Kortix's own production agents on Platinum **and** launch publicly as a
drop-in E2B replacement that scales toward millions of sandboxes with zero-downtime ops.
**Inputs:** the five VERIFIED domain reports (`verified/control-plane.md`,
`verified/host-layer.md`, `verified/data-obs-deploy.md`, `verified/security-tenancy.md`,
`verified/scale-competitive.md`) plus the originals `0*.md`. Every finding below was
re-traced to `file:line` by the domain reviewers; this map deduplicates them across
domains, ranks by blast-radius, and sequences the work.

**How to read the IDs.** Each finding keeps its home-domain ID (e.g. `SEC-B1`,
`HOST-B2`, `CP-C1`, `DATA-B1`, `SCALE-S1`). Cross-domain duplicates are collapsed to one
row with "(also: …)". Prefixes: `SEC`=security-tenancy, `HOST`=host-layer,
`CP`=control-plane, `DATA`=data/obs/deploy, `SCALE`=scale-competitive.

---

## 1. Executive Summary

### Verdict: 🔴 NO-GO today → GO-WITH-CONDITIONS in ~30–45 days.

**Why (3 lines):**
1. Three independently company-ending holes are open at once: a host API key is a full
   control-plane super-admin (any guest→host escape = fleet takeover + every tenant's
   data), VMs share one flat L2 domain so a guest reaches any neighbor tenant's ports,
   and the entire control plane runs on one unreplicated Postgres with hours-RPO manual
   recovery.
2. A product whose whole premise is "safely run untrusted code and don't lose your data"
   does not yet meet either half of that promise, and the default sandbox egress can steal
   the host's cloud IAM credentials.
3. The **good news** — the engine underneath (warm-claim create, UFFD restore, CAS/S3
   snapshots, GPU passthrough, self-healing capacity, leader election, credit ledger) is
   genuinely strong; most blockers are surgical (hours-to-days), not rewrites. This is a
   hardening sprint, not a re-architecture.

### The top 5 things that matter

1. **Host keys must stop being `role:'admin'` (SEC-B1).** ~40 LoC, one enum value, no
   schema change; removes the single largest blast radius in the system. Merge this week.
2. **Enforce real cross-tenant isolation (HOST-B2 + SEC-N1).** L2 bridge-family nft drop +
   per-TAP anti-spoof + an always-on `169.254.0.0/16` metadata-SSRF drop, installed by a
   code path that runs on *every* host and gates schedulability. Nothing multi-tenant ships
   until this is live.
3. **Give Postgres a spine (DATA-B1 / CP-C2).** The fix is a *decision*, not a design: two
   managed-PG runbooks are already written and neither was executed. Pick Scaleway Managed
   PG (HA), ship an interim WAL-archive-to-S3 script this week, drill a restore.
4. **Add a pre-auth throttle + proxy timeouts (SEC-C1/CP-B4, CP-C1).** Today one
   unauthenticated flood or one wedged host takes the whole CP down. Both are S-effort.
5. **Fix billing correctness before scaling (CP-B1 + DATA-B2).** The O(n) sequential
   sampler silently under-bills ~5× past ~5k live sandboxes and `billing_events` grows
   unbounded. Set-based writes with real elapsed-time + a rollup/purge.

**Scorecard (1–5):** Correctness/HA **2** · Host isolation **2** · Data durability/DR **1**
· Observability **2** · Security/tenancy **3** · Deploy/ops **3** · E2B completeness **2**.

---

## 2. Evidence Table — every PROVEN finding

Severity key: **BLOCKER** (gates any multi-tenant traffic incl. our own prod, or gates the
public E2B-drop-in claim) · **CRITICAL** (launch with a pager + written plan; fix before
public GA) · **MAJOR** (scale/hardening) · **MINOR** (cleanup). Effort: **S** ≤½–1 day ·
**M** 2 days–1 wk · **L** ~1 wk · **XL** multi-week / architecture.

### 2a. BLOCKERS

| id | domain | sev | file:line | failure scenario | blast radius | fix | effort |
|----|--------|-----|-----------|------------------|--------------|-----|--------|
| **SEC-B1** | security | BLOCKER | `auth.ts:170` | host `pt_live_` key resolves to `role:'admin'`; passes every admin gate + `orgScope` cross-org `true` bypass | Guest→host escape or leaked host key = mint bootstrap tokens, drain/delete fleet, exec into every tenant VM, read decrypted provider creds. Company-ending. | Distinct `'host'` role usable only on `/internal/hosts/*`+`/internal/gc/*`; require `role==='admin' && !hostId` in `requireAdmin`/`orgScope` | M |
| **HOST-B2** | host | BLOCKER | `egress.go:64-66`, `03-network.sh:59`, `host-install.sh:103`, `01-bootstrap.sh:258` | All cross-tenant drops sit in L3 `inet forward`; flat `/16` single bridge means VM↔VM is L2-switched and never enters that hook; `br_netfilter` never loaded; 2 of 3 installers add no drop. (also: SCALE capability-matrix ✅ is unsafe) | Any guest `nmap 10.42.0.0/16` reaches every co-resident tenant's bound ports (redis/pg/model endpoints). Zero cross-tenant isolation on a default sandbox. | `bridge`-family nft table (fires regardless of br_netfilter): drop guest↔guest except gateway MAC + per-TAP `ip saddr != vm-ip` anti-spoof; install in host-agent startup; gate schedulability on the rule | M |
| **SEC-N1** | security | BLOCKER (needs-repro) | `03-network.sh:55` | base forward is sandbox→world ACCEPT-ALL, no `169.254.0.0/16` drop; per-sandbox egress is opt-in | Untrusted guest curls `169.254.169.254` → steals host's cloud IAM role creds (Capital-One SSRF), on by default, for the workload we most distrust; also reaches other hosts' `:80` + CP API | Always-on nft drop for link-local (+ CP/peer-host CIDR) in base chain, before sandbox→world accept; mirror in host-agent chain builder | S |
| **DATA-B1** | data | BLOCKER | `OPS.md:77-84`, `DEPLOY.md:395,481`, `db-drift.yml:12,39` | Live prod CP is still the single un-pooled, un-backed-up Postgres box; **two** managed-PG cutover runbooks written in June, **neither executed** (July-16 CI still gates prod on "after the cutover") | Total platform outage + total data loss: every org's sandboxes, credits, billing, templates, API keys, leader lease, and the alert system itself. RPO "hours, manual." (also: CP-C2, SCALE-S6) | Execute the already-written Scaleway Managed-PG (HA) runbook; interim: nightly `pg_basebackup`+`wal-g` WAL archive to existing S3; drill restore (`verify/pg-restore-drill.sh`) | S interim / L cutover |
| **DATA-N1** | data | BLOCKER | `prod-bringup-runbook.md:8`, `prod-rollout-scaleway.md:32`, `db-drift.yml` | Two independently-designed, mutually-contradictory managed-PG plans (PlanetScale nl-ams vs Scaleway HA fr-par); neither shipped; live fleet is fr-par/waw-3 | Remediation risk: an operator could execute the wrong (region-mismatched) plan. Changes B1 from "design a fix" to "pick one already written" | Choose Scaleway (matches live region, same private net, more complete runbook); delete the losing runbook | S (decision) |
| **CP-C1** | control-plane | BLOCKER | `sandboxProxy.ts:511-704`, `:651` | proxy `Promise<Response>` has no timer; `bunConnect` has no `connectTimeout`; a host that connects-then-hangs leaks FD+promise forever | Starts as "one host's sandboxes hang," escalates to CP-wide FD/socket exhaustion → all proxied traffic fails. Data-path outage from one bad host | Overall deadline timer (504 + `sock.end()`) + header-arrival deadline + `connectTimeout`; idle-reset for streams; mirror on WS leg | S |
| **SEC-C1 / CP-B4** | security + control-plane | BLOCKER (if no edge WAF) | `server.ts:743-751`, `auth.ts:135` | no pre-auth/global rate limit; first real middleware runs ≥1 (key) / ≥3 (session) Postgres reads per request before any throttle; pool `max:64` | Unauthenticated flood saturates the single localhost pool → hosts miss heartbeats → marked `lost` → scheduler stalls → **CP + fleet outage from an unauthenticated origin** | Pre-auth per-IP token bucket (429 before any DB work) + auth-concurrency semaphore; per-org bucket for spend verbs; confirm edge WAF | S–M |
| **HOST-B5** | host | BLOCKER (if repro trips) | `main.go:3360`, `:3468`, `main.go:692`, `reaper.go:74` | slow `ch-remote info` (2s cap) → recovery skips + `rm api.sock` → startup `sweepOrphanCH` unconditionally SIGKILLs the still-running untracked CH. (Task's "orphaned-not-killed" downgrade is REFUTED) | One VM per slow probe normally; **many VMs on any mass-restart / busy-host deploy** (routine op). Running state lost | Never `rm api.sock` on timeout (keep+retry backoff); make sweep fail-safe (proof-of-death before kill); raise probe timeout / lower fan-out | S–M |
| **HOST-B7 / SEC-C2** | host + security | BLOCKER (chains SEC-B1) | `hosts.ts:279-391`, `auth.ts:156`, `main.go:988` | `/register` is the only host route with no `hostSelfGuard`; takes client-supplied `id`+`publicIp` and `onConflictDoUpdate`s a live host's row while preserving `ready` | One valid host key (or unused `htok_` bootstrap token) registers **another host's id**, repoints all its preview/app traffic to attacker IP + leaks signed route hint; capacity poisoning; 1 compromise → whole host table | Reject id-collision unless caller is that host's own key; bind bootstrap token to `expected_host_id`; never overwrite `public_ip` on non-self register | S |
| **CP-B1 / DATA-B2 / SCALE-N1** | control + data + scale | BLOCKER (revenue @ scale) | `billing.ts:214-230`, `schema.ts:581-605`, `reconciler.ts:774` | `sampleUptime` loops `await emitUptimeRow(…,60)` sequentially per running sandbox with a hard-coded 60s quantum; `billing_events` never purged | Past ~5k live VMs the cycle exceeds 60s → flat-60s billing = ~3–5× silent under-charge at 30–50k + minutes-lagged spend caps; unbounded table bloat degrades dashboard/usage queries | Set-based `INSERT…SELECT` with real `now()-last_sampled_at` elapsed + grouped debit `UPDATE`; add `billing_events_daily` rollup + purge (copy the audit retention sweep) | M |
| **SCALE-S1** | scale | BLOCKER (E2B claim) | `envd.ts:183`, `:226` | E2B `Process.Start` is fully buffered, 300s hard cap, no streaming/background; `Connect`/`SendSignal`/`StreamInput`/`pty.*` all 501 | Breaks every real agent framework (live stdout, background jobs, REPL/PTY, >5min jobs) → not a drop-in E2B replacement today | Stream via ReadableStream from the vsock exec generator; process-handle registry for background + `Connect`/`SendSignal`/`StreamInput`; bridge `pty.*` to existing `/:id/terminal` WS | L |

### 2b. CRITICALS

| id | domain | sev | file:line | failure scenario | blast radius | fix | effort |
|----|--------|-----|-----------|------------------|--------------|-----|--------|
| **DATA-C1** | data | CRITICAL | `leader.ts:106-131` | `catch` on `claim()` error keeps `_isLeader=true` with no re-verify; `reconciler.ts`/`billing.ts` have zero action-site `isLeader()` re-checks (only `casGC.ts:292` does) | Asymmetric partition (leader's own DB wedges, standby's doesn't) → both fire billing/reconciler/GC for the partition duration = double-run | (b) add action-site `isLeader()` re-checks (S, immediate); (a) defensive step-down + lease-generation fence token (M, structural) | S / M |
| **DATA-C2** | data | CRITICAL | `alert-cron.ts:74-118,171-194` | total DB outage → all checks reject → metrics stay all-zero → `evaluate()` finds 0 breaches → no webhook, no distinct "can't connect" signal | Alert system reports "all clear" during the #1 scenario (Postgres down) — silent during the worst case | Synthesize `db_unreachable` critical + force POST when all checks reject; add external `/health` uptime monitor (dead-man's-switch, independent of box+PG) | S |
| **DATA-C3** | data | CRITICAL | `0010_per_user_spend_limits.sql:20`, `migrate.ts:33,73` | plain `CREATE INDEX` (no `CONCURRENTLY`) on `billing_events` shipped through the tx-wrapped auto-applied migrator; zero `CONCURRENTLY` anywhere; no `lock_timeout` | A blocking index on the fastest-growing hot table stalls all writes mid-deploy → fleet-wide write stall; compounds CP-B1/DATA-B2 | CI lint rejecting non-concurrent `CREATE INDEX` on hot tables (route to `apps/api/migrations/` w/ CONCURRENTLY) + set `lock_timeout=5s` on migrate conn | S |
| **DATA-C4** | data | CRITICAL | `server.ts:1070-1145`, `observability.ts:65`, `status.ts` | `/metrics` is fleet-gauges-only; zero `requestId`/`traceId` in non-test source; `tracesSampleRate=0`; status page tracks only up/down | Materially longer MTTR on the "spawn is slow at 3am" incident — no per-route latency/error, no correlation IDs | In-process `aec_http_request_duration_seconds{route,method,status}` histogram (route templates, no I/O per req) + `aec_host_command_latency_seconds`; SLOs on status page | M |
| **HOST-C1** | host | CRITICAL (GPU) | `main.go:3366-3408`, `gpu.go:39-47`, `main.go:3092` | after restart `gpuInUse={}` (recovery re-reserves IP only, not BDFs); `claimGPUs` re-hands-out BDFs held by live VMs | VFIO EBUSY (all GPU spawns fail) or BDF leak with stale CUDA/BAR context handed to next tenant (Xid-140 hazard) | Unmarshal `config.devices[].path` in `entryFromDisk`; repopulate `gpuInUse`/`vmGpuAssignments` in `trackVM`; refuse-schedulable on duplicate BDF | S |
| **HOST-C2** | host | CRITICAL | `main.go:3966-3976`, `cgroup.go:143-147`, `pt-vms.slice` | advertises full `MemTotal` with no reservation; slice `MemoryMax=90%`; each VM may reach `2×ram+256` | Kernel OOM-kills a random tenant VM (likeliest = biggest paying tenant) under normal pressure; no `oom.group` so whole VM dies | Advertise `floor(MemTotal*0.85)`; budget scheduler RAM ≤ slice `MemoryHigh` (80%) | S |
| **HOST-C3** | host | CRITICAL (arch) | `pause.go:410-434`, `volumes.go:26-41`, `setup-data-raid0.sh` | running rootfs+volumes are single-host-local; only off-host copy is fire-and-forget pause-time S3; data disk is RAID0 | Any single disk/host loss = permanent data loss for every running sandbox + every volume + paused-within-upload-window boxes | Decide durability SLA; RAID0→RAID1/10 (cheapest win); replicated backing for "persistent" volumes; alert on failed async upload | XL |
| **SEC-M1** | security | CRITICAL (was MAJOR; elevate) | `server.ts:582-583` | `host.env` ships shared fleet `PT_S3_ACCESS_KEY`/`SECRET_KEY` (0600 root) propagated to every host | One host compromise = read (maybe write/delete) over **every** template + snapshot in the fleet CAS bucket; chains with SEC-B1 | Per-host prefix-scoped IAM/bucket-policy creds or CP-issued short-lived STS bound to `PT_S3_PREFIX`; delete the vestigial dead `ADMIN_TOKEN=$TOKEN` line | M |
| **SCALE-S2** | scale | CRITICAL | `controlPlane.ts:109`, `LIMITATIONS.md:120` | E2B `pause` maps to disk-first `pauseSandbox`; resume cold-boots; SDK told success | Silently drops memory/process state E2B's headline contract guarantees survived — looks supported, breaks the exact use case E2B sells. Correctness bug | Cheap now: `keepMemory:false`→disk snapshot (correct), `keepMemory:true`→`501`/`409` (honest refusal). Later: true memory pause (upstream-CH dependent) | S / XL |
| **HOST-N2 / SCALE-N2** | host + scale | CRITICAL | `cgroup.go:45-57`, `:81` | if `systemd-run`/`pt-vms.slice` absent, `launchCH` silently falls back to bare `exec` — zero CPU/mem/io caps — and host still accepts work | A mis-/freshly-provisioned host runs every VM uncapped host-wide: the exact noisy-neighbor/OOM failure the slice prevents, silent | Fail-closed: refuse `state=ready` when `PT_PRODUCTION` and slice not loaded; hard-verify in `02-verify.sh` | S |

### 2c. MAJORS (scale / hardening)

| id | domain | sev | file:line | failure scenario | fix | effort |
|----|--------|-----|-----------|------------------|-----|--------|
| CP-C3 | control-plane | MAJOR (was CRITICAL) | `reconciler.ts:264-376`, `hosts.ts:672` | partitioned-but-live host's VMs failed over after 10min → two live copies until reconnect-fence; bounded by staleness gate, 1 sbx/event | generation/epoch fence token enforced at storage/backup layer; emit split-brain `host_events` marker | M–L |
| CP-M1 | control-plane | MAJOR | `sandboxes.ts:665-668` | spawn bucket keyed `spawn:${ip}` only; rotating-IP + valid token defeats it → DB/scheduler pressure | add `spawn-org:${orgId}` bucket before the IP bucket | S |
| CP-M2 / SEC-scale | control-plane | MAJOR (w/ 2nd CP) | `rateLimit.ts:18`, `sandboxProxy.ts:152` | token buckets + routeCache are per-process Maps → N× looser limits + duplicated cache under multi-CP; the pre-auth limit becomes fiction under HA | move buckets/route cache to shared store (Redis / PG counters) before enabling a 2nd CP | M |
| CP-M3 | control-plane | MAJOR | `hosts.ts:678`, `:710` | `ownedSandboxes.slice(0,2000)` — a host with >2000 live VMs has overflow treated as phantoms → mis-marked `failed-start`, capacity dropped, but VM keeps running | raise/remove cap; agent sends `truncated:false`+total; never reap a truncated list | S |
| CP-N1 | control-plane | MAJOR (new) | `reconciler.ts:1918-1927` | untimed `DISTINCT ON (sandbox_id) … FROM host_commands` full-scan+sort every 10s; table retained 7d | add `AND created_at > now()-'15 min'` + partial index on `(sandbox_id, created_at DESC)` | S |
| CP-N2 | control-plane | MAJOR (new) | `sandboxes.ts:854-887` | no `Idempotency-Key`; a client retry after committed-but-timed-out create makes a 2nd VM + 2nd billing stream | accept `Idempotency-Key`; UNIQUE `(org_id, key)→sandbox_id`, return existing on replay | M |
| DATA-N2 | data | MAJOR (new) | `db/client.ts:11-25` | no connection pooler; 2nd CP node needs ~128 direct conns vs stock `max_connections=100` — CP HA breaks PG before it helps | PgBouncer on the CP box (interim) or fold into managed-PG cutover (its pooler subsumes it) | S |
| DATA-M1 | data | MAJOR | `deploy-hosts.sh:27-40`, `.gitignore:38` | `hosts.fleet` gitignored → falls back to stale 3-host dev default (already happened once: waw-3) | generate fleet from `hosts` table at deploy (`state='ready'`); CI check on count | S |
| DATA-M2 | data | MAJOR | `deploy-bundle.sh:131-156` | only `drizzle/migrations` auto-applied; the hand-written `CONCURRENTLY`-correct `apps/api/migrations/*.sql` has no path to prod | tracking table `applied_hand_migrations` + deploy step failing loud on untracked file | S |
| DATA-M3 / SCALE-S9 | data + scale | MAJOR | `infra/*.sh` (28 scripts), no `*.tf` | infra is bash + GH repo vars, no state file, no drift detection; no Terraform/Nomad/operator → BYOC/on-prem gap | staged: commit `hosts.fleet` → Terraform/OpenTofu for cloud-API state (import, zero-downtime) → nightly `terraform plan` detect-only; keep KSPP/GRUB bash; thin K8s operator (CRD→`host_commands` queue) | M–L |
| HOST-M4 | host | MAJOR | `main.go:1321-1326` | `reapDisk`→`RemoveAll` with zero `vms[]` liveness check; a CP bug/split-brain emitting a live id destroys that tenant's disk (then N3 SIGKILLs it) | two-signal guard (not in `vms[]` AND no live CH AND age>grace); rename-aside quarantine before unlink | S |
| HOST-M6 | host | MAJOR | `01-bootstrap.sh:255` | `tcp dport {22,80,443,3000,8080} accept` in input hook, no source scope → guests reach host sshd + services at gateway `10.42.0.1` | scope accepts with `iifname != pt-br0` / `ip saddr != 10.42.0.0/16`; management on real NIC only | S |
| HOST-M8 | host | MAJOR | `pause.go:367-383` | `ch-remote snapshot`+`WriteFile(stop-meta)` then report paused with no `fsync`/`syncfs`; power-loss → torn memory-ranges while CP believes clean pause | `fsync` snapshot artifacts + `syncfs`/`fdatasync` rootfs overlay before writing stop-meta/reporting paused (S3 upload stays async) | S |
| HOST-M5 / SCALE-S4a | host + scale | MAJOR | `egress.go:104-111` | per-sandbox chain hooked by spoofable `ip saddr <vmip> jump`; a guest forging src IP bypasses its own egress lockdown | per-TAP `ip saddr != vm-ip` bridge anti-spoof (folded into HOST-B2) | incl B2 |
| HOST-N1 | host | MAJOR | `egress.go:34-68` | cross-tenant `daddr drop` lives only in the per-sandbox chain, created only when a policy is set → a default sandbox has no cross-tenant rule on any path | baseline bridge rule as host-wide default, not per-policy (folded into HOST-B2) | incl B2 |
| HOST-M7 | host | MAJOR (needs-repro) | `main.go:1479-1487` | goroutine per command, id-only dedupe; two ops for the same sandbox in one batch run concurrently → double-teardown / spawn-into-teardown | `map[sandboxID]*sync.Mutex` held for `handle` when `SandboxID!=nil` | S |
| SEC-N3 | security | MAJOR (needs-repro) | `api/auth.ts:242`, `auth.ts:49` | any user can create an org named `admin`; `getAdminOrgId()` selects `name='admin' LIMIT 1` with no `ORDER BY` (comment lies about `metadata.system`) | reserve `admin`/`system` org names (400, case-insensitive); select by `metadata.system='admin'` + `ORDER BY created_at ASC` | S |
| SCALE-S3 | scale | MAJOR | `cgroup.go:94`, `:122` | CPU is capped and disk is `IOWeight` fair-shared, but **no absolute `io.max`** (lone `dd` saturates idle device) and **no network `tc` throttle at all** | `IOMax` on VM scope (cgroup2 io) + per-TAP `tc htb` in `setupTAP`/`teardownTAP`, keyed to tier | M |
| SCALE-S4bc | scale | MAJOR | `networking.md:130`, `egress.go:70` | egress is CIDR+port only — can't express `allow *.openai.com`; no credential vault | L7/SNI TPROXY (OpenResty+Lua, Cube pattern) + JSONL audit; later a credential vault (secrets never enter guest) | L + L |
| SCALE-S7 | scale | MAJOR | `regions.md:39` | region fixed at create; region outage strands its sandboxes | extend resume scheduler for cross-region re-placement from S3 archive; region-drain op | M–L |
| SCALE-S8 | scale | MAJOR | `LIMITATIONS.md:110`, `hosts.ts:1018` | CP↔host is shared `ADMIN_TOKEN`, no mTLS/per-host binding on queue poll (related to SEC-B1/HOST-B7) | per-host mTLS certs or scoped tokens bound to `host_id`; reject cross-host queue poll | M |
| SCALE-N4 | scale | MAJOR (scale) | `scheduler.ts:140-150` | correlated `COUNT(*) FROM sandboxes` per candidate host on every create, inside `FOR UPDATE`, all on the primary → create-throughput ceiling at thousands of hosts | denormalized `live_sandbox_count` on `hosts` (maintained in the insert/delete tx like `cpu_allocated`), reconciled in the capacity sweep | M |
| SCALE-N5 | scale | MAJOR (scale) | `casGC.ts:194-201` | CAS GC full-lists all chunks under one shared prefix 1000/page → multi-hour sweep at millions of chunks | shard chunk keyspace by hash prefix (`chunks/ab/cd/…`), GC one shard/cycle, or drive GC from a refcount index | M |

### 2d. MINORS (cleanup — batch opportunistically)

| id | domain | file:line | note | fix |
|----|--------|-----------|------|-----|
| CP-N3 | control-plane | (no DELETE anywhere) | `audit_events` has no retention sweep (host_events/host_commands do) → unbounded growth | per-org-capped + platform-indefinite retention sweep |
| CP-M5 | control-plane | `reconciler.ts:1910` | re-drives returned-`failed-start` coldboots → live billable box the caller saw fail (excludes `deleted_at`, so billing/UX surprise only) | surface retried→running via webhook, or make opt-in |
| DATA-N3 | data | `server.ts:1046` | `/metrics` correctly gated but nothing scrapes it | Prometheus/Grafana on CP box or push to Better Stack |
| DATA-N4 | data | (grep) | no off-box log retention; CP-box loss loses all `journalctl` | `vector` → Better Stack (folds into DATA-C4) |
| DATA-M4 | data | `DEPLOY.md:480,483` | dangling `GAPS.md` references (file pruned) | delete the two parentheticals |
| SEC-N2 | security | `compat/core/auth.ts:37` | compat `authenticate()` accepts `htok_`/ADMIN_TOKEN as API keys — extra SEC-B1 surface | reject non-`pt_live_`-shaped tokens (fold into SEC-B1) |
| SEC-M3 | security | `dispatch.ts:38-69` | compat re-composes guards today; structural drift risk only, no live hole | mount-level test all `/api/{e2b,daytona}` mutations route via dispatcher; shared guard factory |
| SEC-M2 | security | `crypto.ts:3-6` | unsalted SHA-256 key hashes; low real risk given 256-bit token entropy | backlog: add salt column |
| HOST-N3 | host | `main.go:1323`, `reaper.go:88` | M4 amplification: `reapDisk` on live VM → next sweep SIGKILLs it | fixed by HOST-M4 two-signal guard |
| SCALE-N6 | scale | `LIMITATIONS.md:42` | warm pool per-host, no global warm-target autoscaling → cold fallthrough under burst | demand-driven leader-gated warm-target controller |

### 2e. REFUTED — do NOT spend team time here (no ghosts)

- **"cpu_allocated leaks/double-counts under concurrency"** — REFUTED. `scheduler.ts:25-60`
  + `reconciler.ts:1315-1348` overwrite `*_allocated` from the live-sandbox SUM every 10s;
  transient drift self-heals. **Best property in the system.**
- **"two CPs double-run singletons"** — REFUTED. `leader.ts:88-131` is a pooler-safe DB-lease
  single-writer with DB-clock expiry + self-fencing. The only real 2-CP risk is the per-CP
  in-memory state (CP-M2).
- **CP-C3 "backup-key overwrite corruption" sub-claim** — REFUTED-as-mitigated: a partitioned
  host can't poll new backup commands, so it can't race the restore's source key.
- **Host B5 task-proposed downgrade ("orphaned-but-running, not killed")** — REFUTED by code:
  `sweepOrphanCH` at `main.go:692` unconditionally SIGKILLs the skipped VM within ms.
- **SCALE-S5 "one org drains the warm pool, no caps"** — REFUTED. Per-org in-flight cap
  (default 10) enforced atomically at `sandboxes.ts:878-884`.
- **SCALE-S6 "single Bun process, no HA"** — PARTIALLY REFUTED. Leader election + leader-gated
  singletons exist; handlers stateless. Real SPOF is the single Postgres primary.
- **SCALE-N3 "IP /16 exhaustion at 65k"** — REFUTED. The /16 is per-host (~65k/host, ~65× the
  aspirational density); RAM binds first. Only a ceiling if hosts ever share one L2 bridge.
- **SEC-R1 "self-service `host:*` scope escalation"** — REFUTED. `api/auth.ts:659-664` gates on
  canonical `normalizeScopes`, bare-super-admin only.
- **SEC-R2 "preview-URL guessability / route-hint forgery"** — REFUTED. 80-bit ulid tail +
  client `x-pt-route` stripped, CP re-signs.
- **Credit ledger double-grant** — CONFIRMED SAFE (idempotent on `stripe_event_id`).
- Prior reviews' over-claims corrected: SEC-M1 "leaks bootstrap token" (it's a *dead* consumed
  token; the S3 key is the live leak); SEC-M2 unsalted-hash "HIGH"→MINOR; LIMITATIONS.md's
  "no CPU cap / no per-org caps / no HA" are all stale — the code is ahead of that doc.

---

## 3. Prioritized Remediation Roadmap (blast-radius order)

### P0 — Launch blockers (must land before any multi-tenant traffic, incl. our own prod)

| # | item | fix | effort | depends on | verify |
|---|------|-----|--------|-----------|--------|
| P0-1 | **SEC-B1** host role split | `role:'host'`, route-family guard, `orgScope`/`requireAdmin` require `admin && !hostId` | M | — | mint host key → 403 on admin/metrics/other-org; still 200 on heartbeat + `/internal/gc/*` |
| P0-2 | **HOST-B7/SEC-C2** `/register` binding | reject id-collision unless caller is that host; bind bootstrap token to host id | S | (after P0-1 removes host-key vector; bootstrap vector independent) | fresh token `POST /register {id:prod-host}` → 403; self re-register → 200 |
| P0-3 | **SEC-C1/CP-B4** pre-auth throttle | per-IP token bucket + auth semaphore before `authMiddleware`; per-org spawn bucket (CP-M1) | S–M | — | 5k rps bogus bearers → 429 before `pg_stat_activity` climbs; heartbeats stay green |
| P0-4 | **CP-C1** proxy timeouts | overall + header deadlines + `connectTimeout`; idle-reset streams; WS leg | S | — | netcat accept-then-silent → 504 within HARD_MS; FD count returns to baseline |
| P0-5 | **HOST-B2 (+M5,N1)** L2 isolation + anti-spoof | bridge-family nft in host-agent startup; per-TAP anti-spoof; gate schedulability | M | — | 2-VM host: VM-A→VM-B port fails; VM-A→internet+gateway still passes; drop counter increments |
| P0-6 | **SEC-N1** metadata-SSRF drop | always-on `169.254.0.0/16` (+CP/peer CIDR) drop in base + host-agent chain | S | ships with P0-5 rollout | repro `curl 169.254.169.254` → refused/timeout; add to `02-verify.sh` |
| P0-7 | **HOST-B5** crash-recovery keep-on-timeout | never `rm api.sock` on timeout; fail-safe sweep; raise probe timeout | S–M | — | SIGSTOP a CH past timeout, run recovery+sweep → PID alive + re-adopted; 0 kill-lines on deploy-restart |
| P0-8 | **DATA-B1/N1 + CP-C2** Postgres spine | decide Scaleway HA; **this week**: interim `pg_basebackup`+`wal-g`→S3 + restore drill; then execute cutover | S interim / L cutover | DATA-N2 pooler folds in | canary row survives WAL replay; monthly restore drill passes; `db-drift.yml` prod matrix enabled |
| P0-9 | **CP-B1/DATA-B2** billing correctness | set-based writes w/ real elapsed + `billing_events` rollup/purge | M | DATA-C3 lint (index safety) | 300s simulated cycle bills 300s; 20k-row sampler cycle <5s; totals within 1% |
| P0-10 | **HOST-C2 + HOST-M4** mem reservation + reap guard | advertise `0.85×MemTotal`; two-signal reap guard | S | — | packed host: 0 slice OOM kills; synthetic live-id heartbeat → refused, disk intact |
| P0-11 | **HOST-N2/SCALE-N2** fail-closed isolation | refuse `state=ready` if slice not loaded under `PT_PRODUCTION` | S | — | unload slice → host non-ready, scheduler skips |
| P0-12 | **HOST-C1** GPU pool rebuild *(gate GPU hosts only)* | parse BDFs in `entryFromDisk`, repopulate maps | S | before any GPU host joins | restart host-agent → `gpuInUse` shows BDF; 2nd spawn picks different BDF |

**P0 exit gate:** internal red-team cannot reach a neighbor tenant, escalate a host key, or
steal host IAM creds; a killed CP restores with RPO ≤ 5 min in a drill; a deploy on a busy
host loses zero running VMs; the billing sampler bills real elapsed time at 20k synthetic rows.

### P1 — Pager risk (owner + alarm + fix date before public GA)

| # | item | fix | effort | depends on |
|---|------|-----|--------|-----------|
| P1-1 | **DATA-C1** leader fail-open | action-site `isLeader()` re-checks now; lease-generation fence token next | S / M | — |
| P1-2 | **DATA-C2** alert blindness | `db_unreachable` synth alert + external `/health` monitor | S | — |
| P1-3 | **DATA-C3** migration index safety | CI lint + `lock_timeout` on migrate conn | S | before P0-9 index work |
| P1-4 | **DATA-C4 + N3/N4** observability | route/status histogram, request IDs, spawn-latency, scraper, log shipping | M | — |
| P1-5 | **CP-C3** partition split-brain | epoch fence token at storage layer + split-brain marker | M–L | P1-1 fence work |
| P1-6 | **HOST-M6/M8/M7** host hardening PR | scope host-service accepts; fsync before paused; per-sandbox cmd mutex | S each | — |
| P1-7 | **SEC-M1** per-host S3 creds | prefix-scoped IAM/STS; delete dead `ADMIN_TOKEN` line | M | — |
| P1-8 | **SEC-N3** admin-org collision | reserve names; `metadata.system` lookup | S | — |
| P1-9 | **CP-M2/SEC-scale** shared rate store | move buckets/route cache to Redis before 2nd CP | M | DATA-N2, before HA |
| P1-10 | **CP-N1/N2** reconciler + idempotency | time-filter+index the coldboot CTE; `Idempotency-Key` | S + M | — |
| P1-11 | **SCALE-S2/S1** E2B compat honesty→completeness | pause honest-refusal now; stream/bg/PTY next | S / L | — |
| P1-12 | **SCALE-S3/S4a** noisy-neighbor + anti-spoof | `io.max` + `tc htb` per TAP; egress anti-spoof (with P0-5) | M | — |
| P1-13 | **DATA-M1/M2** deploy hygiene | DB-sourced fleet; hand-migration tracking | S each | — |
| P1-14 | **SCALE-S8** mTLS CP↔host | per-host certs/scoped tokens | M | after SEC-B1 |

### P2 — Scale / hardening (before "millions" + full E2B parity)

| # | item | effort | bites at |
|---|------|--------|----------|
| P2-1 | **SCALE-N4** denormalized `live_sandbox_count` | M | ~10^4–10^5 concurrent / thousands of hosts |
| P2-2 | **SCALE-N1** offload time-series (billing/audit/host_events) off primary; batch billing per-host | L–XL | ~10^5–10^6 concurrent |
| P2-3 | **SCALE-N5** shard CAS GC keyspace | M | millions of chunks |
| P2-4 | **SCALE-S7** cross-region resume/failover | M–L | any region outage |
| P2-5 | **SCALE-S4bc** L7/SNI egress + credential vault | L + L | enterprise sales |
| P2-6 | **DATA-M3/SCALE-S9** Terraform + K8s operator | M–L | BYOC/on-prem demand |
| P2-7 | **SCALE-N6** global warm-pool autoscaler | M | ~10^3–10^4 burst |
| P2-8 | **HOST-C3** durability redesign (RAID + replicated volumes) | XL | any host/disk loss |
| P2-9 | cleanup batch: CP-N3 audit retention, CP-M5, SEC-M2/M3/N2, DATA-M4 | S total | — |

### 30 / 60 / 90-day plan

- **Days 0–30 — Stop the bleeding.** All of **P0**. Security 1 eng-wk (P0-1/2/3), host
  isolation 1–2 eng-wk (P0-5/6/7/10/11), control-plane 3–5 days (P0-4/9), DR on a parallel
  infra track (P0-8: interim WAL this week, managed cutover in flight). **Milestone: safe to
  run Kortix's own prod agents** — P0 exit gate green.
- **Days 30–60 — Remove the pager.** All of **P1**. HA turned on (2nd CP behind LB, shared
  rate store, leader step-down + fence), full observability, alert dead-man's-switch,
  per-org fairness, E2B pause honesty. **Milestone: on-call has metrics, alarms fire during
  a real outage, no single-CP or leader-partition surprise.**
- **Days 60–90 — Bet-the-company + parity.** **P2** essentials: Terraform module + thin K8s
  operator (BYOC), E2B envd streaming/bg/PTY (drop-in claim), L7 egress + credential vault
  (the Cube security story), denormalized scheduler counts, region failover. **Milestone:
  credible public "drop-in E2B replacement" launch + a path-to-millions that's proven to
  ~100k in load test.**

---

## 4. Scale-to-Millions Plan (ordered bottlenecks)

| # | bottleneck | mechanism | bites at | fix |
|---|-----------|-----------|----------|-----|
| 1 | **Billing sampler** (CP-B1) | O(n) sequential per-row loop exceeds 60s cadence | **~5k concurrent** | set-based writes w/ elapsed time (P0-9) |
| 2 | **Isolation-off hosts** (HOST-N2) + noisy-neighbor (SCALE-S3) | slice-not-loaded fallback; no io.max/tc | **~10²–10³ / host** | fail-closed (P0-11) + io.max/tc (P1-12) |
| 3 | **reconciler coldboot CTE** (CP-N1) | untimed full-scan of `host_commands` every 10s | **~1M rows** (sustained create over 7d) | time-filter + index (P1-10) |
| 4 | **Warm-pool drain** (SCALE-N6/S5-residual) | per-host pool, no global admission | **~10³–10⁴ burst** | global pool-admission + autoscaler (P2-7) |
| 5 | **Scheduler per-host COUNT(\*)** (SCALE-N4) | correlated subquery per candidate host per create, on primary | **~10⁴–10⁵ / thousands of hosts** | denormalized `live_sandbox_count` (P2-1) |
| 6 | **Connection ceiling** (DATA-N2) | no pooler; 2nd CP → 128 conns vs `max_connections=100` | **the moment a 2nd CP is added** | PgBouncer / managed pooler (P0-8/P1-9) |
| 7 | **Single Postgres primary** (SCALE-N1) | billing+audit+queue+scheduler+lease all on one primary; ~16.7k billing inserts/s at 1M sbx | **~10⁵–10⁶ concurrent** | partition/offload time-series, read replicas, batch billing (P2-2) |
| 8 | **CAS GC scan** (SCALE-N5) | full bucket LIST under one prefix | **millions of chunks** | shard keyspace, incremental GC (P2-3) |
| 9 | **Single L2 bridge / IP /16** (SCALE-N3) | *non-issue while host-local NAT holds* | only if hosts share one bridge | keep host-local; never collapse to shared L2 |
| 10 | **Region strand** (SCALE-S7) | region fixed at create | any region outage | cross-region resume from S3 archive (P2-4) |
| 11 | **S3 backup / durability** (HOST-C3) | RAID0 + async pause-only push | any host/disk loss | RAID1/10 + replicated volumes + SLA (P2-8) |
| 12 | **Deploy fan-out** (DATA-M3) | sequential SSH from `deploy-hosts.sh` | **thousands of hosts** | Terraform + operator (P2-6) |

**Bottom line:** the concurrency core (spawn claim, capacity self-heal, leader election,
credit ledger) is correct and scales. The two structural things that stop "millions" are
**(1) a single Postgres primary carrying billing+queue+audit+scheduler** and **(2) the O(n)
billing sampler** — both start degrading in the low-thousands-to-~5k range, well below the
30–50k GA target. Everything else is MAJOR-and-below with additive fixes.

---

## 5. Observability & IaC Program

### Metrics (in-process, aggregated only on `/metrics` scrape — never per-request I/O)
- `aec_http_request_duration_seconds{route,method,status}` — histogram; use Hono
  `c.req.routePath` templates (not raw `:id` paths) to bound cardinality. Routes:
  `POST/GET /v1/sandboxes`, `/v1/sandboxes/:id/exec`, `/v1/sandboxes/:id/files*`.
- `aec_host_command_latency_seconds{op}` — from `host_commands.result.spawnTimeMs`,
  computed once per scrape (15–30s), not per request.
- `aec_billing_sampler_cycle_seconds`, `aec_reconciler_cycle_seconds` — regression alarms
  for CP-B1 / CP-N1 cliffs.
- `aec_singleton_fired_while_not_leader_total` — must stay 0 (DATA-C1 canary).
- `pt-vms.slice` `memory.events.oom_kill` (host) — must stay 0 (HOST-C2 canary).
- nft drop counters on the L2/anti-spoof/metadata rules (HOST-B2 / SEC-N1 canaries).

### Traces
- Keep `tracesSampleRate=0` steady-state; wire `PT_SENTRY_TRACES_SAMPLE_RATE` into an
  **OPS.md incident runbook step** ("bump to 0.1 during an active incident, revert after").

### Logs
- Ship systemd journal (`platinum-control-plane`, `platinum-host-agent`) off-box via
  `vector` → Better Stack (already paid for Sentry ingest). Closes DATA-N4 (a CP-box loss
  today loses all `journalctl` history — same blast radius as B1, for logs).

### Alerts
- Add `db_unreachable` synth alert + external `/health` uptime monitor (dead-man's-switch)
  — DATA-C2.
- After DATA-C2 lands, add `p99_latency_spike` / `error_rate_spike` as `alert-cron` checks
  — never add checks to a system that can still go silently blind.

### SLOs (publish on the status page)
- `POST /v1/sandboxes` p50 < 1s / p95 < 5s (already the smoke-test bar in
  `prod-bringup-runbook.md:236` — codify it).
- API availability 99.9% monthly (trackable via existing `status_samples`).
- Sandbox create success rate > 99% (derivable from `aec_sandboxes`/`aec_commands` deltas).
- CP-loss RPO ≤ 5 min / RTO ≤ 15 min (DATA-B1 targets).

### Scraper (DATA-N3)
- Prometheus + Grafana on the CP box (static scrape `localhost:3000/metrics` with admin
  token) **or** push to Better Stack (reuse the vendor). Either is S-effort.

### IaC adoption (DATA-M3 / SCALE-S9) — staged, never requires downtime
1. **Stage 1 (S):** commit a real (DB-sourced) `infra/hosts.fleet` — closes DATA-M1.
2. **Stage 2 (M):** Terraform/OpenTofu for pure cloud-API state already abstracted in
   `infra/scripts/providers/{aws,scaleway,hetzner}.sh` — hosts, DNS, LB, managed-PG.
   **Additive: `terraform import` existing resources, zero downtime by construction.**
3. **Stage 3 (L):** nightly `terraform plan` in CI (mirrors `db-drift.yml`) that **pages on
   non-empty diff, detect-only** — do not auto-apply against live prod hosts.
4. **Keep `01-bootstrap.sh`'s KSPP/GRUB/sysctl work as bash** — genuinely imperative
   kernel prep; forcing it into Terraform is a net loss.
5. **Thin K8s operator (later):** CRDs `Sandbox`/`Host`, reconcile → the existing
   `host_commands` queue (already SKIP-LOCKED, the right seam). Don't rewrite the dataplane;
   wrap it. Table-stakes for BYOC/on-prem enterprise demand.

---

## 6. Competitive Parity Backlog vs E2B (launch-ranked) + adopt from CubeSandbox

**Where Platinum is AHEAD (lead the pitch):** native GPU (VFIO) passthrough — **E2B has
none at any tier** — ~14 ms warm-claim creates, ~4 ms continuous-backup pause window,
Ed25519-signed snapshots, server-side find/grep/replace, four-surface SDK/CLI/MCP,
webhooks w/ HMAC+DLQ.

**Launch-ranked gaps to close for a credible "drop-in E2B replacement":**
1. **E2B envd streaming exec + background + PTY** (SCALE-S1, BLOCKER) — buffered 300s
   `Process.Start` breaks every agent framework. Stream + process-handle registry + bridge
   `pty.*` to the existing terminal WS.
2. **E2B pause/resume memory preservation** (SCALE-S2, CRITICAL) — today silently disk-first
   cold-boots. Ship honest refusal now (`keepMemory:true`→501); true memory pause later.
3. **Per-sandbox disk-I/O + network throttling** (SCALE-S3) — `io.max` + `tc htb` per TAP.
   One tenant's `dd`/traffic must not degrade the host.
4. **Per-org quotas / warm-pool fairness** — the atomic in-flight cap (default 10) already
   exists (SCALE-S5 refuted); add tier-aware caps + global pool-admission (SCALE-N6).
5. **CP HA + region failover** (SCALE-S6/S7) — HA machinery exists; enable a 2nd CP + managed
   HA PG; add cross-region resume.
6. **L7/SNI egress + anti-spoof** (SCALE-S4) — CIDR-only + spoofable today; enterprises
   require `*.openai.com` allowlists. Clearest security-story gap vs both rivals.
7. **mTLS CP↔host** (SCALE-S8) — per-host creds, not shared `ADMIN_TOKEN`.
8. **IaC deploy path** (SCALE-S9) — Terraform module minimum; K8s operator for BYOC.
9. Minor compat: `WatchDir`, `SendSignal`/`StreamInput`/`Process.List`, template-build via
   SDK, fix the `state` enum collapse (everything non-running → `paused`, `map.ts:43`),
   huge-file streaming via signed URLs (not RAM-buffered).

**Adopt from CubeSandbox (blueprint, not wholesale rewrite):**
- **Stateless CP + shared state store** — the pattern (already have leader election + a PG
  work queue; just finish HA), not the store (keep PG, don't move to Redis for coordination).
- **eBPF dataplane (CubeVS) / TAP-interface egress matching** — even without full eBPF, move
  egress from spoofable `ip saddr` to TAP-interface matching (folded into HOST-B2).
- **L7 egress proxy + credential vault (CubeEgress)** — the biggest security differentiator
  both rivals ship and Platinum lacks; directly answers enterprise exfiltration concerns.
- **containerd Shim v2 (CubeShim)** — ride standard containerd/Buildkit/OCI tooling instead
  of bespoke `/from-image` build paths. Not launch-blocking.
- **Flat COW snapshots** — Platinum's CAS is already content-addressed/chunk-shared; mostly
  already had. Verify the delete path never orphans shared chunks.

---

## 7. What's Strong — Do NOT Rebuild

**Control-plane core**
- **Self-healing capacity accounting** — `*_allocated` is a hint the 10s reconcile sweep
  overwrites from the authoritative live set; an entire class of leak bugs converges in ~10s.
  Best property in the system.
- **Spawn transaction** — per-org advisory lock *first*, then cap+placement+INSERT+enqueue
  atomically. Old TOCTOU is fixed.
- **Credit ledger** — idempotent grants keyed on `stripe_event_id`, `FOR UPDATE`
  serialization; Stripe redelivery can't double-grant.
- **Leader-election design** — pooler-safe renewable DB lease, DB-clock expiry, self-fencing
  exit (the one error-branch gap = DATA-C1, not a design flaw).
- **Reconciler reap safety** — circuit breakers, visible `failed-start` tombstones (never
  silent `deleted_at`), in-flight-op exclusions, host-unreachable suppression — scarred by
  incident.

**Host layer**
- **vsock-RPC auth stack** (source-IP allowlist → TLS+CA self-check → constant-time bearer →
  path/symlink containment), **singleton flock**, **comprehensive leak reapers** (orphan-CH
  via `/proc/*/fdinfo`, orphan-TAP, fail-closed keep-set evictors), **per-VM cgroup scoping +
  `pt-vms.slice` host-agent shield**, **atomic all-or-nothing `claimGPUs` + `rebindVfioPci`
  Xid-140 guard**, **atomic single-use bootstrap-token claim**, **vsock-cert
  SAN-in-registered-IPs pinning**, `hostSelfGuard` on every host route *except* `/register`
  (that exception is HOST-B7).

**Data / deploy / tenancy**
- **Blue-green CP swap** (health-gated, auto-rollback, real measured zero-failure cutover),
  **migration CI gates** (immutability/idempotency/drift), **`preflightDB()` crash-loop
  guard**, **outside-the-box smoke tests**.
- **Sandbox-data continuous-backup** — `verify/p1-wave7-continuous-backup-e2e.sh` is a real,
  drilled create→backup→kill-CH→restore→verify-marker path. **Note:** B1's control-plane PG
  DR is a *different, harder* problem (continuous WAL of a relational store) — don't scope it
  as "copy what we do for sandboxes."
- **Per-request tenancy model** — consistent `orgScope`, cache-key mirroring the scope
  predicate, atomic bootstrap consume, fail-closed secrets, audited `ADMIN_TOKEN`.

**Engine (the pitch)** — native GPU passthrough, warm-claim creates, UFFD on-demand restore,
chunked CAS+S3 distribution, cross-host migration/failover.

---

## 8. The First Week (start Monday, in order)

**Mon**
1. Ship **SEC-B1** host-role split (P0-1) — the single highest-leverage fix; ~40 LoC, merge
   this afternoon. Grep all 18 `role === 'admin'` sites, classify admin-only vs host-allowed,
   ensure `/internal/gc/*` still allows `'host'`.
2. Kick off the **DATA-B1** decision on a parallel infra thread: confirm Scaleway Managed PG
   (HA), delete the PlanetScale runbook (DATA-N1), start provisioning (long lead time).

**Tue**
3. Ship **HOST-B7/SEC-C2** `/register` binding (P0-2) — one CP self-guard.
4. Ship **DATA-B1 interim WAL script** (P0-8): `pg_basebackup`+`wal-g`→existing S3 + a canary
   row; this de-risks total data loss *today* without waiting on the managed cutover.
5. Land **DATA-C3** migration-index CI lint + `lock_timeout` (P1-3) — must precede P0-9.

**Wed**
6. Ship **SEC-C1/CP-B4** pre-auth throttle + **CP-M1** per-org spawn bucket (P0-3).
7. Ship **CP-C1** proxy timeouts (P0-4).

**Thu**
8. Ship the **host isolation PR** (P0-5/6/10/11): bridge-family L2 drop + per-TAP anti-spoof
   + `169.254.0.0/16` metadata drop + mem reservation + fail-closed slice check. Stage on ONE
   host, verify guest→internet still works before any fleet rollout.
9. Ship **HOST-B5** crash-recovery keep-on-timeout (P0-7) and run the 2s-probe repro on a busy
   host under deploy load.

**Fri**
10. Ship **CP-B1/DATA-B2** set-based billing sampler + `billing_events` rollup/purge (P0-9),
    behind the DATA-C3 lint. Load-test at 20k synthetic running rows.
11. Write **`verify/pg-restore-drill.sh`** and run the first restore drill against the interim
    WAL archive; measure RPO/RTO.
12. **Fleet rollout** of the Thu isolation PR host-by-host once the single-host bake is green;
    add the nft drop counters to `/metrics`.

**End-of-week gate:** host keys are no longer admin; `/register` can't be spoofed; the CP
survives an unauthenticated flood and a wedged host; no host takes tenants without L2
isolation + metadata drop + a loaded cgroup slice; a killed CP restores from the interim WAL
archive in a drill; the billing sampler bills real elapsed time. That clears the "safe to run
Kortix's own prod agents" bar for everything except the full managed-PG cutover (in flight)
and GPU hosts (gated on HOST-C1, land next).
