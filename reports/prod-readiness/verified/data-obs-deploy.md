# Data Durability, Observability & Deploy/Release Pipeline — VERIFIED

Verification pass over `reports/prod-readiness/03-data-obs-deploy.md`. Method: re-read
every cited file at HEAD, re-trace every code path, re-run every `grep` the prior review
claimed, and independently searched for corroborating/contradicting evidence the prior
review didn't cite (`docs/*.md`, `.github/workflows/db-drift.yml`, `git log` dates,
`infra/systemd/*`, `TESTED.md`). One material correction to the prior review's framing is
below (B1); everything else it found reproduces byte-for-byte against current source.

---

## 1. VERIFIED FINDINGS

| id | severity | verdict | file:line | evidence (one line) |
|---|---|---|---|---|
| B1 | **BLOCKER** | **PROVEN** (with major added context) | `OPS.md:77-84`, `DEPLOY.md:395,481`, `.github/workflows/db-drift.yml:12,39` | Live prod CP is still the single un-pooled, un-backed-up Postgres box; **two separate managed-Postgres cutover runbooks were written in June and neither was executed** — confirmed by a July-16 CI comment that the "prod cutover" still hasn't happened. |
| B2 | **BLOCKER** | **PROVEN** | `apps/api/src/db/schema.ts:581-605`, `apps/api/src/billing.ts:214-229`, `apps/api/src/reconciler.ts:774-776` | `billing_events` gets 1-2 rows/sandbox/60s forever; zero purge/rollup anywhere; reconciler's own comment confirms the omission is deliberate. |
| C1 | CRITICAL | **PROVEN** | `apps/api/src/leader.ts:106-131` | `catch` on `claim()` error keeps `_isLeader=true` unconditionally with no re-verification or fencing; `reconciler.ts`/`billing.ts` have zero `isLeader()` re-checks at action sites (only `casGC.ts:292` does). |
| C2 | CRITICAL | **PROVEN** | `apps/api/scripts/alert-cron.ts:74-118,171-194` | Total-DB-outage → all 7 `Promise.allSettled` checks reject → metrics object stays all-zero → `evaluate()` finds 0 breaches → no webhook POST, no distinct "can't connect" signal. |
| C3 | CRITICAL | **PROVEN** | `apps/api/drizzle/migrations/0010_per_user_spend_limits.sql:20`, `apps/api/src/db/migrate.ts:33-34,73-74` | `CREATE INDEX` (no `CONCURRENTLY`) on `billing_events` already shipped through the transaction-wrapped, auto-applied migrator; zero `CONCURRENTLY` hits anywhere in `drizzle/migrations/*.sql`; no `lock_timeout` set on the migrate connection. |
| C4 | CRITICAL | **PROVEN** | `apps/api/src/server.ts:59-61,1070-1145`, `apps/api/src/observability.ts:65` | `/metrics` is fleet-gauges-only (confirmed exhaustively); zero `requestId`/`traceId`/`correlationId` hits in non-test source; `tracesSampleRate` defaults to 0; `status.ts` tracks only up/down, no latency. |
| M1 | MAJOR | **PROVEN** | `infra/deploy-hosts.sh:27-40`, `.gitignore:38-39` | `infra/hosts.fleet` is gitignored; fleet falls back to a stale 3-host dev default if absent — the file's own comment documents this exact failure mode already happened once (waw-3). |
| M2 | MAJOR | **PROVEN** | `infra/deploy-bundle.sh:131-156`, `apps/api/migrations/*.sql` (unchanged since 2026-06-13) | Deploy-time automation runs only `db/migrate.ts` (the `drizzle/migrations/` path); the hand-written, `CONCURRENTLY`-correct folder has no automated path to prod at all. |
| M3 | MAJOR | **PROVEN** (assessment) | `infra/*.sh` (28 scripts), `.github/workflows/deploy-cp.yml:36` | Topology lives in bash + GH Actions repo vars (`PROD_CP_HOSTS`), no state file, no drift detection outside the DB-schema-specific `db-drift.yml`. |
| M4 | MINOR (downgraded from MAJOR) | **PROVEN** | `DEPLOY.md:480,483` | `GAPS.md` was deleted (`git log --all -- GAPS.md`); two checklist items still reference it. Cosmetic — downgraded because it's a dangling doc link, not a functional gap (the underlying items are separately confirmed missing by C4/N3 anyway). |
| N1 | **BLOCKER** (new) | **PROVEN** | `docs/prod-bringup-runbook.md:8-11,241-250`, `docs/prod-rollout-scaleway.md:32-47,86-96,117-121`, `.github/workflows/db-drift.yml:12,39` | Two independently-designed, mutually-contradictory managed-PG migration plans exist in-repo (PlanetScale single-box vs. Scaleway-managed-PG 2-node HA); neither was executed; this is the *detail* behind B1, elevated to its own finding because it changes the remediation plan from "design a fix" to "pick one of two already-written fixes and execute it." |
| N2 | MAJOR (new) | **PROVEN** | `apps/api/src/db/client.ts:11-25`, `DEPLOY.md:189-204` | Self-hosted Postgres path (the one actually in prod per N1) has **no connection pooler** (PgBouncer) in front of it — `PT_DB_POOL_MAX=64` per CP process, direct connections. A second CP node (already supported by `leader.ts`/blue-green) doubles to 128 direct connections against a default `max_connections=100` Postgres — CP HA is architecturally ready but will break Postgres before it helps anything. |
| N3 | MINOR (new) | **PROVEN** | `apps/api/src/server.ts:1046-1052`, repo-wide grep | `/metrics` exists, is correctly admin-gated, but nothing in the repo scrapes it — no Prometheus config, no Grafana config, no scrape target anywhere. Same root cause as M4/DEPLOY.md's unchecked "Add Prometheus scrape" item. |
| N4 | MINOR (new) | **PROVEN** | repo-wide grep for `vector`, `loki`, `journal.*ship` | DEPLOY.md's own hardening checklist item "Set up log shipping for systemd journal (vector → Loki/S3)" is unchecked and unimplemented — if the CP box is lost (disk failure, the same event B1 worries about for Postgres), `journalctl` history is lost with it; no off-box log retention exists at all. |

