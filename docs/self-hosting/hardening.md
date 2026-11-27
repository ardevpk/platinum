---
icon: ShieldCheck
title: Hardening
description: Lock down a working install before it runs untrusted code or takes real users.
---

Lock down a working install before it runs untrusted code or takes real users. Each step below is independent.

## Keep production mode on

`setup.sh` writes `PT_PRODUCTION=1`. The server then refuses to start while `ADMIN_TOKEN`, `EDGE_HMAC_SECRET` or `DATABASE_URL` hold a development default.

```bash
# on the control plane, in platinum/infra/compose
grep '^PT_PRODUCTION=' .env        # PT_PRODUCTION=1
ls -l .env                         # -rw------- (setup.sh writes mode 600)
```

On each host, the installer writes `/etc/platinum/host.env` and `/etc/platinum/edge-proxy.env` with mode 600 too.

## Firewall every machine

Deny inbound by default and open only these ports. Keep SSH open from your own addresses.

| Machine | Port | Allow from | For |
|---|---|---|---|
| Control plane | 80, 443 | Anywhere | Caddy: the API, previews, the console |
| Control plane | 5432 | Each sandbox host | Postgres, for the edge proxies |
| Control plane | 9000 | Each sandbox host | The bundled object store, if you run it |
| Sandbox host | 80 | The control plane | The edge proxy |
| Sandbox host | 18048 | The control plane | The control channel |
| Sandbox host | 20000–29999 | Anywhere | Direct TCP exposures, only if you use them |

On the control plane, Docker-published ports bypass ufw. Use the `DOCKER-USER` rules in [Installation](installation.md#firewall-the-shared-ports).

On a host, the installer's `/etc/nftables.conf` accepts 22, 80, 443, 3000, 8080 and 20000–29999 from anywhere, and `:18048` from the control plane only. Restrict it in that file, then reload. Rules added with `nft add rule` are gone after a reboot.

## Gate each host's edge proxy

A request sent straight to a host's `:80` skips the control plane's metering and admission. Before you enroll hosts, set the control plane's addresses as trusted peers:

```bash
# in platinum/infra/compose/.env, then docker compose up -d
EDGE_TRUSTED_PEERS=<control-plane-ip>
```

The installer then sets `EDGE_PEER_GATE=enforce` on each new host. Any other peer gets `404 peer-not-trusted`. Separate addresses and CIDRs with commas or spaces.

## Restrict sign-ups and admin access

| Setting | Do |
|---|---|
| `PT_SIGNUP_MODE` | Keep `invite-only`, as written by `setup.sh`. The server's own default is `open`. |
| `PT_ADMIN_EMAILS` | List only operators. These accounts become platform admins. |
| `PT_ADMIN_IP_ALLOWLIST` | Restrict `/_admin/*` and `/internal/admin/*` to your addresses or CIDRs. |
| `ADMIN_TOKEN` | Treat it as root for the whole install. Keep it out of shell history and scripts. |

## Keep the host baseline

Keep SMT off and `lockdown=integrity` when you tune a host. See [Hardware](hardware.md#know-what-the-installer-changes).

```bash
cat /sys/devices/system/cpu/smt/active   # 0
cat /sys/kernel/security/lockdown        # … [integrity] …
```

## Revoke unused install tokens

An install script holds your object storage keys and the control-channel token. [Revoke tokens](sandbox-hosts.md#manage-install-tokens) you no longer need.
