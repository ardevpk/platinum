# 00 — Platinum Launch-Readiness Verdict

**From:** VP Infrastructure
**Date:** 2026-07-22
**Inputs:** control-plane (01), host-layer (02), data/obs/deploy (03), security/tenancy (04), competitor-gap (05)
**Bar:** run Kortix's own production agents on this **and** launch publicly as a drop-in E2B replacement.

---

## 1. Verdict

# 🔴 NO-GO (today) → GO-WITH-CONDITIONS in ~30–45 days.

**Single most important reason:** Three *independent, each individually company-ending* holes are open — a host API key is full control-plane super-admin (any guest→host escape = fleet takeover + all-tenant data), VMs on a host share one L2 domain so a guest can reach any neighbor tenant's ports, and the entire control plane sits on one unreplicated Postgres with hours-RPO manual recovery. A product whose entire premise is "safely run untrusted code and don't lose your data" does not yet meet either half of that promise. **The good news:** the engine underneath is genuinely strong and most blockers are surgical (hours-to-days), not rewrites — this is a 30–45 day hardening sprint, not a re-architecture.

---

## 2. Production-Readiness Scorecard (1–5)

| Dimension | Score | One-line |
|---|---|---|
| **Correctness / HA** | **2** | Spawn/credit/capacity core is concurrency-correct and self-healing, but the billing sampler can't finish a cycle at scale (5× silent under-billing), leader-election fails open into split-brain on an asymmetric partition, and there is no CP HA. |
| **Host isolation & safety** | **2** | Per-VM cgroup scoping and the vsock-RPC stack are excellent, but VMs share one L2 bridge (cross-tenant reach), crash-recovery SIGKILLs healthy VMs on routine deploys, and egress is IP-spoofable — the core isolation promise is not met. |
| **Data durability / DR** | **1** | Unreplicated Postgres SPOF with manual `pg_dump`, pause-only async fire-and-forget S3 backup, host-local volumes with no replication, and infra references NVMe **RAID0** — a single disk loss permanently loses running sandboxes, volumes, and control-plane state. |
| **Observability** | **2** | Fleet-health gauges and incident-driven alerting are real and good, but there is no per-route latency/error metric, no request/correlation IDs, and the alert system queries the same Postgres whose outage is the #1 scenario — so it reports "all clear" during the worst case. |
| **Security / tenancy** | **3** | Per-request tenancy is genuinely well-built (consistent `orgScope`, cache-key mirroring, atomic bootstrap consume, fail-closed secrets), dragged down by one architectural hole (host key = admin role) and zero pre-auth rate limiting (trivial CP-wide DoS). |
| **Deploy / ops maturity** | **3** | Blue-green swap, health-gated rollout + auto-rollback, and real migration-safety CI gates are better than most Series-A shops — but there is no IaC/state, the prod fleet inventory is an untracked gitignored file, and DB DR is a checklist item, not automation. |
| **Competitive completeness vs E2B** | **2** | Engine is ahead of the field (native GPU, ~14 ms warm-claim, ~4 ms continuous-backup pause, Ed25519 snapshots), but envd compat is ~35% (no streaming/PTY/background exec), pause/resume silently degrades vs E2B's headline contract, and there's no throttling/quotas/HA/L7 egress. |

---

## 3. Consolidated BLOCKER List (ranked — MUST fix before Kortix prod or public launch)

Deduplicated across all five reviews. Each is either a company-ending blast radius or a launch-credibility break. Ranked by (blast radius × likelihood ÷ fix cost).

### B1 — Host API key is granted `role:'admin'` → guest→host escape = full fleet takeover
- **Source:** 04-B1 (PROVEN). Reframes 01/10 "rotation" framing — the defect is granting global admin at all.
- **Blast radius:** entire fleet + every tenant's data + code-exec into any sandbox. `pt_live_` host keys satisfy `requireAdmin`/`orgScope` admin-bypass, so one escaped microVM (the thing this product must assume is attempted daily) or a leaked `/var/lib/platinum/host-api-key` mints bootstrap tokens, drains/deletes the fleet, and reads/execs into every org.
- **Fix:** add a distinct `role:'host'` usable only on host-self routes; require `role==='admin' && !auth.hostId` in `requireAdmin` and `orgScope`. **~40 LoC, one enum value, no schema change.** This is the highest-leverage fix in the whole memo.