---

## 2. Findings in detail

### B1 — Control-plane Postgres SPOF: PROVEN, with a correction to the prior review's framing

**What's unchanged from the prior review:** `DEPLOY.md:395` — *"One Postgres — for HA you'd
add a read replica and pg_bouncer in front. Out of scope here."* `DEPLOY.md:481` — unchecked
`[ ] Set up Postgres backup (pg_basebackup nightly + WAL archiving)`. `OPS.md:77-78,84` — the
operator-facing failure/recovery matrix self-admits *"Postgres unreachable → manual; PG
recovery"*, *"Postgres data loss → hours, manual"*, and under "Known gaps to prod-ready":
*"Postgres WAL archive — currently no continuous archive; RPO on PG loss = hours."*
`grep -rln "pg_dump|pg_basebackup|wal-g|pgbackrest" infra/ apps/api/src` → 0 hits, confirmed
again.

**What the prior review missed and I traced further:** three files describe a **managed
Postgres cutover** that would fix this, and none of them has been executed:

1. `docs/prod-rollout-scaleway.md` (committed 2026-06-16): a 2-CP-node, LB-fronted cell with
   **Scaleway Managed PostgreSQL, `is-ha-cluster=true`**, in `fr-par`. Its own final section
   is titled *"To verify before go-live (not yet confirmed)"* and lists PG HA failover
   behaviour as one of the unconfirmed items — i.e. even this doc's author didn't consider it
   shipped.
