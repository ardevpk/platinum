# Disaster recovery + failure-mode catalogue

> Every failure that can happen on a DaytoNah cluster, what we currently do
> about it, what users observe, and what's still missing to be
> production-ready. Source-grounded against `apps/api/src/reconciler.ts`,
> `hosts/host-agent/cmd/host-agent/reaper.go`, `hosts/host-agent/internal/s3/`,
> the systemd unit set, and lessons from actual prod incidents (`research/billing-overcommit-and-contingency.md` §4 is the
> short-form table; this doc is the long-form per-mode walkthrough).
>
> Two conventions:
>
> - **RTO** = recovery time objective (how long the user-visible outage
>   lasts after detection).
> - **RPO** = recovery point objective (how much in-flight work / unsaved
>   state is lost in the worst case).

---

## 0. The shape of the system, for grounding

```
                          ┌─────────────────────┐
   Caddy :443  →  HTTPS → │  CP (Bun + Hono)    │
                          │  Postgres 18 local  │
                          │  S3 client (archive)│
                          └─────────┬───────────┘
                                    │ HTTPS · mTLS · nft allowlist
                ┌───────────────────┴──────────────────┐
                │                                      │
       ┌────────▼────────┐                    ┌────────▼────────┐
       │  Sandbox host A │                    │  Sandbox host B │
       │  (h1)           │                    │  (h2)           │
       │  - host-agent   │                    │  - host-agent   │
       │  - dnah-br0     │                    │  - dnah-br0     │
       │  - vsock-rpc    │                    │  - vsock-rpc    │
       │  - edge-proxy   │                    │  - edge-proxy   │
       │  - N × CH       │                    │  - M × CH       │
       └────────┬────────┘                    └────────┬────────┘
                │ ─── shared S3 (cross-host archive) ──┘
```

Failures can hit any of: a single CH process, the host-agent on one host,
the host's OS / hardware, the CP, the CP's Postgres, the network between
boxes, the public-facing Caddy, or S3.

---

## 1. Single sandbox dies (most common)

### 1.1 Guest kernel panics

**Detection:** `watchCHExit` in the host-agent blocks on `cmd.Wait()` for
every CH it spawns. When CH exits unexpectedly the goroutine publishes
`sandboxStateUpdate{state: 'failed-start', errorMessage: 'host-agent: CH
process exited'}` via `commands/complete`.

**Recovery:** none for the dead sandbox — the kernel panic is in the
guest, not the host. The user's `lastBackupAt` snapshot (if any) is intact
on disk and in S3. The user can `POST /:id/restore-from-backup` to get a
working clone.

**RTO:** the user notices on their next `/exec` (returns 409 with
`state=failed-start`). They can spin up a new sandbox in ~10 ms (warm) or
restore from backup in 30-60 s.

**RPO:** any guest state written since the last backup is gone. With
`backup_interval_min=15` (the default for `persistent` lifecycle) the loss
is up to 15 min.

**Gap:** there's no auto-promote-backup-to-new-sandbox on failed-start.
Daytona and Modal both ship this. Should be a one-line config knob:
`auto_restore_on_failed_start = true`.

### 1.2 CH OOM-killed by the cgroup

**Detection:** kernel `oom_killer` SIGKILLs CH; `watchCHExit` notices the
process disappeared; flow same as 1.1.

**Recent fix:** cgroup `MemoryMax = ram_mb + max(256, ram_mb/16)` (was a
flat 128 MiB). Snapshot writeback used to push past the cap and OOM-kill
mid-dump — 9 kills/day observed on h2 before the slack bump.

**Residual risk:** a guest workload that LEGITIMATELY needs more RAM than
declared (e.g. a bad `malloc` loop) will still OOM. That's correct — it's
what the cap is for. Operator visibility: the OOM is logged to dmesg and
the sandbox state flips; users see `errorMessage: host-agent: CH process
exited`. We could ALSO read `/sys/fs/cgroup/.../memory.events` after CH
death to distinguish "killed by oom" from "exited cleanly" and surface
that in the audit. Not done today.