### B2 — No L2 cross-tenant network isolation → a guest can reach any neighbor tenant's ports
- **Source:** 02-B1 (PROVEN).
- **Blast radius:** every co-resident sandbox on a host. All VMs share `pt-br0` in one `/16`; intra-bridge traffic is L2-switched and never hits the sole L3 `drop`, `br_netfilter`/`bridge-nf-call` is never enabled, and the primary `host-install.sh` omits the drop rule entirely. `nmap 10.42.0.0/16` from a guest reaches neighbors' dev servers, redis, postgres, model endpoints.
- **Fix:** add a `bridge`-family nft (or ebtables) table dropping inter-port `pt-br0` traffic except to the gateway MAC, plus anti-spoof pinning TAP→allocated-IP; fold it into the host-agent startup path that is *guaranteed* to run, not a hand-run script.

### B3 — Control-plane Postgres is an unreplicated SPOF with no automated backup / WAL archive / HA
- **Source:** 01-C2, 03-B1, 05-gap5 (PROVEN doc + code; SUSPECTED infra). The single biggest cross-cutting finding.
- **Blast radius:** total platform outage + total data loss — every org's sandboxes, credits, billing, templates, API keys, the `leader_lease` table, and the alert system itself. RPO is "hours, manual" at best, unbounded if the checklist item was never run. All the blue-green CP HA sits on top of this one unprotected stateful box.
- **Fix:** managed PG or a hot standby + continuous WAL archive to S3 (S3 plumbing already exists — reuse it), target RPO ≤ minutes, a drilled restore runbook with measured RTO. Infra, not app code, but a hard gate for a "no data loss" service.

### B4 — No pre-auth rate limit → one unauthenticated client can DoS the whole control plane
- **Source:** 04-C1 (PROVEN).
- **Blast radius:** whole CP → whole fleet, from an unauthenticated origin. Every `/v1/*` and `/internal/*` request drives an indexed `api_keys` or `bauth_session` DB read *before* any throttle; a modest flood saturates the bounded localhost PG pool → hosts miss heartbeats → scheduler stalls. `spawn` limit is per-IP, not per-org.
- **Fix:** a pre-auth per-IP token bucket that 429s before any DB work + a cap on concurrent auth resolutions + a per-org bucket after auth for spend-increasing verbs.

### B5 — Crash recovery SIGKILLs healthy customer VMs on a slow probe (self-inflicted outage on every deploy)
- **Source:** 02-B2 (PROVEN).
- **Blast radius:** one VM per slow probe normally; **many VMs during any mass-restart / busy-host deploy** — a routine operation. `recoverRunningVMs` uses a hard 2 s `ch-remote` probe, deletes `api.sock` on timeout, then `sweepOrphanCH` SIGKILLs the now-untracked live CH. Running state lost; slow-but-healthy VMs permanently orphaned.
- **Fix:** treat probe-timeout as "keep, retry with backoff," never remove `api.sock`; have the orphan sweep skip any PID whose socket still resolves to a live jaildir until recovery *positively* concludes death.

### B6 — Sandbox data-path proxy has no upstream timeout → one wedged host exhausts CP sockets → fleet-wide data-path outage
- **Source:** 01-C1 (PROVEN).
- **Blast radius:** starts as "one host's sandboxes hang," escalates to whole-CP FD/socket exhaustion. `bunConnect` has no connect/read/idle timeout; a host that accepts TCP but never replies leaves the handler promise + upstream socket dangling forever.
- **Fix:** add `connectTimeout`, an overall deadline timer that resolves a 504 and tears down the socket, and a header-arrival deadline; reset on body progress for streams.

### B7 — `/register` accepts an attacker-chosen host `id` and overwrites an existing host's `public_ip` → tenant traffic MITM
- **Source:** 04-C2 (PROVEN).
- **Blast radius:** all sandbox/app preview traffic for a victim host redirected to an attacker IP, plus the CP-signed route hint leaked; escalates fleet-wide chained with B1. Any holder of a bootstrap token can repoint a live `ready` host.
- **Fix:** reject id-collision on bootstrap register unless the caller is that host's own key; bind the bootstrap token to host id/IP (the `/vsock-cert` route already has this IP-binding pattern).

### B8 — Billing/enforcement sampler is O(n) sequential → ~5× silent under-billing + minutes-lagged spend caps at scale
- **Source:** 01-B1 (PROVEN); compounded by 03-B2 (unbounded `billing_events`).
- **Blast radius:** whole-fleet revenue correctness + spend-cap containment. At 30–50k live sandboxes the per-row loop is 100k–150k serial DB round-trips and cannot finish inside its hard-coded 60 s window; it bills a fixed 60 s regardless of real elapsed time → chronic under-charge and an org can overspend its cap for minutes.
- **Fix:** replace the loop with 2–3 set-based `INSERT…SELECT`/grouped `UPDATE` statements carrying *actual elapsed seconds* per sandbox; add a rollup+purge for `billing_events` (copy the existing `audit_events` retention sweep).

