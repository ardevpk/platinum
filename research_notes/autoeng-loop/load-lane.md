# giga load lane (2026-10-16)

An isolated Platinum lane for multi-host load: its own CP and 2 Elastic Metal hosts in the
Scaleway bench project (`7ac92d5e-…`, fr-par-1). It never shares capacity with the twin or its
rating queue. The protected runner's target authority is the `targets_file` named by
`/etc/giga/pr-benchmark.json`; its committed deployment template is
`verify/giga/deploy/targets.json`.

## Resources

The table records the initial allocation, not current deployment destinations.
Resolve current addresses and SSH identities from the configured target authority.

| role | name | Scaleway id | type | IP |
|---|---|---|---|---|
| CP | pt-load-cp | `68a4fd90-a79c-46ec-a1fb-d12d916f3442` | DEV1-L instance | 78.232.61.154 |
| host 1 | pt-load-h1 | `1d03af24-23ec-4d5c-a5ff-17ae4833c793` | EM-I120E-NVME | 195.154.103.233 |
| host 2 | pt-load-h2 | `c893cf30-6bc2-409b-8c7a-70438bbb6c4d` | EM-I120E-NVME | 195.154.103.228 |

## Code and setup

- **CP:** observed at 2026-10-25 21:15:25 UTC on main
  `git:cd8e1ffdca34e0e358c2a1489f68918a9a3cd662`, with `/health` HTTP 200 and
  zero invalid indexes after both migration lanes (146 Drizzle / 37 dated SQL).
  Unit `platinum-lane-cp` uses Bun 1.4.2 at `/opt/bun-1.4.2/bun` and
  `/etc/platinum/control-plane.env`. This is an observation, not continued
  deployment or live-correctness certification.
  - `PT_SBX_DOMAIN=78.232.61.154.sslip.io`, with Caddy terminating preview TLS.
  - `PT_SPAWN_BURST` and `PT_SPAWN_RATE_PER_S` copied from the bench CP, so the eval
    runner's single IP is not throttled.
- **Hosts:** both passed the rollout health gate in that observation:
  - host-agent `git:cd8e1ffdca34` (invm-agent, pt-ka and pt-volfs from the same build);
  - CH `34667cc23b8a`, prod's patched build (patches 0001–0006, incl. the CVE-2026-99999 guard),
    copied off prod host 51.158.248.121; the old `f3bd0ce07581` is kept as `cloud-hypervisor.prev`;
  - `PT_GUEST_KVER=6.8.0-88-generic`, `PT_GUEST_KMOD=1`, `PT_CAS_COMPRESS=zstd`.
- **To move the lane to an exact candidate:** `research_notes/autoeng-loop/lane-roll.sh <sha> --proof`
  (see "Rolling the lane" below). The CP and host binaries publish the same verified
  `git:<sha12>` marker; the selected request and archive retain the full commit.
  Every optional proof gate must succeed: failed or unproven Giga correctness,
  stale guest agents and failed resume checks return nonzero, never a `PASS roll`
  banner. Each SHA reserves its own evidence
  directory; an earlier attempt is not deleted or replayed. SSH trust remains
  strict and production configuration reads keep database credentials off argv.
- **Access from the bench CP:**
  - hosts: `/root/.ssh/lane_hosts_ed25519` as ubuntu;
  - CP: `/root/.ssh/lane_cp_ed25519` as root.
- **Identities:** 12 orgs with the enterprise override (`limits.org_overrides`). Key files on
  the bench CP:
  - `/etc/giga/lane-user.key`, `lane-orgb.key`, `lane-org-01..10.key`;
  - `/etc/giga/lane-admin.token` (operator);
  - all mode 600.
- **E2B SDK fixture:** `PT_E2B_DOMAIN=e2b.78.232.61.154.sslip.io`, separate from
  preview routing. The owned `99-pr-benchmark-domain.conf` systemd drop-in reads
  `/etc/platinum/pr-benchmark-domain.env`; its fresh lane-only signing secret was
  generated on the CP and never exported. The rendered base environment and
  encrypted Development/Staging/Production profiles were not edited.
  - Caddy retains both preview wildcards and adds `*.e2b.78.232.61.154.sslip.io`
    over the existing proxy, using the same internal CA already trusted by the
    benchmark machine. Verification is not disabled.
  - Under the lane lock, `api.e2b.78.232.61.154.sslip.io` resolved to the lane CP,
    passed hostname/chain validation, returned 401 without a key and 200 for the
    resident lane key's sandbox listing. No sandbox was created by that probe;
    full SDK journeys remain a separate live correctness requirement.
  - Verify the pinned Python SDK/HTTPX as well as Bun: system CA trust alone did
    not cover the private SDK's `certifi` bundle. Its first TLS probe failed and
    remains retained. Only the owned private SDK trust bundle was aligned with
    the benchmark machine's already-trusted public CA bundle; package pins and
    canonical SDK fixtures were unchanged. The subsequent pinned HTTPX probe
    returned 401 with certificate verification enabled and created no sandbox.
    Before/after bundle SHA256 values are retained with the fixture evidence.
