# Operator handbook — every feature, end-to-end

> Decomposes every feature DaytoNah ships into: data flow, minimal-working
> state, failure modes, known gaps. Source-grounded against the code at HEAD.
> Intended as the "I just paged in, what's actually going on" reference.
>
> Companion to the four prior research docs:
>   - `billing-overcommit-and-contingency.md` — pricing + capacity
>   - `storage-and-dedup.md` — KSM/reflink/MAP_PRIVATE
>   - `disaster-recovery.md` — failure modes + RTO/RPO matrix
>   - `lifecycle-state-machine.md` — state machine invariants
>
> This doc is the feature-level "how does X actually work?" view.

---

## Index

| # | Feature | Subsystem |
|---|---|---|
| 1 | Cold sandbox create | CP scheduler + host-agent startVM |
| 2 | Warm-claim from pool | warmPool.tryClaim |
| 3 | Snapshot of a running sandbox | snapshot.go::snapshotVM |
| 4 | Restore from snapshot | snapshot.go::restoreVM |
| 5 | Clone / Fork | snapshot.go::restoreVM (clone=true) |
| 6 | Warm-pool template build | snapshot.go::snapshotTemplate |
| 7 | Warm-pool restore-clone | snapshot.go::restoreClone |
| **8** | **S3 archive (cold storage)** | **handle::sandbox.archive** |
| **9** | **S3 unarchive (cross-host restore)** | **handle::sandbox.unarchive** |
| **10** | **Continuous filesystem backup** | **handle::sandbox.backup** |
| **11** | **Restore from backup** | **handle::sandbox.restore_from_backup** |
| 12 | Pause / Resume (stop-snap on disk) | pause.go::pauseAndSave + loadAndResume |
| 13 | Volumes (create / attach / detach) | handle::volume.* |
| 14 | virtio-fs share | share.go + vsockrpc.go `/v1/share/` |
| 15 | Per-sandbox egress firewall | egress.go::applyEgressPolicy |
| 16 | Templates (build-from-image / spec) | templates.go |
| 17 | Exposed ports + edge proxy | apps/edge/src/server.ts + sandboxProxy.ts |
| 18 | Cross-host migration | sandbox.transfer + migrate handler |
| 19 | Auto-lifecycle (stop / archive / delete) | reconciler.ts §3.5 |
| 20 | Auto-failover on host loss | reconciler.ts §1.5 (just shipped) |
| 21 | Reaper subsystem (CH / TAPs / jail dirs) | reaper.go + heartbeat reap-disk |
| 22 | Vsock RPC + invm-agent | vsockrpc.go + invm-agent main |
| 23 | KSM page sharing | ksm.go |
| 24 | Per-VM cgroup isolation | cgroup.go |

Bold = features the user flagged as needing extra depth.

---

## 1. Cold sandbox create

**Trigger:** `POST /v1/sandboxes` when no warm-pool VM matches.

**Data flow:**
```
client → CP
  ├─ Zod parse + auth middleware
  ├─ template lookup (5s in-memory cache)
  ├─ DB tx open
  │   ├─ schedule() — finds host with free cpu/ram/disk/gpu via
  │   │   weighted-random on absolute free RAM, FOR UPDATE on hosts row
  │   ├─ allocVsockCid() — random 100-100100 with collision check
  │   ├─ INSERT into sandboxes (state='provisioning')
  │   ├─ enqueueHostCommand sandbox.create  (visibility_timeout=180s)
  │   └─ audit row
  └─ Returns 201 with id, host_id  ← user-facing return

host-agent (pollLoop, every 25 ms)
  ├─ picks up sandbox.create via FOR UPDATE SKIP LOCKED
  ├─ startVM():
  │   ├─ collision check on vsockCid
  │   ├─ MkdirAll jailDir, remove stale api.sock + vsock.sock
  │   ├─ cp --reflink=auto template_rootfs → jailDir/rootfs.ext4
  │   ├─ allocIP() + setupTAP() on dnah-br0
  │   ├─ build cmdline (net + volumes + envVars)
  │   ├─ startVirtiofsd (per-sandbox share/)
  │   ├─ launchCH() — systemd-run --scope --slice=dnah-vms.slice
  │   │   --unit=dnah-vm-<sbx>-<nano> (unique per launch, scope-clash fix)
  │   │   --property=MemoryMax=<ram_mb+max(256,ram/16)>M
  │   ├─ watchCHExit goroutine — publishes failed-start on unexpected death
  │   └─ chmod vsock.sock 0666 (CP runs as different uid)
  ├─ waitForGuestReady (vsock probe, up to 90s)
  └─ POST /internal/hosts/:id/commands/complete
        ├─ status='done', sandbox.state='running', internal_ip=...
        └─ hosts.ts flips state + sets started_at

CP reconciler (10s)
  └─ keeps capacity rollup consistent
```

**Minimal-working state required:**
- A `ready` host with cpu/ram/disk free, heartbeat within 30 s
- Template registered (`templates` row with kernelPath + rootfsPath on disk
  of EVERY host that could schedule it — templates are host-local in v1)
- dnah-br0 bridge up
- dnah-vms.slice loaded (else falls back to direct exec, loses cgroup
  isolation but works)
- /var/dnah/data/ writable by root (XFS reflink-capable mount)
- /dev/kvm present
- KSM enabled (best-effort; works without but RAM dedup degrades)

**Failure modes:**
- No capacity → 503 in 50 ms (after reconcile-and-retry)
- CH won't start (e.g. flock contention from a previous unclean kill,
  scope-name clash) → host-agent `commands/complete` failed → flips
  state='failed-start', releases capacity, detaches volumes
- VM boots but guest doesn't bring up invm-agent → reconciler phantom-
  ping reaps after 3 × 50 s
- All inside the 180 s visibility_timeout; past that reconciler
  step 1.5 reaps unresponsive `provisioning`

