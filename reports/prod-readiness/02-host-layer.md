# Platinum Host Layer — Production-Readiness Review

**Scope:** `hosts/host-agent` (16k LOC Go), `hosts/invm-agent`, `apps/edge`, plus the
`infra/` provisioning that the host layer depends on for isolation.
**Method:** read the source and traced code paths; existing `reports/*.md` and
`research/*.md` used only as a map of intent, then verified against code. Findings
tagged **PROVEN** (path traced) or **SUSPECTED** (looks wrong, not fully confirmed).
**Standard applied:** GA for a multi-tenant microVM cloud — no SPOF, blast-radius
containment, tenant isolation, data durability, safe crash recovery, capacity safety.

Verdict up front: **the per-VM lifecycle engine is genuinely strong** — careful cgroup
scoping, exhaustive leak reapers, a well-layered vsock-RPC auth stack, a singleton lock,
and a battle-scarred boot/pause path full of hard-won degradation gates. The gaps are at
the **system edges**: network tenant-isolation, crash-recovery correctness, GPU-pool
reconstruction, memory capacity math, and data durability. Several are launch-blocking by
the stated standard.

---

## BLOCKER

### B1. No L2 cross-tenant network isolation — a guest can reach any neighbor's ports (PROVEN)

**Files:** `infra/03-network.sh:50-60`, `infra/scripts/host-install.sh:102-103`,
`hosts/host-agent/cmd/host-agent/egress.go:56-68`, `network.go:24-32`.

Every sandbox gets an IP in `10.42.0.0/16` with `pt_mask=16` and joins the single L2
bridge `pt-br0` (`main.go:2958`, `2949-2953`). Two sandboxes on the same host are therefore
on the **same L2 broadcast domain**: VM-A (10.42.1.5) → VM-B (10.42.2.7) is on-link, so the
frame is ARP-resolved and **switched at L2 by the bridge**. It never enters the `inet
forward` hook.

The only cross-tenant control is a single **L3** rule
`iifname pt-br0 oifname pt-br0 drop` in `platinum_filter forward` (`03-network.sh:59`).
For that rule to see intra-bridge switched traffic, the kernel needs `br_netfilter` loaded
with `net.bridge.bridge-nf-call-iptables=1`. **Grep of all of `infra/` and `hosts/` finds
neither** — no `modprobe br_netfilter`, no `bridge-nf-call` sysctl, no `bridge`-family nft
table, no ebtables. So the drop rule is a **no-op for same-subnet VM↔VM traffic**.

It gets worse: the primary installer **omits the drop rule entirely**.
`host-install.sh:103` creates `platinum_filter forward` with `policy accept` and never adds
any bridge↔bridge drop; only `03-network.sh` (a *separate*, manually-run step per
`01-bootstrap.sh:332`) adds it. `host-install.sh` never calls `03-network.sh`
(`grep`-confirmed). A host provisioned via `host-install.sh` has forward-policy=accept and
**zero** cross-tenant rule — routed *and* switched cross-tenant traffic flows freely.

**Failure scenario:** a compromised or buggy agent in sandbox A runs `nmap 10.42.0.0/16` /
connects to `10.42.x.y:<port>` and reaches any TCP/UDP service a neighbor tenant bound on
`0.0.0.0` (dev servers, redis, postgres, internal APIs, model endpoints).
**Blast radius:** every co-resident sandbox on the host; cross-tenant data exposure. The
in-VM control agent is vsock-only now (`main.go:3040-3047`) so the *control* channel is not
exposed — but arbitrary tenant workloads are.
**Fix:** add a `bridge`-family nft table (or ebtables) that drops `pt-br0` inter-port
traffic except to the gateway MAC — L2 isolation must be enforced at L2, not L3. Do it in
the code path that is *guaranteed* to run on every host (fold into `setupTAP`/host-agent
startup, not a hand-run script), and add anti-spoof (see M6). Until then, isolation depends
on an operator remembering to run `03-network.sh` **and** on a kernel feature that is never
enabled.

### B2. Crash recovery SIGKILLs healthy customer VMs on a slow probe (PROVEN)

