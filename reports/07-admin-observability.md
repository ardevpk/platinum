# Report 07 — Admin Observability & UI Gaps

Scope: what the admin UI shows today and what a 2 am on-call engineer needs to *act* — diagnose + click — in under a minute.

User explicitly asked for **admin POV**: drain a host, migrate a sandbox, force-warm a template, see a stuck spawn. This report is the one that translates findings from 01–06 / 08–10 into UI actions.

---

## Current inventory (so we know what already exists)

### `/internal/admin/*` endpoints
`/hosts.json`, `/sandboxes.json`, `/templates.json`, `/commands.json`, `/audit.json`, `/billing.json`,
`/capacity.json` (cluster stats), `/stuck.json` (commands > 2 min), `/top-orgs.json`, `/orgs.json`,
`/overview.json` (snapshot), `/topology.json` (host × template matrix),
`/hosts/:id/events`, `/sandboxes/:id/events`, `/events` (fleet),
`POST /orgs/:id/gpu-enabled`, `POST /templates/:id/chunkify`.

### Admin pages (`apps/web/admin.html`)
Capacity, Dashboard, Topology, Sandboxes (pause/snapshot/fork/resume/delete), Hosts (ready/drain/quarantine/delete), Top-Orgs, Orgs (GPU toggle), Stuck, Templates, Commands, Audit, Billing.

### Signals already captured in `host_events`
`cmd_failed`, `failed_start`, `ch_died`, `self_test_fail`, `phantom_reaped`, `disk_pressure_archive`, `invm_unreachable`, `warm_pool_fail`, `host_lost`, `host_recovered` (severity info/warn/error; 7-day retention).

---

## Top 15 admin-UI gaps, ordered by 2 am criticality

| # | Gap | Impact when blind | Data already in DB | Crit |
|---|---|---|---|---|
| 1 | **Unstable-host badge** in Hosts list (error count last 5 min) | Cascading failure with no signal | `host_events` GROUP BY hostId already in capacity endpoint | CRITICAL |
| 2 | **Stuck-spawning** list (`provisioning > 60 s`) | Pool drains silently | `sandboxes WHERE state='provisioning' AND created_at < NOW()-60s` | CRITICAL |
| 3 | **Drain queue length** on host detail | Operator drains blind; doesn't know ETA | `COUNT(sandboxes) WHERE host_id=? AND state NOT IN ('stopped','deleted','archived')` | HIGH |
| 4 | **Template eviction timeline** | Spawn p99 silently regresses | host_events + heartbeat `templatePresence` | HIGH |
| 5 | **Per-org spawn rate + inflight + 429 count** | Can't isolate a runaway tenant | sandboxes.created_at + audit_events | HIGH |
| 6 | **Sandbox state-transition timeline** | Can't diagnose failed-start (OOM? slow CAS? kernel boot?) | `host_events WHERE sandbox_id=?` + `host_commands` | HIGH |
| 7 | **Failed-start classifier** (group by error_message regex) | Chronic failure on one template invisible | `host_events kind='failed_start'` | HIGH |
| 8 | **Heartbeat-age prominent on Hosts list** | Old "ready" hosts get bids while actually dead | `/topology.json` already has `hb_age_s` | MED |
| 9 | **Recent migrations view** | No audit "did that move?" | `sandboxes.prev_host_id` + ts | MED |
| 10 | **Org recent 429s panel** | Customer says "I'm getting 429s"; operator can't validate | `audit_events` (after Report 06 fix 4) | MED |
| 11 | **Template p99 spawn time** | Performance regression silent | `host_commands.result.spawnTimeMs` GROUP BY template | MED |
| 12 | **CPU steal column in Hosts list** | "Saturated" vs "noisy neighbor" misdiagnosis | `metadata.cpu_steal_pct` already collected | MED |
| 13 | **Warm-pool drain reason panel** | Pool failing builds, operator unaware | `host_events kind='warm_pool_fail'` | MED |
| 14 | **Org daily-spend budget on Orgs page** | Surprise overages | `billing.ts` already aggregates | LOW |
| 15 | **Fleet-global search** | Hunting an event across tabs is slow | needs lightweight FTS | LOW |