**Gaps:**
- Per-org concurrent-sandbox quota (none today; one org can drain fleet)
- No "preferred zone" for spawn (region only)
- Cold-start latency dominated by reflink + CH boot (~98 ms P50)

---

## 2. Warm-claim from pool

**Trigger:** `POST /v1/sandboxes` when warmPool.tryClaim() returns a row.

**Data flow:**
```
client → CP
  ├─ Zod + auth
  ├─ template lookup
  ├─ tryClaim() — single UPDATE with CTE:
  │   - FOR UPDATE SKIP LOCKED, ORDER BY random()
  │   - selects pool VM matching template_id + cpu + ram_mb + disk_gb
  │   - excludes snapshotBuilder=true (avoids racing the template build)
  │   - SETs org_id=auth.org, clears pool flag, started_at=NOW()
  └─ if claim row:
       ├─ (optional) postClaimExec — fire-and-forget exec into the guest
       │   to bounce a frozen service (kortix's Bun loop)
       ├─ (optional) write /etc/environment via vsock if envVars supplied
       │   (CP→host HTTPS→vsock→invm-agent write_file)
       ├─ (optional) write /root/.ssh/authorized_keys (same path)
       ├─ fire-and-forget: audit, emitCreate billing, sandbox.created webhook
       └─ Returns 201 {warm: true} — P50 server-side ~10 ms

warmPool.maintainOnce (every 2 s in CP)
  └─ Notices pool below target; provisionPoolVM:
       - schedule onto any healthy host
       - INSERT pool VM (metadata: pool=true)
       - enqueueHostCommand sandbox.create OR sandbox.restore_clone
         (depending on whether snapshotTemplate exists for the host)
       - this restocks asynchronously
```

**Minimal-working state required:**
- A pool VM matching exactly the requested cpu/ram_mb/disk_gb (defaults
  from create body: 1/256/2 unless overridden)
- warmPool template built for the requesting host (per-host snapshot-
  template lives at /var/dnah/data/snapshot-templates/<name>/)

**Pool sizes (`apps/api/src/warmPool.ts::POOL_CONFIGS`):**
- `dnah-base` (1 cpu / 256 MiB / 2 GB): size 25
- `kortix-computer` (4 cpu / 8192 MiB / 4 GB): size 3

**Failure modes:**
- Pool empty → cold-spawn path (item 1)
- Stale warm VM (CH died but DB still shows running) → phantom-ping reap
  removes from pool within 50 s
- envVars / ssh_keys write fails (vsock unreachable) → log + continue,
  user gets the sandbox without their custom env (graceful degrade)

**Gaps:**
- No "minimum warm" config per host (the pool's size is fleet-total)
- No "burst capacity" — if pool size is 3 and 10 spawn at once, 7 fall
  to cold-boot
- Pool only matches EXACT cpu/ram/disk; a "2 GB ish" request creates a
  cold sandbox even if a 256 MiB pool VM was close

---

## 3. Snapshot of a running sandbox

**Trigger:** `POST /v1/sandboxes/:id/snapshot`

**Data flow:**
```
client → CP /:id/snapshot
  ├─ loadSbx, require state='running'
  ├─ snapId = `snap_<ulid>`
  ├─ enqueueHostCommand sandbox.snapshot (visibility=900s after fix)
  ├─ waitForCommand(180s)
  └─ on done: INSERT snapshots row (manifest_signature = Ed25519 sign of
              {sandbox_id, snapshot_id, manifest_hash, size, ts})
     on timeout (>180s): return 202 + state='in_progress'; the snapshots
              row INSERT happens in the hosts.ts complete handler instead
              (which has its own onConflictDoNothing for the race)

host-agent sandbox.snapshot
  ├─ per-sandbox snapTemplateLock (prevents parallel snapshots on same id)
  ├─ optional prep_snapshot RPC (scrub_env, clear_tmp, clear_ssh_keys)
  ├─ ch-remote pause
  ├─ ch-remote snapshot file:///var/dnah/data/snapshots/<sbx>/<snap>/
  │   - produces config.json + state.json + memory-ranges
  ├─ ch-remote resume
  ├─ compute manifest hash: sha256 over (basename || NUL || file bytes),
  │   files in lexical order, domain-separated per-file
  └─ return {path, sizeBytes, tookMs, manifestHash}

Cgroup writeback risk:
  - The memory-ranges file write is charged to the VM's scope.
  - With slack = max(256, ram_mb/16), writeback can fit; before the bump
    9 OOM-kills/day on h2 mid-snapshot.
```

**Minimal-working state required:**
- Sandbox must be `running` (CH alive + vsock reachable)
- /var/dnah/data/snapshots/ writable
- Ed25519 signing key in `SNAPSHOT_SIGNING_SEED_B64` (else snapshots
  marked `unsigned-v1` — restore refuses if `DNAH_SIG_REQUIRED=1`)

**Failure modes:**
- Snapshot exceeds 900s visibility timeout → reconciler reaps host_command
  to failed; user sees /snapshot return 500 even if snapshot completed
- Disk fills mid-snapshot → CH errors out, host-agent returns error,
  sandbox is paused; resume returns it to running
- OOM (now rare with the slack bump) → CH dies, watchCHExit publishes
  failed-start

**Gaps:**
- No background snapshot (`async=true` flag); always sync from API
  perspective
- No incremental snapshot (each one is a full memory dump)

---

## 4. Restore from snapshot

**Trigger:** `POST /v1/sandboxes/:id/restore {snapshot_id}`

**Data flow:**
```
client → CP /:id/restore
  ├─ verify snapshot row exists (REFUSES with 409 if not, the recent fix)
  ├─ Ed25519 verify on snapshot envelope (if DNAH_SIG_REQUIRED=1)
  ├─ flip state='resuming', enqueue sandbox.restore (visibility=900s)
  └─ Returns 200 immediately — caller polls /:id for state=running

host-agent sandbox.restore
  ├─ stopVM(sandboxID) — safe even if not running
  ├─ MkdirAll jailDir, remove stale api.sock / vsock.sock
  ├─ NO new rootfs clone — the snapshot's disk path was the same vm's
  │   rootfs.ext4 (sparse, on disk); reuse it
  ├─ allocIP + setupTAP with snapshot's MAC (must match exactly)
  ├─ startVirtiofsd at jailDir/virtiofs.sock
  ├─ launchCH --restore source_url=file://<snapDir>,prefault=off
  │   --kernel <path> --seccomp true
  │   (NO --net/--vsock/--disk — those come from the snapshot's config)
  └─ ch-remote resume (CH 51 comes up Paused per quirk doc)
```

**Failure modes:**
- Snapshot disk reference points to a file that's been deleted → CH dies
  with "disk image not found" → failed-start
- The snapshot's TAP name collides with a live TAP (extremely rare —
  TAPs are per-sandbox) → setupTAP fails → host-agent error

