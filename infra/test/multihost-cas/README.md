# Multi-host data-layer test track

Exercises the **sharded S3-CAS** layer that a multi-host launch depends on — before
we add more hosts. Five checks, split by blast radius. **2 of 5 are built and green;
3 are scoped here but not yet written** (they mutate prod / need a spare host).

| # | Check | Kind | Prod-safe? | Status |
|---|-------|------|-----------|--------|
| 4 | **Scheduler placement + per-host ceiling** | bun unit (DB-gated, throwaway table) | ✅ zero prod impact | **BUILT + GREEN** — `apps/api/src/scheduler.placement.test.ts` |
| 3 | **GC correctness** | live dry-run smoke | ✅ deletes nothing | **BUILT + GREEN** — `gc-correctness.sh` |
| 1 | **Cross-host CAS restore** | live (1 ephemeral sbx → admin-migrate → cleanup) | ⚠️ spawns + migrates one box | _planned_ |
| 2 | **Dedup integrity at scale** | live (N test templates → cleanup) | ⚠️ builds + deletes N templates | _planned_ |
| 5 | **Per-host ceiling under burst** | live saturation burst | ⚠️ needs a spare (non-prod) host | _planned — gate logic already proven by #4_ |

## Running (the built checks)
**#4 placement + per-host ceiling** — DB-gated; runs for real wherever `DATABASE_URL`
is reachable (e.g. on the CP / in CI):
```bash
cd apps/api && bun test src/scheduler.placement.test.ts
```
**#3 GC correctness** — on the CP (reads the admin token from `/etc/platinum.env`);
~25–55s, deletes nothing:
```bash
ssh pt-cp 'bash -s' < infra/test/multihost-cas/gc-correctness.sh
```

## Planned (not yet written)
- **#1 cross-host-restore** — spawn one *ephemeral* box from a shared template
  (`host_id NULL`, `manifest_s3_key` set) → `POST /v1/sandboxes/:id/migrate
  {target_host_id}` to the **other** host → assert it materializes the rootfs from
  S3-CAS there (per-chunk SHA re-verify, `materialize.go:446`), runs, and exec is
  intact → delete. **Use admin-migrate of a single test box — never host drain.**
- **#2 dedup-ratio** — build N near-identical templates via `POST /v1/templates/
  from-spec` → assert chunk-reuse from the host's `metadata.casChunksCount` deltas
  (HEAD-before-PUT dedup, `upload.go:168`) → delete. (Model: `infra/_castest.sh`.)
- **#5 live burst** — saturate a host toward the strict free-RAM ceiling and assert
  the candidate gate 503s cleanly. Deferred until a spare host exists; the gate
  *logic* is already proven deterministically by #4.

## Findings (2026-06-30, prod `pt-cp`; hosts node-1/.121 + node-2/.119, both `nl-ams-2`)
- **Placement gate** (`scheduler.ts:96-122`) excludes RAM-full / disk-full /
  cpu-overcommit / cpu-saturated (≥85%) / **cpu_used_pct-missing (fail-closed)** /
  unreachable / draining / stale-heartbeat / wrong-region; template-locality boost
  beats the random lottery deterministically (25/25 draws).
- **GC** is healthy: 102 live manifests, 169,916 live chunks, **0.9% orphans**
  (1.8 GB), 17,734 chunks shielded by the 48h safety window — fail-closed, dry-run
  deletes nothing.
- ⚠️ Both prod hosts are in the **same DC (`nl-ams`)** — only `eu-west`→
  `[fr-par,waw-3,nl-ams]` is mapped, so cross-host here is same-DC. True cross-
  **region** CAS replication needs a host in fr-par/waw-3.

## Safety rules (this is PROD with live kortix sessions)
- **Never** drain/saturate a prod host (cold-migrates real sandboxes off). Force
  cross-host via **admin-migrate of a single test sandbox**, not host drain.
- Keep concurrency **≤ 8 per host** (documented discipline; CoW restores are
  RX-stall-sensitive).
- Every live script must tag its artifacts (`mhtest-*`) and **delete them in a
  trap** on exit.
- GC: dry-run (`?dryRun=1`) only from tests. The real sweep is leader-gated + daily;
  never trigger it from a test.
