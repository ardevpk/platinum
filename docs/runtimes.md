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
{ "error": "unknown runtime 'bogus'", "known": ["microvm", "wasm"] }
```

A registered-but-`planned` runtime returns `501` — it is never silently booted as a microVM:

```json
{ "error": "runtime 'wasm' is registered but not yet supported", "code": "runtime_not_implemented" }
```

The `501` carries a stable `code` (`runtime_not_implemented`) — branch on that. The `400` returns only `error` and `known`.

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

## See also

- **[Sandboxes](/docs/sandboxes)** — `POST /v1/sandboxes` and lifecycle
- **[Exec and files](/docs/exec-files)** — the guest-facing API a backend fulfils
