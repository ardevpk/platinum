---
title: Runtimes
description: What a sandbox runs on today, and the pluggable-backend design.
---

Today **every** Platinum sandbox is a Cloud Hypervisor microVM. This document
describes the foundation that lets us add other execution backends (WebAssembly
first, later isolates/containers) **without overhauling** the scheduler,
lifecycle, billing or API. It is a *type-level* foundation: the seams exist and
are pinned, but nothing non-microVM is implemented or wired yet.

## Choosing a runtime at create time

`runtime` is an optional string field on `POST /v1/sandboxes` (1–32 chars).
Omit it and you get `microvm` — the default and only bootable runtime.

```bash
POST /v1/sandboxes
Content-Type: application/json

{ "runtime": "microvm" }
```

The create path validates the field fail-closed:

- **Unknown runtime → 400.** The body lists the registered keys so an SDK can
  recover:

  ```json
  { "error": "unknown runtime 'bogus'", "known": ["microvm", "wasm"], "code": "bad_request" }
  ```

- **Registered but not implemented → 501.** A `planned` runtime is never
  silently booted as a microVM:

  ```json
  { "error": "runtime 'wasm' is registered but not yet supported", "code": "runtime_not_implemented" }
  ```

Branch on `code` (`bad_request` / `runtime_not_implemented`), not on the error
string.

## Discovering runtimes: `GET /v1/runtimes`

Returns the full registry, capabilities included. Requires a Bearer token like
every other API route — unauthenticated requests get **401** (see
[auth.md](auth.md)).

```bash
GET /v1/runtimes
Authorization: Bearer $TOKEN
```

The body is a wrapper object, not a bare array:

```jsonc
{
  "runtimes": [
    {
      "key": "microvm",
      "label": "Cloud Hypervisor microVM",
      "status": "available",
      "isDefault": true,
      "description": "Full Linux microVM (firecracker-class). The default and only implemented runtime.",
      "runnerKind": "microvm",
      "isolation": "kvm-microvm",
      "resources": {
        "cpuUnit": "vcpu",
        "memoryUnit": "mib",
        "hasPersistentDisk": true,
        "billed": ["cpu", "ram", "storage"]
      },
      "capabilities": {
        "exec": true, "pty": true, "files": true, "snapshot": true,
        "pauseResume": true, "volumes": true, "gpu": true, "resize": true,
        "customImage": true
      }
    },
    { "key": "wasm", "status": "planned", /* … same shape … */ }
  ]
}
```

## The model (why it's shaped this way)

An addressable workload split from an interchangeable executor. Four layers,
decoupled:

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
  + a guest channel (exec/files/pty/ping — see [exec-files.md](exec-files.md)
  for the guest-facing API). Contract: `src/backends.ts`.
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

MicroVM execution still goes through the existing host-command protocol
(`sandbox.create/start/stop/resume/resize_boot/snapshot/delete`) and the
invm-agent vsock channel, not a `SandboxBackend` implementation.

## Capabilities & resource model

A runtime declares (see `RuntimeCapabilities`): `exec, pty, files, snapshot,
pauseResume, volumes, gpu, resize, customImage`. The intent is for lifecycle
routes to branch on these declared capabilities instead of on
`runtime === 'microvm'`. **Today no route does** — `/snapshot` and `/resize`
do not consult `runtimeCapabilities`; wiring that gate is step 5 of the
checklist below.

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
   `BACKENDS[sbx.runtime]` instead of the inline microVM calls, and gate
   capability-specific routes (`/snapshot`, `/resize`, volume attach) on
   `runtimeCapabilities(rt)` so a backend that lacks a capability returns a
   clean "not supported" instead of a hung host command.

Until step 1 flips a runtime to `available`, the create path returns **501** for
it — fail-closed, so an unimplemented runtime is never silently booted as a
microVM.