**Gaps:**
- Cross-host restore from a per-VM snapshot is NOT supported (snapshot
  files are host-local). Only snapshot-TEMPLATES support that. So a
  user-snapshot is stuck on its original host.

---

## 5. Clone / Fork

`POST /v1/sandboxes/:id/clone` — restore a snapshot into a NEW sandbox id.
`POST /v1/sandboxes/:id/fork` — snapshot + clone in one shot.

Both use `restoreVM(... clone=true ...)` on the host-agent which produces a
new sandbox sharing the source's memory image via MAP_PRIVATE on
`memory-ranges` + reflink-clone of the rootfs. Per-VM RAM cost: ~1.6 GiB
PSS for an 8 GiB kortix clone.

**Gaps:**
- Cross-host fork: not supported. Same host-locality problem as restore.

---

## 6. Warm-pool template build

`snapshot.go::snapshotTemplate` — invoked by warmPool.buildSnapshotTemplate
when a host doesn't yet have the snapshot-template for a pool config.

Differs from per-VM snapshot in two ways:
1. Output path is `/var/dnah/data/snapshot-templates/<name>/` (not per-VM).
   Used by ALL future clones of this template on this host.
2. **Source VM is killed after the snapshot.** It was a temporary builder.

The reflink-template (`rootfs-template.ext4`) is `cp --reflink=auto` of the
builder's rootfs into the snapshot-template dir, so later restoreClone calls
can reflink-clone from it even after the builder is gone.

---

## 7. Warm-pool restore-clone

`snapshot.go::restoreClone` — invoked by warmPool.provisionPoolVM (or
sandbox.create when the warm-claim fast path matches a pre-built template).

Detailed step-by-step at lines 481-639. Key points:
- Reflink-clone the template rootfs (~1 ms on XFS)
- Allocate fresh IP/TAP/MAC for the clone
- Start virtiofsd BEFORE CH restore (vhost-user requires the socket)
- Patch the snapshot's config.json: rewrite net.tap, net.mac, disk.path,
  vsock.socket, fs.socket — ALL clone-specific
- Symlink state.json + memory-ranges from the template dir (shared)
- Launch CH with `--restore source_url=file://<cloneSnapDir>`
- ch-remote resume
- Wait for invm-agent on the clone's vsock socket
- Per-template snapTemplateLock for the brief critical section where the
  clone is alive at the snapshot's original IP (before reconfigure_net)
- Send `reconfigure_net` op to invm-agent to flush the snapshot IP and
  bind to the clone's new IP

---

## 8. S3 archive (cold storage tier)

**The user flagged this. Going deep.**

**Trigger:** `POST /v1/sandboxes/:id/archive` — sandbox MUST be `stopped` first.

**Why "stopped first"?** Archive is filesystem-level; CH must not be writing
to the rootfs while we tar it.

**Data flow:**

```
1. CLIENT → CP /:id/archive
   - loadSbx, require state='stopped' (running → 409, archived → 409)
   - flip state='archiving' in DB
   - enqueueHostCommand sandbox.archive (visibility=1800s, maxAttempts=3)
   - audit + return {id, state:'archiving'}

2. HOST-AGENT picks up sandbox.archive
   src = /var/dnah/data/vms/<sbx>/
   archPath = /var/dnah/data/archive/<sbx>.tar.zst

   a) tar -I 'zstd -T0' -cf <archPath> -C /var/dnah/data/vms <sbx>
      - tars the entire jail dir: rootfs.ext4 + stop-snap/ + share/
      - zstd -T0 = parallel compression on all cores
      - typical compression: rootfs 13 GiB → ~3-4 GiB tar.zst for kortix
        (lots of redundant zeros)

   b) if s3Client != nil:
        s3Key = "<prefix>/archives/<sbx>.tar.zst"
        s3.Upload(ctx, archPath, s3Key) — see step 4 for upload internals
        - on success: os.Remove(archPath) (drops the local copy; S3 is master)
        - on failure: errMsg set, host_command marked failed,
          retry per maxAttempts=3

   c) os.RemoveAll(src)  — drop the local hot jail dir
        - reflinked rootfs blocks are freed by XFS once no file points to them
        - all stop-snap state on disk: GONE
        - share/ dir contents: GONE (this is a real gap — share contents
          aren't archived as a separate restorable layer)

   d) return {ok:true, sizeBytes, s3Bucket, s3Key, s3ETag}

3. CP commands/complete handler
   - flips state='archived'
   - persists s3_bucket / s3_key / s3_etag / archived_size_bytes on row
   - capacity ALREADY released (was released on stopped transition)
   - jail dir on the source host is gone but the row persists with
     enough info to unarchive elsewhere

4. S3 upload internals (hosts/host-agent/internal/s3/s3.go)
   - PUT to <endpoint>/<bucket>/<key>
   - aws-sigv4 signed via AWS_SECRET_ACCESS_KEY
   - <100 MiB → single PUT
   - >=100 MiB → multipart upload, 16 MiB parts, parallel
   - returns ETag (md5 of single-part, or multipart-etag for chunked)
```

