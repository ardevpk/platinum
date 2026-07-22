# Host-Layer — Verified Prod-Readiness Findings

**Domain:** `hosts/host-agent` (Go) + `apps/edge` + the `infra/` provisioning the host
layer depends on for isolation. Cross-referenced the CP-side `/internal/hosts/*` handlers
in `apps/api/src/api/hosts.ts` + `apps/api/src/auth.ts` where a host-agent finding is only
exploitable through the CP's trust of host input (B7).

**Method:** every finding below was re-derived from source. I quote exact `file:line` and
traced the code path. Where the trigger probability (not the mechanism) needs a live box,
I mark NEEDS-REPRO and give the exact probe. I did **not** defer to the prior review or to
the task's hypotheses — one of the task's proposed "corrections" (B5) is itself refuted by
the code below.

---

## 1. Verified findings table

| id | severity | verdict | file:line | one-line evidence |
|----|----------|---------|-----------|-------------------|
| **B2** L2 cross-tenant isolation | **BLOCKER** | **PROVEN** | `egress.go:64-66`, `03-network.sh:59`, `host-install.sh:103`, `01-bootstrap.sh:258-261` | All cross-tenant drops live in the L3 `inet forward` hook; VMs share one flat `/16` so VM↔VM is L2-switched and never enters that hook — `br_netfilter`/ebtables never loaded anywhere in `infra/`+`hosts/`. Two of three installers add no drop at all. |
| **B5** recovery timeout → VM killed | **CRITICAL** (BLOCKER if repro trips) | **PROVEN mechanism / NEEDS-REPRO trigger** | `main.go:3360` (2s), `main.go:3468-3470` (skip+rm), `main.go:687→692` (order), `reaper.go:74-77` (SIGKILL) | Slow `ch-remote info` → recovery skips + `os.Remove(api.sock)` → `sweepOrphanCH` at startup unconditionally SIGKILLs the still-running untracked CH. **The task's "orphaned-but-running, not killed" correction is REFUTED — it is killed seconds later.** |
| **B7** `/register` id-spoof / IP overwrite | **CRITICAL** | **PROVEN** | `hosts.ts:279-391` (no self-guard), `auth.ts:156-172` (host key ⇒ role=admin), `main.go:988-992` (client-supplied `id`,`publicIp`) | Any single valid per-host key (`host:*`, role=admin) can POST `/register` with **another host's `id`** and overwrite its `publicIp`/`internalIp`/capacity. `/register` is the one host route with no `hostSelfGuard`. |
| **C1** GPU pool not rebuilt on restart | **CRITICAL** (GPU hosts) | **PROVEN** | `entryFromDisk:3366-3408` (parses net only), `trackVM:3414-3424` (IP only), `gpu.go:35-61`, `main.go:3092` | After host-agent restart `gpuInUse`/`vmGpuAssignments` are empty; `claimGPUs` re-hands-out BDFs held by recovered live VMs → VFIO EBUSY (all GPU spawns fail) or leak (stale CUDA/BAR context to next tenant). |
| **C2** memory oversold past slice cap | **CRITICAL** | **PROVEN** | `main.go:3966-3976` (advertises full `MemTotal`), `cgroup.go:143-147` (per-VM `2×ram+256`), `pt-vms.slice` (`MemoryMax=90%`) | Scheduler packs against 100% `MemTotal` with no host reservation; slice hard-caps at 90% and each VM may reach 2× its sold RAM → kernel OOM-kills a random tenant VM under normal pressure. |
| **C3** running state / volumes single-host-local | **CRITICAL (arch)** | **PROVEN** | `pause.go:410-434` (async S3), `volumes.go:26-41` (host-local backing), `main.go:2895-2900` (local reflink rootfs) | Only off-host copy is a fire-and-forget pause-time S3 push; running rootfs + all volumes are local. Host/disk loss = data loss for every running sandbox + every volume; `setup-data-raid0.sh` = RAID0 (zero redundancy). |
| **M4** heartbeat reap fully trusts CP | **MAJOR** | **PROVEN** | `main.go:1321-1326` (`reapDisk`→`RemoveAll`, no vms[] check), `main.go:1377-1428` (`reapStaleVM`) | `resp.reapDisk` deletes a jaildir with **zero** local liveness check (doesn't consult `vms[]`); a CP bug/split-brain emitting a live id destroys that tenant's disk. `sweepOrphanCH` inverse pass then SIGKILLs the now-jaildir-less live VM (amplifier). |
| **M5** egress policy source-IP spoofable | **MAJOR** | **PROVEN** (code comment admits it) | `egress.go:104-111` | Per-sandbox chain hooked by `ip saddr <vmip> jump` with no anti-spoof; a guest sending a forged src IP bypasses its own egress lockdown. Same missing L2/bridge anti-spoof as B2. |
| **M6** host services exposed to guests | **MAJOR** | **PROVEN** | `01-bootstrap.sh:255` | `tcp dport {22,80,443,3000,8080} accept` in the `input` hook with no source scope; guests reach host sshd + services at the gateway `10.42.0.1`. |
| **M8** no durability barrier before "paused" | **MAJOR** | **PROVEN** | `pause.go:367-383` | `ch-remote snapshot` + `os.WriteFile(stop-meta.json)` then report paused with no `fsync`/`syncfs`; host power-loss right after pause → torn `memory-ranges` while CP believes clean pause. |
| **M7** no per-sandbox command serialization | **MAJOR** | **NEEDS-REPRO** (CP-dependent) | `main.go:1479-1487` (goroutine per cmd, id-only dedupe) | Two different ops for the same sandbox in one batch run concurrently; safe only if the CP serializes per-sandbox emission — unverifiable from the host side. |
| N1 cross-tenant drop is policy-conditional | MAJOR | PROVEN | `egress.go:34-68` | The `daddr <subnet> drop` baseline exists **only** in the per-sandbox chain, which is created only when an egress policy is set — a default sandbox has no chain and no cross-tenant rule even on the routed path (subsumed by B2). |
| N2 isolation silently disabled off-slice | MAJOR | PROVEN | `cgroup.go:45-70`, `81-83` | If `systemd-run`/`pt-vms.slice` absent, `launchCH` falls back to bare `exec` — no cgroup cap at all — logged once, nothing gates schedulability. |
| N3 M4 amplification chain | MINOR | PROVEN | `main.go:1323` + `reaper.go:88-102` | `reapDisk` on a live VM removes its jaildir → next `sweepOrphanCH` inverse pass reaps (SIGKILLs) the still-running tracked VM 60 s later. |

---

## 2. Per-finding evidence, fix, effort/risk, verification

### B2 — No enforced L2 cross-tenant isolation (BLOCKER, PROVEN)

**Isolation model (proven):**
- Every sandbox is allocated an IP in `10.42.0.0/16` with a `/16` mask and its TAP is
  attached to the single bridge `pt-br0` (`network.go:24-32`, `82-99`; guest boots with
  `pt_mask=16` per the `03-network.sh` header). So **every VM sees every other VM as
  on-link**: VM-A→VM-B is ARP-resolved and **switched at L2 by the bridge**. It is never
  routed and never enters the kernel's L3 `forward` hook.
- Every cross-tenant control in the codebase is L3, hooked in `inet platinum_filter forward`:
  - base drop `iifname pt-br0 oifname pt-br0 drop` (`03-network.sh:59`);
  - per-sandbox `ip daddr 10.42.0.0/16 drop` (`egress.go:64-66`), and the per-sandbox jump
    itself (`egress.go:110-111`).
- For any of these to see intra-bridge switched frames the kernel needs `br_netfilter`
  loaded with `net.bridge.bridge-nf-call-iptables=1`. **Grep of all `infra/` + `hosts/`
  finds no `modprobe br_netfilter`, no `bridge-nf-call` sysctl, no `bridge`-family nft
  table, no ebtables** (only two egress.go *comments* mention br_netfilter/ebtables as a
  TODO). So all three drops are **no-ops for same-subnet VM↔VM traffic**.
- The code even documents its own gap: `egress.go:63-64` — *"This governs the routed IPv4
  path; spoofed-source and L2 paths still rely on the base 03-network.sh drop"* — and that
  base drop is the L3 rule that L2-switched frames bypass.

**Installer reality (three paths, none isolates):**
- `host-install.sh:103` — the provider-called installer — creates `forward` with
  `policy accept` and **never adds any bridge↔bridge drop**.
- `01-bootstrap.sh:258-261` — `forward` chain is bare `accept` ("CubeVS takes over per-VM
  forwarding" — CubeVS is not present in this tree).
- `03-network.sh:59` — the only script with a drop, is a *separate hand-run* step and its
  drop is L2-ineffective anyway.

**On the task's framing:** the prior review's "no L2 isolation" is **confirmed, not
over-claimed**. The precise mechanism is: *the drop rules exist (in one of three installers,
plus policy-conditionally per sandbox) but never fire for same-bridge L2-switched traffic
because br_netfilter/ebtables is never enabled.* Net effect on a default sandbox = zero
cross-tenant isolation.

**Failure scenario:** a guest runs `nmap 10.42.0.0/16` / connects to `10.42.x.y:<port>` and
reaches any TCP/UDP service a co-resident neighbor bound on `0.0.0.0` (dev servers, redis,
postgres, model endpoints). The vsock-only control channel (`main.go` :18048 nft-allowlisted
to the CP) is *not* exposed — but arbitrary tenant workloads are.

**Fix:**
- Enforce isolation at L2 with a `bridge`-family nft table (preferred; ebtables is legacy)
  installed by the code path that runs on **every** host — fold it into host-agent startup
  (`network.go`, next to bridge assumptions) rather than a hand-run script:
  ```
  nft add table bridge pt_l2
  nft add chain bridge pt_l2 fwd '{ type filter hook forward priority -200; policy accept; }'
  # allow guest<->gateway only; drop guest<->guest at L2
  nft add rule bridge pt_l2 fwd iif "pt-br0" oif "pt-br0" \
      ether daddr != <gw-mac> ether saddr != <gw-mac> drop
  # anti-spoof: pin each TAP to its allocated IP (closes M5 too)
  nft add rule bridge pt_l2 fwd iif "pt-tap-..." ip saddr != <vm-ip> drop
  ```
  A bridge-family hook sees frames regardless of br_netfilter, so it does not depend on the
  L3 workaround. Per-TAP anti-spoof rules are added/removed in `setupTAP`/`teardownTAP`.
- Alternative if staying L3: `modprobe br_netfilter` + `sysctl net.bridge.bridge-nf-call-iptables=1`
  in host-install.sh **and** make the base `iifname pt-br0 oifname pt-br0 drop` unconditional
  in host-install.sh — but this still can't do per-TAP anti-spoof, so bridge-family is
  strictly better and closes B2+M5+N1 together.
- Gate schedulability on the isolation rule being present (self-test check) so a
  mis-provisioned host can't take tenants.

**Effort:** M (bridge nft table + per-TAP rules + self-test gate). **Risk of fix:** medium —
a wrong bridge rule can black-hole all guest traffic; stage on one host, verify guest→internet
still works before fleet rollout.

**Verify:** on a 2-VM host, from VM-A `nc -vz 10.42.<B>` on a port B binds → must fail;
VM-A→internet + VM-A→gateway DNS must still pass. Add an nft counter on the L2 drop and
confirm it increments under an `nmap` sweep.

---

### B5 — Recovery 2s timeout leads to SIGKILL of the still-running VM (CRITICAL; task's downgrade REFUTED)

**Trace (startup order is the crux):**
1. `main.go:687` `recoverRunningVMs()` runs. For each jaildir with a live `api.sock` it calls
   `entryFromDisk`, which probes `ch-remote --api-socket … info` under a **hard 2s context**
   (`main.go:3360-3362`).
2. On timeout/error, `recoverRunningVMs` does `os.Remove(<api.sock>)` and `continue`
   (`main.go:3468-3470`) — the VM is **not** inserted into `vms[]`.
3. `main.go:692` — immediately after — `sweepOrphanCH()` runs. It `pgrep -af cloud-hypervisor`,
   extracts `--api-socket` from each **process cmdline** (not the file), maps it to a
   sandboxID, and for any id **not in `vms[]`** issues `syscall.Kill(pid, SIGKILL)`
   unconditionally (`reaper.go:66-77`). No age, no grace, no re-probe.

Removing the `api.sock` *file* in step 2 does **not** hide the process from step 3 — pgrep
reads `/proc/<pid>/cmdline`, which still carries the `--api-socket` path. So the skipped,
**still-running** VM is SIGKILLed within milliseconds of being skipped.

**On the task's proposed correction:** the task hypothesised *"the 2s timeout SKIPS the VM on
recovery, leaving it orphaned-but-running, NOT SIGKILL — lower severity."* **This is REFUTED
by the code.** Counter-evidence: `sweepOrphanCH` at `main.go:692` runs at startup right after
recovery and unconditionally SIGKILLs any CH not in `vms[]` (`reaper.go:73-76`). A skipped VM
is precisely such a CH, so it is killed, not left running. The prior review's SIGKILL claim
is the correct one. (The prior review's secondary "api.sock deletion makes it unmanageable"
is moot — the process is dead.)

**What genuinely needs a repro:** only the *trigger probability* — whether a healthy VM's
`ch-remote info` can exceed 2s. Mechanism (skip→kill) is proven; likelihood depends on load.
`ch-remote` must exec, connect the unix socket, HTTP-GET the CH API and parse JSON; under a
32-wide probe fan-out competing for NVMe/CPU on a busy host at restart, 2s is plausibly
tripped. If it trips even occasionally on a busy host during a deploy-restart, this is a
self-inflicted multi-VM kill on a routine op → BLOCKER; if it never trips under realistic
load → downgrade toward MAJOR. Because deploys restart the agent routinely, treat as CRITICAL
until the repro says otherwise.

**Fix:**
- Treat probe-timeout as "keep, retry later," never "remove + let the sweep kill":
  - do **not** `os.Remove(api.sock)` on a timeout (`main.go:3469`); instead record the
    jaildir as "unrecovered, retry" and re-probe with backoff.
  - make `sweepOrphanCH` **fail-safe**: before killing, require positive proof of death —
    e.g. only reap a CH whose jaildir no longer has a live process *and* whose `api.sock` is
    gone *and* age > grace; never reap a PID whose `--api-socket` still resolves to an
    existing jaildir until recovery has *positively* concluded it's dead. At minimum, gate
    the startup `sweepOrphanCH` behind "recovery fully converged" and add a first-pass grace.
  - raise the probe timeout (e.g. 5–8s) and/or lower `maxParallel` under high jaildir counts.

**Effort:** S–M. **Risk of fix:** low — strictly makes the kill more conservative; the residual
risk is leaving a true orphan alive one extra sweep cycle (bounded, the 60s ticker still
catches genuine orphans once recovery has converged).

**Verify:** unit/integration: start a CH, hold its `ch-remote info` >timeout (SIGSTOP the CH),
run `recoverRunningVMs`+`sweepOrphanCH`, assert the CH PID is still alive and re-adopted on
retry. Metric: count `sweepOrphanCH: killing` log lines during deploy-restarts — should be 0
for VMs that were live pre-restart.

---

### B7 — `/register` accepts a spoofed `id` and overwrites another host's routing/capacity (CRITICAL, PROVEN)

**Trace:**
- The host-agent sends a fully client-controlled body: `id`, `publicIp`, `internalIp`,
  `cpuTotal`, `ramTotalMb`, `gpuTotal` (`main.go:988-1000`).
- CP auth: a per-host key is minted with `scopes:['host:*']`, `name:'host:<id>'`
  (`hosts.ts:417-423`). `authenticate()` maps any `host:*` key to **`role:'admin'`** and
  derives `hostId` from the name (`auth.ts:156-172`). So a host key passes the `/internal/*`
  admin gate (`server.ts:853-858`).
- Every other host-self route is protected by `hostSelfGuard(c,id)` which 403s unless
  `auth.hostId === id` (`hosts.ts:268-275`) — *"a key minted for host A must not be able to
  drive /internal/hosts/B/*"*. **`/register` is the sole host route that does not call it**
  (`hosts.ts:279`), by design for first-registration.
- The register upsert `onConflictDoUpdate(target: hosts.id)` **overwrites** `publicIp`,
  `internalIp`, `cpuTotal`, `ramTotalMb`, `gpuTotal` (`hosts.ts:357-362`) for whatever `id`
  the body names.

**Failure scenario:** host A is compromised (guest→host escape, rogue bare-metal operator,
or an exfiltrated `/var/lib/platinum/host-api-key`). A posts
`/internal/hosts/register {id:"<host-B>", publicIp:"<attacker-ip>", ramTotalMb:999999}`
with A's own valid key. The CP overwrites host B's row. Consequences:
- **Traffic misdirection / DoS of B:** the CP routes B's sandbox preview/agent HTTP and its
  `:18048` control RPC to B's stored `publicIp`; overwriting it black-holes or redirects all
  of B's tenant traffic. (Full control-channel MITM is *partially* blocked — `/:id/vsock-cert`
  still enforces `hostSelfGuard` + SAN-in-registered-IPs at `hosts.ts:460-469`, so A cannot
  also plant B's cert — but the routing/DoS damage lands with the IP overwrite alone.)
- **Capacity poisoning:** forged `ramTotalMb`/`cpuTotal`/`gpuTotal` corrupts the scheduler's
  packing for B → overpack (OOM) or starve.
- **Blast radius:** one compromised host → the *entire* host table. This is exactly the
  fleet-wide escalation `hostSelfGuard` was written to stop; `/register` is the hole.

**Fix (CP-side, small):** enforce the same binding on `/register` for already-keyed hosts,
while keeping bootstrap-token first-registration exempt:
```ts
// hosts.ts, top of POST /register, after computing `id` and `bs`
if (!bs && auth?.hostId && auth.hostId !== id) {
  return c.json({ error: 'host key not authorized to register a different host id' }, 403);
}
```
Bootstrap-token registers (`bs` set) have `auth.hostId` undefined → allowed (first boot).
Normal re-registers use `host:<id>` whose `hostId === id` → allowed. Cross-host spoofing →
403. Optionally also refuse to *overwrite* `publicIp`/`internalIp` on a non-bootstrap upsert
unless it matches the caller's registered IP.

**Effort:** S. **Risk of fix:** low — legit re-register always has matching id; add a test for
the bootstrap-first-boot path so it isn't broken. **Dependency:** independent of B2/B5.

**Verify:** with host A's key, `POST /register {id:B,…}` must 403; A's own re-register must
200; a fresh bootstrap-token register must 200 and mint a key.

---

### C1 — GPU pool not reconstructed on host-agent restart (CRITICAL for GPU hosts, PROVEN)

**Trace:** `gpuInUse`/`vmGpuAssignments` are populated **only** in `startVM`
(`main.go:3080-3092`). `recoverRunningVMs`→`trackVM` re-reserve the **IP** only
(`main.go:3414-3424`); `entryFromDisk` parses `config.net`, `cpus`, `memory` but **not**
`config.devices[]` BDFs (`main.go:3366-3408`). After a restart with recovered GPU VMs,
`gpuInUse == {}`.
- **Double-assign:** next GPU spawn `claimGPUs` (`gpu.go:39-47`) iterates `gpuPool` from the
  top and returns BDFs still bound to a recovered live VM → CH `--device path=…<BDF>` hits
  VFIO EBUSY on `/dev/vfio/<n>` → CH dies → every GPU spawn fails until all recovered GPU VMs
  stop.
- **Leak:** a recovered GPU VM later dies — `reapStaleVM`/`releaseDeadVM` find no
  `vmGpuAssignments[id]`, so the BDF is never returned nor `rebindVfioPci`'d, leaving a stale
  CUDA/BAR context for the next tenant (the exact Xid-140 hazard `gpu.go:69-79` prevents).

**Fix:** in `entryFromDisk`, also unmarshal `config.devices[].path`, extract the BDFs, and in
`trackVM` repopulate `gpuInUse[bdf]=sandboxID` + `vmGpuAssignments[sandboxID]=bdfs` under the
existing mutexes — exactly as the IP is re-reserved. Guard against a BDF appearing in two
jaildirs (log + refuse to mark schedulable) to surface pre-existing corruption.

**Effort:** S. **Risk:** low. **Sequencing:** must land before any GPU host joins the fleet;
independent of B2/B5/B7.

**Verify:** boot a GPU VM, restart host-agent, assert `gpuInUse` shows the BDF; a second GPU
spawn must pick a *different* BDF (or refuse if none free); stop the recovered VM and confirm
`rebindVfioPci` runs.

---

### C2 — Memory oversold past the slice cap → kernel OOM-kills tenants (CRITICAL, PROVEN)

**Trace:** `hostCapacity` returns `ramMb = MemTotal` verbatim, no host reservation
(`main.go:3966-3976`); `register` advertises it (`main.go:995`). The scheduler packs against
that. But the whole VM workload is hard-capped by `pt-vms.slice` `MemoryMax=90%`
(`infra/systemd/pt-vms.slice`), and each per-VM scope allows up to `2×ram_mb + 256M`
(`cgroup.go:143-147`, deliberate UFFD page-cache slack). Pack `sum(ram_mb) ≈ MemTotal`, add
real load or a UFFD-restore storm pushing VMs toward 2× guest RAM, and the slice hits 90% →
the kernel OOM-killer picks a victim **inside the slice** — a random tenant VM (the
host-agent is safe in `system.slice`). Largest-RSS CH (biggest paying tenant) is the likeliest
victim; the scope has no `memory.oom.group`, so its single CH main process dies = whole VM
dies.

**Fix:** advertise a reserved figure — `ramTotalMb = floor(MemTotal * 0.85)` or subtract a
fixed reservation (host-agent + virtiofsd headroom + page cache) — and make the scheduler's
per-host RAM budget `≤` the slice's `MemoryHigh` (80%), not `MemTotal`. Keep the 2× per-VM
slack (it's a cap, not a reservation) but ensure the *sum of sold RAM* stays under the slice
`MemoryHigh` so the slice never reaches `MemoryMax` under normal load.

**Effort:** S (a constant + a scheduler budget change). **Risk:** low — reduces sellable RAM
per host (capacity/cost trade), no correctness risk. **Sequencing:** cheap; land with M4.

**Verify:** pack a host to the new budget, run a memory-pressure workload across VMs, assert 0
slice-level OOM kills (`memory.events` `oom_kill` on `pt-vms.slice` stays 0); confirm advertised
`ramTotalMb` < `MemTotal`.

---

### C3 — Running rootfs + volumes are single-host-local; S3 backup is pause-only + async (CRITICAL arch, PROVEN)

**Trace:** running rootfs is a local reflink overlay (`main.go:2895-2900`); volumes are
`truncate`d ext4 files under `/var/platinum/data/volumes/` on local disk (`volumes.go:26-41`,
with a `cross-host transfer` TODO at `volumes.go:11-13`). The only off-host copy is the
pause-time S3 push, which is **`go func(){…}` fire-and-forget** with a 30-min budget and
persists `snap_refs` to the CP **only on full rootfs+memory success** (`pause.go:410-434`).
`setup-data-raid0.sh` provisions the data disk as **RAID0** (zero redundancy).

**Failure scenario:** a host loses a disk (RAID0: any single drive) or dies. Every *running*
sandbox loses all state; every sandbox *paused within the upload window* has no `snap_refs`
→ cross-host `/resume` falls back to rsync from a dead host → unrecoverable; every *volume*
is gone.

**Fix (architecture decision, not a one-liner):** (a) redundant host storage (RAID1/10, not
RAID0) for anything hosting durable state; (b) networked/replicated backing for anything
labeled *persistent* (volumes especially); (c) a written, enforced durability SLA stating
running-VM local state is **not** durable across host loss, with the product surfacing that.
As an incremental host-layer step: make the pause→S3 push *synchronous-with-timeout for the
control-plane "paused" ack path when durability is required*, or at least emit a metric/alert
when the async upload fails so paused-but-un-uploaded sandboxes are visible.

**Effort:** XL (infra + product). **Risk:** high (storage/DR redesign). **Sequencing:** decide
the SLA first; RAID level change is the cheapest concrete win and should precede calling any
state "persistent."

**Verify:** kill a host mid-run and confirm the documented SLA behavior; inject a single-drive
failure on a RAID0 vs RAID1 host and compare data-loss surface; assert an alert fires when a
pause→S3 upload fails.

---

### M4 — Heartbeat reap fully trusts the CP (MAJOR, PROVEN)

**Trace:** `resp.reapDisk` → `os.RemoveAll(<vms>/<sid>)` directly, with **no `vms[]`
consult** (`main.go:1321-1326`). `resp.stale` → `reapStaleVM` → SIGKILL + `teardownTAP` +
`os.RemoveAll(v.jailDir)` (`main.go:1377-1428`); `reapStaleVM` only guards on "is it in
`vms[]`" — no age/liveness grace. A CP bug, split-brain, or mis-scoped query that lists a
live sandbox's id destroys that tenant's disk irreversibly. **Amplifier (N3):** `reapDisk`
on a live tracked VM removes its jaildir → the next `sweepOrphanCH` inverse pass sees a
tracked VM with a vanished jaildir and SIGKILLs it (`reaper.go:88-102`).

**Fix:** require two-signal confirmation before any `RemoveAll`: VM not in `vms[]` **and** no
live CH on its `api.sock` **and** age > grace. `reapDisk` must refuse to delete a jaildir
that currently has a live CH / is in `vms[]`. Keep a short quarantine (rename-aside) before
unlink so a bad reap is recoverable.

**Effort:** S. **Risk:** low. **Sequencing:** land with C2 (both cheap defense-in-depth).

**Verify:** feed a synthetic heartbeat listing a live sandbox in `reapDisk` + `stale`; assert
the host refuses and logs, disk intact, CH alive.

---

### M5 — Egress policy source-IP spoofable (MAJOR, PROVEN)

**Trace:** the per-sandbox chain is hooked by `ip saddr <vmip> jump <chain>`
(`egress.go:110-111`); a guest crafting a forged src IP never matches its jump and bypasses
its own egress policy — including a `deny-all` compliance lockdown. The code comment admits
it (`egress.go:104-108`). No anti-spoof (`rp_filter=1` in `01-bootstrap.sh:90` only covers
routed reverse-path, not L2). **Fixed together with B2** by the per-TAP `ip saddr != <vm-ip>
drop` bridge rule.

**Effort:** included in B2. **Risk:** medium (same as B2). **Verify:** from a locked-down
sandbox, send a packet with a spoofed src IP; the L2 anti-spoof counter must increment and
the packet must drop.

---

### M6 — Host services exposed to every guest (MAJOR, PROVEN)

**Trace:** `01-bootstrap.sh:255` — `tcp dport {22,80,443,3000,8080} accept` in the `input`
hook, no source restriction. Guests gateway via `10.42.0.1` (host bridge IP) and can reach
host sshd (22) + services (80/3000/8080). `:18048` is correctly CP-scoped
(`setup-vsock-rpc.sh`); the base ports are not.

**Fix:** scope those accepts with `iifname != "pt-br0"` (or `ip saddr != 10.42.0.0/16`) so
bridge tenants can't reach host-local listeners; keep management access on the host's real
NIC only.

**Effort:** S. **Risk:** low (make sure the edge-proxy on :80, which VMs legitimately don't
call — the CP calls it from off-host — still reachable from the CP). **Verify:** from a guest,
`nc -vz 10.42.0.1 22` must fail; host management SSH from the ops network still works.

---

### M8 — No durability barrier before reporting "paused" (MAJOR, PROVEN)

**Trace:** `pause.go:367-383` — `ch-remote snapshot file://…` then `os.WriteFile(stop-meta.json)`
then `stopVMKeepDisk` + return, with no `fsync`/`fdatasync`/`syncfs` on the snapshot artifacts
or the rootfs overlay. Host power-loss right after "paused" → torn `memory-ranges` on disk
while the CP believes the sandbox is cleanly paused → braindead resume.

**Fix:** `fsync` the snapshot files (`memory-ranges`, `config`/`state`) and `syncfs` (or
`fdatasync` the rootfs overlay) **before** writing `stop-meta.json` and reporting paused. The
S3 upload can stay async; the local durability barrier cannot.

**Effort:** S. **Risk:** low (adds a few ms–s to pause; acceptable vs "≈1s /stop" goal —
`fsync` cost is proportional to dirty pages already written by the snapshot). **Verify:**
power-cut fault-injection (`infra/fault-inject.sh`) right after a pause; resume must succeed
or fail cleanly, never load a torn image.

---

### M7 — No per-sandbox command serialization (MAJOR, NEEDS-REPRO)

**Trace:** each command runs in its own goroutine (`main.go:1479-1487`); the only guard is
per-command-id dedupe (`inflightCmds`, `main.go:1465`). Two *different* ops for the *same*
sandbox in one batch (create/stop/pause/delete/resize) run concurrently; `vmsMu` protects the
map but not the multi-step op (clone→TAP→CH-start vs teardown). Safe **iff** the CP serializes
per-sandbox command emission — unverifiable from the host.

**Repro:** on a live host, deliver `stop` and `resize` for one sandbox in the same poll batch
(or force a redelivery of an op concurrent with a new op) and watch for double-teardown /
spawn-into-teardown in logs. If the CP already serializes, this is defense-in-depth only.

**Fix:** a `map[sandboxID]*sync.Mutex` held for the duration of `handle` when
`c.SandboxID != nil` (mirror `snapUploadLocks` in `pause.go:60`).

**Effort:** S. **Risk:** low.

---

## 3. New findings (not in the first review)

- **N1 — the cross-tenant `daddr drop` baseline is policy-conditional (MAJOR, PROVEN).**
  `egress.go:34-68`: the "always the first rule" `ip daddr 10.42.0.0/16 drop` lives **inside
  the per-sandbox chain**, which is created **only** when `applyEgressPolicy` is invoked. A
  sandbox with no egress policy set has **no chain and no cross-tenant rule at all** — even on
  the routed path. So B2 is worse than "L2 bypass": a default sandbox has zero cross-tenant
  nft protection on *any* path. Fix folds into B2's baseline bridge rule (isolation must be a
  host-wide baseline, not per-policy).

- **N2 — isolation silently disabled on un-provisioned hosts (MAJOR, PROVEN).** `cgroup.go:45-70`
  + `81-83`: if `systemd-run` or `pt-vms.slice` is absent, `launchCH` falls back to bare
  `exec.Command` — **no cgroup cap at all** (no MemoryMax, no CPUQuota). It's logged once at
  boot but nothing gates schedulability, so a mis-provisioned host takes tenants with the C2
  OOM-shield and the noisy-neighbor cap both off. Fix: fail-closed — refuse to mark `ready`
  (self-test) if `useSystemdRun` is false. host-install.sh does install the slices
  (`host-install.sh:258`), but 01-bootstrap-only or hand-built hosts won't.

- **N3 — M4 amplification (MINOR, PROVEN).** `reapDisk` on a live VM (`main.go:1323`) removes
  its jaildir; the `sweepOrphanCH` inverse pass then reaps the still-running tracked VM
  (`reaper.go:88-102`) within 60s. Turns a "disk deleted" CP mistake into a "disk deleted +
  VM SIGKILLed" event. Fixed by M4's two-signal guard.

- **Confirmations of prior MINORs:** installer drift (host-install.sh `policy accept` vs
  03-network.sh drop) is real and subsumed by B2. `PT_CPU_OVERCOMMIT` default is now **5**
  (`main.go:3959`), not the legacy `AEC_CPU_OVERCOMMIT=20` — combined with per-VM `CPUQuota`
  (`cgroup.go:94-97`) this is the safer story; verify no deploy still sets the dead `AEC_` var.

**Credit (verified well-built, keep):** per-VM cgroup scoping + `pt-vms.slice` host-agent
shield (`cgroup.go`, `pt-vms.slice`); atomic all-or-nothing `claimGPUs` + `rebindVfioPci`
Xid-140 guard (`gpu.go:48-79`); comprehensive leak reapers — orphan-CH, orphan-TAP via
`/proc/*/fdinfo iff:` (robust vs pgrep's 15-char cap), fail-closed keep-set evictors
(`reaper.go`); `hostSelfGuard` binding on every host route **except** `/register`
(`hosts.ts:268-275` — the exception is B7); atomic single-use bootstrap-token claim
(`hosts.ts:399-406`); vsock-cert SAN-in-registered-IPs pinning (`hosts.ts:460-469`).

---

## 4. Domain scale ceiling — where the host layer breaks as sandbox count grows

- **Per-host RAM is the binding ceiling, and C2 makes the *advertised* ceiling unsafe.** The
  agent advertises 100% `MemTotal` while the slice caps at 90% and each VM may reach 2× its
  sold RAM. Effective safe ceiling is therefore *below* what's advertised; without the C2 fix
  the host OOM-kills tenants before reaching its own advertised capacity. Real ceiling ≈
  hundreds of VMs/host (RAM-bound), not the IP-pool's 65k.

- **Flat L2 `/16`, one broadcast domain per host (B2).** Correctness (isolation) is broken at
  *any* count. Additionally, one shared bridge + ARP/broadcast domain degrades at ~1000s of
  co-resident VMs (ARP table, fdb, broadcast handling). The `/16` gives ~65,024 usable IPs per
  host (`.0/24` reserved, `.0/.255` skipped per `/24`) — never the binding constraint.

- **nftables ruleset grows O(N) and every egress apply re-scans it.** Each policy apply runs
  `nft -a list chain inet platinum_filter forward` and string-scans every line twice
  (`cleanExistingJumps`, `removeEgressJumps` in `egress.go:128-179`). With N sandboxes each
  carrying a jump rule, that's O(N) per op and O(N²) across a churn storm — nft operations
  become a spawn-latency tail at low thousands of concurrent policies. The bridge-family fix
  (B2) plus set-based matching would flatten this.

- **Recovery path degrades exactly when the host is largest/busiest (B5).** `recoverRunningVMs`
  fires 32-wide 2s probes across every live jaildir; at thousands of live VMs a deploy-restart
  is both slow and — until B5 is fixed — a mass-SIGKILL risk. The stuck-CH incident in the
  code comment (`main.go:3358-3359`: "3,956 jaildirs, host-agent silent 13 min") is the same
  path.

- **Reaper /proc sweeps are O(procs × fds) every 60s (CH) / 5min (TAP).** Bounded and correct,
  but at thousands of VMs each sweep walks all of `/proc/*/fdinfo` — expensive but not a
  correctness ceiling. TAP/IP/jaildir/GPU release is covered on every teardown path
  (`teardownVM`, `reapStaleVM`, `releaseDeadVM`), so leak accumulation is bounded under churn.

- **Fleet ceiling from B7:** independent of per-host count — a single compromised host key can
  rewrite the entire `hosts` table, so the blast radius does not shrink with scale; it grows
  with fleet size.

---

## Launch gate (host layer)

1. **B2** (+M5, N1, N2) — no multi-tenant traffic until L2 isolation + per-TAP anti-spoof are
   enforced by a code path that runs on every host and gates schedulability. **BLOCKER.**
2. **B7** — one-line CP self-guard on `/register`; a single host compromise otherwise rewrites
   the fleet. **CRITICAL, cheap — land immediately.**
3. **B5** — run the 2s-probe repro on a busy host; fix the skip→kill regardless (make the sweep
   fail-safe). **CRITICAL (BLOCKER if repro trips under deploy load).**
4. **C1** before any GPU host joins; **C2 + M4** together (reservation constant + two-signal
   reap guard), both cheap. **M6/M8** in the same hardening PR.
5. **C3** — write the durability SLA and change RAID0→RAID1/10 before calling any state
   "persistent." Architecture decision.
