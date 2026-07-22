# Verified: Scale & Competitive (E2B / CubeSandbox gap → path-to-millions)

> Verification of `reports/prod-readiness/05-competitor-gap.md` against the
> actual source, plus new scale findings. Every claim was re-traced to
> `file:line`. The prior report leaned heavily on `docs/LIMITATIONS.md`, which
> is **materially stale** relative to the code — several of its "launch
> blockers" are already fixed in `scheduler.ts` / `cgroup.go` / `leader.ts` /
> `sandboxes.ts` and are downgraded or refuted here.
> Verified 2026-07-22 by reading `apps/api/src/*`, `hosts/host-agent/*`,
> `apps/api/src/compat/e2b/*`, `infra/*.sh`, `docs/*.md`.

---

## Meta-finding (read this first)

`docs/LIMITATIONS.md` is a snapshot of an **older** state of the system and the
prior review trusted it verbatim. Three of its headline claims are now false in
the shipped code:

- LIMITATIONS.md:52 "No cgroup hard limit … busy guest can pin host cores" →
  **CPUQuota is set** (`cgroup.go:94`).
- LIMITATIONS.md:108 "one org can drain the warm pool" (no quotas) → **per-org
  in-flight cap enforced** (`sandboxes.ts:878-884`, default 10).
- LIMITATIONS.md:232 "single Bun process … no HA" → **leader election +
  leader-gated singletons exist** (`leader.ts`, `server.ts:1331-1339`); CP
  request handlers are stateless. The remaining SPOF is the single **Postgres
  primary**, not the Bun process.

**Action for the team:** treat `05-competitor-gap.md`'s §5 rankings as partly
obsolete and re-baseline against this doc. Also fix LIMITATIONS.md so the next
reviewer isn't misled.

---

## 1. Verified findings table

| id | severity | verdict | file:line | one-line evidence |
|---|---|---|---|---|
| S1 | BLOCKER | PROVEN | `compat/e2b/envd.ts:183`,`:226` | E2B `Process.Start` is buffered, 300 s cap, no streaming/bg; PTY/signals/stdin → 501 |
| S2 | CRITICAL | PROVEN | `compat/e2b/controlPlane.ts:109` + `LIMITATIONS.md:120` | E2B `pause` maps to disk-first `pauseSandbox`; resume cold-boots → silent memory/process loss vs E2B's headline contract |
| S3 | MAJOR | PARTIALLY REFUTED | `cgroup.go:94`,`:122` | CPU **is** capped (CPUQuota) and disk has `IOWeight=100` (fair-share); the real gaps are **no hard io.max** and **no network `tc` throttle at all** |
| S4 | MAJOR | PROVEN | `networking.md:130`, `egress.go:104-108` | Egress is CIDR+port only, matched on spoofable `ip saddr`; no L7/SNI, no credential vault |
| S5 | CRITICAL | REFUTED (as stated) | `sandboxes.ts:878-884`, `config.ts:113` | Per-org in-flight cap (default 10) **is** enforced atomically; "one org drains the pool" is no longer true |
| S6 | MAJOR | PARTIALLY REFUTED | `leader.ts`, `server.ts:1331-1339` | CP HA machinery (lease election, leader-gated loops, pooled-PG-safe) exists; the surviving SPOF is the **single Postgres primary** |
| S7 | MAJOR | PROVEN | `regions.md:39` | Region fixed at create; no cross-region move/failover |
| S8 | MAJOR | PROVEN | `LIMITATIONS.md:110` | CP↔host-agent auth is a shared `ADMIN_TOKEN`, no mTLS/per-host creds |
| S9 | MAJOR | PROVEN | `infra/01-bootstrap.sh`, no `*.tf` | Deploy is bare-metal bash; no Terraform / Nomad / K8s operator |
| N1 | BLOCKER (millions) | PROVEN | `billing.ts:36`, single-primary | Single Postgres primary is the true scale ceiling: billing sampler writes 1 row/running-sbx/60 s → ~16k rows/s at 1 M sbx, on top of scheduler+queue+audit |
| N2 | CRITICAL | PROVEN | `cgroup.go:45-57`,`:81` | If `pt-vms.slice` isn't loaded, ALL per-VM isolation (CPU+mem+io) silently falls back to bare `exec` — host-wide, no cap |
| N3 | (non-issue) | REFUTED | `network.go:5`,`:27` | IP `/16` is **per-host** (65k/host); RAM binds first (~hundreds/host). "IP exhaustion at 65k" is not a real ceiling — unless hosts share one L2 bridge |
| N4 | MAJOR (scale) | PROVEN | `scheduler.ts:140-150` | Every create runs a correlated `COUNT(*)` over `sandboxes` per candidate host; indexed but O(hosts) gate-eval per create serializes create-throughput on the primary |
| N5 | MAJOR (scale) | PROVEN | `casGC.ts:194-201` | CAS chunks live under one shared S3 prefix; GC full-lists all chunks 1000/page → multi-hour sweep at millions of chunks |
| N6 | MINOR | PROVEN | `LIMITATIONS.md:42-45` | Warm pool is per-host (25, RAM-bound); no global warm-target autoscaling |

