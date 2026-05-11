# 07 — DaytoNah Control Plane & Scheduler

*Deep research note, May 2026.*
*Audience: engineering lead. Scope: design the control plane that drives Bun host-agents running Firecracker microVMs, from 1 host to 1M+ VMs.*

---

## 0. Framing

We are building a sandbox cloud. The "sandbox" is a Firecracker microVM with a templated rootfs, network, and lifecycle (create, run, suspend, resume, delete). The control plane is the brain: it accepts requests, decides which host runs each VM, tracks state, performs reconciliation, emits billing events, and exposes an API to users.

The substrate at our stage is intentionally boring:

- **Bun + TypeScript** for the API and workers (we can re-use type definitions across SDK and server)
- **Postgres** as the only stateful primitive (Scaleway Managed)
- **Bare-metal hosts**, each running a **Bun host-agent** that manages Firecracker locally
- **WireGuard** between control plane and hosts
- **REST + WebSocket** API; gRPC nowhere yet

We borrow architectural moves liberally from Fly.io's `flyd`/`flaps` ([Fly blog: Carving the scheduler out](https://fly.io/blog/carving-the-scheduler-out-of-our-orchestrator/)), Borg/Omega ([Borg, Omega, and Kubernetes — ACM Queue](https://queue.acm.org/detail.cfm?id=2898444)), Kubernetes scheduler design ([Scheduling Framework](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduling-framework/)), Sparrow ([Sparrow paper](https://people.eecs.berkeley.edu/~matei/papers/2013/sosp_sparrow.pdf)), and Postgres-backed schedulers like Oban / River ([River blog](https://brandur.org/river)).

---

## 1. Control plane topology

There are three honest options.

### 1a. Single-region monolith
One Postgres + N stateless API/worker nodes. Hosts in one region all talk to it. Simple to operate, simple to reason about. Latency to host-agent RPC is a few ms. This is **week 1 → ~50 hosts**.

### 1b. Per-region control plane + global plane
Each region (`fra1`, `par1`, `iad1`, …) runs its own complete control plane: API, workers, Postgres. A separate **global plane** owns user identity, orgs, API keys, billing aggregation, public DNS records, and a thin "where is sandbox X?" lookup table (`sandbox_id → region`).

This is the boring path Fly.io eventually settled on. The original Fly architecture used a single global gossip mesh on top of Consul for service discovery; it didn't scale and bit them with a contagious deadlock bug, after which they began a "regionalization" project producing a two-level scheme ([Fly Infra Log 2024-11-30](https://fly.io/infra-log/2024-11-30/), [InfoQ on Corrosion](https://www.infoq.com/news/2025/04/corrosion-distributed-system-fly/)). The lesson is: there is no benefit to a single global database for anything that can be region-local. Sandboxes are by far the largest table and they are intrinsically region-pinned (a microVM only runs on one host in one rack), so put their state in regional databases.