> **Note on scope:** B1, B2, B4, B5, B6, B7 gate *any* multi-tenant traffic including our own prod agents. B3 gates the "no data loss" promise. B8 gates the revenue model at GA scale (invisible today).

---

## 4. CRITICAL List (launch with a pager + a written plan)

These don't block the door but each needs an owner, an alarm, and a fix date before public GA.

- **C1 — Leader-election fails open into unbounded split-brain** on an asymmetric/local partition of the current leader: it keeps believing it's leader while a healthy standby legitimately claims the expired lease → double-run billing/reconciler/GC for the partition's duration. (03-C1) Fix: step down defensively on a local `claim()` error + add `isLeader()`-at-action-site re-checks in `reconciler.ts`/`billing.ts` (the way `casGC.ts` already does).
- **C2 — Partition failover runs two live copies of a sandbox** (same identity, state divergence) until the returning host is fenced on reconnect. (01-C3) Fix: generation/epoch fence token enforced at the storage/backup layer.
- **C3 — GPU pool not reconstructed on host-agent restart** → double-assignment (EBUSY, all GPU spawns fail) or BDF leak with stale CUDA context to the next tenant. (02-C1) Fix: parse passed-through BDFs in `entryFromDisk`, repopulate `gpuInUse`/`vmGpuAssignments`. **Gate GPU hosts on this.**
- **C4 — Memory oversold past the slice cap** → kernel OOM-kills unpredictable tenant VMs under load. (02-C2) Fix: advertise `MemTotal × 0.85`, budget scheduler RAM ≤ slice `MemoryHigh`.
- **C5 — Alert system reports "all clear" during a total Postgres outage** — every check queries the DB whose loss is the scenario. (03-C2) Fix: a `db_unreachable` synthetic alert posted from the catch + an external uptime monitor on `/health` (also a dead-man's-switch on the cron itself).
- **C6 — Auto-applied migrations can't use `CONCURRENTLY`** (batched in one tx); a blocking index on hot `billing_events` already shipped once and no CI gate catches a repeat → fleet-wide write stall mid-deploy. (03-C3) Fix: CI lint flagging non-concurrent `CREATE INDEX` on hot tables + a `lock_timeout` on the migrate connection.
- **C7 — No per-request observability** — no per-route latency/error metrics, no request IDs, tracing off by default → materially longer MTTR on the "spawn is slow at 3am" incident this review is graded on. (03-C4) Fix: in-process route+status histogram serialized only on `/metrics` scrape; expose `host_commands` spawn-latency percentiles.
- **C8 — E2B envd compat is ~35%** — buffered-only exec (300 s cap, no streaming, no background, no PTY) and **pause/resume silently degrades to disk-first cold-boot**, contradicting E2B's headline memory-preserving contract. (05-gaps 1–2) Fix: wire the existing PTY/streaming/watch surfaces into the envd compat plane; make compat `pause` either preserve memory or *refuse loudly* rather than silently reset.
- **C9 — No per-sandbox disk-I/O or network throttling, and no per-org quotas** — one tenant's `dd`/traffic saturates the host; one org drains the 25-slot warm pool and starves everyone. (05-gaps 3–4) Fix: blkio cgroup + `tc htb` per TAP + a per-org concurrency/rate quota.

---

## 5. What's Genuinely STRONG (do not rebuild)

**Control-plane core**
- **Self-healing capacity accounting** — `*_allocated` is a hint the 10 s reconcile sweep overwrites from the authoritative live set; an entire class of leak bugs converges in ~10 s. Best property in the system.
- **Spawn transaction** — per-org advisory lock *first*, then cap+placement+INSERT+enqueue atomically; the old TOCTOU is fixed.
- **Credit ledger** — idempotent grants keyed on `stripe_event_id`, `FOR UPDATE` serialization; Stripe redelivery can't double-grant.
- **Leader-election design** — pooler-safe renewable DB lease, DB-clock expiry, self-fencing exit (one error-branch gap = C1, not a design flaw).
- **Reconciler reap safety** — circuit breakers, visible tombstones, in-flight-op exclusions, host-unreachable suppression — all scarred-by-incident.

**Host layer**
- **vsock-RPC auth stack** (source-IP allowlist → TLS + CA self-check → constant-time bearer → path/symlink containment), **singleton flock**, **comprehensive leak reapers**, **per-VM cgroup scoping**, and layered boot/pause degradation gates.

**Deploy / tenancy**
- **Blue-green CP swap** (health-gated, auto-rollback, backed by real measured zero-failure cutover samples), **migration CI gates** (immutability/idempotency/drift), **`preflightDB()` crash-loop guard**, **outside-the-box smoke tests**.
- **Per-request tenancy model** — consistent `orgScope`, cache-key mirroring the scope predicate, atomic bootstrap-token consume, `hostSelfGuard` pinning, fail-closed secrets, audited `ADMIN_TOKEN`.

**Engine (the pitch)**
- **Native GPU (VFIO) passthrough — E2B has none at any tier.** ~14 ms warm-claim creates, ~4 ms continuous-backup pause window, Ed25519-signed snapshots, chunked CAS+S3 distribution, and a four-surface **SDK/CLI/MCP** story. Lead every sales conversation with these.

---

## 6. Phased 30/60/90 Hardening Roadmap ("bet the company" ready)

### Days 0–30 — Stop the bleeding (close every BLOCKER)
*Goal: safe to run Kortix's own prod agents. All Section 3 blockers land.*
- **Security (1 eng-wk):** B1 host-role split, B4 pre-auth rate bucket, B7 register id/IP binding.
- **Host isolation (1–2 eng-wk):** B2 L2/bridge drop + TAP anti-spoof (fixes egress spoof too), B5 crash-recovery keep-on-timeout.
- **Control-plane (3–5 days):** B6 proxy timeouts, B8 set-based billing sampler + elapsed-time term + `billing_events` rollup/purge.
- **Data DR (infra, parallel track):** B3 — stand up managed PG or hot standby + WAL archive to S3; fix RAID0→RAID1/10; **write and drill a restore runbook with a measured RTO.** Publish a written durability SLA ("running-VM local state is not durable across host loss").
- **Exit gate:** an internal red-team can't reach a neighbor tenant or escalate a host key; a killed CP restores from backup with RPO ≤ 5 min in a drill; a deploy on a busy host loses zero running VMs.

### Days 30–60 — Remove the pager (close the CRITICALs + HA)
- **HA:** make the Bun CP request-handlers stateless and move rate-limit buckets + route cache to a shared store; the leader-elected worker pattern already exists — finish C1 (defensive step-down + action-site `isLeader()` re-checks) and C2 (epoch fence token). Enable a second CP node.
- **Capacity/GPU:** C3 GPU-pool reconstruction, C4 memory reservation.
- **Observability:** C5 external `/health` monitor + `db_unreachable` alert + cron dead-man's-switch; C7 per-route metrics, request IDs, spawn-latency percentiles scraped. C6 migration lint + `lock_timeout`.
- **Fairness:** C9 per-org quotas + warm-pool fairness gate (also the #1 competitive gap #4).

### Days 60–90 — Bet-the-company + competitive parity
- **IaC:** Terraform/OpenTofu module for DNS/LB + host inventory (kills the untracked `hosts.fleet` file, 03-M1) sourced from the `hosts` table; a thin K8s operator (CRD `Sandbox`/`Host` → existing `host_commands` queue) for BYOC/on-prem — table stakes for E2B's enterprise segment.
- **E2B compat completeness (C8):** wire streaming/background/PTY/watch into the envd plane; make pause preserve memory or refuse. This is the gate on the public "drop-in E2B replacement" claim.
- **Noisy-neighbor (C9):** blkio + `tc htb` per sandbox.
- **Egress security story — steal from Cube:** L7/SNI domain-allowlist egress proxy (`*.openai.com`) + a credential vault so secrets never enter the guest. This is the single biggest security differentiator both rivals ship and we lack; it directly answers enterprise exfiltration concerns.
- **Region failover:** cross-region move so a region outage doesn't strand sandboxes.
- **Cross-cutting:** disk-I/O throttle, huge-file streaming (signed URLs, not RAM-buffered), guest-kernel rotation on long-parked resume.

---

## 7. The Single Highest-Leverage Fix To Do First

**Give host keys their own `role:'host'` (04-B1).** ~40 lines, one enum value, no schema change — and it removes the largest blast radius in the entire system (a single guest→host escape or leaked key currently equals *fleet takeover + every tenant's data + code-exec into any sandbox*). Nothing else buys this much risk reduction per line of code. The Postgres DR track (B3) is the highest-*stakes* item and should start the same day on a parallel infra thread, but it's weeks of work; B1 is the one you merge this afternoon.

---

*Reviews are internal and were verified against source, not taken on faith. Where report 10 diverged from current code (host-key framing, unsalted-hash severity, already-fixed audit retention), reviewer 04/03 corrections stand.*