Cross-domain note (owned by the isolation review, flagged here because the
matrix in `05-competitor-gap.md:103` marks it ✅): the base cross-sandbox L2
drop `iifname pt-br0 oifname pt-br0 drop` (`infra/03-network.sh:59`) only fires
for same-subnet guest→guest traffic if **br_netfilter** is loaded, and neither
`03-network.sh` nor `01-bootstrap.sh` `modprobe`s it or sets
`net.bridge.bridge-nf-call-iptables=1`. The per-sandbox chain's
`ip daddr <subnet> drop` (`egress.go:65`) only exists once an egress policy is
set. So default L2 isolation is **NEEDS-REPRO** (likely doesn't fire) — see the
isolation report; do not mark it ✅ in the capability matrix.

---

## 2. Per-finding: trace, fix, effort/risk, verification

### S1 — E2B data-plane (envd) compat: buffered exec, 300 s cap, no stream/bg/PTY — BLOCKER, PROVEN

**Trace.** `handleProcessStart` (`envd.ts:177-201`) calls `exec(...)` with
`timeoutMs: 300_000`, then emits a synthetic `start(pid:1)`, the **fully
buffered** `result.stdout`/`result.stderr`, and `end` — one shot after the
process exits. There is no incremental streaming and no detached/background
mode. `handleEnvdRequest` (`envd.ts:226-227`) only routes `process.Process/Start`;
`Connect`, `SendSignal`, `StreamInput`, `List`, `Update`, and every `pty.*`
method fall through to `501` (`envd.ts:227`). Native PTY exists
(`docs/terminal.md`, `/:id/terminal` WS) but is not wired into the compat surface.

**Impact.** Every agent framework that streams stdout, tails logs, runs a
`background=True` process, opens a REPL/PTY, or runs a >5 min job breaks against
the E2B-compat endpoint. This is the single largest "drop-in E2B" gap.

**Fix.** In `envd.ts`: (a) stream — replace the collect-then-emit with a
`ReadableStream` that frames `data` events as the vsock exec yields them; the
native exec path already supports a streaming terminal, so bridge that
generator into the Connect framing rather than awaiting `result`. (b) background
— honor `input.process` "background" by returning after `start` and keeping the
process attached to a server-side handle keyed by pid; implement `Connect` to
re-attach and `SendSignal`/`StreamInput` against that handle. (c) PTY — route
`pty.*` to the existing `/:id/terminal` WS machinery. (d) raise/remove the hard
`300_000` for background processes (keep a configurable idle cap).

**Effort/risk.** L (streaming + process-handle registry + PTY bridge). Risk:
medium — touches the hot exec path; gate behind the compat host so native API is
unaffected.

**Verify.** Run `@e2b/code-interpreter` against `E2B_DOMAIN=e2b.<host>`:
`commands.run(background=True)` returns a handle, live `on_stdout` fires
incrementally, `pty.create()` opens a shell, a 6-min job survives. Add to a
`verify/e2b-conformance.sh`.

---

### S2 — E2B pause/resume silently drops memory/process state — CRITICAL, PROVEN

**Trace.** `controlPlane.ts:109` maps E2B `POST /sandboxes/:id/pause` →
`svc.pauseSandbox`; `:113` maps resume → `svc.resumeSandbox`. Per
`LIMITATIONS.md:120-126`, a snapshot captures **disk only**; restores/forks
cold-boot, "live processes, kernel sockets and memory-only secrets do not"
survive. E2B markets pause as memory+process-preserving. The compat layer
reports success and the SDK believes memory survived.

**Impact.** An E2B app that pauses mid-computation and resumes expecting its
running process/loaded variables is silently reset. Looks supported; breaks the
exact use case E2B sells. Correctness, not just missing feature.

**Fix (two options, ship the cheap one now).**
1. **Honest refusal (S, low risk):** when the caller is the E2B-compat plane and
   the sandbox origin can't preserve memory, either (a) return a documented
   error, or (b) set a response flag/metadata so the semantics are explicit.
   Best: map E2B `keepMemory:false` → today's disk snapshot (correct!), and for
   `keepMemory:true` return `501`/`409` rather than a false 204.
2. **True memory pause (L/XL, higher risk):** the memory-preserving stop/start
   already works for cold-boot-origin VMs on CH builds that confirm UFFD
   prefault (`LIMITATIONS.md:142-165`); extend that path to the compat pause so
   memory survives where the CH device-restore bugs don't bite. Blocked on the
   upstream CH fixes.

**Effort/risk.** Option 1: S. Option 2: XL (upstream-CH dependent).

**Verify.** E2B SDK: set a variable + start a sleep loop, `pause()`, `resume()`,
assert the process/var are back (option 2) or that the SDK gets an explicit
non-success it can branch on (option 1).

---

### S3 — Per-VM disk-I/O + network throttling — MAJOR, PARTIALLY REFUTED

**Trace / correction.** The prior report (and LIMITATIONS.md:51-54) say "no
cgroup hard limit" and "no blkio cgroup." The code disagrees:
- CPU **is** hard-capped: `cgroup.go:94` sets `CPUQuota=cpu*100%` (plus
  `CPUWeight`); the comment documents the 178%→bounded fix.
- Disk has **proportional** fairness: `cgroup.go:122` sets `IOWeight=100` on
  every VM scope, so under contention on the same device VMs get equal shares.
- What's genuinely missing: **no absolute `io.max`** (a lone `dd` still saturates
  an otherwise-idle device — IOWeight only arbitrates *under contention* and only
  on the cgroup2 io controller / bfq), and **no network throttle at all** —
  `grep` for `tc qdisc|htb|tbf` across `hosts/` returns nothing.

