# Stateful Templates — `capture: stateful` (master plan)

Status: **shipped (core path) / experimental.** Opt-in per template, behind
`flags.stateful_templates`. Cold-boot is always the fallback so a broken
capture can never break spawns.

What's live (2026-06-10):
- `templates.capture='stateful'` + `capture_condition` + `capture_env` —
  the maintain loop bakes `stateful-<tplId>` warm snapshots on every ready
  host; spawns CoW-fork them (`restore_clone`, ~0.4s; ~0.9s to a fully
  ready kortix runtime).
- **`POST /v1/templates/:id/derive`** — org-scoped seed creation: clone a
  ready parent template's rootfs/kernel/manifest under a new name with
  `capture_condition` + `capture_env` (per-project state baked into the warm
  snapshot — repo, tokens). No build slot consumed; derived rows carry
  `buildSpec.derived_from`, capped at 200/org, excluded from the build quota.
  Content-addressed names make the call idempotent (existing ready row → 200).
- Capture-condition failure is FATAL for stateful templates: no snapshot,
  builder deleted, retry next tick; 3 consecutive aborts → template marked
  `failed` (a doomed condition can't churn builders forever).
- Client integration pattern (kortix): seed name = `proj-seed-<projectId>-
  <repoSha12>-<runtimeHash12>` — freshness is content-addressed in the name,
  lookup via `GET /v1/templates?name=…`; miss → boot default + derive in the
  background; stale seeds deleted lazily.

## The two-layer recipe (any client — no platform changes needed)

**Layer 1 — generic warm base ("mem + env replace").** Build your template
with `capture: 'stateful'` (`POST /v1/templates/from-build` accepts the same
`capture`/`capture_condition`/`capture_env` trio as register). The baker
boots one builder VM, waits for your condition, snapshots the RUNNING VM —
memory included — and every `create` CoW-forks that image (~0.4s to
running). At fork, the platform writes the sandbox's own `envVars` to
`/etc/dnah-env`. **Env-replace contract:** processes frozen in the snapshot
keep their capture-time environment; your app reads `/etc/dnah-env` (or
re-execs on change) to adopt per-sandbox values — that part is the guest
image's job, ~30 lines (kortix's daemon is the reference implementation).
If your runtime needs no per-sandbox data work, EVERY sandbox — including
the first — is warm.

> Probe gotcha: the `http` capture-condition form is checked by exec'ing
> `curl` INSIDE the guest — your image must ship curl. Slim images should use
> the `cmd` form (e.g. `test -f /run/app-ready`) instead; an unmet condition
> never snapshots (3 strikes → template `failed`).

**Layer 2 — per-customer seeds.** When readiness depends on per-customer
data (a cloned repo, a hydrated DB), derive a child per customer:
`POST /v1/templates/:id/derive` with `capture_env` carrying that customer's
config. The baker captures a fully-hydrated VM (~20-40s, background); forks
of it skip the data work entirely (~1-2s usable). Content-address the seed
name with whatever defines freshness for you (kortix: repo SHA × runtime
hash) so staleness is a cache-miss, not a correctness bug.

E2E-proven by `verify/stateful-client-e2e.ts` (run it against prod with an
org key): memory survives the fork (process older than the sandbox), env
replaced per sandbox, multi-host warm coverage, cold fallback, lifecycle,
and the no-junk-capture guarantee.