### 1.3 The in-VM agent dies but the guest keeps running

**Detection:** reconciler's phantom-ping (every 5th cycle = ~50 s for user
sandboxes). 3 consecutive misses → `state='failed-start',
deleted_at=NOW()`, releases capacity.

**Recent fix:** the phantom check now SKIPS sandboxes with in-flight
`sandbox.snapshot` / `sandbox.backup` / `sandbox.pause` / `template.snapshot`
host commands — the guest VCPU is paused during those, ping would always
miss, and we used to false-positively reap mid-snapshot.

**Residual risk:** the 5-min window between a wedged invm-agent and the
3rd-strike kill is "the sandbox looks healthy but `/exec` fails". Users see
502 / 504 on `/exec` during that window. The dashboard's green dot is a
lie. Should drop the window to ~60 s for premium tier, keep 5 min for
free.

---

## 2. host-agent goes down

### 2.1 host-agent crashes / OOMs / segfaults

**Detection:** systemd restarts it under `Restart=always`. CH processes
keep running across the restart (they're separate processes, not children
of the host-agent in the parent-child sense, though they live in the
host-agent's cgroup slice).

**Recovery on restart:**
- `recoverRunningVMs` scans `/var/dnah/data/vms/*`, runs `ch-remote info`
  on every api.sock to reconstruct the in-memory `vms[]` map. Now
  parallelized (32 concurrent probes) + 2 s timeout per probe — was the
  cause of a real boot-time hang documented in commit `38c653a` (a single
  stuck CH blocked the entire main loop for 17+ min).
- `sweepOrphanCH` SIGKILLs CHs that aren't in vms[] after recovery
  (deleted-in-DB or otherwise stale).
- `sweepOrphanTaps` deletes leaked TAP devices.
- Now (commit `dd5d1a9`): `jailDirsNotInVMs` enumerates orphan jaildirs
  every 30 s, CP returns the safe-to-delete subset, host-agent reaps.

**RTO:** ~5 s for the restart + ~30 s for first heartbeat reap. Users see
nothing if their CH stayed alive across the bounce.

**RPO:** zero for the running sandboxes; possibly a queued host command
delayed by up to 30 s of poll-loop pause.

### 2.2 host-agent unreachable from CP (network partition / firewall flap)

**Detection:** heartbeat fails → `last_heartbeat` stops updating. After 60
s the scheduler treats the host as not-ready (line in
`reconcileHostCapacity` and `tryAllocateOnAnyHost` uses
`extract(epoch from now() - last_heartbeat) < 30`). After 5 min the
reconciler step 0 flips `hosts.state = 'lost'`.

**RTO:** new spawns skip the partitioned host within 30 s; existing
sandboxes on it keep running (CP can't talk to them via the vsock-rpc
proxy, but the guest itself is fine). When the network heals, the next
heartbeat brings the host back to `ready`.

**RPO:** zero. Sandboxes that the user can't reach via `/exec` during the
partition are NOT killed — they just become unreachable.

**Gap:** the `hosts.state = 'lost'` flip is one-way today. There's no
"un-lost" path on recovery — the operator has to set state back to
`ready` manually via the cluster admin endpoint. Should auto-recover
when the next heartbeat lands.

---

## 3. The host machine dies (hardware loss, datacenter event)

**This is the hard one.** Every running sandbox on the host disappears.

### 3.1 Sandboxes with a recent S3 backup

**Detection:** reconciler step 0 marks the host `lost` after 5 min of no
heartbeat. Sandboxes on the lost host stay in `state='running'` in the DB
forever (nothing flips them on host-loss alone — we have no proof the
process is dead).

**Recovery today:** operator-manual. They identify affected sandboxes via
the panel, then call `POST /v1/sandboxes/:id/migrate {to_host_id: ...}`
which reads the S3 backup and rehydrates on the target host.

**RTO with the manual path:** depends on how fast someone is paged. With
no human in the loop: never.

**Gap:** no automation. Recommendation: after a host has been `lost` for
> 10 min, reconciler scans the dead host's sandboxes; for each with
`backup_s3_key NOT NULL`, schedule a `sandbox.unarchive` onto another
healthy host with `s3Key=backup_s3_key`. Sandboxes without a backup get
flipped to `state='failed-start'` with a clear `error_message`.

**RPO with the manual path:** the time since the last backup (up to
`backup_interval_min`, default 15 min for persistent). Backup is filesystem-
level (not memory) so the in-guest process loses its RAM state — same as
a hard reboot.

### 3.2 Sandboxes WITHOUT a backup (ephemeral or persistent w/ backup_interval_min=0)

**Recovery: gone.** The sandbox row stays in `state='running'` until an
admin / the user notices and deletes it. Once deleted, capacity releases.

**Recommendation:** same auto-flow as 3.1, but the no-backup case
short-circuits to `failed-start` with `error_message: 'host hardware
unreachable > 10 min; no backup configured for restore'`. Then the user
sees a clean error and can spawn anew.

### 3.3 Volumes on the dead host

`volumes.host_id = <dead>` means the backing ext4 file is unreachable. The
volume row stays `attached_to = <sandbox>` even though the sandbox is dead.
After we flip the dead sandbox to `failed-start`, the existing volume-
detach reconciler clears `attached_to` and sets `state='available'`. But
the underlying data is still on the dead host.

**Gap:** there's no S3 replication for volumes. The volume IS the data;
losing it loses customer data. Recommendation: v2 volumes need either
per-block S3 backing OR cross-host replication. Until then we should
document: "v1 volumes are host-local; a host hardware failure loses any
data not also written to S3 by the customer".

---

## 4. The Control Plane goes down

### 4.1 CP process crashes / OOM

**Detection:** systemd `Restart=always`. Bun starts in ~150 ms.
`startReconciler` / `startBillingSampler` / `startWebhookRetryLoop` /
`startPoolMaintenance` all idempotent (started flag).

**RTO:** the user-facing 503 window is ~200 ms. In-flight requests get
502 from Caddy.

**RPO:** zero — Postgres is the source of truth.

**Gap (commit pending):** no SIGTERM-drain. A systemctl restart kicks
every in-flight `await waitForCommand` (`/v1/sandboxes/:id/snapshot`,
`/restore`, etc) — the host-agent's command actually completes but the
API returns 502. Fix: trap SIGTERM, refuse new requests, wait up to 30 s
for in-flight to drain, exit.

### 4.2 CP's Postgres unreachable

**Detection:** every CP query throws. The pool monitor logs `queued=`
when the pool fills. The host-agent's heartbeat / poll / register also
fail (they route through CP).

**Recovery:** nothing automated. The system is "the DB IS the queue" — if
the DB is down, no new commands fire, but in-flight commands complete on
the host-agent and the result attempt fails too (the host-agent retries
indefinitely via the existing `postJSON` path).

**RTO:** PG recovery time.

**RPO:** zero. Everything is in PG; if PG durably writes work, we don't
lose anything.

**Gap:** no circuit breaker. A CP that's been DB-unreachable for 30 s
keeps trying every request → 30 s of stacking 504s. Better: surface a
clean 503 with `Retry-After: 30` after N consecutive DB failures.

### 4.3 Postgres data loss (filesystem corruption, dropped table)

**Detection:** instantly visible — most endpoints throw "relation does
not exist" etc.

**Recovery:** PG WAL archive + base backup. Currently NO scheduled WAL
archive on the CP box. Recommendation: `wal-g` or `pgbackrest` to S3 every
5 min + nightly base backup. With WAL archiving, recovery is `pg_restore`
+ replay → RPO of 5 min, RTO of however long restore takes (typically
< 30 min for the table sizes we run).

**Without WAL archiving:** we lose everything since the last manual
backup. Day-1 acceptable for trial; absolute floor before public launch.

---

## 5. The network falls over

### 5.1 Caddy can't reach the CP

Caddy `:443` proxies to `127.0.0.1:3000`. If CP is dead, Caddy 502s. See
§4.1.

### 5.2 sandbox.<dom> wildcard DNS or TLS expiry

Caddy auto-renews via Let's Encrypt. If it fails (rate limit hit, ACME
server outage), the existing cert is still valid for ~60 d. Plenty of
runway to fix.

