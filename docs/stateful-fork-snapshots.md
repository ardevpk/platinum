# Stateful fork snapshots (fork-from-fully-warm)

Status: **proposed** (2026-06-06). Origin: Marko/Vukasin discussion. The goal is
to remove the part of kortix's session-start latency that platinum's fast VM
restore does *not* currently cover.

## The problem

Platinum's VM snapshot/restore is already sub-1s (CoW restore-clone, RAM
included). But the *kortix* user-visible latency (p50 ~6s to usable) is **not**
the VM boot — it's the two things that still run at session time:

1. **`git clone`** of the session's repo into the workspace.
2. **opencode initializing** for that repo (daemon already runs in the snapshot,
   but it has to load/point at the freshly-cloned project).

Today's snapshot is **generic**: a booted kortix-default VM with opencode
*installed* (and its one-time sqlite migration baked — see
`project_warm_claim_opencode_ready`). On restore we CoW-clone it, mem-replace
the per-session env (the CF-tunnel URL bug we fixed lived here), then the
session does its own clone + opencode-for-this-repo init. So the snapshot saves
the OS + base-opencode boot, but **not** the session-specific warm state.

## The idea (what's NOT done yet)

Boot *everything* to a fully-ready state — opencode up **and** the workspace
prepared — **then** take the stateful snapshot, and **fork** new sessions from
that exact RAM image. Restore = opencode already live on a ready workspace; no
clone, no opencode init. This is a "forking" feature: comp warms a
representative session, platinum snapshots it, future sessions fork it (CoW).

The restore primitive already exists — platinum's restore-clone is a full-RAM
CoW fork. The new parts are (a) *what* we snapshot (a fully-warmed session, not a
generic base), (b) fork semantics, (c) invalidation.

## Sketch

1. comp (kortix) provisions a **warm seed** session: boot kortix-default, start
   opencode, clone the project repo, let opencode finish indexing/init — i.e.
   drive it to "ready."
2. platinum takes a **stateful snapshot** of that seed (rootfs + full memory →
   CAS chunks + memory-ranges, same machinery as templates/warm snapshots).
3. A new session **forks** the seed: CoW restore-clone (the ~1.7s path) → the
   guest comes up with opencode *already running on the ready workspace*. Layer
   per-session deltas on top: mem-replace envs, `git pull`/checkout to fast-
   forward the repo to the session's exact commit (cheap vs a full clone),
   re-point any per-session identifiers.

Net: session-start collapses toward the VM-restore floor (~1-2s) instead of
6s, because clone + opencode-init are paid **once** into the seed, not per
session.

## Constraints / open questions

- **Granularity.** Each session has a different repo, so a single global seed
  can't be fully prepared. The natural unit is **per-project** (or per-org base
  repo): one warm seed per project that its sessions fork; the per-session diff
  is just a `git` fast-forward + env swap. Decide the seed key (project id /
  content hash) and how many seeds to keep warm.
- **CPU family pinning.** A stateful snapshot carries vCPU state + the guest's
  booted CPUID; it can only be forked on a **CPU-compatible host** (same
  `hosts.family`, e.g. `intel-haswell-fr-par`). fr-par mixes Intel (h2) and AMD
  (h1), so a seed snapped on Intel must fork on Intel. Either pin forks to the
  seed's family (scheduler already supports a `family` arg) or build one seed per
  family. Cross-host fork uses the S3 CAS path (`PT_STOP_SNAP_S3`).
- **Staleness / invalidation.** A seed pins a repo commit + a runtime-layer
  version. Rebuild/refresh the seed when the project's base moves or the
  runtime-layer version bumps, else sessions fork stale state. Needs a TTL or a
  content-hash trigger like the template cache.
- **Per-session secrets.** Anything tenant-specific baked into the seed's RAM
  (tokens, env) must be scrubbed/replaced on fork — the mem-replace-env step
  already does this for the CF URL; extend it to the full per-session set.
- **opencode resumability.** Confirm opencode survives a CoW memory restore in a
  *usable* state (cf. the stop→resume freeze where the daemon's event loop
  didn't survive restore — see `project_kortix_platinum_validation_2026_06_06`).
  The freeze is the same CH device-resume family; this feature depends on it
  being solved (or on opencode being bounced post-fork).
- **Cost.** One warm seed per project × per family is real RAM/disk on hosts.
  Bounded by CAS dedup (seeds share base chunks) but the unique memory delta is
  per-seed.

## Relation to existing pieces

- Snapshot/CAS machinery: `project_snap_s3_cas`, `docs/templates.md`.
- Why generic warm spares were dropped (saturation): `project_ondemand_restore`.
- opencode-ready baking + the resume freeze: `project_warm_claim_opencode_ready`,
  `project_kortix_platinum_validation_2026_06_06`.
- Families / CPU compat: `hosts.family`, `migration.ts` cross-family refusal.
