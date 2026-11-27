---
icon: ServerCog
title: Sandbox hosts
description: Enroll a KVM machine with a one-time install command, then check it is ready.
---

A sandbox host runs your sandboxes as micro-VMs. Enroll one with a one-time install command from the control plane, and repeat it for each extra host.

## Check what you need

| Need | Detail |
|---|---|
| A machine | Ubuntu 24.04 on bare metal, with `/dev/kvm`. See [Hardware](hardware.md). |
| Root | The installer runs as root and reboots the machine at the end. |
| A control plane | Running and reachable from this machine. See [Installation](installation.md). |
| Free ports | `:80` (edge proxy) and `:18048` (control channel). See [Hardening](hardening.md#firewall-every-machine). |
| Outbound internet | Working DNS, and access to GitHub, crates.io and container registries. |

## Mint an install command

Minting needs the `ADMIN_TOKEN` from `.env`. A host joins the region you name: `eu-west` or `us-east` by default.

```bash
# on the control plane, in platinum/infra/compose
ADMIN_TOKEN=$(grep '^ADMIN_TOKEN=' .env | cut -d= -f2)
curl -s -X POST https://api.example.com/v1/admin/hosts/bootstrap-tokens \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"label":"host-1","region":"eu-west"}'
```

| Field | Default | Meaning |
|---|---|---|
| `label` | none | Free text, shown when you list tokens. |
| `region` | none | The region the host joins. Required. |
| `zone` | the region | The zone within the region. |
| `ttl_seconds` | `86400` | Token lifetime, from 60 seconds to 7 days. |

The response carries `install_command`. The plaintext token appears only in this response. To add regions, see [Configuration](configuration.md#change-runtime-settings).

## Run the installer

Run the printed `install_command` on the new machine as a user with sudo. It already includes `sudo bash`.

```bash
# on the sandbox host
curl -fsSL -H 'Authorization: Bearer htok_…' https://api.example.com/install.sh \
  | sudo bash -s -- htok_… https://api.example.com eu-west eu-west
```

The arguments after the token are the API URL, region and zone. If the control plane reaches this host on a private address, append it as a fifth argument.

The installer sets up the host agent, Cloud Hypervisor, the `pt-br0` bridge, the edge proxy and the `:18048` control channel. It logs to `/var/log/platinum-install.log` and reboots when done. Set `PT_INSTALL_REBOOT=0` to reboot yourself.

## Check the host is ready

After the reboot the host agent registers, runs a self-test, and moves from `verifying` to `ready`.

```bash
# on the sandbox host
sudo journalctl -u platinum-host-agent -b | grep -E 'registered as|self-test'
# [host-agent] registered as host_…
# [host-agent] self-test passed (…) → state=ready
```

```bash
# on the control plane
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" https://api.example.com/v1/admin/hosts
```

Each host has a `state` and `hb_age_s`, the seconds since its last heartbeat. A host gets sandboxes once it is `ready`.

## Reboot a host

A reboot stops every micro-VM on the host. Afterwards its `running` sandboxes become `failed-start`, with their disks kept and their memory gone.

[Drain the host](upgrades.md#roll-each-sandbox-host) first when you can. Otherwise call `POST /v1/sandboxes/<id>/start` on each `failed-start` sandbox.

## Manage install tokens

| Action | Request |
|---|---|
| Create | `POST /v1/admin/hosts/bootstrap-tokens` |
| List the last 100 | `GET /v1/admin/hosts/bootstrap-tokens` |
| Revoke | `DELETE /v1/admin/hosts/bootstrap-tokens/<id>` |

## Remove a host

1. Drain it: `POST /v1/admin/hosts/<id>/drain`. Add `{"dry_run":true}` to preview, or `{"mode":"now"}` to stop running sandboxes too.
2. Delete it: `DELETE /v1/admin/hosts/<id>`. It returns `409` while something still depends on the host.
3. On the host, stop the services:

```bash
sudo systemctl disable --now platinum-host-agent platinum-edge-proxy platinum-edge-env-sync
```

## Re-enroll a host

To reinstall a host or move it to another control plane, mint a new install command and run it. Nothing needs removing first.

After the reboot, check that the control plane trusts the host's certificate:

```bash
# on the sandbox host
sudo journalctl -u platinum-host-agent -b | grep 'vsock cert'
# [host-agent] vsock cert republished to CP — trusted
```

If the control plane logs `[host-health] CP->…:18048 probe failed: self signed certificate`, make a fresh certificate and restart the agent:

```bash
# on the sandbox host
sudo rm /etc/platinum/tls/host-vsock.crt /etc/platinum/tls/host-vsock.key
sudo bash -c 'set -a; . /etc/platinum/host.env; set +a
  PT_VSOCK_RPC_TOKEN=$PT_VSOCK_RPC_TOKEN PT_CP_IP=<control-plane-ip> \
  bash /opt/platinum/infra/scripts/setup-vsock-rpc.sh'
sudo systemctl restart platinum-host-agent
```

## Add more hosts

Mint a new command for each machine. Connect [object storage](object-storage.md) before the second host. Without it, a template exists only on the host that built it.