**Gap:** no monitoring of cert expiry. Recommendation: a /metrics gauge
`dnah_caddy_cert_expires_in_days` from a cron that reads
`/var/lib/caddy/.../cert.pem` and exposes the days-to-expiry. Page if < 7.

### 5.3 Sandbox internal IP collision

`10.42.0.0/16` per-host bridge. `allocIP` in `network.go` tracks `usedIPs`
in memory; on host-agent restart we re-seed via `entryFromDisk` (mac →
ip).

**Recent fix:** the IP re-seed happens before the heartbeat loop starts so
new spawns can't accidentally reuse an IP that an existing CH has.

**Risk:** if the `usedIPs` bitmap diverges from reality after a botched
restart, two TAPs could end up with the same IP. Symptoms: ARP collision
in the guest, intermittent connectivity. Mitigation: the reaper +
recoverRunningVMs path is the source of truth on restart; one careful
boot path. Hasn't bitten in prod since the parallel-recover fix landed.

---

## 6. S3 outage

### 6.1 Archive upload fails

`sandbox.archive` and `sandbox.backup` both upload to S3. On failure the
host_command is marked `failed` with the error; the per-op policy has
`maxAttempts: 3` for archive + 3 for backup so transient S3 hiccups are
retried.

After max attempts: `sandbox.archive.failed` audit row, sandbox stays in
`archiving` state. Operator visible in `/internal/admin/stuck.json`.