**Minimal-working state required:**
- Sandbox `state='stopped'` with intact `/var/dnah/data/vms/<sbx>/`
- `DNAH_S3_*` env vars set on the host-agent:
  - `DNAH_S3_ENDPOINT` — e.g. `s3.fr-par.scw.cloud`
  - `DNAH_S3_REGION` — e.g. `fr-par`
  - `DNAH_S3_BUCKET` — e.g. `daytonah`
  - `DNAH_S3_ACCESS_KEY` + `DNAH_S3_SECRET_KEY`
  - `DNAH_S3_PREFIX` — e.g. `prod` (path namespace within bucket)
- `tar` + `zstd` on PATH (provided by infra/01-bootstrap.sh)
- Free disk space ≥ tarball size during the tar phase

**S3 path layout:**
```
<bucket>/
  <prefix>/archives/<sbx>.tar.zst          ← sandbox.archive output
  <prefix>/backups/<sbx>.tar.zst           ← sandbox.backup output
```

**Failure modes:**
- Tar fails (e.g. disk full): errMsg, host_command failed, sandbox stays
  in `archiving` (the state was already flipped by CP). Reconciler
  doesn't auto-revert; operator must `DELETE` or manually flip back via
  `UPDATE sandboxes SET state='stopped'`. **Gap.**
- S3 upload fails on first attempt: maxAttempts=3 retries with backoff.
  On exhaust, same as tar failure (stuck `archiving`).
- S3 unreachable for hours: same — retries exhaust, sandbox stuck.
- Local disk has space for tar but not the upload (full sequence needs
  ~tar.zst size of free disk): tar succeeds, upload fails, local tar.zst
  remains in `/var/dnah/data/archive/`. Operator can manually upload
  later via aws-cli + flip state.

**Gaps:**
- No "archived but local-only" state. If `s3Client` is nil, we still
  remove the source dir + leave the local archive. There's no
  unarchive path that explicitly uses the local-only file unless
  someone manually invokes unarchive with `S3Key=""` and the archive
  happens to still be on the original host's `/var/dnah/data/archive/`.
- No archive integrity check post-upload. We trust S3's ETag.
- No "archived sandboxes / GB on s3" rollup metric.
- Tar is single-threaded for the streaming step; zstd parallel but
  the file walk is sequential. 13 GiB rootfs takes ~30-90 s.

---

## 9. S3 unarchive (cross-host restore)

**Trigger:** `POST /v1/sandboxes/:id/start` when state is `archived`. CP
auto-routes through the unarchive path before queueing start.

**Data flow:**

```
1. CLIENT → CP /:id/start (sandbox is archived)
   - loadSbx, state='archived'
   - origAlive = does the original host still have a recent heartbeat?
     - YES → targetHostId = sbx.hostId (keep original host)
     - NO + has archiveS3Key → schedule onto any healthy host
     - NO + no S3Key → error (only the original host has the .tar.zst)
   - If targetHostId != sbx.hostId: UPDATE sandboxes set host_id=new
   - flip state='unarchiving'
   - enqueueHostCommand sandbox.unarchive {s3Key: optional}
   - waitForCommand(60s) — returns "unarchiving" if it doesn't finish

2. HOST-AGENT picks up sandbox.unarchive
   archPath = /var/dnah/data/archive/<sbx>.tar.zst

   a) if archPath exists locally → SKIP download
      else if s3Client && p.S3Key →
        s3.Download(ctx, p.S3Key, archPath)
      else → errMsg "archive not found locally and no s3 key"

   b) tar -I 'zstd -T0' -xf <archPath> -C /var/dnah/data/vms
      - recreates the jail dir with rootfs.ext4 + share/ + stop-snap/

   c) KEEP the local archive copy as hot cache (next archive cycle can
      re-use it if rootfs hasn't changed). S3 is master, this is just
      convenience.

   d) Return {ok:true} — note this does NOT start CH. unarchive just
      restores the FILES. The chained start happens next.

3. CP commands/complete for sandbox.unarchive (status=done)
   - No state flip. Sandbox stays `unarchiving`.

4. CP /:id/start handler (post-waitForCommand):
   - After unarchive returns, the same handler enqueues sandbox.start
   - Which goes through loadAndResume → state='running'
```

**Failure modes:**
- S3 download interrupted → tar fails on incomplete file → errMsg,
  host_command failed, sandbox stuck in `unarchiving`
- Disk fills during tar extract (rare; archive was compressed, extract
  is bigger) → tar fails partway, jail dir is corrupt, next start fails
- Cross-host unarchive: the templates the sandbox depends on might NOT
  be on the new host. **Gap** — sandbox.unarchive doesn't check / pull
  templates. If the kortix template isn't on the new host, the
  subsequent sandbox.start will fail (CH can't find the kernel/rootfs
  template).

**Gaps:**
- No "verify integrity after extract" step (no manifest hash)
- No pre-flight template-availability check on the target host
- No "in-progress unarchive" cleanup if the host-agent crashes mid-tar

---

## 10. Continuous filesystem backup

**Trigger:** `POST /v1/sandboxes/:id/backup` OR the reconciler's per-cycle
auto-backup pass (every cycle for sandboxes with `backup_interval_min > 0`
whose `last_backup_at` is overdue).

**Why filesystem-only (not memory-snapshot):** Cloud Hypervisor 51.1's
vsock devices don't survive snapshot/restore reliably — the in-VM agent
goes deaf after restore even though the process is up. So we ship a
filesystem-level backup that restores via a fresh boot path. RAM state is
discarded on purpose; only on-disk survives.

**Data flow:**

