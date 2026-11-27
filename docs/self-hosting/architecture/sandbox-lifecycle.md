---
icon: RefreshCw
title: Sandbox lifecycle
description: The states a sandbox moves through, and what the control plane and host do at each step.
---

A sandbox moves between states as the control plane queues commands and host agents report results. Stop keeps the disk and, when it can, the memory. Delete removes both.

## Read the states

| State | Meaning |
|---|---|
| `provisioning` | A create command is queued. The host has not reported yet. |
| `starting` | A start of a stopped sandbox is in flight. |
| `running` | The in-VM agent answered on vsock. |
| `stopping` | A stop or delete is in flight. |
| `stopped` | No VM process. The disk, and usually the memory, are saved. |
| `resuming` | A clone, fork or snapshot restore is booting. |
| `restoring` | The sandbox is being rebuilt from a backup. |
| `migrating` | The sandbox is moving to another host. |
| `archiving` | A stopped sandbox is uploading to object storage. |
| `archived` | The sandbox is stored only in object storage. |
| `unarchiving` | An archived sandbox is coming back to a host. |
| `failed-start` | A boot or restore failed. A sandbox that once ran can be started again. |
| `deleted` | A tombstone. The row stays until it is purged. |

There is no `paused` state. `POST /v1/sandboxes/:id/pause` is an alias for stop. The API enum also lists `pending`, `failed-provision` and `lost` for SDK compatibility, but they are never written.

## Create a sandbox

1. **Request.** `POST /v1/sandboxes` validates the body, the template and the organization's quotas.
2. **Placement.** One transaction picks a `ready` host with a recent heartbeat and headroom, reserves capacity, and inserts the sandbox and its `sandbox.create` command.
3. **Wake.** The control plane releases the host's open poll.
4. **Boot.** The host reflink-clones the template disk, creates the VM's TAP and launches `cloud-hypervisor`.
5. **Ready.** The host pings the in-VM agent and reports `running` with the sandbox's internal IP.

If the host never reports, the sandbox becomes `failed-start` and its capacity is released.

## Stop and start a sandbox

`POST /v1/sandboxes/:id/stop` pauses the VM, writes a memory snapshot into `stop-snap/`, stops the process and keeps the disk. When a memory snapshot is not possible, the host stops disk-only, and the next start cold-boots the disk.

`POST /v1/sandboxes/:id/start` (or `/resume`) restores the stop snapshot. Memory loads on demand, and processes continue where they stopped. If the original host is gone or full, the sandbox can start on another host from object storage.

Auto-stop stops a `running` sandbox after `auto_stop_minutes` with no activity. A preview URL request resumes a stopped sandbox unless it was created with `auto_resume: false`.

## Delete a sandbox

`DELETE /v1/sandboxes/:id` queues `sandbox.delete`. The host kills the VM and removes its TAP, firewall rules and files.

## Snapshot, clone and fork

| Call | Result |
|---|---|
| `POST /v1/sandboxes/:id/snapshot` | A disk snapshot on the same host. The VM pauses briefly. |
| `POST /v1/sandboxes/:id/restore` | The sandbox boots from one of its snapshots. |
| `POST /v1/sandboxes/:id/clone` | A new sandbox booted from a snapshot. |
| `POST /v1/sandboxes/:id/fork` | Snapshot plus clone in one call. |

What each snapshot holds is in [Storage](storage.md#snapshots).

## Archive, back up and recover from host loss

These need object storage.

| Call or event | Result |
|---|---|
| `POST /v1/sandboxes/:id/archive` | Uploads a stopped sandbox and frees its local disk. `auto_archive_days` does this automatically. |
| `POST /v1/sandboxes/:id/backup` | Takes a backup now. Running sandboxes are also backed up every `backup_interval_min` minutes. |
| `POST /v1/sandboxes/:id/restore-from-backup` | Cold-boots the backed-up disk on a new placement. Memory is not restored. |
| Host loss | A host silent for 5 minutes becomes `lost`. 10 minutes later, its running sandboxes with a backup are restored elsewhere. The rest become `failed-start`. |

## Let the reconciler converge

The leader runs an idempotent reconciler every 10 seconds. It marks silent hosts `lost`, fails unanswered commands, fails over sandboxes on lost hosts, and applies auto-stop, auto-archive and auto-delete. It marks a `running` sandbox `failed-start` when its guest stops answering.

When every host goes silent at once, the reconciler does nothing. That pattern points at the control plane's own database or network.

## Know the guarantees

- Placement, the sandbox row and its command commit together or not at all.
- A late completion from a host cannot bring a deleted sandbox back.
- A memory restore keeps processes and open files. A disk-only stop or a backup restore does not.

See also: [Storage](storage.md) · [Architecture overview](index.md)
