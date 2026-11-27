---
icon: Waypoints
title: Networking
description: How sandboxes reach the internet, how they are kept apart, and how the control plane reaches a guest.
---

Each sandbox host has one private bridge. Every VM gets its own TAP device on it, with NAT to the internet. Exec and file calls never use that network. They travel over vsock.

## Set up the host bridge

The installer creates the bridge and NAT. The `platinum-network` unit recreates them at every boot.

| Piece | Value |
|---|---|
| Bridge | `pt-br0` |
| Guest subnet | `10.42.0.0/16` |
| Gateway | `10.42.0.1` on the bridge |
| NAT | `table inet platinum_nat`, masquerade on the default-route interface |

For each VM, the host agent picks a free address, derives the MAC from it, and attaches a `pt-tap-<vsock cid>` device to `pt-br0` with the sandbox's egress policy. Cloud Hypervisor passes `pt_ip`, `pt_gw` and `pt_mask` on the kernel command line, and the in-VM agent configures `eth0` from them.

## Keep sandboxes apart

The host agent installs these nftables rules.

| Rule | What it stops |
|---|---|
| `table bridge pt_l2_v1`, cross-tenant drop | Frames switched from one VM's TAP to another's. Always on. |
| `pt_xtenant` in `inet platinum_filter` | Traffic a guest routes back through the gateway to another VM. Always on. |
| Per-TAP anti-spoof sets | A VM sending from an IP or MAC that is not its own. Drops when `PT_L2_ISOLATION=enforce`, which the installer sets. |
| `pt_guest_in` on the input hook | Guests reaching host services outside a short allowlist. |

## Guard the metadata endpoints

The `guard` chain in `inet platinum_filter` matches guest traffic to link-local and loopback ranges, including `169.254.0.0/16`, `fe80::/10` and `127.0.0.0/8`.

| `PT_EGRESS_GUARD_MODE` | Effect |
|---|---|
| `reject` (default) | Rejects matches at once, so a probe fails fast. |
| `drop` | Drops matches. |
| `counter` | Counts matches. Traffic passes. |

## Refuse outbound mail relay

The same chain resets guest TCP connections to port 25, over IPv4 and IPv6, so one tenant's spam cannot get the host's address blocklisted. Ports 465 and 587 stay open, and a mail server you expose from a sandbox still receives connections.

`PT_GUEST_SMTP=allow` in the host agent's environment turns the refusal off on that host. `PT_EGRESS_GUARD_MODE` does not affect it.

## Control egress per sandbox

Set a policy at create time or with `POST /v1/sandboxes/:id/network`. The host enforces it per TAP.

| Field | Meaning |
|---|---|
| `allow_internet_access` | `false` cuts the sandbox off from the internet. |
| `allow_out` | CIDRs or domains the sandbox may reach. |
| `deny_out` | CIDRs or domains it may not reach. |
| `rules` | Per-host transforms on outbound requests. |

- **CIDR rules** stay in nftables, with no proxy in the path.
- **Domain rules** redirect TCP `80` and `443` to the host's egress proxy on port `18050`. It reads the TLS SNI or the `Host` header and passes the bytes through without decrypting them.
- **Transforms** are the one case where the proxy terminates TLS, only for that destination. This is how [secrets](security.md#keep-secrets-out-of-the-guest) are injected.

A sandbox with an egress policy gets no IPv6.

## Reach the guest for exec and files

The in-VM agent listens only on `AF_VSOCK` port `18047`. Cloud Hypervisor exposes it on the host as `/var/platinum/data/vms/<sandbox id>/vsock.sock`. A client sends `CONNECT 18047`, then length-prefixed JSON.

If that socket is on the control plane's own filesystem, the control plane dials it. Otherwise it calls `https://<host>:18048/v1/vsock-rpc/<sandbox id>`, and the host agent forwards the call.

| `:18048` layer | What it checks |
|---|---|
| nftables | Only the control plane's address may connect. |
| TLS | The host's self-signed certificate, pinned in the control plane's bundle `PT_VSOCK_PROXY_CA` (`/var/lib/platinum/host-certs.pem` in the server image, on the `cpstate` volume). |
| Client certificate | Required only when `PT_VSOCK_RPC_CLIENT_CA` is set on the host. |
| Bearer token | `PT_VSOCK_RPC_TOKEN` on the host must match `PT_VSOCK_PROXY_TOKEN` on the control plane. |

Each host publishes its certificate at install and every time the host agent starts. The control plane trusts it without a restart.

## Serve preview URLs

The edge proxy on the sandbox's host serves an exposed port at `<port>-<short sandbox id>.<preview domain>`.

| Piece | Behavior |
|---|---|
| Token | Private ports need an HMAC token signed with `EDGE_HMAC_SECRET`, sent as `?t=` or in the `x-pt-preview-token` or `x-pt-token` header. |
| Route hint | The control plane sends a hint signed with `EDGE_HINT_SECRET` (or a key derived from `EDGE_HMAC_SECRET`), so the edge can skip its database lookup. |
| Lookup timeout | A Postgres lookup slower than `EDGE_DB_LOOKUP_TIMEOUT_MS` (1.5 s) answers `503` with `x-pt-edge-verdict: route-lookup-unavailable`. |
| Revocation | Revoked tokens are polled from Postgres every 30 seconds. |
| Peer gate | `EDGE_PEER_GATE=enforce` refuses peers outside `EDGE_TRUSTED_PEERS`. Unset, any peer may reach port `80`. |

`EDGE_HMAC_SECRET` and `EDGE_HINT_SECRET` must match on the control plane and every edge proxy. An edge that refuses the hints shows up as the host event `edge_hints_refused`.

## Ports

| Port | Where | Purpose | Reachable from |
|---|---|---|---|
| `80` | Each sandbox host | Edge proxy | Preview traffic |
| `18048` | Each sandbox host | RPC proxy, TLS | The control plane only |
| `18050` | `10.42.0.1` | Egress proxy | Guests, by redirect |
| `18047` (vsock) | Inside each VM | In-VM agent | The host, through the VM's socket |

## Know the guarantees

- Two VMs on one host cannot reach each other over the bridge, even in the same organization.
- No exec or file path exists over TCP.
- Domain filtering does not decrypt traffic. Only a destination with a transform rule is terminated.

See also: [Security model](security.md) · [Components](components.md)
