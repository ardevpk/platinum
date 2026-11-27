---
icon: Server
title: Self-hosting
description: Run the Platinum control plane and your own sandbox hosts on machines you control.
---

Self-hosted Platinum runs the same API, SDKs and console on your own machines. Every sandbox is a micro-VM on a KVM host you enroll.

## How it fits together

| | Control plane | Sandbox host |
|---|---|---|
| Runs | Postgres, the API server, Caddy (TLS), and optionally an S3-compatible store and the web console | The host agent, Cloud Hypervisor, the edge proxy and your sandboxes |
| Installed with | Docker Compose, from `infra/compose` | The install command the control plane prints |
| Machine | Any `linux/amd64` machine with Docker | Ubuntu 24.04 on bare metal, x86_64 with `/dev/kvm` |
| Count | One | One or more |

For evaluation, both can run on one KVM machine. See [One machine](single-server.md). Object storage is optional for one host and needed for more. See [Object storage](object-storage.md).

## Set up

1. [Installation](installation.md): start the control plane.
2. [Sandbox hosts](sandbox-hosts.md): enroll a KVM machine.
3. [Console](console.md): create the first account and an API key.

## Reference

- [Hardware](hardware.md): what a sandbox host needs.
- [Configuration](configuration.md): the settings in `.env`.
- [Domains & TLS](domains-tls.md): HTTPS for the API, previews and the console.
- [Building templates](building-templates.md): the default template and your own.

## Operate

- [Upgrades](upgrades.md): new versions and rollback.
- [Backups](backups.md): what to keep and how to restore it.
- [Hardening](hardening.md): firewalls, sign-ups and secrets.
- [Troubleshooting](troubleshooting.md): match an error to its fix.
