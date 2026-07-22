# 03 — Data Durability, Observability & Deploy/Release Pipeline

**Reviewer stance:** skeptical principal infra engineer, launch-blocking bar ("would I bet
the company on this at scale, running our own production agents"). Method: read the actual
source (`schema.ts`, `db/migrate.ts`, `db/client.ts`, `observability.ts`, `server.ts`,
`leader.ts`, `billing.ts`, `reconciler.ts`, `alert-cron.ts`, the `.github/workflows/*.yml`
deploy chain, `infra/*.sh`) and verified every claim against the internal `reports/*.md` /
`research/*.md` / `DEPLOY.md` / `OPS.md` / `UPGRADE.md` docs, not against the docs alone.
Scale model taken from the repo's own reports: ~10k users, 30–50k peak live sandboxes, 100+
hosts, multi-node CP already supported by `deploy-cp.yml` today.

Each finding is labelled **PROVEN** (I traced the exact code path end-to-end) or
**SUSPECTED** (the code path is real but the triggering precondition or full blast radius
isn't independently confirmed from this read).

---

## Verdict

The deploy pipeline is the strongest piece of this system — genuinely better than what most
Series-A infra teams ship. Blue-green CP swap, health-gated rollout, auto-rollback,
outside-the-box smoke tests, fast-forward-only prod promotion, and a real migration-safety CI
gate (immutability + idempotency + drift checks) are all present and I traced them working as
advertised. The domain-aware alerting (`alert-cron.ts`) is smart and visibly incident-driven.

But two structural gaps sit underneath all of that good engineering and undermine it: **(1)**
the control-plane Postgres — the one thing every other safety mechanism (leader election,
billing, the reconciler, the alert system itself) depends on — has no automated backup, no
WAL archive, and no HA, and is explicitly out of scope in the deploy docs ("One Postgres...
out of scope here"); **(2)** the one table that grows fastest at the target scale
(`billing_events`, one row per sandbox per minute) has zero retention anywhere in the
codebase. Both are silent today and will not be silent at 30–50k concurrent sandboxes.
Observability is real but asymmetric: fleet-health (hosts/sandboxes/queue) is well
instrumented and alerted on; HTTP-request-shaped observability (latency, per-route error
rate, request tracing) was deliberately removed for throughput and never replaced.

---

## BLOCKER

### B1 — Control-plane Postgres has no automated backup, no WAL archive, and is a documented, un-mitigated SPOF underneath a whole multi-node HA deploy system
**Files:** `DEPLOY.md:395,481`, `OPS.md:78,84`, `infra/01-bootstrap.sh` (installs Postgres 16
locally, no backup automation), `apps/api/src/db/client.ts:5-9`

**PROVEN.** `DEPLOY.md` line 395: *"One Postgres — for HA you'd add a read replica and
pg_bouncer in front. Out of scope here."* Line 481 in the "production hardening checklist"
is an unchecked `[ ] Set up Postgres backup (pg_basebackup nightly + WAL archiving)` — a
manual, easy-to-forget operator TODO, not code. `OPS.md:78,84` self-admits: *"Postgres data
loss → hours, manual"* and *"Postgres WAL archive — currently no continuous archive; RPO on
PG loss = hours."* I confirmed with `grep -rln "pg_dump|pg_basebackup|wal-g|pgbackrest"
infra/ apps/api/src` that **zero files** implement any backup automation — it is 100%
undocumented-in-code, checklist-only.

**Failure scenario:** the CP box's NVMe fails, or an operator runs a destructive migration,
or the disk fills (see B2) and Postgres crashes with a corrupted WAL segment. Recovery = "did
anyone remember to run the manual checklist item" — if not, RPO is unbounded (since
provisioning) rather than "hours."

**Blast radius:** total platform outage + potential total data loss — every org's sandboxes,
templates, API keys, billing history, audit trail. This single Postgres instance is also the
backing store for the `leader_lease` table (§C1 below) and for `alert-cron.ts` itself (§C2
below) — its loss doesn't just lose data, it disables the platform's own failure-detection.

**Compounding factor:** `deploy-cp.yml` already supports **multiple CP nodes**
(`PROD_CP_HOSTS="cp1=... cp2=..."`) with real blue-green HA per node. All of that
sophistication sits on top of one unprotected Postgres — the CP's HA is real, but it's HA for
a stateless layer in front of a stateful SPOF that has none. `UPGRADE.md`'s "Target topology"
table describes managed Postgres (PlanetScale/Neon/RDS) as the eventual fix — correctly
identified, **not yet done**.

**Fix:** minimum bar before GA — nightly `pg_basebackup` + continuous WAL archiving to S3
(the codebase already has full S3 plumbing for backups/archives — reuse it), a documented,
drilled restore runbook with a measured RTO, and either a hot standby or at minimum
point-in-time recovery. This is infra, not app code, but it blocks the "no data loss"
bar stated for this review.

---

### B2 — `billing_events` has zero retention and grows ~40–70M rows/day at the stated target scale (30–50k live sandboxes)
**Files:** `apps/api/src/billing.ts:214-229` (`sampleUptime`, 60s cycle), `apps/api/src/db/schema.ts:581-605` (`billingEvents`, 4 indexes), `apps/api/src/reconciler.ts:774-776` (comment confirms it is deliberately untouched)

**PROVEN.** `startBillingSampler()` runs `sampleUptime()` every 60 seconds
(`billing.ts:34-46`). For **every** `running` sandbox it writes one `billing_events` row via
`emitUptimeRow` (`billing.ts:227`); with `flags.bill_storage` on, every `running`+`stopped`
sandbox gets a second row via `emitStorageRow` (`:228`). At the report's own stated peak of
30–50k live sandboxes, that's 30k–100k `INSERT`s **every single minute** — roughly
43M–144M rows/day, indefinitely. I grepped the entire reconciler for any purge/TTL/archival
touching `billing_events` and found exactly one hit — a *comment* confirming the omission is
deliberate: `reconciler.ts:774`: *"sandboxes: hard-delete rows soft-deleted > 30 days.
billing_events keeps the per-sandbox usage row independently."* — i.e. forever. There is no
`BILLING_*` retention key in `config.ts`, unlike the (already-fixed) per-org `audit_events`
retention at `reconciler.ts:724-768`.

**Failure scenario:** at any real fraction of target scale, `billing_events` becomes the
largest table in the database within weeks. Four indexes on it
(`bill_org_ts_idx`, `bill_user_ts_idx`, `bill_sbx_ts_idx`, `billing_ts_idx`) all grow
unbounded, degrading `getOrgUsage()` (`billing.ts:233-254`) and every dashboard usage query
over time, and increasing autovacuum cost on the box that also hosts Postgres itself (B1's
single-box topology per `DEPLOY.md`). In the worst case this is the mechanism that fills the
disk and takes Postgres down — i.e. B2 is a plausible root cause for triggering B1.

**Blast radius:** platform-wide — every org's billing/usage query, DB disk capacity, and
(if disk fills) full CP outage. Not confined to one tenant.

**Fix:** roll up to a daily/hourly aggregate table (the same pattern billing already uses for
`hosts.lifetime_cost_cents`) and purge raw `billing_events` rows older than N days once
rolled up, same pattern as the existing `audit_events` per-org retention sweep at
`reconciler.ts:724-768` — that code is a ready-made template to copy.

---

## CRITICAL

### C1 — Leader-election fail-open on a DB error can produce split-brain during an asymmetric network partition, undermining the "exactly-once" guarantee the whole singleton-worker architecture depends on
**File:** `apps/api/src/leader.ts:106-131` (`tick()`)

**PROVEN** (the code path), **SUSPECTED** (real-world frequency of the trigger). This
refines a claim in `reports/prod-readiness/01-control-plane.md` ("Two CPs will not
double-run these singletons. **PROVEN**") — that claim holds for the case the code comment
assumes (a *global* DB outage) but not for a narrower, real class of failure.

`tick()`'s catch block:
```js
} catch (e: any) {
  console.warn(`[leader] tick error (scope=${SCOPE}, keeping role=${_isLeader ? 'leader' : 'follower'}): ${e?.message ?? e}`);
  if (_isLeader) drainStarts();
  return;
}
```
The reasoning in the file's own header comment (`leader.ts:19-23`) is: *"If we were leader, no
standby can claim while the DB is unreachable to it either, so staying leader is safe."* That
is only true if the failure is **global** (the whole DB is down for every CP). It is false if
the failure is **local to this one process** — e.g. this CP's specific TCP connection to
Postgres/PgBouncer wedges, a security-group or DNS change affects only this node, the pooler
evicts this process's slot, or the connection pool is locally exhausted — while other CP
nodes' connections stay healthy. In that scenario: the current leader's `claim()` throws, it
logs a warning and **keeps believing it is leader** (no re-verification, no fencing token
check), while a healthy standby's `claim()` succeeds because the current leader's lease row
has aged past `expires_at` (`TTL_MS = 30_000`) — the standby legitimately wins. Both CPs now
run the `runAsLeader()`-gated singletons (`server.ts:1331-1341`: reconciler, billing sampler,
status sampler, webhook retry loop, CAS GC) concurrently, for as long as the asymmetric
partition on the old leader persists — **not bounded by the 30s TTL**, because the old leader
never re-attempts to detect the takeover once its own connection is broken (its `catch` block
returns immediately on every subsequent tick, never getting far enough to see `won === false`
and self-exit at `leader.ts:122-127`).

**Blast radius:** fleet-wide, unbounded duration (tied to partition duration, not TTL) —
double-run of `billing.ts` sampler (double-charges/double-bills every org's usage for the
overlap window), double-run of `casGC.ts`'s S3 chunk sweep (mitigated by its own
`isLeader()` re-check at `casGC.ts:292` — the one singleton that *does* fence at the action
site), and double-run of `reconciler.ts` (which does **not** re-check `isLeader()` at any
action site — grepped, zero hits) — concurrent failover scheduling, concurrent backup-due
claims, concurrent negative-balance reaping, from two CPs simultaneously.

**Fix:** on a `claim()` error while currently leader, do not blanket "keep role" — treat a
local connection failure as ambiguous and step down defensively (stop firing further
singleton work, or fence future writes with a lease-generation/fencing token compared at each
action site, the way `casGC.ts` already partially does). At minimum, add the
`isLeader()`-at-action-site re-check to `reconciler.ts` and `billing.ts` that `casGC.ts`
already has, so a stale leader's in-flight loop iteration is a no-op even if it fires once
more before exiting.

---

### C2 — The custom alert system silently reports "all clear" during the exact worst-case scenario it exists to catch: a total Postgres outage
**File:** `apps/api/scripts/alert-cron.ts:74-118` (`gather`), `:171-194` (`main`)

**PROVEN.** Every one of `alert-cron.ts`'s six domain checks (`stuck_provisioning`,
`host_silent`, `queue_backlog`, `failed_commands`, `host_disk`, `host_error_spike`,
`cordoned_or_disk_crit`) is a **query against the same Postgres instance** whose loss is
Finding B1. `gather()` wraps all six in `Promise.allSettled` (`:111`) specifically so one bad
query doesn't blank the others (`:75-77`, a genuinely good design intent) — but the
consequence is that when the *connection itself* fails (not one query, all of them), every
promise rejects, each is individually caught and logged to `console.error` (`:115`), and
every metric in `Metrics` stays at its zero-initialized default (`:110`). `evaluate()`
(`:121-148`) then correctly finds **zero threshold breaches** in an all-zero metrics object
and returns `[]`. `main()` (`:171-194`) sees `alerts.length === 0` and returns without
posting anything to `PT_ALERT_WEBHOOK_URL` (`:181`). **No exception ever escapes `gather()`
to `main()`'s own error path**, so there is no "the alert system itself is broken" signal
either — `main.catch()` at `:198` only fires for errors `gather`/`evaluate` don't already
swallow, and DB-connectivity errors are swallowed inside `gather`.

**Failure scenario:** Postgres becomes fully unreachable (B1's exact trigger, or a
misconfigured firewall/pooler, or the box is out of disk). `alert-cron.ts` runs every 2
minutes (`platinum-alert-cron.timer` per `infra/deploy-bundle.sh:121-129`), queries fail
silently, and the on-call engineer's *only* automated signal for "the DB is down" doesn't
fire. (`/health` will fail, but nothing is polling it externally in-repo — `smoke.yml` runs
post-deploy only, not continuously; see the observability gap in C4.)

**Blast radius:** every tenant, indefinitely, for as long as the outage lasts — pure silent
downtime with no page.

**Fix:** distinguish "a check's query returned a bad/zero count" from "we couldn't connect at
all." A connection failure (or all-six-rejected) must itself be a `critical` alert routed
through a channel that does **not** depend on querying Postgres — e.g. attempt the webhook
POST with a synthetic `db_unreachable` alert in the `catch`, or run this specific check from
outside the CP box (an external uptime monitor hitting `/health`).

---

### C3 — A future index migration on a hot table will lock live traffic during a routine deploy, and no CI gate would catch it
**Files:** `apps/api/src/db/migrate.ts:73-74` (`drizzle-orm` `migrate()` batches all pending
`drizzle/migrations/*.sql` files inside one transaction — standard, documented
`drizzle-orm/postgres-js` behavior), `apps/api/drizzle/migrations/0010_per_user_spend_limits.sql:19-20`, `.github/workflows/db-migrations.yml` (no lint rule for this)

**PROVEN.** I grepped every file in `apps/api/drizzle/migrations/*.sql` — the
**auto-applied, transaction-wrapped** system that `infra/deploy-bundle.sh:154` runs on every
deploy — for `CREATE INDEX` and found **zero** uses of `CONCURRENTLY` (`grep -l
CONCURRENTLY drizzle/migrations/*.sql` → 0 hits). `CREATE INDEX CONCURRENTLY` cannot run
inside a transaction block at all (Postgres hard error), so this migrator structurally cannot
support it — confirmed by contrast with the **separate, hand-written**
`apps/api/migrations/*.sql` folder, which *does* use it correctly
(`apps/api/migrations/2026-06-01-billing-events-sandbox-index.sql:11-13`: *"CONCURRENTLY so
it does not lock the (hot, append-only) billing_events table"*; and
`2026-05-30-sbx-template-id-index.sql:13-15`, same pattern).

The concrete, already-shipped regression: `0010_per_user_spend_limits.sql:19-20` adds
`CREATE INDEX IF NOT EXISTS "bill_user_ts_idx" ON "billing_events" USING btree ("user_id",
"ts")` — a plain, blocking `CREATE INDEX` on **the exact table** (`billing_events`) the
team's own earlier hand-migration explicitly called out as needing `CONCURRENTLY` — via the
auto-applied path, wrapped in a transaction, run on every CP node on every deploy going
forward for any DB that hasn't already applied it. This already shipped once; nothing in
`db-migrations.yml`'s `lint`/`immutability`/`drift` jobs checks for non-concurrent
`CREATE INDEX` against tables known to be hot (`sandboxes`, `billing_events`,
`host_commands`, `audit_events`).

**Failure scenario:** any future PR that adds `index(...)` to one of the hot tables in
`schema.ts` and runs `drizzle-kit generate` will produce a migration that ends up in the
auto-applied path by default (that's the documented, expected workflow per `UPGRADE.md`'s
"Authoring a change" section) — the team must remember, with no tooling enforcement, to
manually move it to the hand-written `apps/api/migrations/` folder *and* to manually
SSH+`psql` it into prod ahead of the automated deploy (see C-adjacent gap below). If they
forget, `infra/deploy-bundle.sh:154`'s `bun src/db/migrate.ts` step takes a blocking `SHARE`
lock on the target table for the full index-build duration — on a 40M+ row `billing_events`
(post-B2) or a 50k-row `sandboxes` under write load, that's real, felt downtime for writes
(spawns, backups, billing ticks) mid-deploy, with **no `lock_timeout`** set anywhere
(`db/migrate.ts:33-34` explicitly disables `statement_timeout` on the migrate connection "so
a large CREATE INDEX... isn't killed mid-flight" — meaning if the table is also contended,
the migration step can hang the deploy indefinitely instead of failing fast).

**Blast radius:** fleet-wide write stall for the duration of one index build, once per
occurrence; worst case an indefinitely-hung deploy blocking the blue-green swap.

**Fix:** (a) add a CI lint rule to `db-migrations.yml` that flags any `CREATE INDEX` in
`drizzle/migrations/*.sql` (the auto-applied path) that targets a table on a configured
"hot table" allowlist, forcing the author to use the hand-written+`CONCURRENTLY` path
instead; (b) set an explicit `lock_timeout` on the migrate connection so a contended
migration fails fast and loud rather than hanging the deploy.

---

### C4 — Per-request observability was deliberately removed and never replaced; `/metrics` is fleet gauges only, not the HTTP-request signal an on-call engineer needs to diagnose "spawn is slow" in real time
**Files:** `apps/api/src/server.ts:59-61` (logger middleware removal comment),
`apps/api/src/server.ts:1070-1145` (`/metrics`), `apps/api/src/observability.ts:10-15,58-77`
(Sentry, `tracesSampleRate` defaults to `0`)

**PROVEN.** `server.ts:59-61`: *"Logger middleware was writing one line per request under
burst load — at 600+ req/sec that's a lot of stdout / journald write amplification. Drop it;
we still have /metrics for visibility and audit_events for traceability."* I read `/metrics`
end to end (`server.ts:1070-1145`): it is real, well-labeled Prometheus exposition —
`aec_hosts_healthy`, per-state `aec_sandboxes`, per-status `aec_commands`,
`aec_commands_oldest_in_progress_age_s`, and per-host CPU/load/heartbeat-age gauges. All of
it is **fleet-shaped** (counts and gauges over hosts/sandboxes/commands), not
**request-shaped**: there is no HTTP latency histogram per route, no per-route error-rate
counter, no `sandbox.create` p50/p95/p99, and no request/correlation ID propagated through
logs (grepped `requestId|correlationId|x-request-id|traceId` across `apps/api/src` — the only
hit is the test file for this same finding). Distributed tracing exists but is off by default
(`observability.ts:65`: `tracesSampleRate = Number(process.env.PT_SENTRY_TRACES_SAMPLE_RATE
?? '0')`) — Sentry captures only unhandled exceptions, explicitly not spans, by design.

Some of the missing signal *does* exist in Postgres — `host_commands.result.spawnTimeMs` per
`reports/07-admin-observability.md`'s "Add 5" — but it is not exposed as a time series
anywhere; an operator would have to know to hand-write a SQL query against the live DB
mid-incident.

**Failure scenario (the task's own stated bar — "sandbox create is slow/failing at 3am"):**
an on-call engineer has `aec_commands{status="pending"}` and
`aec_commands_oldest_in_progress_age_s` as the only continuously-scraped signals. That tells
them the queue is backing up, but not *which route* is slow, not the shape of the latency
distribution, not whether it's one org or global, and there is no trace to follow a single
slow request end-to-end (API → `host_commands` enqueue → host-agent pickup → CH boot). They
are reduced to ad hoc SQL against the one Postgres instance that is also B1's SPOF and C2's
blind spot.

**Blast radius:** not data loss, but materially longer MTTR on every incident class this
review is graded against — directly contradicts the "debug at 3am" bar in the review brief.

**Fix:** this doesn't need the removed per-request logger back (that tradeoff was
reasonable) — add a lightweight in-process histogram/counter keyed by route+status (no I/O
per request, aggregated and only serialized to `/metrics` on scrape, the same shape as the
Prometheus client pattern) for the handful of hot routes (`/v1/sandboxes` POST/GET,
`/v1/sandboxes/:id/exec`, etc.), and surface `host_commands` op-latency percentiles (already
computed ad hoc in `reports/07`'s "Add 5" SQL) as a scraped gauge rather than an admin-UI-only
query.

---

## MAJOR

### M1 — Production sandbox-host fleet inventory is an untracked, gitignored local file — the exact class of bug ("a host silently skipped") that has already happened once
**Files:** `infra/hosts.fleet.example`, `infra/deploy-hosts.sh:1-40`

**PROVEN.** `infra/deploy-hosts.sh`'s own comment documents a real prior incident: *"This
used to grep ~/.ssh/config for ^pt-h[0-9]+, which SILENTLY SKIPPED any host without that
naming (waw-3) — hence the explicit list."* The fix was `infra/hosts.fleet` — but that file
is gitignored (per `hosts.fleet.example`'s instruction to "Copy to infra/hosts.fleet
(gitignored)"), i.e. the canonical list of production hosts lives only on whichever
operator's laptop last edited it, not in version control, not in a GitHub Actions var, not
in the database. Fleet resolution order (`deploy-hosts.sh` comment) falls back to *"the dev
default"* — a stale 3-host list — if `infra/hosts.fleet` and `$PT_HOST_FLEET` are both
absent. A new operator, a fresh laptop, or a CI-run deploy (no laptop at all) silently
reverts to that stale dev default and under-rolls the fleet, with the exact same
"silently skipped host stays on old code" failure mode the file's own history says already
happened, reintroduced through the untracked-file gap instead of the original grep gap.

**Fix:** version the host fleet list (even a plain committed file is better than gitignored)
or, better, source it from the `hosts` table itself (already the live source of truth for
which hosts are registered) so `deploy-hosts.sh` can't drift from reality.

### M2 — Two migration systems, only one of which is auto-applied; the one with correct `CONCURRENTLY` discipline requires a human to remember to run it by hand against prod
**Files:** `apps/api/migrations/*.sql` (12 files, hand-written, last dated 2026-06-13),
`db-migrations.yml:98-147` (shadow-db job applies both, but only in CI for idempotency
verification), `infra/deploy-bundle.sh:131-156` (only runs `bun src/db/migrate.ts`, i.e. only
the `drizzle/migrations/*.sql` path)

**PROVEN.** `db/migrate.ts`'s own top comment explains *why* the hand-written folder exists
(baseline adoption for a DB that predates the versioned tool) but the **deploy-time
automation never applies it again** — confirmed by reading `deploy-bundle.sh` end to end:
the only migration invocation is `DATABASE_URL=... bun src/db/migrate.ts` (`:154`), which per
`migrate.ts:73-74` only touches `drizzle/migrations/`. `apps/api/migrations/*.sql` is
exercised **only** inside `db-migrations.yml`'s `shadow-db` CI job, against a throwaway
Postgres, purely to verify each file is well-formed and idempotent — never against staging or
prod. This is a reasonable design for the specific historical migrations already in that
folder, but it means: any *new* file added there today (the officially correct location for a
`CONCURRENTLY` index build, per C3) has **no automated path to production at all** — an
operator must know to SSH in and run `psql` by hand, with no CI check that they did, no
drift detection if they forget, and no record in `__drizzle_migrations` that it happened.

**Fix:** at minimum, add a CI/deploy step that diffs `apps/api/migrations/*.sql` filenames
against a small tracking table (`applied_hand_migrations`) and fails the deploy loud if a new
file exists that hasn't been marked applied — turning the silent manual step into a gated,
visible one.

### M3 — No infra-as-code: host/CP topology exists as bash scripts + systemd units + GitHub Actions repo variables, not a declarative, diffable state
**Files:** `infra/*.sh` (`01-bootstrap.sh` through `deploy-hosts.sh`, ~35 scripts),
`.github/workflows/deploy-cp.yml:29-40` (topology lives in `vars.PROD_CP_HOSTS` / known-hosts
repo variables — no file, no state)

Assessed as requested. The scripts themselves are demonstrably good — idempotent (re-running
is explicitly a design goal, stated in multiple headers), health-gated, and the deploy chain
(`deploy-cp.yml` → `smoke.yml` → `promote-prod.yml`) is more rigorous than most Terraform
shops manage. The gap is not correctness of any single script, it's the **absence of a
single source of truth for "what does the fleet look like right now"** that can be diffed
against reality: no `terraform plan` equivalent to catch drift (a host manually
`sysctl`-tweaked during an incident and never reconciled stays drifted forever — nothing
notices), no state file to recover from if the GitHub Actions repo variables
(`PROD_CP_HOSTS`, `PROD_CP_KNOWN_HOSTS`) are lost or misconfigured (this is the *actual*
topology record — losing it is undetectable until the next deploy fails), and DR for "rebuild
the CP box from nothing" is a human reading `DEPLOY.md` under pressure rather than `terraform
apply`. Given B1 (Postgres has no automated backup either), a full CP-box loss today means
reconstructing both the *infrastructure* and the *data* from human-followed runbooks
simultaneously — the worst-case DR scenario has no automated leg to stand on at any layer.

**Fix:** not a rewrite — adopt Terraform/OpenTofu for the pieces that are genuinely
declarative state (DNS/LB config, host inventory replacing M1's local file, secrets
references), and keep the existing bash for imperative, well-tested app-level bootstrap
(`01-bootstrap.sh`'s KSPP sysctls / GRUB hardening doesn't need to be Terraform). The deploy
scripts' own safety properties (health gates, auto-rollback) don't need to change.

### M4 — `GAPS.md`, referenced twice from `DEPLOY.md`'s production-hardening checklist as the tracking doc for two open items (org quotas, Prometheus scrape), was deleted in a later cleanup commit and the references were never updated
**Files:** `DEPLOY.md:479,483` (`(see GAPS.md N6)`, `(see GAPS.md N7)`)

**PROVEN.** `git log --all --oneline -- GAPS.md` shows the file was created
(`2472b4d docs: GAPS.md + SECURITY.md + DEPLOY.md`) and later removed
(`1662217 chore: prune dead scaffolds, scripts, and stale doc cross-refs` — an intentional
prune, but one that missed these two cross-references). The file doesn't exist in the repo
today. This is minor in isolation, but it's a real symptom worth flagging: whatever tracked
the "enable per-org quotas" and "add Prometheus scrape" hardening items no longer exists, and
nothing in this review's read of the codebase found either one actually implemented (per-org
*rate limiting* exists per `reports/06-rate-limit-fairness.md`, but a hard resource quota is a
different thing; and C4 confirms `/metrics` exists but nothing scrapes it). These two
items may simply be forgotten now that their tracking doc is gone.

**Fix:** cheap — either restore a `GAPS.md`-equivalent or fold these into a tracked issue;
either way, fix the dangling doc references so the next reader doesn't chase a ghost file.

---

## MINOR

- **`/metrics` has a designed audience of zero today.** It's gated on the admin token
  (correctly — `server.ts:1046-1052` documents that :3000 has no host firewall and is also
  reachable via the public Caddy vector, so app-level gating is the only real control) but
  nothing in the repo scrapes it — this is exactly M4's "N7" item. Not a defect in the
  endpoint itself, just an unclosed loop.
- **`alert-cron.ts` runs once per CP node** (`deploy-bundle.sh` installs and enables the timer
  inside the per-node loop). With N CP nodes, an incident produces N duplicate webhook posts.
  Noisy, not harmful — worth a dedup key on the receiving side.
- **No dead-man's-switch on `alert-cron.ts` itself** — if the systemd timer silently stops
  firing (disk full, unit masked, a bad deploy that doesn't reinstall it), nothing notices.
  Combine with C2's fix so the same external-of-Postgres check also asserts the cron is alive.

---

## What's well-built (credit)

- **Blue-green CP swap** (`infra/cp-swap.sh`) — `SO_REUSEPORT`, health-gated on version *and*
  `status:ok`, auto-rollback if the new color fails its gate, `:3000` never unbound. Verified
  by the repo's own claimed prod evidence (406/406 + 151/151 zero-failure probe samples across
  real cutovers, cited in `UPGRADE.md`) — a rare case where an infra claim is backed by an
  actual measured artifact rather than just a design doc. **PROVEN correct** by reading the
  script: the gate genuinely checks the new color before touching the old one.
- **Migration CI gates** (`db-migrations.yml`) — immutability (can't edit/delete a merged
  migration), idempotency (every hand migration must re-apply cleanly), and drift
  (`schema.ts` can't diverge from committed generated SQL) are all real, all wired into PR
  checks, and I found no gaps in the checks themselves — only in what they don't yet check
  (C3, M2).
- **Expand-contract discipline, correctly executed at least once**: the `sandboxes.type`
  column removal was properly split across two migrations (`0018_backfill_sandbox_region`
  then `0019_drop_sandbox_type`), giving old code a full deploy cycle to stop referencing the
  column before it was dropped — exactly the pattern `UPGRADE.md` prescribes.
- **`preflightDB()`** (`db/client.ts:58-88`) — fails loud and crash-loops rather than
  serving as a DB-less follower; directly born from a named incident (2026-06-18) and backed
  by a CI test (`db-client-guards.test.ts`) that prevents the specific regression from
  recurring. Good incident-to-guardrail discipline.
- **Leader election design** (`leader.ts`) is fundamentally sound — pooler-safe (works
  through PgBouncer transaction mode, unlike a session advisory lock), DB-clock-based expiry
  (no node clock skew), self-fencing exit on lease loss. C1 identifies one real gap in the
  error-handling branch, not a flaw in the overall design.
- **`alert-cron.ts`'s checks themselves** are high-signal and cheap (indexed count queries,
  `allSettled` isolation between checks) and visibly tuned from a real incident (the
  `hostErrorSpike`/`cordonedOrDiskCrit` checks were added, per the code comment, specifically
  because "the 2026-07-21 archive storm [was] invisible for 90 min" — good iterative
  hardening, ironic only in that C2 is a gap in the same file.
- **Per-org `audit_events` retention** (`reconciler.ts:724-768`) is implemented and correct —
  this closes a gap `reports/05-database.md` (finding #12) flagged as open. The report is
  **stale** here; the code has since fixed it. Worth noting as an example of the internal
  reports needing re-verification against current source, per this review's own mandate.
- **`smoke.yml`** genuinely checks the system from outside the deploy machinery (public HTTPS
  with real TLS verification for prod, SSH-localhost for staging), including a auth-gate
  check and a version-match check read from the *private* per-color health port — thoughtful
  design that avoids the common "smoke test checks the thing that just redeployed, not what
  users actually hit."

---

## Report-vs-code deltas (for the record)

- `research/postgres/00-README.md` finding #4 ("`billing.ts` uptime sampler is not
  multi-CP-safe... double-bills if two CPs ever run") is **now mitigated** by `leader.ts`
  gating `startBillingSampler()` at `server.ts:1331-1341` — but C1 shows the mitigation has a
  gap under a specific partition scenario, so the underlying risk the research doc flagged is
  reduced, not eliminated.
- `reports/05-database.md` finding #12 (audit_events unbounded growth) is **fixed** in
  current source (see credit list above) but finding #17 (no PITR/WAL archive) and the
  "Cross-cutting note: backup posture" section are both **still accurate** — confirmed
  independently as B1.
- `reports/09-migration-ha.md`'s "Out-of-scope-for-this-app contingencies" section correctly
  predicted both B1 (cron `pg_dump`) and flagged multi-CP HA as needing "either Postgres
  advisory locks... or a shared in-memory store" — that's since been built properly
  (`leader.ts`, a DB-lease, neither of the two options the report guessed at) with the one
  gap C1 identifies.
