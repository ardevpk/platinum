---
icon: Download
title: Installation
description: Start the control plane on one Linux machine with Docker Compose and prebuilt images.
---

The control plane runs on one Linux machine from prebuilt images: Postgres, migrations, the API server and Caddy for TLS.

## Check what you need

| Need | Detail |
|---|---|
| A Linux machine | `linux/amd64`, with Docker Engine and the Compose plugin. The one-command install adds them. |
| A DNS name for the API | An `A` record such as `api.example.com` pointing at this machine |
| Open ports | 80 and 443, for the API and the Let's Encrypt HTTP-01 challenge |
| A private address | The address your sandbox hosts reach this machine on (VPC, VPN or tailnet) |

## Install with one command

On a fresh Ubuntu machine, as a user with `sudo`:

```bash
curl -fsSL https://raw.githubusercontent.com/kortix-ai/platinum/main/infra/compose/install.sh \
  | bash -s -- --domain api.example.com --email you@example.com
```

It installs Docker if needed, checks out the repository in `/opt/platinum` and starts the stack. It creates the bucket, your account and an API key, then prints the command that enrolls a sandbox host.

It passes `--domain`, `--email`, `--private-ip`, `--sbx-domain`, `--console-domain`, `--no-s3`, `--build` and `--source-version` to [`setup.sh`](#write-the-settings). `--domain` and `--email` are required on the first run, and `--email` is also your account. Its own flags:

| Flag | Effect |
|---|---|
| `--version` | `X.Y.Z`, `edge` or `sha-<12 hex>`. Defaults to the installed version, else the latest release. |
| `--region` | The region the printed host command joins. Default `eu-west`. |
| `--dir` | Where the repository goes. Default `/opt/platinum`. |
| `--yes` | Install Docker and packages without asking. |

The password and API key are printed once and kept in `infra/compose/admin.env`. Re-run the command at any time: it keeps every secret and mints a fresh host command. Pass a newer `--version` to upgrade.

Your account becomes platform admin once its address is verified, which needs [email sending](configuration.md#send-email).

### Before you enroll a host

When the control plane and your hosts are not on a private network:

1. [Firewall the shared ports](#firewall-the-shared-ports).
2. Set the control plane's address as each host's trusted edge peer in `infra/compose/.env`, then run `docker compose up -d`. See [Gate each host's edge proxy](hardening.md#gate-each-hosts-edge-proxy).

```bash
EDGE_TRUSTED_PEERS=<control-plane-ip>
```

The sections below are the same install done by hand.

## Pick a version

Both images, `ghcr.io/kortix-ai/platinum-api` and `ghcr.io/kortix-ai/platinum-web`, always run at the same tag.

| Tag | Moves? | Use |
|---|---|---|
| `X.Y.Z` | Never | Production: pin one |
| `latest` | To each new release | Trying the newest release |
| `edge` | To every `main` commit | Following development |
| `sha-<12 hex>` | Never | One exact `main` commit |

## Write the settings

`setup.sh` writes `.env` with mode 600 and generates every secret.

```bash
git clone https://github.com/kortix-ai/platinum.git
cd platinum/infra/compose
./setup.sh --domain api.example.com --email you@example.com --version X.Y.Z
```

| Flag | Effect |
|---|---|
| `--domain` | The API hostname Caddy serves. Required on the first run. The `api.example.com` placeholder is refused. |
| `--email` | Added to `PT_ADMIN_EMAILS` and used as the Let's Encrypt contact. |
| `--version` | The image tag. Defaults to the release a `vX.Y.Z` checkout is at, else the value in `.env`. |
| `--private-ip` | The address sandbox hosts reach this machine on. Detected when omitted. |
| `--sbx-domain` | Turns on preview URLs. See [Domains & TLS](domains-tls.md). |
| `--console-domain` | Turns on the web console. See [Console](console.md). |
| `--no-s3` | Drops the bundled object store, when you bring your own. |
| `--build` | Builds both images from this checkout. |
| `--source-version` | With `--build`, the commit stamp as `git:<12 hex>`. Needed only outside a git checkout. |
| `--force` | Regenerates every secret. Fresh installs only. |

Re-running `setup.sh` keeps every secret. A flag you leave out keeps its current value.

## Start the stack

Compose runs `postgres`, then `migrate`, then `server`, then `caddy`. A failed migration stops the server from starting.

```bash
docker compose up -d
docker compose logs migrate        # both migration lanes, then "[migrate] done"
curl https://api.example.com/health
```

## Create the bucket

With the bundled object store, create the bucket once after the first start. If it fails right after `docker compose up -d`, wait a few seconds and retry.

```bash
docker compose exec s3 sh -c 'echo "s3.bucket.create -name platinum" | weed shell'
```

Skip this with `--no-s3`. See [Object storage](object-storage.md).

## Firewall the shared ports

Postgres (`:5432`) and the bundled store (`:9000`) are published on `--private-ip` for your sandbox hosts. Docker-published ports bypass ufw, so allow only your hosts in the `DOCKER-USER` chain:

```bash
HOSTS="203.0.113.10 203.0.113.11"     # your sandbox hosts
for port in 5432 9000; do
  sudo iptables -I DOCKER-USER ! -i br-+ -p tcp -m conntrack --ctorigdstport $port --ctdir ORIGINAL -j DROP
  for ip in $HOSTS; do
    sudo iptables -I DOCKER-USER -s $ip -p tcp -m conntrack --ctorigdstport $port --ctdir ORIGINAL -j ACCEPT
  done
done
sudo iptables -L DOCKER-USER -n
```

Save the rules so they survive a reboot:

```bash
sudo apt-get install -y iptables-persistent
sudo netfilter-persistent save
```

To add a host later, insert one more `ACCEPT` rule per port and save again. The full port list is in [Hardening](hardening.md#firewall-every-machine).

## Serve plain HTTP on a private network

With no domain, pass an `http://` address. Caddy then serves plain HTTP. Use this on private networks only.

```bash
./setup.sh --domain http://<private-ip> --version X.Y.Z
```

## Build from source

Build the images yourself to run unreleased changes. The build needs about 4 GB of free RAM and 15 GB of free disk.

```bash
curl -fsSL https://raw.githubusercontent.com/kortix-ai/platinum/main/infra/compose/install.sh \
  | bash -s -- --build --version edge --domain api.example.com --email you@example.com
```

`--version` picks the commit to build. A re-run remembers `--build`, and skips the build when nothing changed.

By hand:

```bash
./setup.sh --domain api.example.com --build
docker compose up -d --build
```

Re-run `setup.sh` after each pull, so the images carry the new commit. `--no-build --version X.Y.Z` goes back to the published images.

Outside a git checkout, pass the commit yourself. The server serves the host bundle only when the stamp matches the host agent.

```bash
./setup.sh --domain api.example.com --build --source-version git:0123456789ab
```

## Check a stack

`smoke.sh` starts a throwaway stack from any tag and checks migrations, health, the installer, the host bundle and the console.

```bash
PLATINUM_VERSION=edge ./smoke.sh
```

## Continue

- [Enroll a sandbox host](sandbox-hosts.md)
- [Create the first account](console.md)