**Gap:** no fallback to local-only archive. We have a hot copy of the
tarball on disk before upload (`os.Remove(archPath)` only fires after S3
success); the row should remember the local path and let
`unarchive-from-local` work without S3. Code path partially exists but
isn't wired to a CP endpoint.

### 6.2 Cross-host unarchive needs S3

If the original host is gone (§3) AND S3 is also unreachable, the only
way to restore is "wait for S3 back, then unarchive". Acceptable.

---

## 7. Failure-mode summary table (one row per scenario)

| # | Failure | Detection (s) | RTO | RPO | Status |
|---|---|---:|---:|---:|---|
| 1.1 | Guest kernel panic | 1 (watchCHExit) | seconds (user respawn) | last backup | ✅ but no auto-restore |
| 1.2 | OOM-killed CH | 1 | seconds | last backup | ✅ slack bumped |
| 1.3 | invm-agent wedged | up to 150 s | reaped within 5 min | up to 5 min of /exec failures | ⚠ window could be tighter for premium |
| 2.1 | host-agent crash | 5 (systemd restart) | < 30 s (heartbeat) | 0 | ✅ parallel recover + timeout fix |
| 2.2 | host-agent network partition | 60-300 | seconds after heal | 0 | ⚠ `lost`-state flip isn't auto-reverted |
| 3.1 | Host hardware loss WITH backup | 300 (host-lost) | minutes manual; never automatic | up to 15 min | ❌ need auto-restore |
| 3.2 | Host hardware loss NO backup | 300 | data lost | total | ❌ need a clean `failed-start` flip + customer alert |
| 3.3 | Volume on dead host | 300 | manual restore from customer-side data | total volume contents | ❌ need v2 volumes with replication |
| 4.1 | CP crash | < 1 | < 1 s (systemd) | 0 | ⚠ SIGTERM-drain missing |
| 4.2 | Postgres unreachable | < 1 | PG recovery | 0 | ⚠ no circuit breaker → 504 stacking |
| 4.3 | Postgres data loss | < 1 | hours, manual | hours (no WAL archive) | ❌ critical gap |
| 5.1 | Caddy → CP | < 1 | < 1 s | 0 | ✅ (same as 4.1) |
| 5.2 | Cert expiry | weeks | weeks | 0 | ⚠ no expiry monitor |
| 5.3 | IP collision | dependent on traffic | manual | 0 | ✅ parallel-recover protects |
| 6.1 | S3 archive upload fail | < 30 | 3-attempt retry | 0 (file kept locally) | ⚠ no local-only archive fallback |
| 6.2 | S3 unreachable + host-loss | hours | S3 recovery | last successful backup | ✅ no other path possible |

