# Sandbox runtimes — the pluggable-backend foundation

Today **every** Platinum sandbox is a Cloud Hypervisor microVM. This document
describes the foundation that lets us add other execution backends (WebAssembly
first, later isolates/containers) **without overhauling** the scheduler,
lifecycle, billing or API. It is a *type-level* foundation: the seams exist and
are pinned, but nothing non-microVM is implemented or wired yet.

## The model (why it's shaped this way)

Borrowed from [Rivet](https://rivet.dev)'s split between an addressable workload
and an interchangeable executor. Four layers, decoupled:

```
sandbox (identity)  →  runtime (kind)  →  backend (executor)  →  runner-on-host
  id, org, region        microvm           SandboxBackend impl     host-agent + CH
  volumes, state         wasm  (planned)   (none yet for wasm)     (future wasm runner)
```

- **Sandbox** — the addressable thing: id, org, region, volumes, billed usage,
  lifecycle state. Stable across stop/start and independent of *what* runs it.
- **Runtime** — the declared kind (`sandboxes.runtime`), with **capabilities**
  and a **resource model**. Single source of truth: `src/runtimes.ts`.
- **Backend** — the code that executes a runtime: provision/start/stop/destroy
  + a guest channel (exec/files/pty/ping). Contract: `src/backends.ts`.
- **Runner / host** — a host advertises which **runner kinds** it can run. The
  scheduler places a sandbox only where its runtime's runner kind is supported.

The split that keeps additions cheap: the **scheduler owns placement** (which
host), a **backend owns execution** (what to do once placed). A new backend
therefore touches the scheduler in exactly one spot — the `hostSupportsRuntime`
filter — and nothing else.

## What exists today

| Piece | Where | State |
|------|-------|-------|
| Runtime registry + capabilities + resource model | `src/runtimes.ts` | microvm `available`, wasm `planned` |
| Backend lifecycle contract (`SandboxBackend`, `GuestChannel`) | `src/backends.ts` | types only; `BACKENDS` registry empty |
| `sandboxes.runtime` column | `db/schema.ts` (migration 0003) | default `microvm` |
| Create-time validation + 501 gate | `api/sandboxes.ts` | unknown→400, planned→501 |
| `GET /v1/runtimes` (exposes the full registry incl. capabilities) | `server.ts` | live |
| Runner/host capability seam (`hostSupportsRuntime`, `hostRunnerKinds`) | `src/runtimes.ts` | **inert** — true for microVM on every host, not yet wired into `schedule()` |

The microVM backend is realized **implicitly** by the existing host-command
protocol (`sandbox.create/start/stop/resume/resize_boot/snapshot/delete`) and
the invm-agent vsock channel (`exec/files/pty/ping`). It is intentionally *not*
refactored to implement `SandboxBackend` — that refactor is only worth doing
when a second backend exists to share the interface.

## Capabilities & resource model

Lifecycle routes and the API should branch on **declared capabilities**, never
on `runtime === 'microvm'`. A runtime declares (see `RuntimeCapabilities`):
`exec, pty, files, snapshot, pauseResume, volumes, gpu, resize, customImage`.
e.g. `/snapshot` and `/resize` check `runtimeCapabilities(rt).snapshot/.resize`
before issuing a host command, so a backend that lacks them returns a clean
"not supported" instead of a hung command.

Resources (`ResourceModel`) say how a runtime meters: microVM = `vcpu` + `mib` +
persistent disk, billed `cpu/ram/storage`. WASM is *planned* as `cpu-ms` +
`pages`, no persistent disk, billed `cpu/ram/requests` — so `billing.ts` and the
scheduler's capacity math don't inherit microVM units for a new backend.

## How to add a runtime (the checklist)

Adding WASM later should be these steps and **no schema change** (the column
already carries the runtime):

1. **Registry** — fill the entry in `RUNTIMES` (capabilities, resource model,
   `runnerKind`) and flip `status` → `available`.
2. **Backend** — implement `SandboxBackend` for it and register it in
   `BACKENDS[runtime]` (`src/backends.ts`).
3. **Runner/host** — make hosts that can run it advertise the runner kind
   (host-agent heartbeat → `hosts.metadata.runnerKinds`).
4. **Scheduler** — have `schedule()` filter candidate hosts through
   `hostSupportsRuntime(host, runtime)` (the seam already exists).
5. **Lifecycle dispatch** — route create/start/stop/exec/… through
   `BACKENDS[sbx.runtime]` instead of the inline microVM calls, gating
   capability-specific routes (`/snapshot`, `/resize`, volume attach) on
   `runtimeCapabilities`.

Until step 1 flips a runtime to `available`, the create path returns **501** for
it — fail-closed, so an unimplemented runtime is never silently booted as a
microVM.

## What this foundation deliberately does NOT do

- No WASM (or any non-microVM) execution. `BACKENDS` is empty; the seams resolve
  to today's microVM-everywhere behaviour.
- No new schema/migration, no behaviour change, no scheduler wiring. The point
  is to pin the *shape* so the future addition is additive.