2. `docs/prod-bringup-runbook.md` (committed 2026-06-18, two days later): a **different**,
   contradictory topology — 1 CP box, **PlanetScale Postgres PS-10** (a managed vendor,
   different from Scaleway's own managed PG), in `nl-ams`. Step 9 is literally titled
   *"Scale 1 → 2 (HA, later)"* — i.e. this plan's own HA step is explicitly deferred, not done.
3. `.github/workflows/db-drift.yml` (committed 2026-07-16 — the **most recent** of the three,
   nine days after this review's "today"): line 12/39, `matrix: env: [dev] # add \`prod\`
   after the prod cutover`. This is the freshest ground-truth signal in the repo and it says
   the cutover **still had not happened** as of a week ago.

**Which topology is actually live?** I cross-checked against `TESTED.md`'s real e2e-prod
runs: the live host fleet is `h2`, `h1`, `waw-3` — all `fr-par`/`waw-3` (Scaleway regions),
**not** `nl-ams` (the PlanetScale plan's region). `.github/workflows/deploy-cp.yml`'s commit
history includes `"ci: reserve the pt-cp alias for production only"` (2026-06-18) — `pt-cp`
is literally the name of the original single-box CP unit
(`infra/systemd/platinum-control-plane.service`, `EnvironmentFile=-/etc/platinum/control-plane.env`
documents `DATABASE_URL=postgres://platinum_admin:CHANGE-ME@127.0.0.1:5432/platinum` — local).
This is consistent evidence that **prod today is still the original self-hosted single-box
Postgres**, and that the Scaleway-managed-PG rollout is the plan-in-progress, not something
already live. The PlanetScale runbook looks like a parallel, since-superseded design that was
never carried through either (region mismatch with the actual live fleet).

**Why this matters for the remediation plan:** this is not "design a backup strategy from
scratch." The team has already designed **two** competing fixes and shipped **neither**. The
fastest path to closing B1 is a **decision**, not a design exercise — see N1's dedicated
remediation below, which recommends picking one.

**Fix, RPO/RTO targets, and sequencing:**

1. **Decide the vendor now** (this is the actual blocker, not the engineering): recommend
   **Scaleway Managed PostgreSQL (`is-ha-cluster=true`)** over PlanetScale, because (a) it's
   already on the same private network as the CP/host fleet (no cross-cloud egress/latency —
   `docs/prod-rollout-scaleway.md`'s own stated rationale), (b) it matches the region the real
   fleet is already in (`fr-par`), and (c) `docs/prod-rollout-scaleway.md` is the more complete
   of the two runbooks (concrete `scw` CLI commands, LB, VPC — `prod-bringup-runbook.md`'s PG
   step is comparatively thin).
2. **Target RPO/RTO:**
   - RPO ≤ 5 minutes: Scaleway Managed PG's continuous WAL shipping (built into the HA product)
     gets this essentially for free — validate the vendor's documented PITR granularity at
     setup time rather than assuming.
   - RTO ≤ 15 minutes for a full CP-box loss (matches the existing "Host hardware lost" RTO
     already achieved elsewhere in `OPS.md`'s own failure matrix — no reason the DB tier should
     be worse than the compute tier it protects).
   - Until the managed cutover lands, as an interim (days, not weeks) mitigation: wire
     `pg_basebackup --format=tar | age --encrypt | s3 upload` nightly via cron on the CP box
     (the codebase already has full S3 plumbing — `PT_S3_*` env vars, reused by
     `casGC.ts`/backups) **plus** `wal-g` or `pgbackrest` continuous WAL archiving to the same
     bucket. This is a ~1-day script, not a redesign — do it *this week* regardless of which
     managed vendor is chosen, because the managed cutover itself is infra work with a real
     lead time (provisioning, DNS, a maintenance window per `docs/prod-rollout-scaleway.md`
     step "Cutover").
3. **Execute the chosen runbook's "Cutover" section** (`docs/prod-rollout-scaleway.md:86-97`
   already has one written, step-by-step, including the pg_dump→restore maintenance window).
4. **Drill the restore before calling this closed.** Nothing in the repo shows a restore was
   ever tested — `verify/p1-wave7-continuous-backup-e2e.sh` proves the *sandbox-data* S3 backup
   path (a different, already-solid system — see the "credit" note below), not a control-plane
   Postgres restore. Write `verify/pg-restore-drill.sh`: spin up a scratch Postgres, restore
   the latest WAL-archived base backup, assert row counts / a known marker row match prod,
   and run it monthly (cron or CI). An unrehearsed restore plan is not a restore plan.
5. **Delete or explicitly retire the losing runbook** (`prod-bringup-runbook.md` if Scaleway is
   chosen) so a future operator doesn't execute the wrong one — this exact kind of doc drift is
   what produced N1 in the first place.

**Effort:** interim WAL/basebackup script = S (<½ day). Full managed cutover = L (<1wk,
mostly waiting on provisioning + a maintenance window + the drill). **Risk of the fix:** the
cutover itself is the highest-risk step in this whole report — it's a live production DB
migration. Mitigate with the existing dump→restore→verify→flip pattern already written in
`docs/prod-rollout-scaleway.md`, and keep the old box warm as fallback for 24-48h as that doc
already recommends.

**How to verify:** (a) `pg_basebackup`/WAL-G cron job's own exit code + a synthetic canary row
written every hour, checked present after a WAL replay; (b) the restore drill script passing
monthly; (c) `db-drift.yml`'s `prod` matrix entry actually enabled with `PROD_DATABASE_URL`
wired (closes N1's other half — today it's silently skipped, see gate logic at
`db-drift.yml:59-67`).

**Sequencing / dependency note:** do the interim WAL-archive script **before** attempting the
full managed cutover — it de-risks B1 immediately without waiting on infra provisioning, and
gives you a tested restore path to fall back on if the managed cutover itself goes wrong.

---

### B2 — `billing_events` unbounded growth: PROVEN, unchanged from prior review

Re-verified line-for-line: `billing.ts`'s 60s sampler (`sampleUptime`, confirmed at
`billing.ts:214`) emits via `emitUptimeRow`/`emitStorageRow` (confirmed at `:118,192`) for
every running/stopped sandbox; `schema.ts:581-605` shows 4 indexes on `billingEvents`, all
unbounded; `reconciler.ts:774-776`'s comment — *"sandboxes: hard-delete rows soft-deleted >
30 days. billing_events keeps the per-sandbox usage row independently"* — confirms the
omission is deliberate, and `grep -n "billing_events" apps/api/src/reconciler.ts` returns
exactly that one comment line, no purge logic. `config.ts` has retention keys for audit
(`limits.audit_max_age_days`, default 90d) and archive (`limits.max_retention_days`) but none
for billing.

**Fix (unchanged from prior review — it's correct):** roll up `billing_events` into a
daily/hourly aggregate (`billing_events_daily(org_id, user_id, sandbox_id, day,
sum_quantity, sum_micros)`), purge raw rows older than N days (30-90, matching the audit
pattern) once rolled up. Copy `reconciler.ts:724-768`'s per-org audit-retention sweep
structure — it's a working template for exactly this shape of problem in the same file.

**Effort:** M (<2d — a new migration + a reconciler step + a backfill script for the rollup
table). **Risk:** low if rollup writes are additive-only and purge only fires after the
rollup for that window is confirmed committed. **Verify:** row-count growth rate on
`billing_events` flattens post-deploy; `getOrgUsage()`/`bill_*_idx` query latency doesn't
regress (compare EXPLAIN ANALYZE before/after on a table with retained history).

---

### C1 — Leader fail-open split-brain: PROVEN, unchanged

Re-read `leader.ts:106-131` in full — the `catch` block is exactly as described: on a
`claim()` throw, logs a warning and returns with `_isLeader` untouched, no re-verification.
Confirmed `reconciler.ts` and `billing.ts` have **zero** `isLeader()` calls (grepped both
files independently), while `casGC.ts:292` does re-check at the action site
(`if (!isLeader()) return;`). The asymmetric-partition scenario (this CP's own DB connection
wedges while a healthy standby's doesn't) is real and not covered by the header comment's
"global outage" assumption at `leader.ts:19-23` — the code comment's safety argument only
holds for a *symmetric* failure, and the catch-block code doesn't distinguish the two cases.

**Fix (unchanged from prior review):** either (a) treat a `claim()` error while leader as
ambiguous and step down (stop firing further singleton starts until a fresh successful claim),
or (b) add the `isLeader()` action-site re-check to `reconciler.ts` and `billing.ts` that
`casGC.ts` already has — the cheaper, more surgical fix. Recommend (b) first (S, <½ day, two
one-line guards) as an immediate mitigation, then (a) as the structural fix (M, <2d, needs a
lease-generation/fencing token so a stale leader's in-flight *transaction* can't complete even
between the `isLeader()` check and the write — a TOCTOU window (b) alone doesn't fully close).

**Verify:** a chaos test — block only the current leader CP's outbound Postgres port
(iptables DROP on that one process, not a full DB outage) for >TTL_MS (30s) while a standby is
up, confirm the standby takes over and the *old* leader's next `billing.ts`/`reconciler.ts`
tick is provably a no-op (add a counter metric for "singleton fired while not leader" that
should stay at 0).

---

### C2 — Alert-cron silent on total DB outage: PROVEN, unchanged

Re-read `alert-cron.ts` in full (200 lines, current). `gather()` (`:74-118`) wraps 7 checks
(prior review said 6 — current source has 7: `stuckProvisioning`, `silentHosts`,
`queueBacklog`, `failedCommands`, `fullHosts`, `hostErrorSpike`, `cordonedOrDiskCrit` — a
7th check, `hostErrorSpike`/`cordonedOrDiskCrit` were both added post-incident per the
`2026-07-21 archive storm` comment at `:69-71,94-96`; both still count as one `allSettled`
batch, doesn't change the finding) in `Promise.allSettled`. On a connection-level failure
every promise rejects, each logged individually (`:115`), `Metrics` stays all-zero (`:110`),
`evaluate()` (`:121-148`) finds no breach, `main()` (`:181`) returns without POSTing.
Confirmed no exception path reaches `main().catch()` (`:198`) for this case — it's fully
swallowed inside `gather()`.

**Fix (unchanged, plus one addition):** after `gather()`, if **all** checks in the batch
rejected (not just one), synthesize a `db_unreachable` critical alert and force the POST even
though `evaluate()` would otherwise see all-zero metrics — a 5-line change to `main()`, no
new infra. **Addition:** this is necessarily insufficient on its own if the *POST* also can't
reach the webhook because the box itself is unreachable — pair with an **external** uptime
check (e.g. a third-party pinger hitting `/health` every 60s, independent of the CP box and
of Postgres) as the true dead-man's-switch. This closes the MINOR "no dead-man's-switch"
item the prior review flagged too.

**Effort:** S (<½ day for the code change) + S (external monitor signup/config).
**Verify:** kill the CP's route to Postgres in a staging drill, confirm the webhook fires
with `db_unreachable` within one cron cycle (2 min).

---

### C3 — Non-concurrent index migration risk: PROVEN, unchanged

Re-confirmed: `grep -l CONCURRENTLY apps/api/drizzle/migrations/*.sql` → 0 files.
`0010_per_user_spend_limits.sql:20`: `CREATE INDEX IF NOT EXISTS "bill_user_ts_idx" ON
"billing_events" USING btree ("user_id","ts")` — plain, blocking, inside the transaction-
wrapped auto-applied migrator (`db/migrate.ts:73-74`, `drizzle-orm/postgres-js/migrator`'s
documented one-transaction batching, and `CREATE INDEX CONCURRENTLY` is a hard Postgres error
inside a transaction, so this path structurally cannot ever use it). `db/migrate.ts:33-34`
confirmed: `max: 1`, `idle_timeout: 5`, comment explicitly says "no statement_timeout so a
large CREATE INDEX...isn't killed mid-flight" — and no `lock_timeout` is set either.
Compounds directly with B2: this exact index already lives on the fastest-growing table in
the schema.

**Fix (unchanged + a concrete CI rule sketch):** add to `db-migrations.yml`'s existing `lint`
job:
```sh
HOT_TABLES='sandboxes|billing_events|host_commands|audit_events'
if grep -inE "CREATE (UNIQUE )?INDEX" drizzle/migrations/*.sql \
   | grep -viE 'CONCURRENTLY' | grep -iE "ON \"?($HOT_TABLES)\"?" ; then
  echo "::error::non-concurrent CREATE INDEX on a hot table in the auto-applied path — move to apps/api/migrations/ with CONCURRENTLY"
  exit 1
fi
```
Plus set `lock_timeout` (e.g. `5s`) on the `db/migrate.ts` connection so a contended migration
fails fast and loud instead of hanging the whole blue-green deploy indefinitely.

**Effort:** S (<½ day, both changes). **Risk:** none — CI-only + a connection param.
**Verify:** add a fixture migration with a non-`CONCURRENTLY` index on `sandboxes` to the
lint job's own test fixtures, confirm it fails.

---

### C4 — No per-request observability: PROVEN, unchanged, detailed remediation below

Confirmed `server.ts:59-61`'s removal comment, `/metrics`'s fleet-shaped-only content
(`:1070-1145`, exhaustively fleet gauges — hosts/sandboxes/commands, no route dimension),
`observability.ts:65`'s `tracesSampleRate` defaulting to 0. Re-ran the `requestId` grep —
**zero** hits in non-test source (the prior review found one test-file hit; still true:
`observability.test.ts` is the only file referencing it, confirming this is tested-as-a-gap,
not implemented). New: confirmed `status.ts` (`getUptime`, `:113-142`) is purely up/down
per-component (90-day daily uptime %), no latency data at all — the public status page can't
answer "how slow," only "how down."

**Concrete remediation (metrics/traces/logs/alerts/SLOs, with exact locations):**

- **Metrics to add** (`server.ts`, alongside the existing `/metrics` handler at `:1070`):
  - `aec_http_request_duration_seconds{route,method,status}` — histogram, in-process
    aggregation only (no per-request I/O), for the routes named in the prior review:
    `/v1/sandboxes` POST/GET, `/v1/sandboxes/:id/exec`, `/v1/sandboxes/:id/files*`. Use a
    fixed small route-template set (not raw paths, to avoid cardinality blowup from
    `:id`-bearing routes) — Hono's route pattern (`c.req.routePath`) already gives this for
    free without per-request string work.
  - `aec_host_command_latency_seconds{op}` — surface the `host_commands.result.spawnTimeMs`
    aggregate the prior review found buried in ad-hoc SQL (`reports/07-admin-observability.md`
    "Add 5") as a scraped gauge/histogram computed once per scrape interval (15-30s), not per
    request — keeps the "no per-request I/O" property C4 is right to protect.
- **Traces:** leave `tracesSampleRate=0` as the steady-state default (the removal was a
  reasoned tradeoff, not a bug) but wire `PT_SENTRY_TRACES_SAMPLE_RATE` into an **incident
  runbook step** in `OPS.md` ("bump to 0.1 during an active incident, revert after") so it's a
  known lever, not a forgotten env var.
- **Logs:** implement DEPLOY.md's own unchecked checklist item — ship systemd journal
  (`platinum-control-plane`, `platinum-host-agent`) off-box via `vector` to the same
  Better Stack account already used for Sentry ingest (one vendor, already paid for). This
  also closes N4 (CP-box loss today loses all `journalctl` history, the exact failure mode
  B1 is about, but for logs instead of DB rows).
- **Alerts:** wire the new `aec_http_request_duration_seconds` p99 and error-rate-by-route
  into `alert-cron.ts` as an 8th check (`p99_latency_spike`, `error_rate_spike`) once C2's
  fix (real-outage detection) lands — don't add more checks to a system that can still go
  silently blind.
- **SLOs to define and publish on `status.ts`'s public page:** `POST /v1/sandboxes` p50 < 1s /
  p95 < 5s (the repo's own `docs/prod-bringup-runbook.md:236` already states this as the
  smoke-test bar — codify it as a tracked SLO, not just a manual check), API availability
  99.9% monthly (already trackable via existing `status_samples`), sandbox create success
  rate > 99% (derivable from `aec_sandboxes`/`aec_commands` deltas already exposed).

**Effort:** M (<2d for the histogram + route-latency wiring; the hard part is doing it without
reintroducing the per-request write-amplification that was removed, hence in-process
aggregation only). **Risk:** low if implemented as pure in-memory counters (Prometheus client
pattern) with no I/O per request. **Verify:** load-test (`infra/zdt-probe` already exists for
exactly this) before/after, confirm no throughput regression at 600+ req/s; confirm the new
histogram's `/metrics` output is scrape-parseable.

---

### M1 — `hosts.fleet` gitignored: PROVEN, unchanged
`deploy-hosts.sh:27-40` and `.gitignore:38-39` confirmed verbatim. **Fix:** either commit a
real (non-`.example`) fleet file (acceptable — host IPs aren't secrets, they're already in
GH Actions repo vars for the CP side) or, better, generate it from the `hosts` table at
deploy time (`SELECT id FROM hosts WHERE state='ready'` → ssh aliases via a naming
convention) so it structurally can't drift. **Effort:** S (<½ day for either). **Verify:** a
CI check that fails if `hosts.fleet`'s host count doesn't match `hosts` table's `ready` count
(only possible with the DB-sourced version).

### M2 — Two migration systems, one silently unautomated: PROVEN, unchanged
`deploy-bundle.sh:154` confirmed as the *only* migration invocation, confirmed it never
touches `apps/api/migrations/*.sql`; that folder's newest file is dated 2026-06-13 (over five
weeks stale relative to the review date), consistent with "nobody has added anything there
recently because there's no automated path to prod for it." **Fix:** add a tracking table
(`applied_hand_migrations(filename text primary key, applied_at timestamptz)`) and a
deploy-bundle.sh step that fails loud if `apps/api/migrations/*.sql` has an untracked file.
**Effort:** S (<½ day).

### M3 — Infra-as-bash: PROVEN as an assessment, unchanged
Confirmed no Terraform/OpenTofu/Ansible/Pulumi anywhere in the repo (`find . -iname
"*.tf" -o -iname "*.tfstate"` → 0 hits). The scripts are genuinely good (idempotent,
health-gated) — this is a state-tracking gap, not a script-quality gap. **Fix (concrete
adoption plan, staged so it never requires downtime):**
1. **Stage 1 (S, <½ day):** commit `infra/hosts.fleet` for real (closes M1) — the cheapest
   possible "declarative state" step.
2. **Stage 2 (M, <2d):** Terraform/OpenTofu for the pieces that are pure cloud-API state and
   already vendor-abstracted in `infra/scripts/providers/{aws,scaleway,hetzner}.sh` — host
   provisioning, DNS, the LB, the managed-PG instance from B1's fix. This is additive: import
   existing resources (`terraform import`) rather than recreating them, zero downtime by
   construction.
3. **Stage 3 (L, <1wk):** a nightly `terraform plan` in CI (mirrors `db-drift.yml`'s pattern
   exactly — same "detect hand-edits" philosophy, just for infra instead of schema) that pages
   on non-empty diff instead of auto-applying (auto-apply against live prod hosts is its own
   hazard — keep it detect-only until the team trusts it).
4. **Keep `01-bootstrap.sh`'s imperative KSPP/GRUB/sysctl work as bash** — it's genuinely
   imperative (kernel-level host prep), not declarative cloud state; forcing it into Terraform
   would be a net loss (the prior review's own instinct here is correct, keep it).

### M4 — dangling `GAPS.md` references: PROVEN, downgraded to MINOR
Confirmed via `git log --all --oneline -- GAPS.md` (created then pruned). Downgraded from the
prior review's MAJOR placement because the *underlying* items it pointed at (per-org quotas,
Prometheus scrape) are independently tracked here as N3 and elsewhere — the dangling link
itself costs a reader a few confused minutes, nothing more. **Fix:** delete the two
`(see GAPS.md N6/N7)` parentheticals from `DEPLOY.md:480,483`, or replace with a tracked
GitHub issue link. **Effort:** trivial.

---

## 3. New findings (not in the prior review)

**N1 — Two stalled, conflicting managed-Postgres cutover plans.** See B1 above; promoted to
its own entry because the fix for B1 is "reconcile and execute one of these," not "design a
fix," which materially changes effort/sequencing for whoever picks this up.

**N2 — No connection pooler in front of the self-hosted Postgres path; CP horizontal scaling
will exhaust `max_connections` before it helps.** `db/client.ts:25` `PT_DB_POOL_MAX` defaults
to 64 per CP process; `UPGRADE.md`'s own "Scale 1→2 (HA, later)" step for CP nodes
(`docs/prod-bringup-runbook.md:241-250`) doesn't mention this at all — going from 1 to 2 CP
nodes on the *current* (self-hosted) topology would need ~128 direct Postgres connections
against Postgres's stock `max_connections=100`. Only the *managed*-PG plans (both of them)
put a transaction pooler in front, which is why `db/client.ts` and `leader.ts` were already
written pooler-safe (`prepare:false`, no session state) — the code is ready for the fix that
hasn't landed yet. **Fix:** either install PgBouncer on the CP box as an interim step (S,
<½ day) or fold this into B1's managed-PG cutover (the managed vendor's pooler subsumes it).
**Verify:** `pg_stat_activity` connection count stays well under `max_connections` with 2 CP
nodes at pool saturation.

**N3 — `/metrics` has no scraper anywhere in the repo.** Confirmed (also flagged by the prior
review as a MINOR, retained here for completeness since it's directly actionable alongside
C4's remediation): no Prometheus config, no Grafana provisioning, no scrape target. **Fix:**
either stand up a small Prometheus + Grafana pair on the CP box (or a managed equivalent) with
a static scrape config pointed at `localhost:3000/metrics` with the admin token, or push
metrics instead of pulling (Better Stack, already integrated for Sentry, also accepts a
Prometheus remote-write or StatsD-style push — reuse the existing vendor relationship rather
than adding a second one). **Effort:** S (<½ day for either).

**N4 — No off-box log retention.** DEPLOY.md's own checklist item unimplemented; a CP-box
loss loses `journalctl` history with it — the same blast radius pattern as B1 but for logs.
Folded into C4's remediation above (vector → Better Stack).

---

## 4. Domain scale ceiling — where this breaks as sandbox count grows

| Sandbox count (concurrent) | What breaks first | Why |
|---|---|---|
| **~5-10k** (current stated target) | Nothing catastrophic yet, but B2's `billing_events` growth (≈5-15M rows/day) starts degrading `getOrgUsage()`/dashboard query latency within weeks if unaddressed — the first visible symptom of a scale problem. |
| **~30-50k** (report's stated near-term target) | B2 becomes acute (40-70M rows/day; autovacuum cost on a box that may still be co-hosting Postgres per B1 becomes a real contender for disk I/O). N2's connection-pool ceiling becomes a real deploy blocker the moment a second CP node is added for HA — you cannot safely scale CP horizontally on the current DB topology without hitting this. |
| **~100k+** | The **single Postgres instance itself** (B1, un-pooled, unclustered) becomes the hard ceiling regardless of backup posture: `billing.ts`'s sampler alone does on the order of 1,500-3,000 inserts/sec at this scale, before any read traffic (dashboard, `/v1/sandboxes` list, host-agent polling). A single unsharded Postgres instance — managed or not — tops out in this range for a mixed read/write workload without read-replica offload for reads and a non-Postgres path (Kafka/Kinesis → batch loader, or a time-series store) for the billing write firehose specifically. |
| **"Millions of sandboxes"** (the task's stated ultimate bar) | Everything in this report's B1/B2/N2 must already be solved *and* `billing_events` needs to not be Postgres at all (a purpose-built time-series/event pipeline) — synchronous per-minute-per-sandbox Postgres inserts do not scale to this range under any pooling/indexing strategy. `alert-cron.ts`'s indexed-count-query approach (C2) still scales fine at this range (counts, not scans) *if* the underlying tables it counts (`sandboxes`, `hosts`, `host_commands`) stay bounded — but `host_commands` (an unbounded queue table per `schema.ts:459-500`, cascade-deleted only via host removal, not time) deserves the same retention scrutiny this report gave `billing_events`, and wasn't in scope here — flag for the next review pass. Infra-as-bash (M3) also hits a wall well before "millions of sandboxes" — at thousands of *hosts* (not sandboxes), sequential/fan-out SSH from `deploy-hosts.sh` becomes the bottleneck, independent of the DB story. |

---

## 5. Credit — confirmed still accurate

- Blue-green CP swap, migration CI gates (immutability/idempotency/drift), `preflightDB()`
  crash-loop guard, and `smoke.yml`'s outside-the-box checks: all re-confirmed present and
  correct, unchanged from the prior review's assessment. Not re-derived here in full — the
  prior review's trace of these was accurate and I found nothing to correct.
- **One correction in the credit direction, not just findings:** the prior review credited
  the sandbox-data continuous-backup system generically; I confirmed it more concretely —
  `verify/p1-wave7-continuous-backup-e2e.sh` is a real, specific e2e drill (create → backup →
  simulate host loss by killing the CH process → restore-from-backup → verify an in-guest
  marker file survived). This is a **materially different and better-tested** system than
  B1's (control-plane Postgres) backup posture — don't let B1's fix get scoped as "copy what
  we do for sandboxes," because sandbox backups are per-object S3 uploads with an
  already-drilled restore path, while B1 needs continuous WAL archiving of a relational store,
  a different engineering problem with its own drill (see B1 fix step 4).
