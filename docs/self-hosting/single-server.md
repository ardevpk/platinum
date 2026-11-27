---
icon: Box
title: One machine
description: Run the control plane and a sandbox host on the same KVM machine.
---

One KVM machine can run the control plane and a sandbox host side by side. Use it for evaluation, development, or a single-team install. It holds one host.

## Check what you need

| Need | Detail |
|---|---|
| A machine | Ubuntu 24.04, x86_64, with `/dev/kvm`. See [Hardware](hardware.md). |
| Docker | Docker Engine with Compose 2.24.4 or newer |
| DNS | Your API hostname. See [Domains & TLS](domains-tls.md). |
| Free ports | `:80`, `:443`, `:8080` and `:18048` |
| Free subnets | `172.31.250.0/24` (Compose) and `10.42.0.0/16` (sandboxes) |

## What changes

The override file `infra/compose/docker-compose.single-server.yml` covers the differences.

| | Separate machines | One machine |
|---|---|---|
| Edge proxy port | `:80` | `:8080` (`PT_EDGE_PORT`), because Caddy holds `:80` |
| Server connects from | `PT_PRIVATE_IP` | Its container address, `172.31.250.10` |
| Postgres | Published on `PT_PRIVATE_IP` | Published on `127.0.0.1` only |
| Bundled object store | Published on `PT_PRIVATE_IP` | Not published. Reached at `172.31.250.9:9000`. |

If `172.31.250.0/24` is in use, change the subnet and both addresses in the override file.

## 1. Start the control plane

Follow [Installation](installation.md) up to `setup.sh`. Turn the override on before you start the stack.

```bash
cd platinum/infra/compose
./setup.sh --domain api.example.com --email you@example.com --version X.Y.Z
echo 'COMPOSE_FILE=docker-compose.yml:docker-compose.single-server.yml' >> .env
docker compose up -d
```

When you build from source, run `./setup.sh --build` once more after the `echo`, then `docker compose up -d --build`.

Create the bucket as in [Installation](installation.md#create-the-bucket).

## 2. Install the host on the same machine

Mint an install command as in [Sandbox hosts](sandbox-hosts.md#mint-an-install-command) and run it as root on this machine. The installer reboots. Compose restarts the control plane afterwards.

## 3. Check the wiring

```bash
# the edge proxy listens on 8080, and Caddy on 80 and 443
sudo ss -ltnp | grep -E ':(80|443|8080|18048) '
grep EDGE_PORT /etc/platinum/edge-proxy.env           # EDGE_PORT=8080
sudo nft list chain inet platinum_filter vsock_rpc    # ip saddr 172.31.250.10 accept
```

Wait for the host to report `ready` (see [Sandbox hosts](sandbox-hosts.md#check-the-host-is-ready)), then create a sandbox.