> Goal (user's words): "we full-boot e.g. our kortix image, opencode is ready,
> then we do a mem-replace and spawn that-level thing." On a template you set
> `capture: stateful` and a **capture condition** (a command / HTTP check). When
> the template bakes and the condition matches, the *running, warm* VM is
> snapshotted; future spawns CoW-fork from that exact RAM image.

---

## 0. The key finding: we already do warm-capture (for kortix)

This is NOT net-new infrastructure. The warm-pool path **already** boots a VM,
waits for a readiness probe, and snapshots the **running** process memory, then
forks it. Evidence:

- `warmPool.ts buildSnapshotTemplate` (≈317-500): boots a builder sandbox →
  `waitForGuestHttp(readyHttp)` (≈454-459, e.g. `kortix-computer` waits on
  `:8000/kortix/health`; `kortix-default` on `:4096/`) → enqueues
  `sandbox.snapshot`.
- host-agent `snapshot.go snapshotTemplate` (≈431-489): `ch-remote pause` →
  `ch-remote snapshot file://…` → writes `memory-ranges` (the **live guest RAM,
  process running**) + `state.json` (vCPU/device state) + reflinked
  `rootfs-template.ext4` to `/var/dnah/data/snapshot-templates/<name>/`.
- spawn `sandboxes.ts` (≈822-861): if a pool config exists + the host carries
  the snapshot + no volumes → `sandbox.restore_clone`; host-agent
  `restoreClone` (snapshot.go ≈491-714) reflink-CoWs the rootfs, **symlinks the
  shared `memory-ranges`** (KSM-deduped across all forks), patches net/disk/
  vsock/virtiofs per clone, `reconfigure_net`s the new IP, `guestSyncClock`s the
  frozen clock, and starts the RX-stall keepalive. Restore is sub-second via
  `memory_restore_mode=ondemand` (UFFD lazy-load).

**It is genuinely WARM**: on `kortix-default` the restored opencode is
`runtimeReady` immediately (verified prod 2026-06-03, warm claim 0.22-0.34s),
because the process is resumed from its in-memory state, not restarted.

**So what's actually missing** is that this is wired *only* through hardcoded
`POOL_CONFIGS` / the warm-pool builder — it is kortix-specific and not a
first-class, opt-in **template** capability. `capture: stateful` makes it one.

---

## 1. Feature shape

On a template (any of `/v1/templates/from-spec|from-image|from-build`):

```jsonc
{
  "name": "my-app-2026-06",
  "base_image": "…",
  "steps": [ … ],
  "entrypoint": "…",
  "capture": "stateful",                       // opt-in; default = none (cold)
  "capture_condition": {                        // when to snapshot the warm VM
     "http": { "port": 4096, "path": "/", "timeout_sec": 180 }
     //  OR  "cmd": "curl -fsS localhost:4096/ready",  exit 0 == ready
  },
  "revive_cmd": "s6-svc -r /run/service/app"     // OPTIONAL: run once post-fork
}                                                //   if the app process can't
                                                 //   resume cleanly (see §4e)
```

Semantics:
- `capture: stateful` → after the rootfs is built, boot it, **wait for
  `capture_condition`**, then `ch-remote snapshot` the warm VM and store it as
  the template's *stateful snapshot* (versioned by template `content_hash`).
- Spawns from this template **CoW-fork the warm snapshot** (instant, opencode
  already up) instead of cold-booting + initializing.
- `revive_cmd` is the escape hatch for apps whose event loop doesn't survive a
  CoW resume (see §4e) — run once, fire-and-forget, post-fork.

---

## 2. Data model (schema)

Add to `templates` (apps/api/src/db/schema.ts), all nullable / default-off so
existing templates are untouched:

| column | type | meaning |
|---|---|---|
| `capture` | text default `'none'` | `'none'` \| `'stateful'` |
| `capture_condition` | jsonb | `{http:{port,path,timeoutSec}}` or `{cmd:"…"}` |
| `revive_cmd` | text null | optional post-fork one-shot |
| `capture_snap_version` | bigint default 0 | bumped each successful capture; spawn pins forks to a host carrying this version |
| `capture_snap_content_hash` | text null | the `content_hash` the snapshot was taken at — re-capture when it drifts |
| `capture_snap_at` | timestamptz null | for TTL invalidation |
| `capture_snap_family` | text null | CPU family the snapshot was captured on (see §4a) |
| `capture_snap_s3_bucket / _rootfs_key / _rootfs_size / _mem_key / _mem_size` | text/bigint null | cross-host CAS refs (mirror the existing `snap_refs_*` on `sandboxes`) |

Reuse the **existing CAS chunk machinery** (`snapshot_s3.go`, the `snap_refs_*`
columns, the `sandbox_replicas` warm-cache) — a stateful snapshot is the same
kind of artifact a stop-snap already is (memory manifest + rootfs manifest in
S3), just owned by a *template* instead of a *sandbox*. The CAS GC
(`/internal/gc/chunk-manifests`) already counts template manifests as live;
extend it to also count `capture_snap_*_key` so forks' chunks aren't reclaimed.

---

## 3. Build flow (generalize `buildSnapshotTemplate`)

Today `buildSnapshotTemplate` is invoked from the warm-pool maintainer keyed on
`POOL_CONFIGS`. Generalize the *capture step* to be driven by the template's
`capture`/`capture_condition`, callable from two triggers:

1. **On build completion** — when `template.build_*` finishes and
   `capture='stateful'`, the host-agent (already on the build host with the
   fresh rootfs) boots the builder, waits for the condition, snapshots, uploads
   to S3 CAS, and POSTs a new `/internal/hosts/:id/templates/:tplId/capture-done`
   that sets `capture_snap_*` + bumps `capture_snap_version`.
2. **Re-capture (staleness)** — a reconciler/maintain pass re-captures when
   `capture_snap_content_hash != content_hash` (template rebuilt), or
   `now - capture_snap_at > TTL`, or the runtime-layer version bumped.

Capture step (host-agent), reusing existing primitives:
```
boot builder from rootfs  (startVM)
wait capture_condition:
    http →  reuse waitForGuestHttp (warmPool.ts ≈269-282) via vsock exec curl
    cmd  →  new waitForGuestCmd: execInvm sh -c <cmd> until exit 0, deadline
prepGuestForSnapshot()    (fsync + drop_caches + zero free RAM → CAS dedup)
ch-remote pause + snapshot file://<dir>   (snapshot.go ≈445-459)
upload memory + rootfs manifests → S3 CAS (snapshot_s3.go uploadVMDirToS3)
POST capture-done {version, family, s3 refs}
kill builder
```

The condition is the crux the user asked for: **capture only when the app
signals ready** (opencode indexed + serving). HTTP and shell-cmd cover the two
shapes (the warm-pool already does HTTP; shell-cmd is a small addition).

---

## 4. Hard constraints (the part that makes this real, not a toy)

Each is evidence-backed from the host-agent; most already have a fix in the
warm/restore path — the plan is to *keep them load-bearing*, not re-solve them.

### (a) CPU-family pinning — **the #1 correctness constraint**
A memory snapshot bakes the guest's booted CPUID; CH `--restore` does a CPUID
subset check at vCPU init and **fails on a different microarch**
(`CpuidCheckCompatibility`; `family.go`, `migration.ts:64`). So a stateful fork
**must land on a host of the same `hosts.family`** as capture.
- Store `capture_snap_family`; the scheduler pins forks to that family (the
  `family` arg already exists in `schedule()` / `migration.ts`).
- Multi-family fleets (we have amd-epyc72xx-fr-par + intel-haswell-*): capture
  **per family** (one snapshot per family the template should run on). Falls
  back to cold-boot on families with no snapshot.

### (b) Frozen wall-clock → **handled** (`guestSyncClock`, snapshot.go ≈824-846)
Restored guest's TSC is frozen at capture epoch (mins–hours stale → breaks
TLS/JWT/timers). Fork sets `date -u -s @<now>`. Keep it. Caveat: in-flight
app-level timers can't be rewound — acceptable; `revive_cmd` covers apps that
care.

