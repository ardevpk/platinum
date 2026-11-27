---
icon: LayoutGrid
title: Architecture overview
description: How the control plane, host agents, guest agents and edge proxies fit together.
---

Platinum runs every sandbox as its own Cloud Hypervisor micro-VM on stock KVM. The control plane decides what runs where, a host agent on each machine makes it happen, and an agent inside each VM runs your commands.

## See what runs where

```mermaid
flowchart TB
  clients["Clients<br/>SDKs · CLI · MCP · dashboard"]
  subgraph cp["Control plane"]
    api["API server<br/>(apps/api)"]
    pg[("Postgres<br/>state + command queue")]
    api --- pg
  end
  subgraph host["Sandbox host × N"]
    agent["Host agent<br/>(hosts/host-agent)"]
    edge["Edge proxy<br/>(apps/edge)"]
    vm1["Micro-VM<br/>in-VM agent on vsock"]
    vm2["Micro-VM<br/>in-VM agent on vsock"]
    agent -- "launches, talks over vsock" --> vm1
    agent --> vm2
    edge -- "preview traffic" --> vm1
  end
  s3[("S3-compatible<br/>object storage")]
  clients -- "HTTPS" --> api
  agent -- "long-polls for commands" --> api
  api -- "exec and files, :18048 TLS" --> agent
  edge -- "route lookups" --> pg
  agent -- "chunks, snapshots, volumes" --> s3
```

| Component | Role |
|---|---|
| **Control plane** | Serves the API and owns all state in Postgres. Never launches a VM. |
| **Host agent** | Pulls work from the control plane and launches one Cloud Hypervisor process per sandbox. |
| **In-VM agent** | Runs inside every VM. Listens on vsock, never on TCP. |
| **Edge proxy** | Turns a preview URL into a connection to a port inside a VM. |
| **Object storage** | Lets templates, stopped sandboxes, backups and volumes move between hosts. |

Each one is covered in [Components](components.md).

## Use Postgres as the queue

There is no message broker. Every change to a sandbox is a row in the `host_commands` table.

- **Hosts pull work.** Each host agent long-polls the control plane. A new command releases that host's open poll at once.
- **At-least-once delivery.** A command not acknowledged within 3 seconds is handed out again.
- **Heartbeats.** Each host reports its capacity and sandboxes every 5 seconds. A host silent for 5 minutes is marked `lost`.
- **Reconciler.** Every 10 seconds it repairs drift between Postgres and what hosts report.
- **Leader lease.** Loops that must run once, like the reconciler, run on one control-plane process.

## Know the guarantees

- Each sandbox has its own kernel in its own VMM process. There is no shared-kernel container mode.
- The control plane never needs `/dev/kvm`.
- Nothing on the bridge or the internet can reach exec or files.
- A control-plane restart loses no queued work. Commands are rows, and hosts keep polling.
- Restarting the host agent does not stop running VMs.

See also: [Sandbox lifecycle](sandbox-lifecycle.md) · [Networking](networking.md) · [Storage](storage.md) · [Security model](security.md)
