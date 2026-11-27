---
icon: LifeBuoy
title: Troubleshooting
description: Find the stage that fails, then match the exact error to its fix.
---

Find the stage that fails, then match the exact message in its table.

## Collect logs

```bash
# on the control plane, in platinum/infra/compose
docker compose ps
docker compose logs migrate
docker compose logs -f server

# on a sandbox host
sudo cat /var/log/platinum-install.log
sudo journalctl -u platinum-host-agent -u platinum-edge-proxy -f
```

`/health` checks the process and the database. `/health/deep` also checks that the database accepts writes.

## Fix setup and start

| Message | Fix |
|---|---|
| `--version is required` | Pass `--version X.Y.Z`, or `edge`. |
| `--domain: api.example.com is the placeholder` | Use your own hostname. |
| `could not detect this machine's address; pass --private-ip` | Pass the address your hosts reach this machine on. |
| `run setup.sh (it sets PLATINUM_VERSION)` | Run `setup.sh` before `docker compose`. |
| `refusing to start: ADMIN_TOKEN is unset` or `is a published placeholder` | Set a real `ADMIN_TOKEN` in `.env`. The same applies to `EDGE_HMAC_SECRET`. |
| `migrate` exits non-zero | Read `docker compose logs migrate`, fix the cause, then `docker compose up -d`. |
| Database authentication fails | `POSTGRES_PASSWORD` changed after the database was created, often by `setup.sh --force`. Restore it from your `.env` backup. |
| Caddy cannot bind `:80` or `:443` | Another process holds the port. Find it with `sudo ss -ltnp 'sport = :80'`. |

## Fix a host install

| Message | Fix |
|---|---|
| `/dev/kvm not present` | Turn on VT-x or AMD-V in firmware. See [Hardware](hardware.md). |
| `needs apt (Ubuntu/Debian)` | Install on Ubuntu 24.04. |
| `[install] no region` | Mint the token with a `region`, or pass it after the API URL. |
| `curl: (22) … 403` on `/install.sh` | The token is wrong, expired or used. Mint a new one. |
| `FATAL: edge-proxy is not active and listening on :80` | Free `:80` or read `journalctl -u platinum-edge-proxy`, then re-run the command. |
| `FAILED: could not provision the rootless build user` | Fix the error above it, often a data volume that did not mount. Re-run the command. |
| `stat /var/lib/pt-builder/tmp: no such file or directory` | `sudo systemctl restart platinum-host-agent` |
| `stat /var/platinum/data/podman-tmp: no such file or directory` | `sudo systemctl restart platinum-host-agent` |
| Host does not come back after the reboot | Wait about 5 minutes. Then, from rescue mode, fix or comment out the `/var/platinum/data` line in `/etc/fstab` and re-run the command. |

## Fix a host that never becomes ready

A new host stays in `verifying` until its self-test passes.

```bash
sudo journalctl -u platinum-host-agent -b | grep self-test
# [host-agent] self-test FAILED: <reason> — staying in 'verifying' state; …
```

Fix the reason it names, then run `sudo systemctl restart platinum-host-agent`.

| Symptom | Fix |
|---|---|
| The host never appears | From the host, run `curl -sv https://api.example.com/health`. |
| `hb_age_s` keeps growing | The host cannot reach the API. Check `CONTROL_PLANE_URL` in `/etc/platinum/host.env`. |
| `ready`, but no sandbox is ever placed | The control plane cannot reach `:18048`. Set `PT_PRIVATE_IP` (or `PT_CP_ADVERTISE_IP`) to the address it dials hosts from, then reinstall the host. |
| `s3: DEGRADED` or `s3: disabled` | See [Object storage](object-storage.md#check-a-host). |
| A sandbox stuck in `provisioning` | Usually no host is `ready`. Otherwise search the host log for the sandbox id. |

## Fix memory that is not kept across stop

A start that returns `restore: disk_only` booted the kept disk, without its processes. See [What a stop saved](../sandboxes.md#what-a-stop-saved) for the common causes.

On your own host, the cause can be the official Cloud Hypervisor binary. With it, a sandbox that was resumed once always stops disk-only.

```bash
# on the sandbox host
ls -l /var/platinum/data/builds/.ch-fork        # present: the patched binary
sudo grep 'OFFICIAL cloud-hypervisor' /var/log/platinum-install.log
```

If the marker is missing, re-run the host command to build the patched binary. The build needs `podman`.

## Fix preview URLs

Platinum's error page names a short reason. Any other page came from the app inside the sandbox.

| Reason | Fix |
|---|---|
| `host-format` | The hostname is not `<port>-<sandbox>.<PT_SBX_DOMAIN>`. Check `PT_SBX_DOMAIN` and DNS. |
| `no-such-sandbox` | The sandbox id is wrong or deleted. If every preview fails, check `DATABASE_URL` in the host's `/etc/platinum/edge-proxy.env`. |
| `sandbox-not-placed-on-a-host-yet` | Wait until the sandbox is `running`. |
| `port-not-exposed` | Expose the port first. |
| `token-required` | The port is private. Use the full URL with its token. |
| `bad-token` | Expose again for a fresh URL. If every token fails, `EDGE_HMAC_SECRET` differs between the control plane and the host. |
| `peer-not-trusted` | The request reached a host's `:80` from an address not in `EDGE_TRUSTED_PEERS`. |
| TLS or DNS error | `dig +short 8080-x.sbx.example.com` must return the control plane. See [Domains & TLS](domains-tls.md). |
| The app's own `404` | The app listens on `127.0.0.1`. Bind it to `0.0.0.0`. |

## Fix sign-in and email

| Symptom | Fix |
|---|---|
| No email arrives | The log shows `[email] no provider configured`. Set `RESEND_API_KEY` or `MAILTRAP_API_TOKEN`. |
| Sign-up refused | `PT_SIGNUP_MODE` is `invite-only` or `closed`. Use an address in `PT_ADMIN_EMAILS`, or invite it. |
| Signed in, but not a platform admin | The address is not verified yet. See [Console](console.md#without-an-email-provider). |
| Sign-in fails with an origin error | Set `PT_PUBLIC_APP_ORIGIN` to the exact origin in the address bar, or add it to `PT_AUTH_TRUSTED_ORIGINS`. |
| The console terminal never connects | Set `PT_COOKIE_DOMAIN` to the parent domain of the console and the API. |
