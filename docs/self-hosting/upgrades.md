---
icon: RefreshCw
title: Upgrades
description: Move the control plane and sandbox hosts to a new version, and what a rollback can and cannot undo.
---

An upgrade pulls new control-plane images, runs migrations, then rolls each sandbox host to the same version. Every secret in `.env` is kept.

## Back up first

A database dump is the only way back from a migration. See [Backups](backups.md).

```bash
# on the control plane, in platinum/infra/compose
docker compose exec -T postgres pg_dump -U platinum -Fc platinum > platinum-$(date +%F).dump
cp .env env-$(date +%F).backup
```

## Upgrade the control plane

```bash
cd platinum/infra/compose
git pull                          # compose file and Caddyfile changes
./setup.sh --version X.Y.Z        # every secret is kept
docker compose pull
docker compose up -d              # migrate runs first; the server waits for it
curl https://api.example.com/health
```

See [Installation](installation.md#pick-a-version) for the tags. A failed migration stops the rollout, and `docker compose logs migrate` shows where.

## Roll each sandbox host

A host's agents must match the server. To upgrade a host, [mint a new token](sandbox-hosts.md#mint-an-install-command) with its region and run the printed command on it.

The installer reboots the host, so drain it first, one host at a time:

```bash
curl -s -X POST https://api.example.com/v1/admin/hosts/<host-id>/drain \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{"dry_run":true}'
```

Drop `dry_run` to start the drain. If the host is still `draining` once it is back, return it to service:

```bash
curl -s -X POST https://api.example.com/v1/admin/hosts/<host-id>/state \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{"state":"ready"}'
```

## Roll back

Pin the previous tag and restart. Migrations only add to the schema, so a server one release older normally still runs.

```bash
./setup.sh --version <previous X.Y.Z>
docker compose pull && docker compose up -d
```

Then reinstall each host from the older control plane, as above.