### 1c. Globally consistent everything
Spanner, FoundationDB, CockroachDB, or pgfdb ([Making Postgres distributed with FoundationDB](https://fabianlindfors.se/blog/making-postgres-distributed/)). Lovely abstractions, real-world tax in latency, debuggability, and cost. The Omega paper deliberately pushed to optimistic concurrency on a shared store ([Omega paper](https://cs.brown.edu/people/malte/pub/papers/2013-eurosys-omega.pdf)) precisely because contention on hot rows was the bottleneck. We get the same property cheaper with per-region Postgres and CAS on a `state_version` column.

### When do we shard the per-region database?

The trigger is **not** total VM count — it's write throughput. In a per-region DB the dominant writer is heartbeats (see §3) and state transitions during scheduling bursts. A single Postgres instance comfortably handles 5–10k writes/sec sustained on commodity managed hardware; people have run Postgres past 1.2bn records/month on a single instance ([Lessons learned scaling Postgres](https://gajus.medium.com/lessons-learned-scaling-postgresql-database-to-1-2bn-records-month-edc5449b3067)). If we keep heartbeats off the hot path (treat them as soft state, write only on transition or on a rate-limited cadence), one regional DB handles ~5,000 hosts and 100k–500k VMs without sharding.

When we exceed that, the right next step is **functional sharding by table**, not by tenant: move the `audit_events` table to its own DB first (it's append-only and grows fastest), then `usage_events`. Tenant sharding (`shard_key = tenant_id`) only when a single region has thousands of high-throughput tenants — at which point we are already past 1M VMs and should be hiring a database team.

### Recommendation
Start at **1a**. The repository must be structured so the schema and worker code are region-agnostic from day one (no global counters, no auto-increment IDs from a singleton table — use ULIDs). The transition from 1a → 1b is mechanical when we add a second region: split the Postgres, hoist the global tables to a global DB. Skip 1c.

---

## 2. State store

We picked Postgres, and we will be questioned about it. Document the reasoning explicitly.

**Postgres pros at this stage:**
- ACID transactions — we get atomic "find-host + reserve-capacity + insert-vm" for free
- `jsonb` for schema-flexible bits (template config, network config, labels) without needing a migration each iteration
- `LISTEN/NOTIFY` for sub-millisecond change events (River-style: schedule worker wakes immediately on insert) ([River blog](https://brandur.org/river))
- `SELECT ... FOR UPDATE SKIP LOCKED` — the bedrock of any Postgres job queue ([SKIP LOCKED for queues](https://www.netdata.cloud/academy/update-skip-locked/))
- Logical replication for read replicas, backups, and (later) shard splits ([PgDog/Gadget on online sharding](https://gadget.dev/blog/sharding-our-core-postgres-database-without-any-downtime))
- Ops maturity — every cloud has it, every engineer knows it

**etcd:** the right choice if we wanted a CRD-style watch model and were happy with 2GB-ish state ceilings. We're not — sandboxes have user-supplied metadata that bloats fast, and we want ad-hoc SQL for support and billing.

**FoundationDB:** technically excellent (5-second-transaction ceiling notwithstanding — see [pgfdb](https://news.ycombinator.com/item?id=44072738)), but small ops community and we don't need its strengths yet.

**Corrosion / CRDT:** Fly.io built Corrosion because their global Consul cluster cracked at 40+ regions and >1 million Machines ([Corrosion blog](https://fly.io/blog/corrosion/), [GitHub](https://github.com/superfly/corrosion)). It is gossip-replicated SQLite with cr-sqlite CRDTs for last-write-wins on a row. The takeaway for us is *not* "use Corrosion" — they built it because Consul wouldn't go further; we are nowhere near that scale. The takeaway is "eventual consistency between regions is fine for routing/proxy data, but the authoritative store for a sandbox should be a single regional database."

### When does Postgres stop scaling for our model?

Realistic numbers (single managed Postgres, ~16 vCPU / 64 GB / NVMe):

| Limit | Approximate cliff |
|---|---|
| `sandboxes` row count (with partitioning by `created_at` month) | 1–5 billion rows fine, queries on hot partition ([Tiger Data on billions of rows](https://www.tigerdata.com/blog/handling-billions-of-rows-in-postgresql)) |
| Concurrent writers | ~5k TPS sustained, 20k peak |
| Heartbeat-style row updates | becomes the dominant load past ~5k hosts at 5s interval |
| Connection count | ~500 useful, beyond that PgBouncer in transaction mode |
| Logical replication slot lag | watch this; unbounded under bursty load |

So a per-region Postgres holds up to **roughly 5,000 hosts and 500k–1M VMs per region** before we need the next architectural step.

---

## 3. Host registry & heartbeats

Every host-agent on boot does a `register_host` RPC: introduces itself with `host_id`, kernel/firecracker versions, advertised capacity (cpu, ram, disk), region, rack, IP, public key. The control plane upserts the row.

After registration, the host emits **two streams**:

1. **Heartbeat** — every `T_hb` seconds, "I'm alive, here's my last_seen timestamp." Implemented as a single `UPDATE hosts SET last_heartbeat_at = now(), agent_state = $1 WHERE host_id = $2` from the host-agent. Cheap UPDATE on a primary key.
2. **State telemetry** — every `T_telem` seconds, a richer payload: per-VM observed state, free capacity, recent failures, kernel pressure metrics. Lower frequency.

### Interval and freshness window

The trade-off is detection latency vs. write load.

- `T_hb = 5s`, `freshness_window = 20s`. At 5,000 hosts that's 1,000 UPDATEs/sec — fine.
- "Healthy" = `last_heartbeat_at > now() - 20s` AND `agent_state = 'ok'`.
- "Degraded" = 20s–60s late (no new placements, but existing VMs presumed running)
- "Down" = >60s late (mark host `Lost`; trigger reconciliation)

Best-practice on this is well documented: pick sensible intervals, require multiple misses before declaring down, and never use a single missed beat ([Heartbeat pattern in distributed systems](https://medium.com/@a.mousavi/understanding-the-heartbeat-pattern-in-distributed-systems-5d2264bbfda6)).

### Detecting a partitioned host that thinks it's healthy

Pure heartbeats don't catch this. A host can have full network to the database but be partitioned from its tenants' clients, or vice versa. Mitigations:

- **Bidirectional liveness** — host-agent calls a control-plane "ping" RPC every `T_hb`; control-plane pings the host at `T_hb * 2`. Both sides record; both sides participate in marking-down. (This is what Borg's borglet does.)
- **External health probes** — a small region-local prober pulls a metrics endpoint from each host directly. If the prober sees "down" but heartbeat is "ok," that's a partition signal — do not place new VMs but don't immediately kill running ones.
- **Quorum on partition** — when two of {heartbeat row, control-plane ping, prober} disagree, pessimistically refuse new placements on that host.

### Lock-free heartbeats

Heartbeats must never block scheduling. Don't put them in the same connection pool. Either:
- Dedicated PgBouncer pool just for heartbeats (transaction mode)
- Or batch them via a region-local "heartbeat collector" (Bun process) that aggregates into a single multi-row UPDATE every 1–2 seconds. This is the same trick Oban uses to keep notification load bounded ([Oban scaling docs](https://hexdocs.pm/oban/scaling.html)) and what `recall.ai` recommends for the inevitable LISTEN/NOTIFY scaling pain ([Postgres LISTEN/NOTIFY does not scale](https://www.recall.ai/blog/postgres-listen-notify-does-not-scale)).

---

## 4. Resource accounting

Each `hosts` row tracks:

```
total_cpu_millis, total_ram_mb, total_disk_gb           -- physical
reserved_cpu_millis, reserved_ram_mb, reserved_disk_gb  -- system overhead (host OS, agent, hypervisor)
allocated_cpu_millis, allocated_ram_mb, allocated_disk_gb  -- sum over running+stopped VMs
overcommit_cpu_ratio, overcommit_ram_ratio, overcommit_disk_ratio
```

Allocatable = `(total - reserved) * overcommit - allocated`. A VM fits if all three allocatables are non-negative after subtraction.

### Overcommit guidance

These come from production hypervisor experience:

- **CPU**: aggressive overcommit is cheap when workloads are bursty/idle. Hyper-V and KVM communities cite **3:1 to 5:1** as the safe production zone for general-purpose mixed workloads, with up to **10:1** seen in homogeneous low-utilization workloads like dev sandboxes ([Hyper-V vCPU Overcommit](https://medium.com/@leoyeh.me/mastering-the-ratio-the-definitive-guide-to-hyper-v-vcpu-overcommit-21f30ac02e82), [KVM/Red Hat overcommit guide](https://docs.redhat.com/en/documentation/red_hat_enterprise_linux/5/html/virtualization/sect-virtualization-tips_and_tricks-overcommitting_with_kvm)). Default `overcommit_cpu_ratio = 4.0` for dev sandboxes; 1.0 for paid "dedicated" tier.
- **RAM**: dangerous to overcommit unless you have ballooning + KSM. Firecracker has balloon support and we should use it. OpenStack default RAM allocation ratio is 1.5:1 ([OpenStack overcommit docs](https://docs.openstack.org/arch-design/design-compute/design-compute-overcommit.html)). Default `overcommit_ram_ratio = 1.0`; can be raised to `1.25` for dev tier with balloon driver active.
- **Disk**: only safely overcommittable via thin provisioning + per-tenant quotas + an eviction policy. Default `overcommit_disk_ratio = 1.0` until we ship the cleaner.

### Per-tenant quotas

Quotas live on the org row: `max_active_sandboxes`, `max_total_cpu_millis`, `max_total_ram_mb`, `max_total_disk_gb`, `max_cpu_hours_per_day`. Enforced **before** scheduling (cheap query: `SELECT SUM(...) FROM sandboxes WHERE org_id = $1 AND state IN ('Running','Starting',...)`). Cached in Redis-or-equivalent if the SUM gets hot, but at a few thousand orgs per region it does not.

---

## 5. Scheduler algorithm

The job: given `request{cpu, ram, disk, template_id, region, anti_affinity, optional_pinned_host}`, return `host_id` quickly. Budget: **<50ms p99** because cold-start latency is dominated by user perception.

### Algorithm choices on the table

**Greedy bin-packing (best-fit decreasing).** Pick the host with the smallest remaining capacity that still fits. Maximizes packing density. Problem: requires a global ordered view of hosts, contention on the hottest host. Borg variants do this.

**Random-fit-with-K-of-N (Sparrow / power-of-two).** Sample K hosts at random, score them locally, pick the best. The Sparrow paper ([Sparrow](https://people.eecs.berkeley.edu/~matei/papers/2013/sosp_sparrow.pdf)) showed that batch sampling — pick `d * m` random workers, place `m` tasks on the `m` least loaded — gets within 12% of an ideal scheduler at sub-second latency. The "power of two random choices" theory says even d=2 dramatically outperforms pure random ([NGINX P2C blog](https://www.f5.com/company/blog/nginx/nginx-power-of-two-choices-load-balancing-algorithm)). HAProxy, NGINX, Envoy, and Kubernetes all ship variants of this.

**Two-phase filter→score (Kubernetes).** Filter plugins eliminate hosts that don't fit; score plugins assign integer ranks; pick highest weighted sum ([K8s Scheduling Framework](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduling-framework/)). Kubernetes also takes the optimization that if it has identified enough feasible nodes (default: 50% of cluster, minimum 5%), it stops searching and proceeds to score ([K8s Scheduler Performance Tuning](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduler-perf-tuning/)).

**Optimistic concurrency (Omega).** Multiple schedulers race to assign; the loser retries. Omega used optimistic CC on a Paxos store ([Omega paper](https://cs.brown.edu/people/malte/pub/papers/2013-eurosys-omega.pdf), [Borg/Omega/K8s ACM Queue](https://queue.acm.org/detail.cfm?id=2898444)). Pattern in Postgres: each host has a `state_version` column; a scheduler reads it, picks the host, then `UPDATE hosts SET allocated_cpu = ..., state_version = state_version + 1 WHERE host_id = $1 AND state_version = $2`. If 0 rows updated, retry with a different host.

### Recommendation for DaytoNah

We are at 10s of requests/sec, latency-sensitive, with strong template-affinity preferences. The right shape is **two-phase, K-of-N sampled, optimistic-CC committed**:

1. **Filter SQL** — `SELECT host_id, allocated_cpu, ... FROM hosts WHERE region = $1 AND state = 'healthy' AND allocatable_cpu >= $2 AND allocatable_ram >= $3 AND allocatable_disk >= $4 AND host_id NOT IN ($anti_affinity_set) ORDER BY random() LIMIT 16`. Limit-16 is the K of K-of-N. The `random()` is a deliberate Sparrow-style sample. With proper indexes (partial index on `state = 'healthy'`, generated columns for allocatables) this is sub-millisecond.
2. **Score in Bun** — for each candidate, compute a score = `(template_cached ? 1000 : 0) + (warm_pool_match ? 500 : 0) - utilization_pct`. Template-affinity dominates other signals. (See §6.)
3. **Commit via CAS** — `UPDATE hosts ... WHERE host_id = $best AND state_version = $seen`. On failure, drop that host and try the next-best. After 3 failures fall back to a fresh sample.

This pattern is what Fly's `flaps` does, framed as a market: "to reserve space in a region, flaps collects capacity information from all the flyds in that region, and then runs a quick best-fit ranking over the workers with space using simple linear interpolation… flaps doesn't hold on to any state" ([Carving the scheduler out](https://fly.io/blog/carving-the-scheduler-out-of-our-orchestrator/)). The key insight from Fly is that *the scheduler is stateless*; the database (or in Fly's case, the worker fleet itself) is the state.

---

## 6. Template / image affinity

Booting a Firecracker VM from a 4 GB template the host has never seen takes seconds (download from object storage + decompress + verify). Booting from a template the host has cached takes ~150ms ([Firecracker README](https://github.com/firecracker-microvm/firecracker)). Template affinity dwarfs every other scheduling signal.

Mechanism:

- Each host maintains a local cache of templates in `/var/lib/daytonah/templates/<template_id>/<digest>/`.
- Host-agent reports cached templates in its telemetry stream → `host_template_cache(host_id, template_id, last_used_at)` table, upserted.
- Scheduler scoring multiplies "host has template" weight by 10× the next factor.

If no host in the candidate set has the template cached, schedule on the *least-loaded* host and proactively kick off a background prefetch on `K=5` random hosts in that region, so the next request for that template has a good chance of hitting a cached host. This is the same intuition behind the K8s `ImageLocality` plugin.

### Cache eviction

LRU on the host with a configurable max size (`templates_cache_max_gb` per host). The host-agent owns eviction; it reports back `template_evicted` events. Refusal: never evict a template currently mapped to a running VM's drives.

---

## 7. Warm-pool management

A warm pool is a set of *pre-booted* sandboxes for popular templates, idling and ready to be claimed. This is exactly how E2B hits sub-200ms cold starts ([E2B breakdown](https://memo.d.foundation/breakdown/e2b)) and how Fly Machines suspend/resume buys instant restart ([Fly Machine states](https://fly.io/docs/machines/machine-states/)).

### Sizing the pool

For each `(template_id, region)` we keep `target_warm_count` pre-booted sandboxes. Two ways to derive it:

1. **Static config** — easy, wrong. Always either over- or under-provisioned.
2. **EWMA forecast + safety margin** — track create-rate per minute as `r_t`; smoothed `r̂_t = α * r_t + (1-α) * r̂_{t-1}` with `α=0.2` (5-minute half-life). Target = `ceil(r̂_t * lead_time + safety_z * stdev)`. Lead-time is the time-to-boot-fresh (~3s for a cold template). `safety_z` is the z-score for desired hit-rate (1.65 = 95%, 2.33 = 99%).

This same shape appears in autoscaling literature and the AWS EC2 Auto Scaling warm pool design ([AWS warm pools](https://docs.aws.amazon.com/autoscaling/ec2/userguide/ec2-auto-scaling-warm-pools.html)). SkyPilot's December 2025 release added autoscaling pools that scale up and down based on queue length ([SkyPilot 0.11](https://blog.skypilot.co/announcing-skypilot-0.11.0/)), which is a simpler version of the same idea suitable when "queue" is observable.

### Implementation

Per-region worker `warm_pool_keeper` runs every 10s:

1. For each tracked `(template_id, region)`, compute target via EWMA (table `warm_pool_demand`).
2. Compute current `warm_count` = sandboxes with state `WarmAvailable` for that key.
3. If `warm < target`, enqueue create jobs distributed across cached hosts.
4. If `warm > target * 1.5`, drain oldest idle warm VMs (keep 30s grace).

When a user requests a sandbox of that template, the API picks one of the warm sandboxes by `UPDATE … SET state='Claiming', tenant_id=$1, idempotency_key=$2 WHERE state='WarmAvailable' AND template_id=$3 RETURNING *` (CAS via state). This delivers sub-200ms cold-start, and degrades gracefully (cold-boot path) if the pool is empty.

### Idle-TTL drain

A warm VM that has been idle for `warm_idle_ttl` (default 10 min) is killed regardless of forecast. Prevents perpetual capacity holdup.

---

## 8. State machine for a sandbox

```
                    create          schedule         start
                ┌────────────►Provisioning───►Starting───────►Running
                │                  │  ▲                          │
                │            FailedProvision                     │stop
                │                                                ▼
        Pending │                                            Stopping
                │                                                │
                │                                                ▼
                │       resume         ┌────resume──────────► Stopped
                └──────────────────────┤                          │
                                       │                       archive
                                       ▼                          │
                                   Resuming                       ▼
                                                              Archived
                                                                  │
                                                               delete
                                                                  ▼
                                                              Deleted

   Error states (any → here):
      FailedProvision, FailedStart, OrphanedOnHost, Lost
```

State semantics:

| State | Compute? | Disk? | Billable? | Visible via API? |
|---|---|---|---|---|
| Pending | no | no | no | yes (queued) |
| Provisioning | no | being created | no | yes |
| Starting | yes (booting) | yes | yes | yes |
| Running | yes | yes | yes | yes |
| Stopping | yes (winding down) | yes | yes | yes |
| Stopped | no | yes | disk only | yes |
| Resuming | yes (booting) | yes | yes | yes |
| Archived | no | offloaded to object storage | archive cost | yes (read-only) |
| Deleted | no | no | no | no (tombstone 30d) |
| FailedProvision | terminal err | no | no | yes |
| FailedStart | terminal err | yes | disk only | yes |
| OrphanedOnHost | running on host, no DB owner | yes | no | n/a |
| Lost | DB says running, no host has it | unknown | no | yes (alert) |

Transitions are gated:

- Only the **scheduler worker** can issue `Pending → Provisioning`.
- Only the **host-agent (via state-sync)** can issue `Starting → Running` and `Stopping → Stopped`.
- Only the **API or owning user** can issue `Running → Stopping`, `Stopped → Resuming`, `* → Archived`, `* → Deleted`.
- Each transition takes a `state_version` CAS so concurrent issuers can't race.

Timeouts (mirroring Fly's wedged-machine thresholds, [Fly Machine states](https://fly.io/docs/machines/machine-states/)):

- Provisioning > 5 min → `FailedProvision`, alert.
- Starting > 5 min → `FailedStart`, host-agent investigates.
- Stopping > 5 min → escalate to forced kill on host.
- Resuming > 2 min → fall back to cold start.

Idempotency: every state-transition request carries an `idempotency_key`; replays return the same outcome. (See §10.)

---

## 9. Reconciliation loop

Declarative model: the `sandboxes` table is the **desired** state; the union of "what each host-agent reports actually running" is the **actual** state. A reconciler walks both directions ([K8s reconciliation pattern](https://www.chainguard.dev/unchained/the-principle-of-reconciliation), [OneUptime reconciliation loop guide](https://oneuptime.com/blog/post/2026-02-09-operator-reconciliation-loop/view)).

### Forward sweep — for every sandbox in DB
For each row not in a terminal state, ensure the assigned host knows about it.

- `state = Running` and host doesn't have VM → mark `Lost`, alert, optionally re-place from last-good snapshot.
- `state = Stopped` and host has VM running → issue stop.
- `state = Provisioning` for >5 min → cancel, refund quota, mark `FailedProvision`.

### Reverse sweep — for every VM on every host
For each VM the host reports, ensure DB has a record.

- VM running, no DB row → `OrphanedOnHost`. Likely a leftover from a crashed scheduler. Adopt or kill (policy: kill, since adoption requires guessing tenancy).
- VM in DB but `state = Deleted` and host still has it → re-issue delete.

### Schedule

Reconciler runs per host every 60s when the host is healthy, every 10s when the host has been recently flapping. Total reconciliation traffic at 1k hosts: ~1k host-RPCs/min, trivial.

This is exactly the orphan-detection pattern that VMware vSphere has been doing for two decades ([Recover Orphaned VMs vSphere](https://docs.vmware.com/en/VMware-vSphere/7.0/com.vmware.vsphere.vm_admin.doc/GUID-BFD8C9BC-30FB-4A92-AFEC-2FC9FF387920.html)). The difference is we encode it as a continuously-running background loop rather than an admin task.

---

## 10. Idempotency & request semantics

Every mutating API request takes an `Idempotency-Key` header. Stripe-style ([Stripe idempotency blog](https://stripe.com/blog/idempotency), [Brandur on idempotency keys in Postgres](https://brandur.org/idempotency-keys)).

Schema:

```sql
CREATE TABLE idempotency_keys (
  key            text NOT NULL,
  org_id         text NOT NULL,
  endpoint       text NOT NULL,
  request_hash   bytea NOT NULL,
  response_status int,
  response_body  jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  completed_at   timestamptz,
  PRIMARY KEY (org_id, key)
);
```

Algorithm:
1. On request, hash the body. If `(org_id, key)` exists with matching `request_hash` and `completed_at IS NOT NULL`, return stored response.
2. If exists with matching hash but no `completed_at`, the original is still in-flight: return 409 `request_in_progress`.
3. If exists with mismatched hash, return 422 `idempotency_key_reused_with_different_body`.
4. Else insert, do the work in the same transaction (or with two-phase semantics if the work is non-transactional like an external RPC), then update with response.

Keys expire after 24h ([Stripe idempotency docs](https://docs.stripe.com/api/idempotent_requests)). We sweep them with a daily cron.

Stripe's API v2 added a refinement: on partial failure, replay re-executes only the failed sub-steps ([Stripe API v2](https://docs.stripe.com/api-v2-overview)). For sandbox creation we don't go that far; we treat "create failed → status returned" as terminal.

---

## 11. Audit log / operation history

Append-only `audit_events` table:

```sql
CREATE TABLE audit_events (
  event_id     text PRIMARY KEY,        -- ULID
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  org_id       text NOT NULL,
  actor_id     text,                    -- user_id or system
  actor_type   text,                    -- 'user' | 'api_key' | 'system' | 'host_agent'
  action       text NOT NULL,           -- 'sandbox.create', 'sandbox.transition', ...
  resource     text NOT NULL,           -- 'sandbox:01J…'
  correlation_id text,
  request_id   text,
  details      jsonb NOT NULL DEFAULT '{}'::jsonb
) PARTITION BY RANGE (occurred_at);
```

Partitioned by month. Each month becomes its own physical table with a partial index on `(org_id, occurred_at desc)`. Old months get moved to cold storage after 90 days.

We keep this in Postgres for now ([Supabase Postgres auditing in 150 lines](https://supabase.com/blog/postgres-audit), [Eugene Khyst Postgres event sourcing](https://github.com/eugene-khyst/postgresql-event-sourcing)). Reasons:
- Same DB → free transactional consistency with the state change that produced the event.
- `jsonb` payload → no schema friction.
- Partitioning + cold-tier exhaust scales painlessly to billions of rows ([Postgres advanced partitioning to billions](https://medium.com/@rizqimulkisrc/advanced-postgresql-partitioning-strategies-that-scale-to-billions-of-rows-177d6cb9189d)).

The day this stops working we move events into ClickHouse via CDC. We are nowhere near that day.

---

## 12. Multi-region concerns

- **Sandbox IDs** are ULIDs, globally unique without coordination, time-orderable. The first byte set we reserve as a region prefix only for routing hints — never as the source of truth.
- **Region affinity** is a request-time property of the sandbox; sandboxes never silently move regions. (Fly Machines support migration explicitly: see [Making Machines Move](https://fly.io/blog/machine-migrations/).)
- **Cross-region failover** for sandboxes — explicitly not supported in v1. Stateful workloads cannot migrate without snapshot-and-replay; we will revisit when we have a snapshot service.
- **DNS routing.** Each sandbox gets `<sandbox_id>.sbx.daytonah.dev` resolving to the *region's* edge IP; the edge proxy maintains a routing table (`sandbox_id → host_ip:port`) keyed on the regional control plane's view. This is the pattern Fly's anycast proxy uses; their global routing table is exactly what Corrosion was built to disseminate.
- **Global lookup.** A small `sandbox_locations(sandbox_id, region, edge_pop)` table in the global plane is updated on create/delete via a fire-and-forget async write. If the global plane is behind, requests routed via the wrong region get a 308 redirect.

---

## 13. Drain / maintenance / repair flows

Three host meta-states orthogonal to "healthy/degraded/down":

- **Eligible** (default) — scheduler may place new VMs here.
- **Draining** — no new placements; existing VMs continue. Optional: migrate active VMs to other hosts (only if we have live-migration; until then, just bleed off as users delete).
- **Quarantined** — no placements; do not even try to talk to host (e.g. suspected hardware issue). VMs on this host are presumed `Lost` after the freshness window.

Pattern is taken straight from Nomad ([nomad node drain command](https://developer.hashicorp.com/nomad/commands/node/drain)): "When draining more than one node at a time, it is recommended you first disable scheduling eligibility on all nodes that will be drained… ensure allocations drained from the first node are not placed on another node about to be drained." We replicate that two-phase semantic: an admin action is `set eligibility=false` then `set state=draining`.

### Auto-recovery probes

A `host_recovery` worker periodically pings quarantined hosts. If the host responds healthy for 10 consecutive probes (5 min), and a smoke test (boot a tiny test VM, run hello-world, destroy) passes, the host returns to `eligible`. Otherwise: page on-call.

### Rolling host upgrades

Drain → upgrade kernel/firecracker → rejoin. Same pattern as the Nomad host-reboot best-practice ([HashiCorp host reboot best practices](https://support.hashicorp.com/hc/en-us/articles/15451712794387-Best-Practices-Nomad-Server-Client-Host-Reboot)).

---

## 14. Quotas, rate limits, anti-abuse

Three layers, enforced separately:

1. **Auth-time** (cheap): per-API-key request rate (token bucket in Redis or a small Postgres counter table). Default 100 req/s burst, 20 req/s sustained per key.
2. **Resource-quota** (per-org): on every create, `SELECT SUM(...) FROM sandboxes WHERE org_id = $1 AND state IN (active states)` against `org_quotas`. Returns 429 with `quota_exceeded`.
3. **Anti-abuse** (per-IP, per-fingerprint): create-rate limit, captcha challenges on free tier, automatic flag on patterns (rapid create-destroy churn, mining-binary signatures in template). Lives in a separate "abuse" service that can quarantine an org.

Fly's experience with rate limits is instructive: their internal rate-limit on the Machines API has periodically misfired and locked legitimate users out ([Fly rate limit community thread](https://community.fly.io/t/help-machines-api-returned-an-error-rate-limit-exceeded/22397)). Lessons: always include `X-RateLimit-*` headers, give clear remediation, never share a bucket between user-action and internal proxy actions.

---

## 15. Billing / usage tracking

A separate `usage_events` table, append-only:

```sql
CREATE TABLE usage_events (
  event_id      text PRIMARY KEY,        -- ULID, deterministic from sandbox_id+window+kind
  org_id        text NOT NULL,
  sandbox_id    text NOT NULL,
  kind          text NOT NULL,           -- 'vm_seconds', 'storage_gb_seconds', 'egress_bytes'
  size_class    text,                    -- 'small', 'medium', 'large'
  quantity      numeric NOT NULL,
  occurred_at   timestamptz NOT NULL,
  recorded_at   timestamptz NOT NULL DEFAULT now()
) PARTITION BY RANGE (occurred_at);
```

The `event_id` is **deterministic** — `hash(sandbox_id || window_start || kind)` — so a worker that retries a usage emit produces the same row, and the unique constraint silently no-ops. This is the simplest robust idempotency for usage events ([Stripe idempotency](https://stripe.com/blog/idempotency)).

### Emission

Each running VM emits `vm_seconds` events at `T_billing = 60s` intervals (so a crash loses at most one minute of charge). The host-agent batches these into per-region inserts. Storage events come from a daily scan over all sandboxes' attached volumes.

### Daily rollup

A cron at 02:00 UTC aggregates the day's events into `usage_daily(org_id, date, kind, size_class, quantity, cost_cents)`. This drives invoices.

### Why this and not Stripe metering directly

We want to be able to backfill, audit, and bill in our own currency before it leaves to Stripe. Stripe API metering becomes the *integration* output, not the *source of truth*.

---

## 16. Failure modes & recovery

We design for **crash-only software** ([Crash-Only Software, Candea & Fox 2003](https://www.usenix.org/legacy/events/hotos03/tech/full_papers/candea/candea.pdf)). Components have no graceful shutdown distinct from crash; restart is the only recovery path.

### Postgres down
- API returns 503 for writes; reads served from a stale read-replica if available.
- Host-agents continue running existing VMs unaffected. They buffer state changes locally (BoltDB-style local store, mirroring `flyd`'s design — recall flyd records FSM transition steps in BoltDB) and flush when DB returns.
- Heartbeat freshness windows widen automatically since the control plane knows it is degraded. (Don't mark every host Lost just because we lost the DB.)

### Host-agent crash
- systemd restart is the only mechanism.
- On boot, the agent: enumerates `/var/lib/firecracker/` to find existing VMs, queries each for liveness, syncs full state to the control plane.
- Any local in-flight request is dropped; the control plane's reconciler will re-issue.

### Control plane API/worker crash
- Stateless, just restart. K8s/systemd/whatever owns this.
- Background workers acquire jobs via `SELECT ... FOR UPDATE SKIP LOCKED`; a crashed worker's lease times out and another worker picks the job up.

### Network partition
- The dangerous case is split-brain: two control-plane instances both believe they own a sandbox.
- Defense: every sandbox row has `state_version`; every transition is `UPDATE … WHERE state_version = $expected`. If the underlying DB is consistent (single Postgres or properly configured Patroni), we get a single writer per row by construction.
- Between control plane and host-agent: the host owns the local truth ("this VM is or isn't running on me"). The DB owns the global truth ("this sandbox is assigned to this host"). Disagreement is the reconciler's job.

---

## 17. API surface

REST + WebSocket. Reasoning: every customer can use it, every language has good HTTP libraries, and we don't need streaming throughput beyond what HTTP/2 + WebSocket gives us.

OpenAPI 3.1 spec, single source of truth, generates the typed TS SDK and the docs site. We don't need gRPC internally yet — control-plane → host-agent is HTTP+JSON over WireGuard, which keeps debugging trivial (curl works).

Endpoints (sketch):

```
POST   /v1/sandboxes                  create
GET    /v1/sandboxes                  list
GET    /v1/sandboxes/:id              read
POST   /v1/sandboxes/:id/stop         stop
POST   /v1/sandboxes/:id/start        start
POST   /v1/sandboxes/:id/suspend      suspend
POST   /v1/sandboxes/:id/resume       resume
DELETE /v1/sandboxes/:id              delete (terminal)
POST   /v1/sandboxes/:id/exec         run a command (returns exec_id)
GET    /v1/exec/:exec_id              poll status
WS     /v1/sandboxes/:id/events       state stream
WS     /v1/sandboxes/:id/exec/:eid    stdio stream
GET    /v1/templates                  list available templates
POST   /v1/orgs/:id/api_keys          mint key
```

Internal control-plane → host-agent (over WireGuard):

```
POST   /internal/v1/vms               create vm
DELETE /internal/v1/vms/:id           destroy
POST   /internal/v1/vms/:id/lifecycle  start/stop/suspend/resume
GET    /internal/v1/state             host's full state snapshot (used by reconciler)
WS     /internal/v1/events            host pushes state transitions
```

Internal host-agent → control plane:

```
POST   /internal/v1/heartbeat
POST   /internal/v1/state_report
POST   /internal/v1/usage_events      (batched)
```

---

## 18. SDK & CLI

- **TypeScript SDK** is auto-generated from the OpenAPI spec (we already use Bun + TS, so the generator runs in CI). Hand-written ergonomic wrappers on top: `client.sandboxes.create({...}).then(sb => sb.exec(...))`. Streaming exec/logs over WebSocket is hand-coded.
- **Python SDK** generated from the same spec via `openapi-python-client` for the AI-agent crowd.
- **CLI (`dnah`)** is a thin Bun binary built on the TS SDK. `dnah sb create -t node22`, `dnah sb exec <id> -- ls -la`, `dnah sb logs <id>`.

This mirrors what E2B, Fly, and Modal all converged on; uniformly typed SDK is the most-loved feature of any sandbox API.

---

## 19. Auth model

- **Orgs** own everything billable. A user has membership in 1+ orgs.
- **Users** authenticate via OAuth (GitHub, Google) for the dashboard, backed by JWT sessions with 24h expiry and refresh tokens.
- **API keys** are scoped: `read`, `write`, `delete`, plus per-resource scope (`sandboxes:write`, `templates:read`). Scoped pattern matches GitHub PAT-style. Stored as `prefix_<base32-id>_<base32-secret>`; we store `hash(secret)` only.
- **Rotation**: API keys have an optional expiry. Dashboard shows last-used-at and last-used-from. Rotation is "create new, optionally delete old" — never an auto-rotate.
- **Service identity** for host-agents: each host gets a long-lived host token at provisioning, scoped to `internal:host`, bound to its WireGuard public key.

Internal: every request is logged with `actor_id`, `actor_type`, `request_id`, `correlation_id` straight into the audit log (§11).

---

## 20. Path to millions of VMs — what breaks where

| Milestone | What breaks first | How we cross it |
|---|---|---|
| 1 host, 100 VMs | nothing | n/a |
| 50 hosts, 10k VMs | API process count if single-process | scale Bun API horizontally; trivially stateless |
| 500 hosts, 100k VMs | heartbeat write rate (~100/s) | batch heartbeats; partition `audit_events` |
| 1k hosts, 250k VMs | LISTEN/NOTIFY contention on hot tables ([Postgres LISTEN/NOTIFY does not scale](https://www.recall.ai/blog/postgres-listen-notify-does-not-scale)) | switch hot notifications to Redis pub/sub, keep DB for durability; Oban moved to PG-notifier for the same reason ([Oban notifiers](https://hexdocs.pm/oban/2.16.1/Oban.Notifiers.Postgres.html)) |
| 5k hosts, 1M VMs in one region | regional Postgres saturates writes; index bloat on `sandboxes` | partition `sandboxes` by `created_at` month; move `audit_events` and `usage_events` to dedicated DBs; introduce read replicas for dashboard |
| 10k hosts spread across regions | global lookup table contention | shard global plane by user_id range; CDN-cache sandbox-location lookups |
| 100k hosts, 10M VMs | regional Postgres can no longer absorb write volume even with batching | shard by `(region, shard_key)`; PgDog or Citus to keep app code unchanged ([PgDog blog](https://pgdog.dev/blog/sharding-postgres-at-network-speed)) |
| 1M+ VMs globally | edge proxy routing-table size; cross-region cluster gossip | this is when Corrosion becomes attractive — not before; Fly hit this around 40 regions and 1M Machines ([Corrosion blog](https://fly.io/blog/corrosion/)) |

The single most important architectural decision now is: **make the per-region database a unit of scale.** Schema must not assume a global counter, a single sequence, or a global join. Everything either (a) lives in the regional DB or (b) lives in the global DB and is small. We pay this discipline tax now to avoid a multi-quarter migration in 18 months.

---

## Control plane v1 spec

### Tables (regional Postgres)

```sql
hosts (
  host_id PK, region, rack, advertised_caps jsonb, allocated jsonb,
  state, agent_state, eligibility, last_heartbeat_at, state_version, …
)
sandboxes (
  sandbox_id PK, org_id, template_id, requested_caps jsonb, host_id,
  state, state_version, idempotency_key, created_at, … 
) PARTITION BY RANGE (created_at)
host_template_cache (host_id, template_id, last_used_at, PRIMARY KEY (host_id, template_id))
warm_pool_demand (template_id, region, ewma_rate, last_updated_at, target_count)
warm_sandboxes (sandbox_id PK, template_id, host_id, ready_at)
idempotency_keys (org_id, key) PK
audit_events (event_id PK, occurred_at, org_id, …) PARTITION BY RANGE (occurred_at)
usage_events (event_id PK, occurred_at, org_id, sandbox_id, kind, quantity) PARTITION BY RANGE (occurred_at)
org_quotas (org_id PK, max_active_sandboxes, max_cpu_millis, …)
```

### Tables (global Postgres)

```sql
orgs, users, org_members, api_keys
sandbox_locations (sandbox_id PK, region, host_pop, updated_at)  -- routing hint
billing_invoices, billing_customers
```

### Worker loops

| Worker | Cadence | Job |
|---|---|---|
| `scheduler` | LISTEN/NOTIFY on `pending_sandboxes`, fallback poll 1s | filter→sample→score→CAS-commit |
| `state_reconciler` | every 60s per host | forward + reverse sweep |
| `warm_pool_keeper` | every 10s | adjust pool sizes per (template, region) |
| `heartbeat_collector` | continuous | ingest agent heartbeats, mark hosts down |
| `host_recovery_prober` | every 30s on quarantined hosts | re-attempt smoke tests |
| `idempotency_sweeper` | hourly | delete keys older than 24h |
| `audit_partition_manager` | daily | create next month's partition, drop oldest cold |
| `usage_rollup` | daily 02:00 UTC | aggregate `usage_events` → `usage_daily` |
| `quota_recompute` | every 5 min | refresh per-org running totals (cache hint) |

### API endpoints

See §17. Public REST + WS. Internal HTTP+JSON over WireGuard.

### Deploy topology (v1)

- 1 region (e.g. `par1`).
- 3 stateless Bun API nodes behind a managed L7 LB.
- 3 stateless Bun worker nodes (workers all run on each, distributed via SKIP LOCKED).
- 1 Scaleway Managed Postgres HA pair (16 vCPU / 64 GB / NVMe).
- 1 PgBouncer in front (transaction mode), per-app pools.
- N bare-metal hosts, each running Bun host-agent + Firecracker, joined to a regional WireGuard network.
- Edge proxy (one per PoP) handling user traffic, looking up routes from regional DB cache.

### Expected RPS / row counts at each milestone

| Milestone | API RPS | Heartbeat writes/s | sandboxes rows | audit_events rows/day | usage_events rows/day |
|---|---|---|---|---|---|
| Internal alpha (10 hosts, 1k VMs) | <10 | 2 | 1k | 50k | 60k |
| Beta (100 hosts, 10k VMs) | ~50 | 20 | 100k | 500k | 600k |
| Public launch (500 hosts, 100k VMs) | ~500 | 100 | 1M | 5M | 6M |
| Year 1 (2k hosts, 500k VMs) | ~3k | 400 | 10M (partitioned) | 50M/day | 60M/day |
| Year 2 multi-region (5k hosts × 4 regions, 4M VMs) | ~25k | 1k/region | 50M/region | 250M/day/region | 300M/day/region |

At year-2 numbers we are still inside one regional Postgres per region, with monthly partitions, hot-data indexes, and `audit_events` already split into its own DB. Sharding `sandboxes` itself is a year-3+ problem.

---

## Closing

The architecture above is intentionally unglamorous. Most of its strengths come from saying no:

- **No** custom consensus protocol (Postgres' WAL is consensus enough at this scale).
- **No** new state stores (Postgres until provably broken; Corrosion only when we are Fly-sized).
- **No** distributed scheduler (one stateless scheduler per region, races resolved by row-version CAS, à la Omega).
- **No** cross-region failover for stateful sandboxes in v1.
- **No** gRPC, **no** service mesh, **no** sidecars — until the day we feel pain.

The system we want is the one whose blast-radius on failure is small, whose mental model fits in one engineer's head, and whose failure modes degrade smoothly. Postgres + Bun + Firecracker, glued by a reconciliation loop and an idempotent API, gets us there.

Re-evaluate when any single region crosses 1k hosts or 250k active VMs, or when we add the second region — whichever comes first.

---

### Sources

- [Borg, Omega, and Kubernetes — ACM Queue](https://queue.acm.org/detail.cfm?id=2898444)
- [Omega: flexible, scalable schedulers for large compute clusters](https://cs.brown.edu/people/malte/pub/papers/2013-eurosys-omega.pdf)
- [Large-scale cluster management at Google with Borg](https://research.google.com/pubs/archive/43438.pdf)
- [Sparrow: Distributed, Low Latency Scheduling](https://people.eecs.berkeley.edu/~matei/papers/2013/sosp_sparrow.pdf)
- [Kubernetes Scheduling Framework](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduling-framework/)
- [Kubernetes Scheduler Performance Tuning](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduler-perf-tuning/)
- [Carving The Scheduler Out Of Our Orchestrator — Fly.io](https://fly.io/blog/carving-the-scheduler-out-of-our-orchestrator/)
- [Fly Machines: machine states](https://fly.io/docs/machines/machine-states/)
- [Fly Machines: suspend/resume](https://fly.io/docs/reference/suspend-resume/)
- [Fly Machine migrations](https://fly.io/blog/machine-migrations/)
- [Fly Infra Log 2024-11-30 (regionalization)](https://fly.io/infra-log/2024-11-30/)
- [Corrosion · The Fly Blog](https://fly.io/blog/corrosion/)
- [InfoQ: Fast Eventual Consistency: Inside Corrosion](https://www.infoq.com/news/2025/04/corrosion-distributed-system-fly/)
- [GitHub: superfly/corrosion](https://github.com/superfly/corrosion)
- [HashiCorp Nomad: Garbage Collection](https://developer.hashicorp.com/nomad/docs/manage/garbage-collection)
- [HashiCorp Nomad: node drain](https://developer.hashicorp.com/nomad/commands/node/drain)
- [HashiCorp blog: Nomad GC optimization & Bench](https://www.hashicorp.com/en/blog/nomad-garbage-collection-optimization-discovery-during-nomad-bench)
- [HashiCorp host-reboot best practices](https://support.hashicorp.com/hc/en-us/articles/15451712794387-Best-Practices-Nomad-Server-Client-Host-Reboot)
- [River: a fast, robust job queue for Postgres](https://brandur.org/river)
- [Oban scaling docs](https://hexdocs.pm/oban/scaling.html)
- [Oban notifiers (Postgres)](https://hexdocs.pm/oban/2.16.1/Oban.Notifiers.Postgres.html)
- [Postgres LISTEN/NOTIFY does not scale (recall.ai)](https://www.recall.ai/blog/postgres-listen-notify-does-not-scale)
- [Scaling Postgres LISTEN/NOTIFY (PgDog)](https://pgdog.dev/blog/scaling-postgres-listen-notify)
- [SKIP LOCKED for queues](https://www.netdata.cloud/academy/update-skip-locked/)
- [Unreasonable effectiveness of SKIP LOCKED](https://www.inferable.ai/blog/posts/postgres-skip-locked)
- [Sharding our core Postgres database (Gadget)](https://gadget.dev/blog/sharding-our-core-postgres-database-without-any-downtime)
- [Sharding Postgres at network speed (PgDog)](https://pgdog.dev/blog/sharding-postgres-at-network-speed)
- [Tiger Data: Handling billions of rows in Postgres](https://www.tigerdata.com/blog/handling-billions-of-rows-in-postgresql)
- [Advanced Postgres partitioning to billions](https://medium.com/@rizqimulkisrc/advanced-postgresql-partitioning-strategies-that-scale-to-billions-of-rows-177d6cb9189d)
- [Lessons learned scaling Postgres to 1.2B records/month](https://gajus.medium.com/lessons-learned-scaling-postgresql-database-to-1-2bn-records-month-edc5449b3067)
- [Making Postgres distributed with FoundationDB (pgfdb)](https://fabianlindfors.se/blog/making-postgres-distributed/)
- [pgfdb on Hacker News](https://news.ycombinator.com/item?id=44072738)
- [Stripe: Designing robust APIs with idempotency](https://stripe.com/blog/idempotency)
- [Stripe API: Idempotent requests](https://docs.stripe.com/api/idempotent_requests)
- [Stripe API v2 overview](https://docs.stripe.com/api-v2-overview)
- [Brandur: Implementing Stripe-like idempotency keys in Postgres](https://brandur.org/idempotency-keys)
- [Postgres event sourcing reference impl (Khyst)](https://github.com/eugene-khyst/postgresql-event-sourcing)
- [Supabase: Postgres auditing in 150 lines](https://supabase.com/blog/postgres-audit)
- [Audit logging using JSONB (Elephas)](https://elephas.io/audit-logging-using-jsonb-in-postgres/)
- [E2B breakdown (Dwarves Memo)](https://memo.d.foundation/breakdown/e2b)
- [E2B: Firecracker vs QEMU](https://e2b.dev/blog/firecracker-vs-qemu)
- [Firecracker GitHub](https://github.com/firecracker-microvm/firecracker)
- [Firecracker design docs](https://github.com/firecracker-microvm/firecracker/blob/main/docs/design.md)
- [SkyPilot 0.11: Multi-Cloud Pools](https://blog.skypilot.co/announcing-skypilot-0.11.0/)
- [AWS EC2 Auto Scaling warm pools](https://docs.aws.amazon.com/autoscaling/ec2/userguide/ec2-auto-scaling-warm-pools.html)
- [Hyper-V vCPU overcommit guide](https://medium.com/@leoyeh.me/mastering-the-ratio-the-definitive-guide-to-hyper-v-vcpu-overcommit-21f30ac02e82)
- [Red Hat: Overcommitting with KVM](https://docs.redhat.com/en/documentation/red_hat_enterprise_linux/5/html/virtualization/sect-virtualization-tips_and_tricks-overcommitting_with_kvm)
- [OpenStack overcommit guide](https://docs.openstack.org/arch-design/design-compute/design-compute-overcommit.html)
- [NGINX: Power of Two Choices](https://www.f5.com/company/blog/nginx/nginx-power-of-two-choices-load-balancing-algorithm)
- [HAProxy: Power of Two Random Choices](https://www.haproxy.com/blog/power-of-two-load-balancing)
- [The Power of Two Choices in Randomized Load Balancing (Mitzenmacher thesis)](https://www.eecs.harvard.edu/~michaelm/postscripts/mythesis.pdf)
- [Heartbeat pattern in distributed systems](https://medium.com/@a.mousavi/understanding-the-heartbeat-pattern-in-distributed-systems-5d2264bbfda6)
- [Reconciliation loop pattern (OneUptime)](https://oneuptime.com/blog/post/2026-02-09-operator-reconciliation-loop/view)
- [Chainguard: The Principle of Reconciliation](https://www.chainguard.dev/unchained/the-principle-of-reconciliation)
- [VMware: Recover Orphaned VMs](https://docs.vmware.com/en/VMware-vSphere/7.0/com.vmware.vsphere.vm_admin.doc/GUID-BFD8C9BC-30FB-4A92-AFEC-2FC9FF387920.html)
- [Scaleway Managed Postgres docs](https://www.scaleway.com/en/docs/managed-databases-for-postgresql-and-mysql/)
- [Fly.io rate-limit community thread](https://community.fly.io/t/help-machines-api-returned-an-error-rate-limit-exceeded/22397)