So downgrade "no isolation" to: CPU walled ✅, disk fair-shared but not
absolutely capped 🟡, network completely unthrottled ❌.

**Fix.** (a) Disk: add `IOMax` on the VM scope (or CH `--disk … iotune`) keyed to
the sold tier; requires the device to be on the cgroup2 io controller. (b)
Network: add a per-TAP `tc htb` class (ingress via ifb, egress on the TAP) at
sandbox setup in `network.go:setupTAP`, rate keyed to tier; tear down in
`teardownTAP`. Both are additive to the existing systemd-run scope / TAP
lifecycle.

**Effort/risk.** M (both). Risk: medium — `tc` misconfig can black-hole a TAP;
stage on one host, verify no throughput regression for well-behaved tenants.

**Verify.** `dd if=/dev/zero oflag=direct` in one sandbox must not push a
co-tenant's fio latency past X; `iperf3` flood must cap at the tier rate while a
neighbor keeps its floor.

---

### S4 — L7/SNI egress + anti-spoof + credential vault — MAJOR, PROVEN

**Trace.** `networking.md:130` states plainly the egress policy "is not a hard
security boundary. A malicious process … can spoof its source IP to evade the
rules." `egress.go:104-108` confirms the match is `ip saddr <v.ip>` (spoofable)
and explicitly defers the ebtables/bridge anti-spoof rule. Policy is CIDR-only
(`egress.go:70-81`); no domain/SNI expressiveness, no credential injection.

**Impact.** Can't express `allow *.openai.com` / `*.cloudfront.net` (table-stakes
enterprise egress), and a hostile guest bypasses its own policy. Both E2B and
Cube ship L7 allowlists; Cube adds a credential vault (secrets never enter the
guest).