```
1. CP (handler OR reconciler) enqueues sandbox.backup
   - Atomic claim via UPDATE … SET backup_state='pending' WHERE id=… AND
     backup_state NOT IN ('pending','in_progress') RETURNING id
     (race-safe; first writer wins, second writer's RETURNING is empty)
   - visibility_timeout=1800s, maxAttempts=3
   - Per-host cap: at most ONE backup in flight per host per cycle
     (DISTINCT ON (host_id) in the reconciler) — backups are heavy

2. HOST-AGENT picks up sandbox.backup
   - require s3Client != nil (no point backing up without somewhere to put it)
   - require vms[sandboxID] present (sandbox running on this host)

   a) guestSendRaw {op: 'prep_snapshot'} 5s deadline
      - asks invm-agent to sync(2) + drop_caches + zero-touch free RAM
      - best-effort; flaky agent doesn't block

   b) ch-remote pause (~tens of ms)

   c) cp --reflink=auto rootfs.ext4 → /var/dnah/data/backups/<sbx>.rootfs.ext4
      - O(1) on XFS reflink — the staged copy shares blocks with the
        live rootfs until the guest writes to them after resume

   d) ch-remote resume — pause window measured: typically 20-80 ms
      - The pause window is ~ the time of (c). User-visible latency
        is < 100 ms for the kortix profile.

   e) Write small meta.json next to staged rootfs:
      {sandboxId, vsockCid, capturedAt, format: 'rootfs+meta-v1'}

   f) tar -I 'zstd -T0' -cf backup.tar.zst staged.rootfs.ext4 meta.json

   g) s3.Upload(ctx, backup.tar.zst, "<prefix>/backups/<sbx>.tar.zst")

   h) Remove the staging files AND the local tar.zst.
      S3 IS the master copy for backups (unlike archive, we don't keep
      a local hot cache because backups happen continuously and would
      otherwise eat host disk).

3. CP commands/complete handler
   - sets backup_state='completed', last_backup_at=NOW(),
     backup_s3_bucket/key/etag on the row
   - clears any stale backup error_message

4. Auto-backup cron (reconciler §3.6)
   - WITH due AS (SELECT DISTINCT ON (host_id) … WHERE backup_interval_min > 0
     AND last_backup_at < NOW() - interval) UPDATE … SET backup_state='pending'
   - For each due row, enqueueHostCommand sandbox.backup
```

**Minimal-working state required:**
- Sandbox `state='running'` on a host with `s3Client` configured
- `backup_interval_min > 0` on the sandbox row (else only manual works)
- `/var/dnah/data/backups/` writable
- Free disk for the staging rootfs (sparse, but might allocate during cp
  if the source rootfs has been heavily written to)

**Failure modes:**
- ch-remote pause times out → backup aborted, sandbox keeps running, no
  state change
- cp --reflink fails (rare — would mean XFS corruption) → resume fires
  anyway (we don't let cp failure block resume), errMsg, retry
- S3 upload fails → maxAttempts=3 retries
- Pause window > expected: longest observed 80 ms; never seen > 200 ms

**Gaps:**
- No backup chain (only the latest backup is retained — each upload
  overwrites the last via same s3Key)
- No backup integrity verification (we trust ETag)
- No GC of orphaned backup s3 objects (sandbox deleted but backup
  remains on S3 indefinitely → cost leak)
- No "backup encryption at rest" beyond bucket-level encryption
- No restoration point selection (only the most recent backup, ever)

---

## 11. Restore from backup

**Trigger:** `POST /v1/sandboxes/:id/restore-from-backup` — usually called
manually by operator OR automatically by the auto-failover reconciler step
(just shipped, see DR §3 / commit `63b321a`).

**Data flow:**

```
1. CP /:id/restore-from-backup
   - require sbx.backupS3Key NOT NULL
   - schedule onto a fresh host (NOT the one we're routing around)
   - flip:
       prevHostId  = old host_id
       hostId      = new host_id
       vsockCid    = fresh
       internalIp  = null  ← important: prevents /exec from routing
                            to the dying old host during the migration
                            window
       state       = 'restoring'
       errorMessage = null
   - enqueueHostCommand sandbox.restore_from_backup {s3Key, vsockCid,
     cpu, ramMb, gpus, kernelPath}

2. HOST-AGENT picks up sandbox.restore_from_backup
   bkPath = /var/dnah/data/backups/<sbx>.tar.zst

   a) s3.Download(ctx, p.S3Key, bkPath)

   b) os.MkdirTemp(/var/dnah/data/backups, "restore-")  ← stage outside
                                                           the live jail
   c) tar -I 'zstd -T0' -xf bkPath -C <stageDir>

   d) Validate: stagedRootfs = <stageDir>/<sbx>.rootfs.ext4 must exist

   e) stopVM(sbx) — safe even if not running on this host

   f) startVM(sbx, cpu, ram, gpus, kernelPath, stagedRootfs, vsockCid, [])
      - Note: stagedRootfs is passed as the template rootfsPath; startVM's
        normal cp --reflink=auto path uses it as the source. Effectively
        the staged backup rootfs becomes the new sandbox's rootfs.
      - allocates new IP + TAP + MAC (DIFFERENT from the dead host's)
      - launches CH

   g) waitForGuestReady (30s)

   h) On success: stateUpdate {state:'running', internalIp: newIp}
      On failure: stateUpdate {state:'failed-start', errorMessage}

   i) Clean up: os.RemoveAll(stageDir), os.Remove(bkPath)

3. CP commands/complete handler
   - flips state='running' or 'failed-start'
   - capacity recomputed by reconciler on next cycle
```

**Minimal-working state required:**
- Backup tar.zst exists at the s3Key
- Target host has the template rootfs/kernel locally (kernelPath must
  resolve on the new host)
- Target host has free cpu/ram/disk/gpus matching the request
- DNAH_S3_* on the target host

**Failure modes:**
- S3 unreachable from the new host → download fails, errMsg, retry
- Backup tar corrupt → tar extract fails, jail dir not created, failed-start
- kernelPath not on the target host (templates are host-local) → CH can't
  boot, failed-start. **Real gap.**
- Guest doesn't come up within 30s → failed-start (sandbox row already
  flipped, vsock leftover socket cleaned by reaper later)