- **Lock:** `/usr/local/bin/lane-run <label> [--wait S] -- cmd` (`/run/giga-lane.lock`, owner in
  `/run/giga-lane.owner`).
- **Plans using it:**
  - `giga-time-plan` (L3/L16/L17/L18);
  - `giga-more-plan` (L22–L30).

## Fixes applied while finishing it (2026-10-16 ~21:05–21:28 UTC)

- **h2's first install** died at stage 4/10 on a transient 404 downloading a CH asset. Re-ran
  `host-bringup.sh … register`, then applied `host-parity.sh`. h2 had come up with a non-prod
  CH (`db30264c5f07`) and no guest-kernel pin.
- **Spawn limits:** added `PT_SPAWN_*` to the CP env. The eval's create bursts hit "per-IP
  spawn rate limit exceeded" without them.
- **Load scale:** `meta.load_scale = "large"` on the `lane` target, so scenarios use their
  lane sizes.

**Lane proof:** `giga.py run --target lane --cost light` gave 125 pass / 9 fail.
- Lane gaps:
  - 4 volume checks fail: no `pt-volfs` on the lane hosts (build and install it like the
    twin's);
  - E2B is unconfigured on purpose.
- The terminal race reproduces on prod code (see giga-findings.md).
- 2 failures (`state None`) came from an out-of-lock `giga.py sweep` deleting the run's boxes
  (see "Parity fixes, second pass"). 1 (`stop_start_wait_params`) is unexplained and passes 4/4
  alone.

## Cost and teardown

- **Cost:** 1× DEV1-L plus 2× EM-I120E-NVME, hourly, in the bench project. Check the current
  price list before keeping it past the load campaign.
- **Teardown:**
  1. Stop `giga-time-plan` and `giga-more-plan`.
  2. Remove `lane` from both targets.json files.
  3. `bench-scw.sh instance server delete 68a4fd90-… with-volumes=all`.
  4. Delete the two Elastic Metal servers (`bench-scw.sh baremetal server delete <id>`).

## Parity fixes, second pass (2026-10-16 21:10–21:40 UTC)

- **Schema drift:** a fresh CP's migrator applies only the drizzle migrations, not the dated
  `apps/api/migrations/2026-*.sql` files prod got by hand. The lane lacked 10 prod indexes
  (`host_commands_live_build_tpl_idx`, `host_commands_cas_gc_live_host_uq`, `sandboxes_parent_idx`,
  `sbx_cell_peers_idx`, `templates_dynamic_pool_idx`, `bauth_organization_system_admin_uniq`,
  4 × credit_ledger), so load would have seq-scanned where prod uses an index. It also kept
  `webhooks.secret NOT NULL`, so every webhook create returned 500.
  - **Fix:** applied all 31 `2026-*.sql` files in order. Result: 0 errors, 10/10 indexes present,
    0 invalid indexes, and `webhooks.secret` nullable.
  - `bauth_cutover.sql` was deliberately **not** run: it TRUNCATEs the identity tables.
- **Prod capacity and limit config:** the lane ran on code defaults. These 15 keys were copied
  from prod (read-only there) through `PUT /internal/admin/config/<key>` on the CP loopback:
  - `overcommit.ram_alloc_ratio=1.3`;
  - `limits.*`, including the `tiers` table, `org_max_heavy_inflight=40` and
    `disk_autogrow_max_gb=0`;
  - `placement.prefer_polling_hosts`, `unarchive_home_spill_max` and
    `unreported_guest_kernel=6.8.0-88-generic`.
  - `placement.regions` was skipped: it carries prod's API origin.
- **Flags:** set to bench's set (compat_daytona, compat_e2b, volumes_enabled, vol_v1) plus
  prod's archive/reaper behaviour (archive_skip_tarball_when_refs, archive_tarball_reap,
  archived_backup_reap, cas_trash_purge). inference, juicefs, shared volumes and storage nodes
  stay off, because the lane has none of that infrastructure.