### (c) Stale network state → **handled** (`reconfigure_net`, verifyGuestOnIP)
Each fork gets a fresh IP/MAC/vsock-CID; the guest flushes + re-adds its addr;
old TCP sessions intentionally break, new ones are clean. Keep it.

### (d) UFFD RX-stall → **handled, load-bearing** (`startGuestNetKeepalive`)
CH-v52 misses the RX interrupt on ~25% of memory-restores → ~10s flow freeze.
The guest-side raw-ICMP keepalive forces re-arm (0/28 stalls verified). **Every
fork MUST run it** (it already does via `ensureNetKeepalives`). Durable fix is
CH-side (open R&D, see `project_ch_rx_stall_root_2026_06_06`).

### (e) Process survival across CoW resume — **the #1 product risk, per-app**
- `kortix-default` opencode **survives** and is usable immediately (verified
  prod 2026-06-03).
- `kortix-computer`'s Bun event loop **freezes** on resume (TCP accepts but the
  handler is frozen) → the warm-pool uses `postClaimExec` to bounce s6 (≈3-5s).
- ⇒ Stateful capture is **not universally safe for any process**. Mitigation:
  the optional `revive_cmd` (post-fork one-shot bounce). Phase-1 gate: validate
  each candidate app across a full capture→fork cycle before enabling.