**Files:** `main.go:687-692` (startup order), `recoverRunningVMs` `main.go:3426-3481`,
`entryFromDisk` `main.go:3360-3365` (2 s probe), `reaper.go:37-78` (`sweepOrphanCH`).

On host-agent restart (routine — deploys restart it), `recoverRunningVMs()` probes each
jaildir's live CH with `ch-remote info` under a **hard 2 s timeout** (`main.go:3360`).
On any error/timeout it does `os.Remove(api.sock)` and skips the VM (`main.go:3468-3470`) —
the VM is now **untracked**. Immediately after (`main.go:692`), `sweepOrphanCH()` pgreps
every `cloud-hypervisor`, maps `--api-socket` → sandboxID, and **SIGKILLs any that isn't in
`vms[]`** (`reaper.go:66-77`).

**Failure scenario:** during a host-agent restart on a busy host, a healthy VM whose CH
takes >2 s to answer `ch-remote info` (I/O contention, a D-state guest, 32-wide probe
fan-out competing for the same NVMe) fails the probe → api.sock deleted → orphan sweep
SIGKILLs the live VM. The running memory state is lost; deleting api.sock also makes the VM
**permanently unmanageable even if it survived**.
**Blast radius:** one VM per slow probe in the common case; **many VMs** during a
mass-restart / busy-host deploy — a self-inflicted fleet event on a routine operation.
Disk is kept (not full data loss) but in-flight work and paused-resume affordances are gone.
**Fix:** treat probe-timeout as "keep, retry later," never "remove + let the sweep kill."
Do not `os.Remove(api.sock)` on a timeout; re-probe with backoff. Have `sweepOrphanCH` skip
any PID whose `--api-socket` still resolves to an existing jaildir until recovery has
*positively* concluded the VM is dead (e.g. PID gone), not merely "unrecovered."

---

## CRITICAL

### C1. GPU pool is not reconstructed on host-agent restart → double-assignment / leak (PROVEN)

**Files:** `recoverRunningVMs`/`trackVM` `main.go:3414-3481` (no GPU repopulate),
`entryFromDisk` `main.go:3366-3408` (parses only net, not `--device` BDFs),
`gpu.go:35-61` (`claimGPUs`), `releaseDeadVM` `main.go:3267-3272`, `teardownVM`
`main.go:3531-3536`.

`gpuInUse` and `vmGpuAssignments` are plain in-memory maps rebuilt only via `startVM`
(`main.go:3091-3093`). `recoverRunningVMs`/`trackVM` re-reserve the **IP** but never the
**GPU**; `entryFromDisk` doesn't parse the passed-through BDFs out of CH's config. After a
restart with recovered GPU VMs, `gpuInUse` is **empty**.

**Failure scenario A (double-assign):** a new GPU spawn calls `claimGPUs`, which iterates
`gpuPool` from the top and hands out BDFs still bound to a recovered, live VM →
`--device path=/sys/bus/pci/devices/<BDF>` on a VFIO group another CH already holds → CH
fails to open `/dev/vfio/<n>` (EBUSY) and dies → **every GPU spawn on the host fails**
until all recovered GPU VMs stop. **Failure scenario B (leak):** a recovered GPU VM later
dies — `releaseDeadVM` finds no `vmGpuAssignments[id]`, so the BDF is never returned to the
pool and never `rebindVfioPci`'d, leaving a stale CUDA/BAR context for the next tenant
(the exact Xid-140 hazard `gpu.go:69-79` was written to prevent).
**Blast radius:** all GPU capacity on a host after any host-agent restart; potential
cross-tenant GPU state exposure on the leak path.
**Fix:** in `entryFromDisk`, parse `config.devices[].path` from `ch-remote info` and
repopulate `gpuInUse`/`vmGpuAssignments` in `trackVM`, exactly as IP is re-reserved.

### C2. Memory is oversold past the slice cap → kernel OOM-kills tenant VMs (PROVEN)