**Fix.** (a) Anti-spoof (S, do first): add the ebtables/nft bridge rule dropping
packets from a TAP whose src IP ≠ its allocated IP (the deferred rule in
`egress.go:106`). (b) L7 (L): per-host transparent TPROXY (or the Cube pattern —
OpenResty+Lua) doing SNI/domain allowlists + JSONL audit; route sandbox egress
through it. (c) Credential vault (L, later): inject secrets at the proxy so keys
never land in the guest.

**Effort/risk.** (a) S; (b) L; (c) L. Risk: TPROXY is invasive to the dataplane —
prototype behind a flag.

**Verify.** Spoofed-src packet is dropped (counter). `curl https://evil.com`
blocked while `*.openai.com` passes; audit line emitted.

---

### S5 — Per-org quotas / warm-pool fairness — CRITICAL claim REFUTED (as stated)

**Trace.** `sandboxes.ts:860` takes a per-org advisory xact lock
(`pg_advisory_xact_lock(hashtext('sbx-spawn:'+orgId))`); `:878-884` counts
in-flight (provisioning/starting) sandboxes and rejects when
`inflight >= inflightCap`. `config.ts:113` defines `limits.org_max_inflight`
(default 10, from `PT_ORG_MAX_INFLIGHT`), runtime-tunable per org. There's also
a per-IP token bucket (`rateLimit.ts:38`).

**So** "one org can drain the warm pool … no concurrency caps exist" is **false**
in current code: a single org is capped at 10 concurrent provisioning spawns,
which directly bounds warm-pool burst-drain. Downgrade from launch-blocker.

**Residual (real, smaller).** The cap is on *in-flight*, not on *total running*
or on *sustained create rate* beyond the burst; and the default (10) is global,
not tier-differentiated in a way that protects a shared warm pool under many
orgs each at 10. Worth: (a) a tier-aware inflight cap, (b) a global warm-pool
admission guard so N orgs × 10 can't collectively empty the pool.

**Effort/risk.** S (tune caps) / M (global pool-admission). Low risk.

**Verify.** Fire 100 concurrent creates from one org → 90 get `inflight_exceeded`
(`sandboxes.ts:844`), warm pool stays populated for other orgs.

---

### S6 — Control-plane HA — MAJOR, PARTIALLY REFUTED; real SPOF is Postgres