**Gaps:**
- Cross-host template availability not pre-checked → a host that doesn't
  have the template fails the restore. Recommendation: a "template push"
  on first restore-from-backup if missing. Currently manual.
- 30 s waitForGuestReady is tight for large guests on a cold-cache host

---

## 12. Pause / Resume (stop-snap)

`POST /v1/sandboxes/:id/pause` and `/resume` are aliases that map to /stop
and /start in the lifecycle. The host-agent path is `pauseAndSave` (memory
snapshot to disk + free resources) and `loadAndResume` (re-restore from
snapshot, re-create TAP, re-launch CH).

Differs from /stop in NAME ONLY today. The "pause" and "stop" semantics
should diverge (paused = "user paused, not billable for compute, keep
warm") but currently they don't. See lifecycle doc §6.3.

The stop-snap is at `<jailDir>/stop-snap/` and contains config.json,
state.json, memory-ranges (same shape as a user snapshot). loadAndResume
re-creates the TAP with the snapshot's original MAC so the snapshot's
net config matches.

---

## 13. Volumes

**Trigger:** `POST /v1/volumes {size_gb, sandbox_id?}` → volume.create.
`POST /v1/sandboxes/:id/volumes/attach {volume_id, mount_path}` → volume.attach.
Symmetric detach + delete.

**Data flow (create):**
```
1. CP /v1/volumes
   - target host: explicit host_id, sandbox.host_id, or scheduler pick
   - INSERT volumes row (state='pending')
   - enqueueHostCommand volume.create {volumeId, sizeGb}
   - waitForCommand(30s)
2. host-agent volume.create
   - fallocate -l <gb>G /var/dnah/data/volumes/<id>.ext4 (sparse)
   - mkfs.ext4 -F /var/dnah/data/volumes/<id>.ext4
   - return path
3. CP flips state='available' on success
```

**Data flow (attach to running sandbox):**
```
1. CP /v1/sandboxes/:id/volumes/attach
   - require sandbox running, volume available
   - UPDATE volume SET state='attaching', attachedTo=sbx, mountPath=...
   - enqueueHostCommand volume.attach
2. host-agent volume.attach
   - listGuestVdaLetters(sbx) → which /dev/vdX letters are taken
   - pick the next free (b → c → d → …)
   - ch-remote add-disk path=<volumeFile>,readonly=off,image_type=raw
   - guestSendRaw exec mount /dev/vd<letter> <mountPath>
   - return {devicePath: /dev/vd<letter>}
3. CP flips state='attached', attached_device_path = …
```

**Detach reverses:** unmount in guest → ch-remote remove-disk → fsync the
backing file (so the next attach somewhere else sees a consistent
filesystem).

**Failure modes:**
- mkfs fails (disk full) → volume stuck in 'pending', orphan-pending
  sweep deletes after 5 min
- attach but mount fails in guest → `volumes.go::attachVolume` rolls
  back the `ch-remote add-disk` via `remove-device` on EVERY error path
  (dev-prep / mount script / mknod). User sees `volume.attach failed`
  with the guest stderr. Verified by reading the code, not an open gap.
- detach with mountpoint busy → umount returns EBUSY, command fails;
  user must lsof in the guest and free the mount

**Gaps:**
- v1: single-attach (one volume to one sandbox at a time). No
  shared-readonly multi-attach.
- v1: local-NVMe only. No cross-host volume migration; volume.host_id
  is host-local. Host loss → volume data lost.
- No backup for volumes (separate from sandbox backup which only covers
  rootfs.ext4)
- No snapshotting of volumes
- No size-up (resize a volume in place)

---

## 14. virtio-fs share

Per-sandbox `/mnt/dnah-share` in the guest backed by `<jailDir>/share/` on
the host. virtiofsd runs as a sibling process to CH; vhost-user shared-
memory protocol. No vsock framing, no JSON — file ops on both sides hit
the same kernel page cache.

**Two access paths:**
1. From the guest: `cat /mnt/dnah-share/foo` — virtio-fs mount.
2. From outside: `GET /v1/sandboxes/:id/share/get?path=foo` — CP routes
   to host-agent's `vsockrpc.go::/v1/share/<sbx>/<op>` which operates
   on `<jailDir>/share/` directly.

Performance: PUT ~3.2 GiB/s on local NVMe (page-cache bandwidth);
vsock-RPC framed-JSON paths cap at ~80 MiB/s.

**Failure modes:**
- virtiofsd crashes → CH dies with vhost-user error → sandbox failed-start
- Share dir filesystem full → guest writes get ENOSPC; host writes too
- Path traversal attempts (../etc/passwd) — sanitised at the
  share-endpoint level (`filepath.Clean("/"+rel)`)

**Gaps:**
- No per-sandbox share quota; could blow up the host disk
- Share contents NOT included in sandbox.archive — gap acknowledged in §8
- No POSIX ACL semantics surfaced to the API (virtiofsd uses host
  ownership; guest sees root)

---

## 15. Per-sandbox egress firewall (nftables)

`POST /v1/sandboxes/:id/egress-policy {mode, cidrs}` → sandbox.egress_policy.

Modes:
- `allow` — default-allow, deny listed CIDRs (block specific hosts)
- `deny`  — default-deny, allow listed CIDRs (whitelist)

**Implementation (`egress.go::applyEgressPolicy`):**
1. Per-sandbox nft chain `egress_<tap_underscored>`
2. Per-CIDR rules (drop or accept)
3. Default verdict (accept for `allow` mode, drop for `deny`)
4. Hook the chain into `daytonah_filter::forward` via `iifname <tap> jump chain`
5. cleanExistingJumps before insert prevents accumulating duplicates

**Failure modes:**
- nft command fails (out of memory, kernel oops) → host_command failed,
  policy NOT applied, sandbox keeps prior egress (or default = allow if
  no prior policy)
- Many policies on the same host → nft chain count grows linearly with
  sandbox count. Tested up to 200 chains, no perceptible perf hit.

**Gaps:**
- IPv6 unsupported in policy parsing (CIDRs assumed IPv4)
- No L7 policy (HTTP host-match, SNI inspection)
- No "deny everything from this CIDR" template (operator must POST per-sbx)

---

## 16. Templates

`POST /v1/templates/from-image` — Dockerfile-less, takes a Docker/OCI image
ref + entrypoint, runs `infra/scripts/template-from-docker.sh` on a host.

`POST /v1/templates/from-spec` — declarative: array of steps (env, workdir,
user, run, pip, npm, apt, copy). Composes a Dockerfile, runs the same
build script.

Both produce `/var/dnah/data/templates/<dirname>/rootfs.ext4` host-local
(NOT replicated across hosts in v1). Returns 202 + state='building'.

**Host placement:** see `templates.ts::pickBuildHost` — chooses a host
matching the optional region pin, weighted-random on free RAM.

**Org quotas (non-admin):** max 10 templates, max size_mb 8192 per org.

**Failure modes:**
- Floating tag (`:latest`) rejected with 400 (reproducibility guard)
- Build fails → template.state='failed', build_logs has the redacted
  tail. Secrets in logs masked by `redactSecrets()` (regex against
  common auth-header / API-key shapes).
- Disk fills → tar fails partway, template stuck in `building`

**Gaps:**
- Template host-locality means a sandbox needs to be scheduled on a
  host that has built the template. Cross-host requires re-build or a
  template push (not implemented). The warm-pool builder runs the
  build per-host lazily on first need.
- No template-export-to-S3 for cross-host portability
- Build is single-host (no caching layer like Docker's buildkit)

---

## 17. Exposed ports + edge proxy

`POST /v1/sandboxes/:id/expose {port, public?, ttl_minutes?}` mints an
HMAC-signed token of `{sandbox_id, port, generation, expires}` and returns
a URL `https://<port>-<short_id>.sbx.<dom>/?t=<token>`.

**Request flow (off-box → guest):**
```
1. user → DNS → CP's IP (CP serves *.sbx.<dom> via sandboxProxy.ts)
2. CP matches Host header, looks up sandbox.host_id, forwards via
   HTTP/1.1 to <host_ip>:80 (edge-proxy on the host) with x-dnah-route
   hint header (signed by EDGE_HINT_SECRET so the host edge can skip
   Postgres lookup)
3. edge-proxy on host:
   - verifies HMAC token (or skips if port marked public)
   - rewrites request, forwards to <internal_ip>:<port> in the guest
   - WS upgrade handled bidirectionally
4. guest responds; bytes flow back through edge → CP → user
```

**Auto-resume:** if a stopped/archived sandbox gets an inbound HTTP, the
edge proxy fires `POST /v1/sandboxes/:id/resume` against the CP and polls
until running (up to AUTO_RESUME_MS = 30 s).

**Revocation:** `POST /v1/sandboxes/:id/revoke-token` adds the token to
`token_revocations` table + emits `NOTIFY dnah_token_revoked` → every
edge proxy gets the update via LISTEN, adds to in-memory set within ms.

**Failure modes:**
- Bad token: 404 with 50 ms artificial delay (anti-enumeration)
- Auto-resume of an archived sandbox needs S3 → if S3 down, 504
- Edge proxy can't reach CP (CP down) → returns 502 with "host edge gave
  up on auto-resume"

**Gaps:**
- No WebSocket TLS upstream (CP→host edge is plain HTTP/1.1 — relies on
  CP-host being on a trusted private network; for prod with edge → public
  internet this would need wrapping in TLS)
- No rate-limit per token (a leaked token can be hammered until revoked)

---

## 18. Cross-host migration

`POST /v1/sandboxes/:id/migrate {target_host_id, keep_stopped?}` —
explicitly moves a sandbox between hosts.

Flow (`migration.ts`):
1. require sandbox stopped (running → 409)
2. enqueue sandbox.transfer on the SOURCE host with target = target_host_id
3. source host-agent rsyncs `/var/dnah/data/vms/<sbx>/` to target via SSH
4. when transfer done, UPDATE sandboxes.host_id = target
5. caller optionally re-starts the sandbox (`keep_stopped: false`)

**Failure modes:**
- ssh failure / partial transfer → host_command failed, sandbox stays
  on source with no state change. Operator can retry.
- Race with auto-archive cron → unlikely but possible; need to suspend
  auto-archive during transfer

**Gaps:**
- Requires SSH key-pinned trust between hosts (managed by infra/
  scripts; not automated)
- No "live migration" (stopping is required)
- If the target host doesn't have the template, the post-transfer start
  will fail. **Same gap as restore-from-backup.**

---

## 19. Auto-lifecycle (auto_stop / archive / delete)

Reconciler §3.5 runs every 10 s and applies per-sandbox auto-lifecycle:

```
auto_stop_minutes:   running, no activity for N min     → enqueue sandbox.stop
auto_archive_days:   stopped for N days                 → enqueue sandbox.archive
auto_delete_days:    archived for N days                → set deleted_at, state='deleted'
```

Defaults by `type`:
- `persistent` (default): 0 / 0 / 0 (all disabled)
- `ephemeral`: 15 min idle / 7 d stopped / 30 d archived

Activity tracked by `last_activity_at`, bumped on every route that
touches the guest (`/exec`, `/run-code`, `/files/*`, `/sessions/*/exec`,
`/git/*`, `/metrics`, `/terminal`, `/snapshot`, `/ssh-keys`, share writes).

**Failure modes:**
- Sandbox stuck in `stopping` past auto-stop trigger → auto-archive
  doesn't fire (auto-archive requires state='stopped'). Eventually
  reconciler reaps the stuck command and the user sees failed-start.

**Gaps:**
- No "snooze" for auto-stop (user can't say "leave me alone for an hour")
- No webhook on auto-archive (user just sees their VM disappear from
  the dashboard)

---

## 20. Auto-failover on host loss (NEW)

Reconciler §1.5, shipped in commit `63b321a`. Walks every sandbox on
hosts that have been `state='lost'` AND `last_heartbeat < NOW() - 10 min`:

- Has S3 backup → schedule onto fresh host, enqueue
  `sandbox.restore_from_backup`, flip state='restoring'
- No backup → flip state='failed-start' with clear error message

Capped at 50 sandboxes per cycle (a 1000-VM host loss doesn't pin the
DB). Pool VMs skipped (refilling them is cheap).

See `disaster-recovery.md` §3 + §8 P0 for the design rationale.

---

## 21. Reaper subsystem

Three reapers in `reaper.go` + `main.go::heartbeatLoop`:

1. **sweepOrphanCH** — every 60 s, kills cloud-hypervisor processes
   whose api-socket points to a sandbox not in `vms[]`.
2. **sweepOrphanTaps** — every 5 min, deletes `dnah-*` TAPs not in use
   by any process AND older than 60 s.
3. **Orphan-jaildir reaper via heartbeat** — every 30 s (every 6th
   heartbeat tick), host-agent enumerates sbx_* dirs not in `vms[]`,
   CP returns the safe-to-delete subset (DB confirms sandbox is
   deleted or failed-start > 30 min old), host-agent `RemoveAll`s.
   Shipped commit `dd5d1a9` — freed 57 GiB on h2 in one shot.

4. **killCHAndWait** — careful stop sequence used by stopVM/teardownVM:
   SIGTERM → 2 s wait → SIGKILL → poll rootfs flock until released
   (so the next CH on the same jail doesn't fail with AlreadyLocked).
5. **killOrphanCHForJail** — belt-and-braces: kill any CH whose
   api-socket sits inside this jail dir (catches ghost CHs from
   prior unclean stops).

---

## 22. Vsock RPC + invm-agent

Cloud Hypervisor's `--vsock cid=N,socket=PATH` bridges guest virtio-vsock
through a unix socket on the host. To reach guest port P from host:
1. connect to PATH (unix socket)
2. send `CONNECT <P>\n`
3. read `OK <peer_port>\n` reply line
4. raw bytes after that

invm-agent listens on vsock port 18047. Operations:
- ping / exec / stat_file / list_dir / delete_path / mkdir
- read_file (stream) / write_file (length-prefixed body)
- pty (raw byte pipe after handshake — for /terminal WebSocket)
- prep_snapshot (sync + drop_caches + zero-touch free RAM)
- reconfigure_net (used by restoreClone to bind the new IP)

**vsockrpc proxy:** the host-agent exposes `:18048` HTTPS so a remote CP
can reach the per-sandbox unix vsock without being on the host. Auth:
nft IP-allowlist → TLS server cert → optional mTLS → bearer ADMIN_TOKEN.

---

## 23. KSM page sharing

`ksm.go` enables KSM aggressively at host-agent startup:
```
pages_to_scan   = 2000   (default 100)
sleep_millisecs = 20     (default 100)
```

Combined with CH's `mergeable=on` memory flag (enforced by
patchSnapshotConfig), the kernel KSM thread merges identical guest pages
across VMs. Live measurement on h2: 6.4 GiB merged, 10.3× dedup ratio.

Cost: ~half a CPU core when the dedup queue is full.

See `storage-and-dedup.md` §3 for the depth.

---

## 24. Per-VM cgroup isolation

`cgroup.go::launchCH` wraps every CH spawn in:
```
systemd-run --scope --quiet --collect
  --unit=dnah-vm-<sbx>-<nano>      (unique per-launch, scope-clash fix)
  --slice=dnah-vms.slice
  --property=CPUWeight=<cpu × 100>
  --property=IOWeight=100
  --property=TasksMax=1024
  --property=MemoryHigh=<ram_mb + slack - 64>M
  --property=MemoryMax=<ram_mb + slack>M
```

where `slack = max(256 MiB, ram_mb/16)`. Slack absorbs CH RSS + page
tables + snapshot writeback. Bumped from 128 MiB after the OOM-kill
diagnosis.

---

## What "minimal working" looks like, end-to-end

If you started from scratch, the smallest path through every feature is:

1. One CP box: Postgres + Bun + Caddy + Ed25519 signing key.
2. One sandbox host: KVM + dnah-br0 + nftables + cloud-hypervisor +
   virtiofsd + dnah-vms.slice + KSM enabled + S3 creds.
3. Bootstrap-token registration so the host self-registers with the CP.
4. Build the warm-pool snapshot templates per host (lazy, on first need).
5. Spawn a sandbox via `POST /v1/sandboxes` — warm-claim if pool has
   capacity, cold-spawn otherwise.
6. Operate: `/exec`, `/files`, `/snapshot`, `/backup`, `/restore`, etc.
7. Auto-lifecycle handles stop/archive/delete on schedule.
8. Auto-failover handles host loss (provided backups are configured).
9. Reaper subsystem handles orphan cleanup.

Everything else (volumes, virtio-fs share, egress firewall, exposed
ports, cross-host migration, fork/clone, templates) is additive on top
of this base.

---

## What this doc deliberately doesn't cover

- **The dashboard / web UI** — `apps/web/index.html` is single-file React
  consuming `/internal/admin/*.json`; the doc would just enumerate its
  React routes.
- **The SDKs** (`packages/sdk-ts`, `packages/sdk-py`) — they're thin
  wrappers around `/v1/*`; the API is the contract.
- **The MCP server** — exposes a subset of the SDK as MCP tools; same
  contract.
- **CLI** (`packages/cli`) — same.
- **Specific failure runbooks** — those live in `disaster-recovery.md`
  with RTO/RPO numbers.
- **Pricing math** — `billing-overcommit-and-contingency.md`.
- **State invariants** — `lifecycle-state-machine.md`.