**Files:** `hostCapacity` `main.go:3966-3976` (advertises full `MemTotal`), `register`
`main.go:995`, `cgroup.go:125-147` (per-VM `MemoryMax = ramMb*2 + 256`),
`infra/systemd/pt-vms.slice` (`MemoryHigh=80% MemoryMax=90%`).

`register` advertises `ramTotalMb = MemTotal` with **no reservation** for the host-agent,
virtiofsd, page cache, or KSM overhead. The scheduler packs against that number. But the
whole VM workload is hard-capped by `pt-vms.slice` at `MemoryMax=90%`, and each per-VM
scope allows up to `2×ram_mb + 256M` (the UFFD page-cache slack, `cgroup.go:143-147`).

**Failure scenario:** the CP packs a host to `sum(ram_mb) ≈ MemTotal`. Under real memory
load (or a warm-pool UFFD restore storm where VMs transiently approach 2× their guest RAM),
the slice hits `MemoryMax=90%` and the **kernel OOM-killer picks a victim VM inside the
slice** — unpredictable which tenant. A VM mid-write to its rootfs is killed.
**Blast radius:** one-or-more tenant VMs per packed host; the host-agent itself is protected
(it lives in `system.slice`, and the slice cap is the good half of this design — credit).
Still: silent, kernel-chosen tenant kills under normal capacity pressure.
**Fix:** advertise `ramTotalMb = MemTotal × 0.85` (or subtract a fixed host reservation),
and make the scheduler's per-host RAM budget ≤ the slice's `MemoryHigh`, not `MemTotal`.
The research doc (`noisy-neighbors-and-overcommit.md` §"Plan-of-record numbers") already
flags memory as the binding constraint; the code never applied the reservation.

### C3. Data durability: running rootfs + volumes are single-host-local; S3 backup is pause-only and async (PROVEN)

**Files:** `pause.go:410-434` (async best-effort S3 upload), `snapshot_s3.go:83-192`,
`volumes.go:26-41` (volume backing files are host-local), `startVM` clone `main.go:2895-2900`.

A running sandbox's `rootfs.ext4` is a reflink overlay on the **local** host disk. Volumes
are `truncate`d ext4 files under `/var/platinum/data/volumes/` on the **local** host disk,
with an explicit TODO for "cross-host transfer" (`volumes.go:11-13`). The only off-host copy
is the pause-time S3 push — which is **`go func(){…}` fire-and-forget** (`pause.go:410-434`),
publishes `snap_refs` to the CP **only after** a full rootfs+memory upload succeeds, and can
take up to the 30-minute upload budget for an 8 GiB VM.

**Failure scenario:** a host loses its disk/dies. Every *running* sandbox on it loses all
state (no continuous replication). Every sandbox *paused within the upload window* has no
`snap_refs` in the CP → cross-host `/resume` falls back to rsync from a dead host → the
sandbox is **unrecoverable**. Every *volume* on that host is gone.
**Blast radius:** whole-host data loss, unbounded number of sandboxes/volumes.
**Amplifier (SUSPECTED, confirm infra):** `host-install.sh:115-117` references "prod NVMe
**RAID0**" — RAID0 has zero redundancy, so a *single* drive failure = total host data loss,
not just a whole-host event.
**Fix:** this is an architecture/DR decision, not a one-liner — but for a "data loss is
unacceptable" bar you need at minimum: (a) redundant host storage (RAID1/10, not RAID0),
(b) networked/replicated volumes for anything labeled persistent, and (c) a documented,
enforced durability SLA that says running-VM local state is *not* durable across host loss.
Today none of these is present in code or infra.

---

## MAJOR

### M4. Heartbeat reap fully trusts the CP — a bad `stale`/`reapDisk` list deletes a live sandbox's disk (PROVEN)

**Files:** `heartbeatLoop` `main.go:1317-1337`, `reapStaleVM` `main.go:1377-1428`
(`os.RemoveAll(v.jailDir)` at :1427).

