# DaytoNah — decomposition master doc

> **Purpose.** Step back from feature-shipping. Audit what we have, decide
> what's load-bearing, plan the fortress version. No code changes from
> this doc — read first, then we sequence the simplification.
>
> **Methodology.** Research → rediscover → decompose → identify essential
> vs accidental → propose target → sequence rewrite. We don't break what
> works; we shed what doesn't.
>
> Read order: this file → `01-inventory.md` → `02-essential-vs-accidental.md` → `03-target-architecture.md` → `04-simplification-plan.md`.

## TL;DR

DaytoNah is a Daytona / E2B / Modal-class sandbox cloud built in 1 week
on Scaleway bare metal: bun control plane (Postgres) + Go host-agent
running Cloud Hypervisor microVMs. **Every flow in the trial brief is
implemented and live on `api.mikroos.com`** — provisioning, templates,
fast-start (warm pool, ~80 ms warm claim), persistence, snapshots,
archive (S3), migration, scheduling, networking, control plane, full
SDK + dashboard.

What it isn't yet: a fortress. We grew to **~20 k LOC, 208 routes,
21 DB tables in 7 days**. ~40 % is load-bearing, ~30 % is plumbing
duplication, ~20 % is half-baked future-proofing (`session_commands`,
`token_revocations`, two-tier `cluster.ts`+`hosts.ts`+`admin.ts`), and
~10 % is dashboard sprawl. **No single bug — just accumulation.**

The trial bar is *production-ready*. We're functional. To be
production-ready we need: smaller surface, fewer concepts, faster
mental model, harder to misuse, easier to operate. **This is a
deliberate reduction round, not a feature round.**

## What I'm proposing

Three discrete passes, each ships independently:

1. **PASS A — DB & route consolidation** (~1 day)
   Drop dead tables, fold duplicates, collapse the 80-route
   `sandboxes.ts` into ~5 sub-files by concern. Schema change is
   straight `DROP TABLE` for never-written tables; route consolidation
   is pure file reorg.
   **Target delta:** −5 tables, −3 files, ~−400 LOC.

2. **PASS B — host-agent split** (~1 day)
   `hosts/host-agent/cmd/host-agent/main.go` is a 3,500-line single
   file with vmEntry, scheduler, virtiofs, gpu, ksm, ip-alloc,
   tap-reaper, ch-launcher, restoreVM, restoreClone, loadAndResume,
   stopVM, snapshotVM, recoverRunningVMs, watchCHExit all in one
   namespace. Split into `vm/`, `network/`, `storage/`, `cgroup/`,
   `runtime/`. No behavior change.
   **Target delta:** 1 file → 8-10 files, same total LOC, much
   easier to reason about + test.

3. **PASS C — state-machine reduction** (~2 days, more risk)
   12 sandbox states today (`provisioning, starting, running,
   stopping, stopped, pausing, paused, archiving, archived,
   unarchiving, deleted, failed-start`). Most are transient and
   collapse to one of 5 stable states. Pause/resume can fold into
   stop/start with a `keep_memory` flag. Archived can fold into
   stopped + `archive_location`.
   **Target delta:** 12 → 5 states, simpler reconciler, simpler UI,
   simpler SDK contract.

Combined: ~−1,200 LOC, −5 tables, −7 states, same functionality.

Then PASS D (later, separately): SDK + CLI polish so they cleanly
mirror the reduced API. Then PASS E: docs aligned with the reduced
shape.

## Why now

The trial brief evaluation criteria:

> Did you ship real infrastructure, not mocks? ✓
> Is the architecture compatible with bare metal and massive scale? ✓
> Are boot times and DX taken seriously? ✓ (warm claim ~80 ms)
> Is the system secure and operable? ⚠ partial — cgroup just landed, but
>   surface is huge and operators have 208 endpoints to learn
> Are failures, cleanup, and reconciliation handled? ✓
> Can this become a real company-scale cloud product? ⚠ today: yes if
>   one team owns it. To be handed to another team / scaled, surface
>   reduction is the next gate.

Concretely: the bar `BAR — Aim to complete the full cloud, ready to
go live. ... full ownership, deep thinking, and real shipping.` is
met functionally. The shipping part — making it operable + handoff-
able to a second engineer in one sitting — needs this reduction round.

## What I'm NOT proposing

- **Rewriting in a different stack.** Bun + Hono + Drizzle + postgres-js
  is fast, typesafe, and well-suited. Go for the host-agent is the right
  call (CH-side syscalls, vsock, cgroups).
- **Replacing the runtime.** Cloud Hypervisor is the right microVM. KSM
  + virtio-fs + snapshot/restore work and are competitive.
- **Throwing away features.** Every feature in the brief is implemented;
  this round keeps them all, only sheds duplication and accidental
  abstractions.
- **Touching the data plane** (CH boot, vsock, virtiofs) **before the
  control plane is reduced.** Data plane is hot and works. CP surface
  is where the accidental complexity lives.

## What you (Vukasin) need to decide before I touch any code

1. **Pause/resume as a first-class verb, or fold into stop/start?**
   Daytona has separate pause; E2B doesn't. Modal doesn't.
   *My recommendation:* fold. One less state, one less endpoint, one
   less SDK method. Users who want pause semantics pass
   `{keep_memory: true}` to `/stop`.
2. **Archive as a state, or as a storage decision?**
   Today: state=archived means "S3-offloaded, no host". I'd model it
   as state=stopped + archive_location: 's3://…'. The lifecycle stays
   identical; the user query changes from `WHERE state='archived'` to
   `WHERE archive_location IS NOT NULL`.
   *My recommendation:* fold. The lifecycle clarity wins.
3. **Webhooks, in or out of scope?**
   We have `webhooks` + `webhook_deliveries` + `webhookEmitter.ts` +
   retry loop. ~600 LOC. Used by approximately zero customers today.
   *My recommendation:* KEEP — competitive with Daytona/Modal, cheap
   to maintain now that it exists. But move it to a separate file
   tree so it doesn't bleed into the spawn handler.
4. **Git endpoints (10 routes in `git.ts`)?**
   Looks like an aspirational "clone a repo into a sandbox" feature.
   Not in the trial brief. Not used today.
   *My recommendation:* DELETE. We can add later if a customer
   actually asks.
5. **Cluster + hosts + admin (35 admin routes total across 3 files)?**
   We have three overlapping admin surfaces. Operator UX is hard
   because the same concept lives in 3 places.
   *My recommendation:* fold into one `admin.ts`, drop `cluster.ts`
   + most of `hosts.ts` (which is partly internal-host-API and
   partly admin).

## Sequencing principle

Each pass MUST be:
1. Shippable independently (no half-merged states).
2. Behavior-preserving (e2e-30.sh stays at 28/30 throughout).
3. Followed by a re-measure (LOC + routes + table count) so the
   reduction is tangible, not hand-waved.
4. Followed by a brief Vukasin sign-off before the next pass.

## Files in this folder

- `00-master.md` — this file
- `01-inventory.md` — exhaustive measurement of current state
- `02-essential-vs-accidental.md` — line-item: keep vs drop vs collapse
- `03-target-architecture.md` — the fortress, drawn explicitly
- `04-simplification-plan.md` — concrete actionable steps with LOC deltas

See you in `01-inventory.md`.