---

## 8. Prod-ready checklist (ordered by RTO × blast radius)

| Priority | Gap | One-line fix |
|---|---|---|
| **P0** | No Postgres WAL archive | `wal-g` to S3 every 5 min + nightly base. RPO drops from "hours" to "5 min". |
| **P0** | No auto-restore on host-loss (§3.1) | Reconciler scans dead-host sandboxes with `backup_s3_key NOT NULL`; queues `sandbox.unarchive` onto a healthy host. |
| **P0** | No clean `failed-start` flip for §3.2 | Same reconciler step; sandboxes without a backup get `failed-start` + a webhook to the org. |
| **P1** | No SIGTERM-drain in CP (§4.1) | `process.on('SIGTERM', drain)` — refuse new, wait 30 s, exit. |
| **P1** | No `hosts.state = 'lost'` auto-revert | When heartbeat returns from a `lost` host, flip back to `ready`. |
| **P2** | No circuit breaker on PG outage | After 5 consecutive query failures, return `503 Retry-After: 30`. |
| **P2** | Cert-expiry metric | One-line cron emits a gauge. Page if < 7 days. |
| **P2** | Local-only archive fallback (§6.1) | Keep `archive/.tar.zst` after S3 failure; surface a local-unarchive endpoint. |
| **P3** | Faster phantom-ping for premium (§1.3) | Per-org SLA tier knob — every-tick ping vs every-5th-tick. |
| **P3** | `memory.events` distinguishes OOM from clean exit (§1.2) | Read after CH death, surface in audit_events. |

---

## 9. Drills we should be running but aren't

Real DR posture = drill cadence × drill realism. None of these are
automated today:

- **Quarterly host-loss drill.** Pick a non-prod sandbox host, hard-stop
  the systemd unit + drop the public IP. Measure how long until the
  reconciler reacts, how many sandboxes auto-restore (after we ship §8
  P0), how many need manual intervention.
- **Monthly CP-restart at peak.** Cleanly restart `daytonah-control-plane`
  during a synthetic-load run. Measure the 502 window (today) vs the drain
  window (after we ship §8 P1).
- **PG-data-loss-and-recovery drill.** Take a base backup, drop a table,
  recover from WAL. Time it. (Pre-req: ship the wal-g setup.)
- **Cross-region failover.** We don't have a second region; this is
  aspirational. The path through S3 unarchive could light a second-region
  CP given DNS + Caddy + matching schema. Not a v1 concern.

---

## 10. What this doc deliberately doesn't cover

- **DDoS / Layer-7 attacks.** Out of scope for DR — that's an edge-
  security story. The HMAC preview-URL gen + per-port revocation set
  cover the abuse vector for sandbox URLs; protecting the CP itself
  against Layer-7 flood is Caddy + Cloudflare's job.
- **Customer-side data loss.** If a user deletes their sandbox, it's
  gone (modulo the 30-day soft-delete TTL on `sandboxes.deleted_at`).
  That's intentional — there's no "I deleted by mistake, restore plz"
  API. Should there be? Maybe, but it's a product call, not DR.
- **Quantum-resistant crypto.** Defer.
