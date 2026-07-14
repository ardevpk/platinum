---
icon: Code
title: Runtimes
description: What a sandbox runs on today, and the pluggable-backend seams.
---

Every Platinum sandbox today runs as a hardware-isolated Cloud Hypervisor microVM. The runtime registry is the type-level foundation for other execution backends (WebAssembly first) — the seams exist and are pinned, but nothing non-microVM is implemented.

## Choose a runtime at create time

`runtime` is an optional string field on `POST /v1/sandboxes` (1–32 chars). Omit it and you get `microvm`, the default and only bootable runtime. Neither SDK types the field or has a runtimes method — use the raw-request escape hatch:

```ts
await client.request("POST", "/v1/sandboxes", { runtime: "microvm" });
```

```python
client.request("POST", "/v1/sandboxes", json={"runtime": "microvm"})
```

```bash
curl -X POST $PT_API_URL/v1/sandboxes \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{ "runtime": "microvm" }'
```

Validation is fail-closed. An unknown runtime returns `400` with the registered keys:

```json
{ "error": "unknown runtime 'bogus'", "known": ["microvm", "wasm"], "code": "bad_request" }
```

A registered-but-`planned` runtime returns `501` — it is never silently booted as a microVM:

```json
{ "error": "runtime 'wasm' is registered but not yet supported", "code": "runtime_not_implemented" }
```

Branch on `code`, not the error string.

## List runtimes

`GET /v1/runtimes` returns the full registry, capabilities included. Requires a Bearer token.

```ts
const { runtimes } = await client.request("GET", "/v1/runtimes");
```

```python
runtimes = client.request("GET", "/v1/runtimes")["runtimes"]
```

```bash
curl -H "Authorization: Bearer $PT_TOKEN" $PT_API_URL/v1/runtimes
```

```jsonc
{
  "runtimes": [
    {
      "key": "microvm",
      "label": "Cloud Hypervisor microVM",
      "status": "available",                 // available | planned | experimental
      "isDefault": true,
      "description": "Full Linux microVM (firecracker-class). The default and only implemented runtime.",
      "runnerKind": "microvm",
      "isolation": "kvm-microvm",
      "resources": {
        "cpuUnit": "vcpu",                   // vcpu | cpu-ms | none
        "memoryUnit": "mib",                 // mib | pages | none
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

`gpu: true` is a real declared capability of the microVM runtime. Legal `isolation` values: `kvm-microvm`, `wasm-sandbox`, `v8-isolate`, `oci-container`. Legal `runnerKind` values: `microvm`, `wasm`, `isolate`, `container`.

## The model

```
sandbox (identity)  →  runtime (kind)  →  backend (executor)  →  runner-on-host
  id, org, region        microvm           SandboxBackend impl     host-agent
  volumes, state         wasm  (planned)   (none yet for wasm)     (future wasm runner)
```

- **Sandbox** — the addressable thing: id, org, region, volumes, lifecycle state. Stable regardless of what runs it.
- **Runtime** — the declared kind, with capabilities and a resource model. Source of truth: `src/runtimes.ts`.
- **Backend** — the executor contract (`SandboxBackend` in `src/backends.ts`): provision/start/stop/destroy plus a `GuestChannel` with `exec`, `ping`, `readFile`, `writeFile`. The `BACKENDS` registry is deliberately empty — microVM execution still goes through the existing host-command protocol, not a backend implementation.
- **Runner / host** — a host advertises the runner kinds it can execute via `hosts.metadata.runnerKinds` (absent → `['microvm']`).

Three seams are declared but not yet wired:

- `hostSupportsRuntime` is **not** consulted by `schedule()` — placement is not runtime-aware.
- `/snapshot` and `/resize` do not gate on declared capabilities.
- Flipping a runtime to `available` without hosts advertising its runner kind would strand every create — wire the scheduler filter first.

Adding a runtime needs no schema change: `sandboxes.runtime` already carries the kind (default `microvm`). The steps are: fill the `RUNTIMES` entry and flip `status`, implement and register a `SandboxBackend`, have capable hosts advertise the runner kind, filter placement through `hostSupportsRuntime`, and gate capability-specific routes on `runtimeCapabilities`. Until the status flips, create returns `501`.

## See also

- **[Sandboxes](sandboxes.md)** — `POST /v1/sandboxes` and lifecycle
- **[Exec and files](exec-files.md)** — the guest-facing API a backend fulfils