**Trace.** `leader.ts` implements renewable-lease election (pooler-safe UPSERT,
DB-clock expiry, TTL 30 s / renew 10 s), explicitly designed for **multi-CP on
pooled Postgres (PlanetScale/PgBouncer)** with blue-green failover. `server.ts:1331`
`globalLeader.runAsLeader(...)` gates billing/status/casGC to one CP fleet-wide;
`:1337` `regionLeader.runAsLeader(...)` gates reconciler/seedBaker/host-probe to
one CP per region. Request handlers hold no local state (they hit PG), so N CPs
behind an LB is supported. The `05-competitor-gap.md:270` fix ("make handlers
stateless + leader-elect the loops") is **already built**.

**Residual SPOF (this is the real finding).** Everything funnels through a single
**Postgres primary**: scheduler (`scheduler.ts`), the `host_commands` queue
(`hosts.ts:1032`), billing writes (`billing.ts`), audit, leader lease. Primary
down = `LIMITATIONS.md:228` "Warm pool stops refilling, all creates fail." No
read-replica/failover story in-repo.

**Fix.** (a) Run ≥2 CP replicas behind the LB now (capability exists — verify
it's actually deployed, not just coded). (b) Managed HA Postgres with automatic
failover + a read replica; route heavy read paths (list/get/metrics) to the
replica. (c) Longer-term for millions: shard/partition the hot tables (see N1).

**Effort/risk.** (a) S (ops). (b) M (managed PG). Risk low for (a)/(b).

**Verify.** Kill the leader CP → a standby acquires the lease within ~1 renew
(`leader.ts:16`), reconciler/warm-refill resume; creates keep serving from the
other replica. Kill PG primary → failover promotes replica, creates recover.

---

### S7 — Region failover — MAJOR, PROVEN

**Trace.** `regions.md:39` "The region is fixed at create. You cannot move a
sandbox to another region." Cross-host archive/restore exists
(`LIMITATIONS.md:191-202`) but is region-local placement. A region outage
strands its sandboxes.

**Fix.** The S3 archive path (`LIMITATIONS.md:191`) already externalizes state;
extend the resume scheduler to allow cross-region re-placement from an archive
when the origin region is down (family-compat permitting). Add a region-drain
op that archives + re-homes.

**Effort/risk.** M-L. Risk: family/CPU-compat and data-residency constraints.

**Verify.** Archive a sandbox, cordon its region, `/resume` → lands in another
region, filesystem intact.

---

### S8 — mTLS CP↔host — MAJOR, PROVEN

**Trace.** `LIMITATIONS.md:110` "shared `ADMIN_TOKEN` today. Fine on single-box;
required for a multi-host fleet." Host routes are bearer-token gated
(`hosts.ts:252-264` notes a leaked host key can poll another host's queue).

**Fix.** Per-host credentials (mTLS client certs or per-host scoped tokens bound
to `host_id`); the queue poll (`hosts.ts:1018`) must reject a token whose host_id
≠ path id. Issue certs at `deploy-hosts.sh` bootstrap.

**Effort/risk.** M. Risk medium (rotation/bootstrap).

**Verify.** Host A's credential cannot poll/complete Host B's commands; cert
rotation doesn't drop in-flight work.

---

### S9 — IaC deploy path — MAJOR, PROVEN

**Trace.** `infra/` is bash (`01-bootstrap.sh`, `03-network.sh`,
`deploy-hosts.sh`); no `*.tf`, no Nomad job, no K8s operator anywhere in-repo.
E2B ships Terraform+Nomad+Consul; Cube ships Terraform + a K8s-operator roadmap.

**Fix (steal from Cube, §4 of the prior report is right here).** A **Terraform
module** that provisions hosts + runs the existing bootstrap (BYOC table-stakes),
and a thin **K8s operator** with `Sandbox`/`Host` CRDs whose reconcile loop
writes to the existing `host_commands` queue — the queue is already the right
seam (`hosts.ts:1032`, SKIP LOCKED). Don't rewrite the dataplane; wrap it.

**Effort/risk.** L (Terraform) + L (operator). Low risk (additive).

**Verify.** `terraform apply` stands up a host that self-registers and passes
`02-verify.sh`; `kubectl apply -f sandbox.yaml` creates a sandbox via the queue.

---

## 3. New findings (scale-specific, not in the prior review)

### N1 — Single Postgres primary is the true path-to-millions ceiling — BLOCKER (at scale), PROVEN

**Trace.** The uptime billing sampler runs every 60 s (`billing.ts:36`,
"cycle=60s") and writes a `billing_events` fragment per running sandbox. At 1 M
concurrent sandboxes that's ~16.7k inserts/s **sustained**, on the same primary
that also serves the scheduler (`scheduler.ts`), the `host_commands` queue
(`hosts.ts:1032`), audit (`audit_events`), and the leader lease. No sharding, no
partitioning of these tables in `db/schema.ts`.

**When it bites.** Postgres single-primary write ceiling is ~10^4-10^5 modest
writes/s before it's the bottleneck. Billing alone crosses that around
**~10^5-10^6 concurrent sandboxes**; audit + host_commands + metrics move it
earlier under bursty create load. Prod (Kortix's own) is fine; "millions" is not.

**Fix.** (a) Move high-volume time-series off the primary: billing_events,
host_events, audit_events → partition by time + tier a rollup, or ship to a
columnar/TSDB sink and keep PG for the current-balance rollup only. (b) Sample
billing less often or batch per-host aggregate rows (host-agent pre-aggregates,
CP writes one row/host/cycle instead of one/sandbox). (c) Read-replicas for
list/get/metrics. (d) Eventually shard `sandboxes`/`host_commands` by
region/host.

**Effort/risk.** L-XL. Risk: billing correctness — verify no double-count across
the batching change.

**Verify.** Load-test create+run 100k sandboxes; primary write IOPS and p99
create latency stay flat; billing totals reconcile to within rounding.

### N2 — Isolation silently disabled when `pt-vms.slice` isn't loaded — CRITICAL, PROVEN

**Trace.** `cgroup.go:45-57`: if `systemd-run` isn't on PATH **or**
`pt-vms.slice` `LoadState != loaded`, `useSystemdRun=false`. `launchCH`
(`:81-82`) then returns a bare `exec.Command(chBinary, ...)` — **no CPUQuota, no
MemoryMax, no IOWeight**. It logs `DISABLED` at startup but nothing refuses new
work. A freshly-provisioned or mis-provisioned host runs every VM in the
host-agent's own cgroup — the exact noisy-neighbor / OOM-kills-sibling failure
the slice was built to prevent, now host-wide and silent.

**Fix.** Make the host-agent **fail its readiness / refuse `state=ready`** (so the
scheduler won't place on it — `scheduler.ts:176` filters `state='ready'`) when
`PT_PRODUCTION` and the slice isn't loaded, instead of silently degrading. Or
have bootstrap hard-verify the slice in `02-verify.sh`.

**Effort/risk.** S. Low risk (fail-closed).

**Verify.** Unload `pt-vms.slice` on a host → host goes non-ready, scheduler
skips it, existing VMs unaffected.

### N3 — "IP /16 exhaustion at 65k" is NOT a real ceiling — REFUTED

**Trace.** `network.go:5` "Per-host IP allocator over the full /16 (10.42.x.y)";
`:27` `bridgeSubnet = "10.42.0.0/16"`; allocator yields ~65,024 usable IPs
**per host**. RAM binds first — the warm pool is 25 on a 60 GB host
(`LIMITATIONS.md:42`) and the roadmap target is "1000 sandboxes/host"
(`LIMITATIONS.md:288`). So per-host IP headroom (65k) is ~65× the aspirational
density ceiling; IPs never bind per host. The `vsock cid` pool is 1 M/host
(`scheduler.ts:402`), 50%-collision at ~1180/host (`scheduler.ts:393`) — also
fine.

**Caveat (design note, not a bug today).** `network.go:9` `IP_OFFSET` exists "so
multi-host on a shared bridge can be disjoint." If a deployment ever puts many
hosts on **one shared L2 bridge**, the /16 becomes a **fleet-wide** 65k ceiling
and IP partitioning across hosts is required. Today each host NATs its own
`pt-br0` (`03-network.sh:34` masquerade), so this doesn't bind. Keep it host-local
as you scale; don't collapse to a shared L2.

**No fix needed.** Document the host-local invariant.

### N4 — Scheduler does a correlated per-host `COUNT(*)` over `sandboxes` on every create — MAJOR (scale), PROVEN

**Trace.** `diskOverProvisionGate()` (`scheduler.ts:140-150`) embeds a
`(SELECT count(*) FROM sandboxes s WHERE s.host_id = hosts.id AND …)` correlated
subquery evaluated for each candidate host in the `tryAllocateOnAnyHost` CTE
(`:173-205`), on **every** create. It's backed by `sbx_host_state_idx`
(`schema.ts:402`), so each count is an index scan — but it's O(hosts) subquery
evaluations per create, inside a `FOR UPDATE` (`:261`) that row-locks the winner,
all on the single primary.

**When it bites.** Fine at hundreds of hosts. At thousands of hosts × high
create QPS the candidate scan + per-host counts dominate create latency and
contend on the primary. Compounds N1.

**Fix.** Maintain a denormalized `live_sandbox_count` on the `hosts` row
(incremented/decremented in the same tx that inserts/deletes sandboxes, like
`cpu_allocated` already is — `scheduler.ts:264`), so the gate reads a column
instead of counting. Removes the correlated subquery entirely.

**Effort/risk.** M. Risk: counter drift — reconcile it in the existing
`reconcileHostCapacity` sweep (`scheduler.ts:30`) which already recomputes the
allocation columns.

**Verify.** `EXPLAIN ANALYZE` the create scheduler query before/after at 2k-host
scale; per-create planning+exec time drops and is host-count-independent.

### N5 — CAS GC full-lists all chunks under one prefix — MAJOR (scale), PROVEN

**Trace.** `casGC.ts:194` `chunkPrefix = '<prefix>/chunks/'` (single shared
prefix); `:201` lists `maxKeys:1000` paginated over the entire prefix to build
the sweep set. At millions of content-addressed chunks this LIST walk is
O(all chunks) and the GC becomes multi-hour; the refcount cross-check holds
state for the whole set. S3 PUT/GET throughput itself auto-partitions by key
prefix so ingest scales, but the **GC scan** doesn't.

**Fix.** Shard the chunk keyspace by content-hash prefix (`chunks/ab/cd/<hash>`)
and GC one shard per cycle (incremental), or drive GC from a chunk-refcount
table/index instead of a full bucket LIST. The keys are already hash-named so
fan-out sharding is a pure key-layout change + migration.

**Effort/risk.** M. Risk: migration of existing chunk keys; run new+old layout in
parallel during cutover.

**Verify.** GC wall-time stays bounded as chunk count grows 10×; no live chunk
deleted (existing refcount assertion in `casGC.ts`).

### N6 — Warm pool is per-host, no global warm-target autoscaling — MINOR, PROVEN

**Trace.** `LIMITATIONS.md:42-45` pool size 25/host, RAM-bound; throughput
"drops from ~26 sbx/s to ~1 sbx/s once the pool is exhausted." Seed-baker builds
snapshots per host (`scheduler.ts:332` scheduleOnHost "used by the warm pool to
build its snapshot template on every ready host"). No controller that sizes the
aggregate warm pool to observed demand.

**Fix.** A demand-driven warm-target controller (leader-gated) that raises/lowers
per-host warm counts by recent create rate per template/region. Additive to
seedBaker.

**Effort/risk.** M. Low risk.

**Verify.** Sustained burst keeps warm-claim (14 ms) hit-rate above X% instead of
falling through to cold boot.

---

## 4. Domain scale ceiling — where this breaks as sandbox count grows

| Sandbox count | What breaks first | Root cause | Mitigation before it bites |
|---|---|---|---|
| ~10^2-10^3 / host | Noisy-neighbor disk/net; isolation-off hosts | S3 (no io.max/tc), N2 (slice-not-loaded) | S3 fix, N2 fail-closed |
| ~10^3-10^4 concurrent | Warm-pool drain under burst per region | N6, S5 residual | global pool-admission + warm autoscaler |
| ~10^4-10^5 concurrent | Create latency + primary contention | N4 scheduler subquery, `host_commands` hot table | denormalized counts, replicas, more CPs (S6) |
| ~10^5-10^6 concurrent | **Postgres primary write ceiling** | N1 billing/audit/queue all on one primary | partition/offload time-series, batch billing, shard hot tables |
| ~10^6+ | CAS GC can't keep up; single-region strands | N5, S7 | shard chunk keyspace, cross-region resume |

**Bottom line.** The engine (warm-claim, UFFD, CAS, migration, GPU) is genuinely
competitive and several prior "blockers" (CPU cap, per-org caps, CP leader-election)
are **already fixed in code** — the report over-called them by trusting a stale
LIMITATIONS.md. The two things that actually stop "millions" are structural:
**(1) a single Postgres primary carrying billing+queue+audit+scheduler (N1)** and
**(2) the E2B data-plane compat gap (S1) that stops it being a drop-in today**.
Everything else is MAJOR-and-below with clear, additive fixes.

---

## Sources (all re-read for this verification)

- `apps/api/src/compat/e2b/envd.ts`, `controlPlane.ts`, `map.ts` — E2B compat surface (S1, S2)
- `apps/api/src/scheduler.ts` — placement, capacity gates, vsock/IP pools (S6, N1, N4)
- `apps/api/src/leader.ts`, `server.ts:1331-1339` — HA/leader election (S6)
- `apps/api/src/rateLimit.ts`, `config.ts:113`, `sandboxes.ts:860-884` — per-org caps (S5)
- `apps/api/src/billing.ts:36` — sampler cadence (N1)
- `apps/api/src/casGC.ts:194-201` — CAS GC scan (N5)
- `apps/api/src/db/schema.ts:401-499,596` — indexes on hot paths (N1, N4)
- `hosts/host-agent/cmd/host-agent/cgroup.go` — CPU/mem/io cgroups + fallback (S3, N2)
- `hosts/host-agent/cmd/host-agent/network.go`, `egress.go` — IP pool, egress/spoof, L2 (N3, S4)
- `infra/03-network.sh`, `infra/01-bootstrap.sh`, `infra/` (no `*.tf`) — L2 drop, IaC gap (S9)
- `docs/LIMITATIONS.md`, `networking.md`, `regions.md` — stated limits (meta, S4, S7, S8)
- Prior review: `reports/prod-readiness/05-competitor-gap.md`
