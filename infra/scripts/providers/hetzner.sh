#!/usr/bin/env bash
# Hetzner Robot (Dedicated) provisioner — STUB.
#
# Hetzner Dedicated/Robot servers are physical machines from a pool. Unlike
# cloud APIs, ordering is async (minutes to days) and the API surface is
# different (Robot API vs Cloud API). Implementing this fully needs:
#   1. Robot API: GET /order/server/product to pick a SKU
#   2. POST /order/server/transactions to place an order
#   3. Polling until the server appears in /server
#   4. Setting up reverse DNS, rescue image, ssh key injection (Robot Install API)
#   5. Then the standard rsync + host-install.sh
#
# Out of scope for v1 of the provider abstraction — Hetzner is the "monthly
# commit" tier (~€184/mo for GEX44) and operators currently order through
# the web UI then run host-install.sh manually. When/if we need automated
# Hetzner provisioning, fill this in following the same contract:
#
# Env in:  HCLOUD_TOKEN, PROVIDER_SKU (e.g. GEX44), PROVIDER_REGION, AEC_*
# Stdout (last line): {"instance_id":"...","public_ip":"...","region":"...","provider":"hetzner"}
set -euo pipefail
echo 'hetzner provisioner not yet implemented — order via Robot UI + run infra/scripts/host-install.sh manually' >&2
echo 'see https://docs.hetzner.com/robot/ for the order flow' >&2
exit 2
