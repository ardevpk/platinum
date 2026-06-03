# Platinum performance plan — competitive spawn, FAA-stable

Status: investigation + design complete, measured on prod 2026-06-03. Execution (deploy) is gated on approval and **must be staged** (§Rollout).

## 1. Market bar (2025–26)

| Platform | Warm/snapshot spawn | Cold | Isolation | Technique |
|---|---|---|---|---|
| E2B | ~30ms snapshot · 80ms same-region · ~150ms typ | ~150ms | microVM (Firecracker) | snapshot/template restore |
| Daytona | sub-90ms (71ms create + warm pool) | image-dep | container/microVM | warm pool + snapshots |
| Modal | 0.69–1.05s (mem snapshots) | 0.6–2.1s | gVisor | checkpoint/restore |
| Firecracker (ref) | 4–28ms restore (UFFD) | ~1s | microVM | UFFD |
| **Platinum today** | **claim/restore 168ms host / 385ms e2e** | **2.7s** | microVM (Cloud Hypervisor) | cold-boot per create (pool exists but unused by Kortix) |

Takeaway: sub-second is table stakes; everyone serious serves from snapshots. Platinum's substrate is already competitive (168ms host restore) — the gap is that the Kortix path cold-boots.

## 2. Measured decomposition (prod, this template)

Warm **cold-boot create** = 2,727ms:
```
materialize  35ms · cloneRootfs 334ms · setupTAP 18ms · chStart 21ms → startVM 410ms
waitGuestReady 2,316ms   ← 85%: real guest cold boot (kernel ~1.1s + dnah-init insmod/net/cgroups + invm-agent vsock bind)
```
Warm **snapshot restore** (stop→start) = 385ms e2e:
```
tap 36 · vfsd 60 · ch-spawned 61 · api-pingable 112 · ch-resumed 114 → resumed 168ms host-side
```
→ Restore is **7× faster** than cold boot and the lever is unambiguous.

Cold **build** = 298s vs Daytona 166s:
```
context staging + 200MB upload  ~70s   (REMOVABLE — bake binaries into base)
podman build (apt+npm+COPY)    ~150s   (inherent; Daytona pays similar)
mkfs ext4 + embed modules        fast
chunk-upload 8GB rootfs→S3 CAS    64s   (only 712MB new; parallelize / right-size)
```

## 3. Root cause of the Kortix slow spawn

`warmPool.ts` keeps pre-snapshotted spares and `tryClaim()` hands one over in <10ms; refill is `restore_clone` (168ms). It matches by template **name** + exact `cpu/ram/disk`. `POOL_CONFIGS` has `pt-base` and `kortix-computer` — but the **provider integration creates from `kortix-default-<hash>`**, which no pool config matches → every Kortix create misses the pool and cold-boots (2.7s). The Kortix-specific hard problems are already solved in the existing config: `readyHttp:/kortix/health` (snapshot only a runtime-ready VM), `postClaimExec` (bounce s6 — Bun's event loop doesn't survive CH CoW restore), `patchSnapshotConfig` (serial→/dev/null so the guest tty never blocks).

## 4. Plan (risk-ordered)

### ⚠ Critical correctness finding (2026-06-03) — gates P1

Validated on prod: the kortix-default runtime **survives** CH CoW restore (opencode `:4096`=200 within ~1s of a 308ms restore — no Bun-freeze, unlike kortix-computer). BUT warm-pooling it is **not** a config add, because of session-env re-init:

- A pool spare is a CoW restore of a snapshot whose env froze at build time (generic). The user's per-session env (`KORTIX_API_URL`/`KORTIX_TOKEN`/`KORTIX_SESSION_ID`/repo) is only known at **claim**.
- The claim path stages it (`writeFile /etc/dnah-env` → `dnah-apply-env`), but `dnah-apply-env`'s last step is **`s6-svc -r svc-kortix-master`** — s6-specific. **kortix-default uses `dnah-init → kortix-entrypoint` (fire-once, no s6)**, so the running runtime never re-reads the claimed env → it would serve the **WRONG session**. A correctness bug, worse than slow.
- Also: a generic pool can save the **OS cold-boot (~2.3s)** but the per-session init (apply env → re-init → clone repo → connect) is inherent and happens post-claim. So generic-pool **session-ready ≈ 4–5s vs ~7–8s cold** (meaningful, not sub-second). True E2B/Daytona sub-90ms needs **per-project snapshots** (snapshot includes the cloned, connected session) — a larger, more resource-intensive feature.

**EMPIRICALLY CONFIRMED (2026-06-03), cheap path ruled out:** Tried the init-level bounce live (kill the kortix-entrypoint process group + relaunch sourcing `/etc/dnah-env`). Result: the original `kortix-entrypoint` (PID 104) **survived** the `kill -<pgid>` (ineffective on the fire-once tree) and **no env was adopted**. So the fire-once kortix-default image cannot be safely re-init'd from outside — warm-pooling it **must** be solved in the image (s6 supervision like kortix-computer, or a native SIGHUP/env-reload in kortix-entrypoint). A Platinum-init hack is unsafe (proven TWICE: naive kill left the original entrypoint alive; `setsid`+KILL gave a clean group + rebound opencode but the relaunched runtime still did NOT adopt the claimant's session env, and pool-VM state — opencode SQLite, /workspace — would leak into the claimant). This is a comp/kortix-agent change.

