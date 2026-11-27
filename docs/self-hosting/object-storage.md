---
icon: Database
title: Object storage
description: Connect an S3-compatible bucket for templates across hosts, volumes, snapshots and backups.
---

Object storage lets every sandbox host share templates and keeps sandbox data off any one machine. Any S3-compatible store works, and the control plane can run one for you.

## Know what needs it

| Feature | Without object storage |
|---|---|
| More than one sandbox host | A template exists only on the host that built it, so its sandboxes all land there. |
| [Volumes](../volumes.md) | Every volume route answers `503 unavailable`. With storage, volumes are on. |
| Snapshot and template offload | Stays on the host's local disk. |
| Backups and cross-host restore | Unavailable. |

## Use the bundled store

`setup.sh` runs a SeaweedFS store by default (the `s3` profile) on `PT_PRIVATE_IP:9000`. Create the bucket once, after the first start:

```bash
# on the control plane, in platinum/infra/compose
docker compose exec s3 sh -c 'echo "s3.bucket.create -name platinum" | weed shell'
```

The bundled store speaks plain HTTP. Keep it on a private network, or allow only your hosts to reach `:9000`.

## Bring your own store

Run `setup.sh` with `--no-s3`, then set the store in `.env` and run `docker compose up -d`.

```bash
# in platinum/infra/compose/.env
PT_S3_ENDPOINT=https://s3.example.com
PT_S3_REGION=us-east-1
PT_S3_BUCKET=platinum
PT_S3_ACCESS_KEY=…
PT_S3_SECRET_KEY=…
PT_S3_PREFIX=                 # optional key prefix
```

`PT_S3_ENDPOINT` takes `host[:port]` for HTTPS, or a full `http(s)://host[:port]` URL. The control plane and every host must reach it.

## Let clients upload build contexts

Dockerfile builds upload their context from the client straight to the bucket, through a presigned URL. With the bundled store, that URL points at a private address.

Set `PT_S3_PUBLIC_ENDPOINT` to an address clients can reach. To serve the bundled store on a public name through Caddy, point `s3.example.com` at this machine and set:

```bash
PT_S3_PUBLIC_DOMAIN=s3.example.com
PT_S3_PUBLIC_ENDPOINT=https://s3.example.com
```

Uncomment the public endpoint block at the end of `infra/compose/Caddyfile`, then run `docker compose --profile s3 up -d --force-recreate server caddy`.

## Give each host the same values

The installer copies the `PT_S3_*` values into each host's `/etc/platinum/host.env`. A host enrolled before you set up storage needs them added by hand:

```bash
# on the sandbox host, append the same PT_S3_* lines to /etc/platinum/host.env, then
sudo systemctl restart platinum-host-agent
```

With the bundled store, the endpoint for hosts is `http://<PT_PRIVATE_IP>:9000`.

## Check a host

```bash
sudo journalctl -u platinum-host-agent -b | grep 'host-agent\] s3:'
```

| Line | Meaning |
|---|---|
| `s3: enabled bucket=…` | Working |
| `s3: DEGRADED … CANNOT READ: <error>` | Keys are set, but the store refused them or is unreachable |
| `s3: disabled` | `PT_S3_ENDPOINT`, `PT_S3_BUCKET` or `PT_S3_ACCESS_KEY` is missing from `host.env` |

## Keep the bucket safe

- Never change `PT_S3_BUCKET` or `PT_S3_PREFIX` on a running install. Keep them identical on the control plane and every host.
- Use a key limited to this one bucket.
- The control plane deletes unreferenced data itself, nightly. Do not add lifecycle rules.
- Back the bucket up with your store's own tools, or any S3 sync tool. See [Backups](backups.md).