The host executes `resp.Stale` → `reapStaleVM` (SIGKILL + TAP/IP teardown +
**`RemoveAll(jailDir)`**) and `resp.ReapDisk` → `os.RemoveAll(dir)` (`main.go:1321-1326`)
with **no local liveness/staleness verification**. `ReapDisk` doesn't even consult `vms[]`.
**Failure scenario:** a CP bug, split-brain, or a mis-scoped query emits a live sandbox's ID
in `stale`/`reapDisk` → the host destroys that tenant's disk irreversibly.
**Blast radius:** per-sandbox permanent data loss, driven by a single CP-side mistake; no
defense-in-depth.
**Fix:** require a two-signal confirmation before `RemoveAll` (e.g. VM not in `vms[]` **and**
no live CH on the api.sock **and** age > grace), and never let `reapDisk` delete a jaildir
that currently has a live CH.

### M5. Egress policy is trivially bypassable by source-IP spoofing (PROVEN)

**File:** `egress.go:104-113` (jump matches `ip saddr <vm-ip>`), `104-108` (comment admits it).

The per-sandbox egress chain is hooked with `ip saddr <vmip> jump <chain>`. A malicious
guest that crafts packets with a **different source IP** never matches its own jump rule and
so **bypasses its own egress policy** — including a `deny-all` compliance lockdown. There is
no anti-spoof (no ebtables/bridge rule pinning a TAP to its allocated IP; `rp_filter=1` in
`01-bootstrap.sh:90` only covers routed reverse-path, not this).
**Blast radius:** any sandbox under a restrictive egress policy can exfiltrate/scan freely;
combined with B1, can also reach neighbors.
**Fix:** add a `bridge`-family/ebtables rule dropping frames whose src IP ≠ the TAP's
allocated address (same place as the B1 L2 fix).

### M6. Host exposes sshd + host services to every guest (PROVEN)

**File:** `infra/01-bootstrap.sh:255` — `tcp dport {22,80,443,3000,8080} accept` in the
`input` hook with **no source restriction**.

Guests use `10.42.0.1` (the host bridge IP) as their gateway. The input chain accepts those
dports from *any* source, so every guest can reach the **host's sshd (22)** and host
services on 80/3000/8080 at `10.42.0.1`. The vsock-RPC `:18048` is correctly firewalled to
the CP IP (`setup-vsock-rpc.sh:66-75`), but the base ports are not.
**Blast radius:** guest→host brute-force/attack surface on every host; not an escape by
itself but an unnecessary and large one.
**Fix:** scope those `accept` rules with `iifname != pt-br0` (or an explicit `ip saddr !=
10.42.0.0/16`), so bridge tenants can't reach host-local listeners.

### M7. Command handler has no per-sandbox serialization (SUSPECTED)

**File:** `pollLoop` `main.go:1479-1487` — each command runs in its own goroutine; the only
guard is per-**command-id** dedupe (`inflightCmds`, `main.go:1465`).

Two *different* ops for the *same* sandbox delivered in one poll batch (create/stop/pause/
delete/resize) execute concurrently. `vmsMu` protects the map but not the multi-step
op (clone → TAP → CH start vs teardown). Whether this races in practice depends on the CP
serializing per-sandbox command emission — which I could not confirm from the host side.
**Blast radius:** if the CP ever emits concurrent same-sandbox ops (redelivery + a new op,
or a stop racing a resize), you get double-teardown / spawn-into-teardown corruption.
**Fix:** a per-sandbox lock (`map[sandboxID]*sync.Mutex`, like `snapUploadLocks` in
`pause.go:60`) held for the duration of `handle` when `c.SandboxID != nil`.

### M8. No durability barrier on stop-snap before the sandbox is reported paused (SUSPECTED)

**File:** `pauseAndSave` `main.go`/`pause.go:367-396`.

