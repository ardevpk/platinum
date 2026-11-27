---
icon: Cpu
title: Hardware
description: What a sandbox host needs, how to check a machine, and how the installer uses its disks.
---

A sandbox host needs an x86_64 CPU with `/dev/kvm`. The control plane needs none of this. It runs in Docker on any `linux/amd64` machine.

## Check the requirements

| | Requirement |
|---|---|
| CPU | x86_64 with Intel VT-x or AMD-V, exposed as `/dev/kvm` |
| OS | Ubuntu 24.04 |
| Where | Bare metal. Nested virtualization is for evaluation only. Containers, macOS and WSL2 do not work. |
| Network | `10.42.0.0/16` unused on your network. Sandboxes live there. |
| Access | An out-of-band console, since the installer changes boot parameters and reboots. |

## Check a machine before installing

```bash
grep -cwE 'vmx|svm' /proc/cpuinfo   # any number above 0
ls -l /dev/kvm                      # the device exists
nproc; free -g; df -h /
```

A `0` on the first line means the CPU lacks virtualization, it is off in firmware, or a VM hides it. On bare metal, turn on VT-x or AMD SVM in the firmware and reboot.

## Know what the installer changes

| Change | Effect |
|---|---|
| Boot parameters | SMT off (`nosmt`), `lockdown=integrity`, IOMMU on. Count physical cores, not threads. |
| Huge pages | Reserves 8 GB of RAM as 2 MB pages. |
| Data directory | `/var/platinum/data` on XFS with `reflink=1`. |
| Firewall | An nftables ruleset in `/etc/nftables.conf`. See [Hardening](hardening.md). |
| Reboot | Once, at the end. |

## Plan the disk layout

The installer puts `/var/platinum/data` on the first of these it finds:

1. A volume labelled `pt-data`.
2. A RAID0 of every free NVMe partition over 100 GiB.
3. An XFS loop file on the root filesystem.

For the best I/O, install the OS on a small partition and leave the rest of each drive free.

## Plan capacity

| Rule | Default | Setting |
|---|---|---|
| vCPUs offered per CPU thread | 5 | `PT_CPU_OVERCOMMIT` in the host's `/etc/platinum/host.env`. `1` turns it off. |
| Share of host RAM sandboxes may be allocated | 0.8 | `overcommit.ram_alloc_ratio` |
| No new sandboxes above this CPU use | 85% | `overcommit.host_cpu_refuse_pct` |
| No new sandboxes above this memory use | 90% | `overcommit.host_ram_refuse_pct` |

RAM usually decides how many sandboxes fit. The `overcommit.*` keys are [runtime settings](configuration.md#change-runtime-settings).

## Buy identical machines

Moving a sandbox between hosts needs a compatible CPU and the same guest kernel. Identical machines keep every host a valid target.