---

## Top 5 surgical UI additions

### Add 1 — Unstable-host badge + drill-down (CRITICAL)
The capacity endpoint already computes `error_count_5m` per host. Surface it as a red badge next to state in `HostsView`. On click open `EventsPanelModal` filtered by host + severity=error + since=now-5min. **Files:** `apps/api/src/api/admin.ts:122-131` (already returns the column), `apps/web/admin.html` HostsView table.

### Add 2 — Stuck spawns tab (CRITICAL)
Mirror `/stuck.json` to a new `/stuck-spawning.json`:
```sql
SELECT s.id, s.org_id, s.template_id, s.created_at,
       NOW()-s.created_at AS age,
       (SELECT kind FROM host_events WHERE sandbox_id=s.id ORDER BY ts DESC LIMIT 1) AS last_event
FROM sandboxes s
WHERE s.state='provisioning' AND s.created_at < NOW()-INTERVAL '60 seconds'
ORDER BY s.created_at LIMIT 200;
```
Add UI tab "Stuck Spawns" with actions force-fail / force-delete. ~20 LoC in `admin.ts`, table + buttons in `admin.html`.

### Add 3 — Per-org activity leaderboard (HIGH)
Extend `/top-orgs.json` → `/org-activity.json`:
```sql
SELECT org_id,
       count(*) FILTER (WHERE deleted_at IS NULL AND state='running') AS running,
       count(*) FILTER (WHERE created_at > NOW()-INTERVAL '5 minutes') AS created_5m,
       count(*) FILTER (WHERE created_at > NOW()-INTERVAL '1 hour')   AS created_1h
  FROM sandboxes GROUP BY org_id ORDER BY created_1h DESC LIMIT 25;
```
Join `audit_events.event_type='spawn.rate_limited'` for 429 counts (after Report 06 fix 4 lands).
Columns: 1h-spawn-rate, 5m-spawn-rate, inflight, 429s, $today. Red badge if `created_5m > PT_ALERT_SPAWN_RATE_5M` (default 100).

### Add 4 — Heartbeat + drain status in Hosts table (HIGH)
Surface `hb_age_s` (already in `/topology.json`) prominently. Add `sandbox_count` column (already aggregated upstream). Hover/expand for `cpu_steal_pct`, `cpu_used_pct`, `disk_used_pct`. ~15 LoC UI-side.

### Add 5 — Template p99 + eviction panel (HIGH)
New `/template-stats.json`:
```sql
WITH spawn_ms AS (
  SELECT (extra->>'templateId')::text AS tpl,
         percentile_cont(0.99) WITHIN GROUP (ORDER BY duration_ms) AS p99
    FROM host_commands
   WHERE op='sandbox.create' AND status='done' AND created_at > NOW()-INTERVAL '24 hours'
   GROUP BY tpl
)
SELECT t.id, t.name, sm.p99,
       (SELECT count(*) FROM host_events WHERE kind='template_evicted'
          AND context->>'templateId'=t.id AND ts > NOW()-INTERVAL '24 hours') AS evicts_24h
  FROM templates t LEFT JOIN spawn_ms sm ON sm.tpl=t.id;
```
Inline into Templates page. Red if `p99 > 5000` or `evicts_24h > 10`.

---

## 2 am on-call survival kit (workflow)

Order an operator runs through during an incident, given the additions above:

1. Click **Capacity** → look at red banner ("3 hosts unstable, 7 stuck spawns, 1 org over inflight").
2. **Hosts list** → red-badged hosts; click for events; one-click drain on the worst one (existing button).
3. **Stuck Spawns tab** → bulk-cancel anything > 5 min old (new tab).
4. **Org Activity tab** → top org by `created_5m`; click for 429 timeline; reach out / rate-limit further if needed (new tab).
5. **Templates** → p99 outliers; force-rebuild on a specific host (existing `chunkify` button covers most of this).
6. **Sandbox detail** → state timeline + host events + commands; one-click migrate to a healthy host (existing endpoint).

Everything above is achievable by adding ≈100 LoC of new endpoint queries plus ≈60 LoC of table columns and click handlers. No schema changes, no new infra, no new dashboards-as-a-service.