### (f) Serial / virtiofsd socket rewrites → **handled** (`patchSnapshotConfig`)
Clone configs rewrite tap/mac/disk/vsock/virtiofs-socket and route serial to
`/dev/null` (else the guest tty blocks). Reused as-is.

### (g) Security — capture BEFORE per-session secrets
A fork inherits the seed's **entire in-memory state**. Any secret present at
capture time is shared by *every* fork. ⇒ Capture the template warm but
**generic** (no tenant/session secrets); inject per-session env/SSH/secrets
*after* fork via the existing mem-replace path (`/etc/dnah-env` + dnah-apply-env,
SSH key inject). This is already how warm claims work — keep it strict.

---

## 5. Spawn flow

`POST /v1/sandboxes {template: T}` where `T.capture='stateful'`:
1. Resolve T; if a **valid** stateful snapshot exists (version matches
   `content_hash`, not past TTL) AND a reachable host of `capture_snap_family`
   carries it (or can fetch it from S3 CAS) AND no volumes attached AND the
   feature flag is on → **`sandbox.fork_from_snapshot`** (a thin alias of
   `restore_clone` keyed on the template's capture snapshot).
2. Else → **cold-boot** (`sandbox.create`) — always-available fallback. A
   missing/stale/wrong-family snapshot degrades to cold, never errors.
3. Post-fork (existing machinery): mem-replace env, SSH inject, optional
   `revive_cmd`, audit/billing, optional expose.

Per-session deltas the caller layers on top (kortix flow): git materialize
(comp side), env, secrets. The seed is the warm *runtime*; the session is the
*workspace*.

---

## 6. Opt-in / safety model

- **Off by default.** `capture` defaults to `'none'`; only templates that set
  `capture: stateful` get captured.
- **Feature-flagged** via `app_config` (`PT_STATEFUL_TEMPLATES`), so it can be
  killed cluster-wide instantly.
- **Cold-boot fallback always wins** when a snapshot is missing/stale/wrong-
  family/feature-off → zero blast radius on the spawn path.
- **Per-app validation gate** (process survival, §4e) before enabling for a
  template.

---

## 7. Phased implementation

**Phase 0 — validate (cheap, mostly done).** The kortix warm-pool path already
proves warm-capture + fork works end to end. Action: confirm process-survival
for the target app via a capture→fork→use cycle; decide if `revive_cmd` needed.

**Phase 1 — MVP (single-host, internal, flag-gated).**
- Schema columns (§2). `capture`/`capture_condition`/`revive_cmd` on the build
  APIs (zod) + persisted.
- Generalize the capture step (§3) driven by the template flag (not
  POOL_CONFIGS), triggered on build-completion. Store snapshot **local to the
  build host**; spawn pins to that host (like legacy `tpl.hostId`).
- `sandbox.fork_from_snapshot` spawn path + cold-boot fallback.
- Add a `waitForGuestCmd` (shell capture condition).
- Test with a NON-kortix template (a trivial HTTP app that prints a once-only
  boot marker) — proves generality. (See §8.)

**Phase 2 — hardening (cross-host + invalidation).**
- Upload stateful snapshots to S3 CAS (reuse `uploadVMDirToS3` + `snap_refs`
  model) so any same-family host can fork (not just the build host); warm-cache
  to peers (`sandbox_replicas`, `warm_chunks`).
- Per-family capture; `capture_snap_family` scheduling.
- Invalidation: re-capture on `content_hash` drift / TTL / runtime-layer bump.
- Extend CAS GC live-set to include `capture_snap_*_key` (don't reclaim fork
  chunks).
- Observability: capture duration, fork-vs-cold ratio, stall rate, fork latency.

**Phase 3 — GA.** SDK/API docs, dashboard surface, metrics, warm-pool
integration (pre-warmed forks of capture templates), `revive_cmd` ergonomics.

---

## 8. Test plan (e2e, prove it before trusting it)

Methodology: isolate → build → verify warm → fork → verify independence + app
works → measure. Use a **purpose-built test template** (not kortix) so the
"warm" property is unambiguous:

- **Warmth proof**: app writes a UUID to a file *once at boot* and serves it on
  `:port/uuid`; `capture_condition` = HTTP 200 on `/uuid`. After capture, fork N
  sandboxes → each returns the **same** UUID instantly (proves the boot ran
  once, in the seed, and forks resumed warm — a cold boot would generate a new
  UUID per sandbox and take seconds).
- **Independence (CoW)**: each fork writes a different value → no cross-talk;
  KSM/CoW pages diverge correctly.
- **Latency**: fork p50/p95 vs cold-boot p50/p95 for the same template.
- **Constraint tests**:
  - clock: guest `date` == host `date` (±s) post-fork (guestSyncClock).
  - net: ingress to the fork's new IP works first try (verifyGuestOnIP); no RX
    stall over 30s of traffic (keepalive).
  - family: force a fork onto a different-family host → must **fall back to
    cold-boot**, not corrupt/hang.
  - process survival: the app's PID is alive + serving post-fork; with
    `revive_cmd` for an app that needs it.
- **Negatives**: rebuild the template (content_hash drift) → next spawn
  re-captures or cold-falls-back; delete the snapshot → cold-boot fallback;
  feature flag off → cold-boot.
- **Security**: a secret env set per-session is NOT visible to a *second* fork
  of the same seed (capture-before-secrets, §4g).

Run **one-by-one** (concurrent spawns can mask the RX stall — see
`feedback_max_8_concurrent_spawns`).

---

## 9. Risks & open questions

| risk | severity | handling |
|---|---|---|
| process doesn't survive CoW resume (per-app) | **high** | `revive_cmd`; per-app validation gate; cold fallback |
| CPU-family fragmentation (need a snapshot per family) | med | per-family capture; cold fallback on uncovered families |
| RX-stall durable fix is CH-side (open R&D) | med | keepalive (load-bearing) until CH fix |
| stale-snapshot serving a stale runtime | med | content_hash + TTL invalidation; re-capture |
| memory/disk cost of many snapshots | low | CAS dedup (shared chunks); bounded |
| secret leakage via shared seed memory | **high** | capture generic-only; secrets post-fork; test in §8 |
| capture-condition never fires (bad probe) → no snapshot | low | timeout → leave template cold (no snapshot); log; cold-boot serves spawns |

Open:
- Per-project seeds (kortix wants opencode + repo warm). This plan captures the
  *template runtime* warm; repo-warm is a per-project seed layered on top — see
  `docs/stateful-fork-snapshots.md` for that finer granularity. The two compose:
  template stateful-capture is the foundation; per-project seeds are Phase 4.
- Should `revive_cmd` run always, or only when a post-fork health probe fails?
  (Prefer probe-then-revive to avoid a needless bounce on apps that do survive.)

---

## 10. One-paragraph summary

Warm-capture already works (it's how kortix spawns sub-second). `capture:
stateful` generalizes it into an opt-in, flag-gated, per-template feature: build
→ wait for a readiness condition → snapshot the *running* VM → CoW-fork warm
sandboxes from it, with cold-boot as the always-on fallback. The mechanics
(snapshot, reflink-CoW, KSM, UFFD ondemand, reconfigure_net, guestSyncClock,
RX-keepalive, config-patch) are built and battle-tested; the work is schema +
build-trigger + spawn-path generalization + the four real constraints
(CPU-family pin, capture-before-secrets, per-app process survival, invalidation).
Phase 1 is a single-host MVP provable with a trivial test template; Phase 2 adds
cross-host CAS + per-family + invalidation. Highest risk is per-app process
survival — gated by validation + `revive_cmd` + cold fallback, so it can never
regress the spawn path.
