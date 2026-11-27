---
icon: Boxes
title: Components
description: The four binaries that make up Platinum, what each one owns, and where it runs.
---

Platinum is four binaries plus Postgres and an S3-compatible bucket. Only the control plane talks to clients. Only the host agent touches KVM.

| Component | Path | Stack | Runs on | Service |
|---|---|---|---|---|
| Control plane | `apps/api` | TypeScript, Bun, Hono, Drizzle | Control-plane machine | `platinum-control-plane` |
| Host agent | `hosts/host-agent` | Go | Each sandbox host | `platinum-host-agent` |
| In-VM agent | `hosts/invm-agent` | Go, static binary | Inside each VM | None. PID 1 in the guest. |
| Edge proxy | `apps/edge` | Bun | Each sandbox host | `platinum-edge-proxy` |

## Control plane

The control plane serves the public API under `/v1/*` and owns all state. It places sandboxes by capacity, region and host health, queues commands for hosts, and makes exec and file calls into guests. A leader process runs drift repair, auto-stop, auto-archive and auto-delete.

It never launches a VM, so it runs on a machine without `/dev/kvm`. Its listener sets `SO_REUSEPORT`, so a deploy does not drop requests.

## Host agent

The host agent runs as root, with its settings in `/etc/platinum/host.env`.

- **Registration.** It trades a one-time `htok_` bootstrap token for a host API key.
- **Commands.** It long-polls the control plane, runs each command and reports the result.
- **VMs.** It clones the template disk, creates the VM's TAP device and launches `cloud-hypervisor` in its own scope under `pt-vms.slice`.
- **Templates.** It builds template images with `podman` and chunks them into object storage.
- **Network.** It installs each sandbox's isolation and egress rules and runs the egress proxy.
- **RPC proxy.** When `PT_VSOCK_RPC_LISTEN` is set, it serves port `18048` and forwards control-plane calls to a VM's vsock socket.

The installer runs Cloud Hypervisor as the unprivileged `platinum-vmm` user, with every capability dropped. Restarting the host agent leaves VMs running, and the agent re-adopts them.

## In-VM agent

The in-VM agent is a static Go binary baked into every template. It runs as PID 1, or is started by `/sbin/pt-init`.

On boot it configures `eth0` from kernel arguments, with no DHCP. It listens on `AF_VSOCK` port `18047` and opens no TCP listener. Each message is a 4-byte big-endian length followed by a JSON body. It handles commands, PTY sessions, managed processes, files, volume mounts and snapshot preparation.

## Edge proxy

The edge proxy serves preview URLs. It runs on each sandbox host, because a VM's bridge address is reachable only from its own host.

It runs as user `platinum` with only `CAP_NET_BIND_SERVICE`, on port `80` (`EDGE_PORT`). For each request it checks the preview token, looks up the sandbox in Postgres and forwards HTTP or WebSocket traffic.

A request for a stopped sandbox resumes it and waits up to `AUTO_RESUME_MS` (default 30000). Sandboxes created with `auto_resume: false` stay stopped.

## Postgres and object storage

Postgres holds organizations, keys, sandboxes, templates, hosts, the command queue, leases and the audit log. Each edge proxy also reads routes from it.

Object storage is any S3-compatible bucket, set with `PT_S3_*` on the control plane and every host. See [Storage](storage.md).

See also: [Architecture overview](index.md) · [Networking](networking.md) · [Security model](security.md)