### Empirical conclusion (3 independent tests) — the bounce is dead, the fix is in the daemon
1. naive `kill -<pgid>` → original entrypoint survived (shares PID-1 group, unkillable).
2. `setsid`+KILL → clean group, opencode rebound, but session env not re-homed.
3. `setsid`+KILL with corrected checks → runtime did NOT come back (`opencode=000`, no `kortix-agent`).
Root cause: `entrypoint.sh` `exec`s the compiled **`kortix-agent` Bun daemon**, which is **not restartable on a dirty rootfs** (opencode SQLite locks, bound ports, `/workspace` state don't reset). So warm-pool re-init MUST be handled **inside `kortix-agent`** (native: on SIGHUP/sentinel, reset opencode+workspace state, re-read session env, reconnect) — or the image must run it under s6 with a state-resetting `run` script. Either is a **comp/kortix-agent** change + iterative test + gated deploy. There is no Platinum-side shortcut (proven).

### Decision required (gates competitive FRESH-CREATE)
Competitive fresh-create = warm-pool claim (~385ms, proven) — but only with a **poolable runtime image**. Options:
- **(A) Build the Kortix runtime with s6** (mirror kortix-computer: `svc-kortix-master` s6 service running kortix-entrypoint). Then the EXISTING claim path (`dnah-apply-env` → `s6-svc -r`) re-homes it to the claimant's session. Lowest-novelty (proven pattern), needs build-context.ts + base-image s6-overlay + rebuild + claim-test + staged deploy.
- **(B) Native re-init in kortix-agent** (SIGHUP → re-read env + reconnect; reset opencode/workspace state). Cleanest runtime, but a kortix-agent source change + binary rebake.
Either way: comp image change → rebuild template → claim-test (env adopted, no state leak) → CP pool config → staged prod rollout. Resume hot-path (385ms, live) is already competitive and needs none of this.

**Corrected P1 (safe, correct):**
1. Make the kortix runtime image **poolable**: `dnah-init` must **respawn `dnah-app`** (today it fires it once + only respawns invm-agent). Small change in `template-from-docker.sh`. Then a `postClaimExec` can bounce kortix-entrypoint → it re-reads `/etc/dnah-env` (user session) → re-inits + connects.
2. Add the kortix-default `POOL_CONFIG` (cpu2/ram4096/disk20, `snapshotName: warm-kortix-default-4g`, `readyHttp:{port:4096,path:"/"}`, `postClaimExec: <bounce kortix-entrypoint>`). Requires a **template rebuild** (the dnah-init change) + CP deploy.
3. Validate end-to-end: claim → env applied → bounce → kortix-entrypoint re-inits → connects to the *claimed* session (not the pool's). Only then enable.
Expected: session-ready **~7–8s → ~4–5s** (OS boot saved). For sub-second, follow with per-project snapshots (P1b).

**P1 (original framing — pool the Kortix-default template):**
The template is content-addressed (`kortix-default-<hash>`) so a static `POOL_CONFIGS` entry is brittle. Two clean options:
- (a) Give the platform-default a **stable template name** (`kortix-default`) + a separate content-hash column for cache validation; pool keys on the stable name (it already tolerates many `template_id` versions per name). Cleanest long-term.
- (b) **Dynamic auto-pooling**: maintain loop discovers hot templates (≥N creates/hr) and pools them with their default spec. Market-grade (matches E2B/Daytona). Bigger change to a delicate file.
Recommend (a) first (smaller, safer), evolve to (b).
Expected: Kortix warm spawn **2.7s → ~385ms** (and P2 trims further).
Guards: cold-boot fallback on claim miss/restore failure (no regression); per-host memory budget for paused spares; snapshot **versioning** (rebuild pool when the template hash changes — don't restore a stale snapshot); pool only on hosts with capacity + matching kernel family.

**P2 — Trim the restore e2e (385ms → ~150–200ms).** On restore the invm-agent is already running → it should answer the *first* ping; drop the cold-boot probe cadence on the restore path. Preallocate fdtable (Firecracker shows 30–70ms). Build vsock/virtio **into** the guest kernel (no `insmod` in dnah-init).

**P3 — Build parity (298s → ~Daytona, low risk, parallel).** Prebuilt Kortix base image (node+opencode+agent-browser+CLI binaries baked) so per-build adds only the thin app layer → kills ~150s rebuild + ~70s context upload. Parallelize the chunk-upload; right-size the default rootfs.

## 5. Rollout (FAA — staged, reversible, no regression)

1. Land P1 code behind the existing `skipWarmPool` semantics; default OFF for the new template.
2. Build the snapshot on **one** fr-par host; validate a claim e2e (<500ms, `/kortix/health`=200 post-claim).
3. Enable claim for the new template on that host only; monitor failed-start rate + host memory for 24h.
4. Expand to the second host; raise pool `size` only as headroom allows (note the haswell cross-family constraint in `POOL_CONFIGS`).
5. Keep cold-boot fallback permanently; alarm if pool-claim rate drops (signals snapshot staleness/build failure).

Rollback: set pool `size: 0` (drains spares; creates fall back to cold-boot) — no deploy needed.

## 6. Verdict

Platinum is **one wiring change (P1) from competitive** (2.7s → ~385ms, Modal-class) and a second (P2) from **leading on isolation+speed** (~150–200ms, E2B/Daytona-class) — because the fast substrate (168ms CH UFFD restore) and the pool machinery already exist. Build parity (P3) is independent and low-risk. Positioning: *Firecracker-class isolation + speed, with cross-host S3-CAS portability.*
