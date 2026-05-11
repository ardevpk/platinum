# DaytoNah

Sandbox cloud (Daytona/E2B/Modal-class) on Scaleway bare metal with Cloud Hypervisor microVMs.

**Status:** MVP working. POST/GET/exec/DELETE sandboxes end-to-end. Boot time ~1-2s. Real Linux VM, real vsock control channel, real exec'd commands returning real output.

## Quick start (existing host already provisioned at 51.159.202.231)

```bash
# E2E test
DNAH_API_URL=http://51.159.202.231:3000 \
DNAH_TOKEN=dev_admin_token_change_me \
bash verify/e2e.sh

# Mini admin panel
open http://51.159.202.231:3000/_admin/
# Token prompt: dev_admin_token_change_me
```

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│  Bare metal host (Scaleway EM-B130E-NVMe-64G)               │
│                                                              │
│  ┌─────────────────┐    ┌──────────────────┐               │
│  │ Postgres        │    │ Control plane    │               │
│  │ daytonah DB     │←───│ (Bun + Hono)     │  :3000        │
│  └─────────────────┘    │                   │               │
│                         │ /v1/sandboxes     │               │
│                         │ /v1/templates     │               │
│                         │ /internal/admin/* │               │
│                         │ /_admin (htmx UI) │               │
│                         └────────┬──────────┘               │
│                                  │ host_commands queue      │
│                                  ▼                          │
│                         ┌────────────────┐                  │
│                         │ Host agent     │                  │
│                         │ (Go)           │                  │
│                         │ polls + spawns │                  │
│                         └────┬───────────┘                  │
│                              │ exec() Cloud Hypervisor      │
│                              ▼                              │
│         ┌────────────────────────────────────────┐         │
│         │ Cloud Hypervisor microVM               │         │
│         │  • vmlinux + ext4 rootfs (Alpine)      │         │
│         │  • PID 1 = /sbin/dnah-init             │         │
│         │     loads vsock modules                │         │
│         │     execs in-VM agent (Go, ~2 MB)      │         │
│         │  • vsock CID, port 8000                │         │
│         └────────────────────────────────────────┘         │
│            ↑                                                │
│            │ unix-socket-bridged vsock                      │
│            │ ("CONNECT 8000\n" then JSON over framing)      │
│            │                                                │
│         host-agent ←→ guest-agent: ping, exec, ...         │
└─────────────────────────────────────────────────────────────┘
```

Storage: XFS+reflink loop file at /var/dnah/data, holding template rootfs +
per-VM cloned overlays (sub-second clone via `cp --reflink=auto` on XFS).

## Repo layout

| Dir | What |
|---|---|
| `research/` | 15 deep-research files (~100k words) — every architectural decision sourced |
| `BUILD.md` | The day-by-day build playbook |
| `infra/` | Host bootstrap scripts, systemd units, CH installer, kernel/rootfs builders |
| `control-plane/` | Bun + Hono + Drizzle + Postgres API |
| `host-agent/` | Go agent that registers, polls commands, runs CH VMs |
| `invm-agent/` | Go in-VM agent (PID 1, vsock-listening, exec server) |
| `mini-panel/` | Single-file htmx admin UI served at `/_admin/` |
| `verify/` | E2E + smoke test scripts |

## What works (MVP shipped today)

- ✅ Host hardened (SMT off, KSPP sysctls, lockdown, XFS+reflink, hugepages)
- ✅ Cloud Hypervisor v51.1 + minimal vmlinux + Alpine rootfs
- ✅ In-VM agent: 2 MB Go binary, vsock listener, exec server
- ✅ Host agent: registers with control plane, polls commands, drives CH
- ✅ Postgres state: orgs, hosts, templates, sandboxes, host_commands, audit, billing
- ✅ Control plane: `POST /v1/sandboxes`, `GET`, `POST /:id/exec`, `DELETE`
- ✅ Mini admin panel at `/_admin/` (Hosts, Sandboxes, Templates, Commands, Audit)
- ✅ E2E test: create → running → exec → delete in ~10 seconds
- ✅ Boot time: ~1-2 seconds end-to-end
- ✅ Tenant capacity tracking and release on delete
- ✅ Both services running under systemd (auto-restart on failure)

## What's next (BUILD.md §5-§11)

- UFFD lazy resume + memfile CAS (the differentiator wager)
- CubeVS BPF networking lift
- Snapshot / restore / clone API
- Persistent volumes
- Edge proxy + public HTTPS endpoints + HMAC tokens
- E2B-SDK-compatible API surface
- Full React dashboard
- CLI + TS/Python SDKs

## Operations

```bash
# Status
ssh daytonah-host-01 "sudo systemctl status daytonah-control-plane daytonah-host-agent"

# Logs
ssh daytonah-host-01 "sudo journalctl -u daytonah-control-plane -f"
ssh daytonah-host-01 "sudo journalctl -u daytonah-host-agent -f"

# DB
ssh daytonah-host-01 "PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah"

# Mini panel
open http://51.159.202.231:3000/_admin/

# Restart everything
ssh daytonah-host-01 "sudo systemctl restart daytonah-control-plane daytonah-host-agent"
```

## License posture

- Apache 2.0 attribution preserved for any lifted upstream code (CubeSandbox, Cloud Hypervisor, Firecracker references documented in research files).
- DaytoNah-original code: TBD (likely proprietary with selective OSS releases).