- **Org overrides:** the owner org (`admin`, the `lane-user` key) and `giga-iso-b` were on the
  default tier, so every 4-vCPU kortix-twin create returned 400. Both now have the bench-equal
  enterprise override, set with `PATCH /internal/admin/org-overrides/:org {"set":{…}}` on
  loopback.
- **Volumes:** `pt-volfs` is installed on both hosts (the twin's prod-source build). Both hosts
  report `vol_v=6`, ready.
- **Proof interference:** the 2 `state None` failures in the 21:15 proof came from a
  `giga.py sweep --target lane` run outside the lock while the proof ran. Never sweep a target
  without holding its lock.

## Cost (measured)

2 × EM-I120E-NVME at €0.37/h plus DEV1-L at €0.043/h comes to **€0.78/h, about €572/month**
while the lane exists. That is on top of the bench lane's ~€300/month, the budget the owner set
earlier. Keep the lane only for load campaigns, and tear it down between them (rebuild about 1 h).

## Rolling the lane to a new prod head (`lane-roll.sh`)

One command from the laptop, in any checkout that has the commit:

```sh
git fetch gh prod
research_notes/autoeng-loop/lane-roll.sh "$(git rev-parse gh/prod)" --proof
```

For a production-head refresh, wait until that SHA's prod deploy is green and
`https://api.platinum.dev/` reports it. A feature candidate stays isolated to the
bench lane; it does not promote or deploy production. `--prepare` builds and verifies
the bundle without touching the lane.

Before either kind of rollout, run:

```sh
research_notes/autoeng-loop/lane-roll.sh <sha> --preflight
```

`lane_target.py` reads the root-owned benchmark configuration and its lane target,
requires the lane lock identity, and resolves the API, CP unit, credential-file
references and each host's SSH user/key. The preflight checks real SSH access and
deployment prerequisites without changing services or creating sandboxes. The
remote rollout repeats this check before any CP mutation and writes a per-host
SSH configuration; it does not assume shared keys or a fixed host address list.
`ch_round.py --lane` reuses the same resolver and refuses missing configured proof
hosts rather than silently proving a subset.

On 2026-10-30 the old hardcoded destinations refused SSH after the CP had updated,
while the configured lane hosts had changed. That partial attempt was recorded as
failed. Target metadata, not the initial-allocation table, now drives both rollout
and resume proof.

Public source staging roots are explicitly `0755` before extraction and rsync,
including the host-binary directory. A durable controller may use `umask 0077`
for its metadata, but rsync must not propagate a private `0700` code root to
`/opt/platinum`: edge dependencies are installed as the unprivileged `platinum`
user. This normalizes public code only; credential files and private controller
directories keep their restrictive permissions.

The benchmark coordinator also needs its authority **before its first Python
import**. The rollout atomically renders
`/etc/systemd/system/platinum-pr-bench-.service.d/20-native-authority.conf` from
the root-owned configuration: only `GIGA_LOADLAB_DIR`, `GIGA_TARGETS` and
`GIGA_SOURCE_SHA256`, never credentials. The scoped systemd prefix applies to
new coordinators, not unrelated Load Lab or twin services. A fresh unit proves
that the configured epoch is active through the coordinator's actual early
report-adapter import before any candidate submission.

The first PR2271 benchmark attempt at `edb22f1bba39` qualified its reference pin
but submitted no runs: the early import froze the legacy `/var/lib/giga/loadlab`
root before `NativeBackend` set the configured epoch. Its terminal `INVALID`
report is preserved. Do not copy pins into the legacy store, weaken pin
validation, edit the protected exam, or replay the immutable first attempt.
After repair, use a new exact candidate source and a new normal benchmark job.

What it does:

1. **Laptop.**
   - Builds the host binaries at the SHA with `infra/build-host-binaries.sh`, exactly as prod does:
     docker `golang:1.22`, `CGO_ENABLED=0`, `-ldflags "-s -w -X main.agentVersion=git:<sha12>"`, plus
     pt-volfs from debian:trixie. It refuses a host-agent whose stamp is not `git:<sha12>`.
   - Copies prod's `/usr/local/bin/cloud-hypervisor` off one prod host with scp (a read). It refuses
     the binary unless its sha256 starts with `$CH_WANT` (default `34667cc23b8a`) and it carries every
     `deploy-ch.sh` patch marker. Set `CH_BIN=<file>` to use a `build-patched-ch.sh` build instead.
   - Reads prod's `limits.*`, `placement.*`, `overcommit.*`, `create.*` and `backup.*` config inside
     `BEGIN READ ONLY … ROLLBACK`. It skips `limits.org_overrides` (the lane has its own orgs) and
     `placement.regions` (that one carries prod's API origin).
2. **Bench CP.** The bundle goes to `/root/lane-roll/<sha12>/`. `remote.sh` runs as the transient
   unit `lane-roll-<sha12>` inside **one** `lane-run lane-roll-<sha12>` hold of the lane lock, so the
   roll and the proof never interleave with an A/B. A dropped laptop session does not stop it:
   - follow it with `tail -F /root/lane-roll/<sha12>/roll.log`;
   - the verdict is in `/root/lane-roll/<sha12>/status`.
3. **Lane CP.**
   - rsyncs the `git archive` tree into `/opt/platinum`, protecting `node_modules` and `dist`. The
     other lanes' encrypted `.env.{dev,staging,prod}` profiles are left out.
   - installs the host binaries into `/opt/platinum/dist`, so a fresh host install gets the same agent.
   - runs `bun install --frozen-lockfile --force` with the Bun pinned in `deploy-bundle.sh`
     (`PT_CP_BUN_VERSION`, 1.4.2), and checks that Better Auth loads.
   - runs `src/db/migrate.ts` (drizzle).
   - applies every `apps/api/migrations/2026-*.sql` whose exact bytes are not yet in the ledger
     `/etc/platinum/lane-hand-migrations.ledger` (`<sha256> <file>` lines). `bauth_cutover.sql` is never
     run. A CP with no ledger gets all of them. `LEDGER_SEED=<file>` adopts a CP that already has
     them applied.
   - sets `PT_SOURCE_VERSION`, restarts `platinum-lane-cp`, and gates on `GET /` reporting the SHA
     (loopback and public) and `/health` 200.
4. **Config parity.** Each prod key that differs is `PUT /internal/admin/config/<key>` on CP loopback.
   The admin token reaches curl on stdin. Lane-only keys are listed and left alone.
5. **Hosts, one at a time,** in the order prod's `deploy-hosts.yml` uses:
   - `infra/deploy-ch.sh patched` (the rename-swap; the old binary becomes `.prev`);
   - verifies the candidate agent's platform-boot ABI1 and installs a lane-owned systemd
     drop-in enabling `PT_PLATFORM_AGENT=1` before the normal host restart. This updates
     cold-boot guest agents without rebuilding named templates or changing the independent
     twin baseline; it does not edit the credential-bearing `host.env`.
   - `infra/deploy-hosts.sh` with `PT_EXPECT_CONTROL_PLANE_URL=http://78.232.61.154:3000`. It
     installs source, host-agent, invm-agent, pt-ka, pt-volfs, units and the edge, then does a
     health-gated restart that must re-adopt every running VM;
   - `deploy-ch.sh verify`.

   The roll then gates on the binaries on disk and on the lane CP's `hosts` row: `ready`,
   `agent_version = git:<sha12>`, heartbeat < 20 s. The tree is a `git archive`, not a checkout, so
   `deploy-hosts.sh` skips its own HEAD-stamp check and lane-roll.sh does that check itself.
   The running host-agent's process environment must also confirm platform boot is on.
   A conflicting lane-owned drop-in is refused, not overwritten. An explicit host.env
   override is not silently masked. Giga uses the same authoritative target file exported
   by `lane_target.py`, rather than an unrelated checkout's default targets.
6. **`--proof`, same lock.**
   - `giga.py run --target lane --only correctness --cost light --parallel 2`, written to
     `/var/lib/giga/lane-roll-<sha12>.jsonl`;
   - the unchanged heavy `guest.target_template_runs_current_agent` check, written to
     `/var/lib/giga/lane-guest-<sha12>.jsonl`; source and host health alone do not prove
     that a cached named template runs the current in-VM agent;
   - `ch_round.py --lane --local 3 --remote 2 --alive 30`: per host, the same RAM and process
     across 3 local and 2 S3 resumes, 0 `bad system call`/SIGSYS lines, and the box alive 30 s after
     its last resume.

Secrets stay off argv. The lane CP's `/root/lane-roll-q.sh` turns `DATABASE_URL` into `PG*`
environment variables and takes SQL on stdin. `ch_round.py --lane` uses the same helper.

Prod access is read-only: one scp of the CH binary and one `READ ONLY` query.

## Measuring candidate panel evidence

From a clean candidate checkout, using the benchmark transport environment:

```sh
python verify/bench/native-panel-metric.py --metric unproven
python verify/bench/native-panel-metric.py --metric w1-ratio
```

The read-only wrapper binds PR2271's job to the checkout's full committed SHA,
the protected compiler/catalog, and the observed instrument. It reuses canonical
source and qualification gates. `unproven` counts fixed checks without a
qualified pass plus native case-loads without a qualified pass. Before the
candidate job finishes, all declared evaluations are explicitly unproven, not
failed or passed. A nonpassing qualification gate can never produce zero.

The latency ratio is emitted only with complete correctness, exact candidate
source and an eligible native W1 comparison. Missing, malformed, wrong-source
or unqualified latency evidence is refused; historical reference timings are
not candidate credit. Neither command dispatches a run or changes the exam.

The historical PR2207 report's189required,184passed,2failed and0missing
contained3observed-but-unproven checks, not3extra passes. Its extra requested
check was `exec.rtt`; all188selected checks and every additional requested check
must qualify. Native coverage remains8loads of the compiler-declared case bank.


## Roll to prod `c48504921870` (2026-10-18 16:55–17:02 UTC)

Prod promoted `c48504921870` (#1712) at 16:43 UTC with deploy-cp green. The roll started after it
had been stable for 10 min.

| | before | after |
|---|---|---|
| CP `GET /` | `git:e4ebc8cd8386` | `git:c48504921870` |
| host-agent, both hosts | `git:e4ebc8cd8386` | `git:c48504921870` |
| invm-agent | (e4ebc8cd build) | `7af41e288867` |
| pt-ka / pt-volfs | `e311f8c3f1f5` / `334b1e012899` | unchanged (same bytes) |
| CH, both hosts | `f3bd0ce07581` | `34667cc23b8a` (prod's patched build) |
| drizzle migrations | 129 | 134 (0138–0142) |

- **Hand-run SQL:** none were new. `apps/api/migrations/` is byte-identical between `e4ebc8cd` and
  `c48504921`. The ledger was seeded with the 31 files applied on 2026-10-16. Invalid indexes: 0.
- **Config:** 15 keys were already equal to prod. 2 were copied, both PERF knobs that prod sets and
  the lane had at code defaults:
  - `create.collapse_spawn_tx=true`;
  - `backup.max_new_claims_per_host_per_cycle=2`.

  Lane-only keys were left as they are: `limits.spawn_org_burst=100` and
  `limits.spawn_org_rate_per_s=20`, both equal to the code defaults prod runs.
- **Host roll:** both gates passed with every VM re-adopted (28 on .233, 34 on .228), 0 lost.
- **Correctness:** `giga.py run --target lane --only correctness --cost light --parallel 2`.
  - Before: `20261018T160229-831d37`, 126 pass, 3 fail, 1 skip.
    - Failures: `compat.errors` (E2B is unconfigured on the lane on purpose), `pty.terminal_websocket`
      and `lifecycle.expired_wait_is_202`.
    - Skip: `lifecycle.start_reports_restore`.
  - After: `20261018T165705-2b3874`, 141 pass, 1 fail, 0 skip. The one failure is `compat.errors`
    (E2B). The terminal race (#1639), the 202-on-expired-wait (#1648/#1650) and the start-reports-
    restore checks (#1648/#1649) now pass.
- **Resume proof:** `ch_round.py --lane` passed on both hosts:
  - local resumes 3/3;
  - remote (S3) resumes 2/2, mode `memory_snapshot`, 0 moved;
  - 0 SIGSYS lines;
  - each box alive 30 s after its last resume.

**Open gaps:**
- **Prod's host fleet is mixed.** It runs agents `9082a45e0ba0`, `e76f6d30c441`, `62b3e0c7e288`,
  `b0b4028022ed` and `7e0be4e564bd`. None of them is `c48504921870`, because host rolls are dispatched
  separately. The lane runs the prod head's agent, which is the code the next prod host roll ships.
- **`billing.write_mode`:** prod is `accumulators`, the lane is on the code default `events`. That
  changes how many metering rows the lane DB writes. It was not copied: switching it has readiness
  preconditions.
- **Prod-only flags:** `vol_root_volume`, juicefs, shared volumes, storage nodes and inference need
  infrastructure the lane does not have.
- **Load Lab leftovers:** at the roll, 62 boxes from two Load Lab runs were still running:
  `ll-20261018T121207-f5c9` (16) and `ll-20261018T144108-ae50` (46). Together they hold 62 of 80
  vCPU and 63 GB. Load numbers taken while they run do not describe an empty lane.
