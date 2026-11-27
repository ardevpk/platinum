---
icon: Database
title: Storage
description: Where sandbox disks, snapshots, templates and volumes live, on the host and in object storage.
---

A sandbox's disk lives on the host that runs it, as a reflink clone of its template. Templates and stopped sandboxes are also stored in object storage as deduplicated chunks, so another host can rebuild them.

## Lay out the data root

The host agent keeps everything under `DATA_ROOT` (default `/var/platinum/data`). It must be XFS with reflinks enabled.

| Path | Contents |
|---|---|
| `templates/<name>/rootfs.ext4` | A template's root filesystem |
| `templates/_kernel/` | The guest kernel and its modules |
| `vms/<sandbox id>/` | The sandbox's `rootfs.ext4`, sockets and logs, and `stop-snap/` when stopped |
| `snapshots/<sandbox id>/<snapshot id>/` | User snapshots |
| `cas-chunks/` | The local chunk cache |

## Build templates and clone disks

A template is a bootable ext4 image that contains the in-VM agent and `/sbin/pt-init`. The host builds it with `podman` under `pt-builds.slice`, apart from running VMs.

On create, the host clones the template:

```bash
cp --reflink=always templates/<name>/rootfs.ext4 vms/<sandbox id>/rootfs.ext4
```

The clone shares blocks with the template until the sandbox writes. Environment variables are written into the clone as `/etc/pt-env` before boot.

## Snapshots

| Kind | Made by | Contains | Where it lives |
|---|---|---|---|
| Stop snapshot | `stop` or `pause` | Guest memory, device state and the disk | `vms/<id>/stop-snap/`, plus object storage |
| User snapshot | `POST /v1/sandboxes/:id/snapshot` | The disk | `snapshots/<id>/<snapshot id>/` on the same host |

A stop snapshot is uploaded as chunk manifests, so the sandbox can resume on another host. A user snapshot reflinks the paused VM's disk, and restore, clone and fork boot from it. Snapshots are signed with `PT_SIG_PRIVATE_KEY` (Ed25519).

## Store chunks by content

Only the host agent talks to object storage for templates and snapshots, through one content-addressed store.

| Property | Value |
|---|---|
| Chunk size | Fixed 1 MiB |
| Address | SHA-256 of the raw bytes |
| Chunk key | `<prefix>/chunks/<sha[:2]>/<sha>` |
| Template manifest | `<prefix>/templates/<id>/manifest.json` |
| Parallel transfers | `PT_CAS_PARALLELISM` (default 64) |
| Compression | Off by default. `PT_CAS_COMPRESS=zstd` compresses new chunks. |
| Local cache | `DATA_ROOT/cas-chunks/` |

Identical bytes are stored once across templates, disks and memory images. A host reads each chunk from its local cache first.

The control plane deletes chunks that no live manifest references. It deletes nothing if any manifest cannot be read, and never deletes a chunk younger than 48 hours.

## Mount volumes

A volume outlives any sandbox. Its data lives in object storage as deduplicated chunks. The host attaches a mounted volume to the VM as an extra virtio-blk disk, and the in-VM agent mounts it. A commit uploads only the blocks that changed.

Sandbox snapshots and backups do not include volume data. Usage is in [Volumes](../../volumes.md).

## Know the guarantees

- Creating a sandbox copies no disk bytes on a reflink filesystem.
- User snapshots stay on one host. Use backups for recovery. See [Sandbox lifecycle](sandbox-lifecycle.md#archive-back-up-and-recover-from-host-loss).
- Without object storage, nothing leaves the host: no cross-host templates or resumes, no archives, backups or volumes.

See also: [Sandbox lifecycle](sandbox-lifecycle.md) · [Architecture overview](index.md)