`ch-remote snapshot file://…` writes `memory-ranges` + config/state and `stop-meta.json` is
written, then `stopVMKeepDisk` runs and the handler returns "paused" — with **no `fsync`/
`syncfs`** on the snapshot artifacts or the rootfs overlay. On host power-loss immediately
after pause, the snapshot files may still be in page cache → a torn `memory-ranges` on disk
while the CP believes the sandbox is cleanly paused.
**Blast radius:** per-sandbox — a subsequent restore reads a torn memory image →
braindead/failed resume (the class of bug `pause.go`'s gates otherwise work hard to avoid).
**Fix:** `fsync` the snapshot files (and `fdatasync`/`FIFREEZE`+thaw or at least `syncfs`
the data volume) before writing `stop-meta.json` and reporting paused.

---

## MINOR

- **Installer drift (subsumes part of B1):** `host-install.sh` claims to "match
  `03-network.sh`" (`:90`) but omits the entire cross-tenant forward section. Two installers
  producing different firewall states is exactly how an isolation gap ships silently.
- **Isolation silently disabled on un-provisioned hosts:** `cgroup.go:45-70` — if
  `systemd-run` or `pt-vms.slice` isn't present, `launchCH` falls back to bare `exec.Command`
  and the VM runs with **no cgroup isolation at all**. It's logged once at boot
  (`cgroup.go:47/52`) but nothing prevents scheduling to such a host. Consider gating
  schedulability on isolation-enabled, or failing closed.
- **`AEC_CPU_OVERCOMMIT` vs `PT_CPU_OVERCOMMIT` drift:** the research doc and old code used
  `AEC_CPU_OVERCOMMIT=20`; current code reads `PT_CPU_OVERCOMMIT` default **5**
  (`main.go:3958-3965`). Fine (5× + per-VM `CPUQuota` cap is the safer story) — just verify
  no deploy still sets the old `AEC_` var expecting it to matter (it's dead).

---

## What is genuinely well-built (credit)

- **vsock-RPC auth stack** (`vsockrpc.go:56-153`, `setup-vsock-rpc.sh`): nft source-IP
  allowlist → TLS server cert (with a boot-time CA:TRUE self-check that caught a real
  3-week silent-exclusion bug) → optional mTLS → **constant-time** bearer compare →
  strict `sbx_` id validation → path-traversal + **symlink** containment on the share
  handler (`vsockrpc.go:427-457`). Guests are provably firewalled off `:18048`. This is
  real defense-in-depth.
- **Singleton flock** (`main.go:533-547`): refuses to start a second host-agent on the same
  data root, preventing dual command-queue theft.
- **Leak reapers** (`reaper.go`): orphan-CH sweep, orphan-TAP sweep via `/proc/*/fdinfo`
  `iff:` (robust against pgrep's 15-char cap), template/snapshot eviction with **fail-closed
  keep-sets**, and IP/GPU/TAP release on *every* teardown path incl. unexpected CH death
  (`releaseDeadVM`) and jaildir-vanished (`sweepOrphanCH` inverse pass). Comprehensive.
- **Per-VM cgroup scoping** (`cgroup.go`): `MemoryMax` hard cap, `CPUQuota` noisy-neighbor
  cap, `TasksMax` fork-storm guard, virtiofsd sheltered in the same slice; `pt-vms.slice`
  (`MemoryMax=90%`) shields the host-agent from VM OOM; `pt-builds.slice` (`CPUWeight=50`,
  `CPUQuota=2400%`) keeps build storms from starving a booting VM's virtiofsd handshake.
- **Boot/pause robustness:** vsock-CID collision check (`main.go:2853-2860`),
  `kvm-clock` + `max_phys_bits=39` for cross-host restore determinism (`main.go:3003-3032`),
  bounded `ch-remote` calls (`pause.go:345-354`), staged fast boot-retry, and layered pause
  degradation gates (ondemand-prefault / wedged-guest / warm-fork → disk-only) that turn
  many "braindead resume" hazards into clean cold boots.
- **rootfs flock-wait before resume** (`reaper.go:214-236`) eliminating the `AlreadyLocked`
  race.

---

## Recommended launch gate

1. **B1** and **B2** must be fixed before any multi-tenant traffic — they are, respectively,
   a guest-reaches-guest isolation break and a routine-deploy self-outage.
2. **C1** must be fixed before GPU hosts enter the fleet.
3. **C2** and **M4** are cheap and should land in the same PR (a reservation constant + a
   two-signal reap guard).
4. **C3** is an architecture decision — get an explicit, written durability SLA and fix the
   RAID level before calling any state "persistent."
