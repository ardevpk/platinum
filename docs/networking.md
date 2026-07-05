---
title: Networking
description: Per-sandbox IPs, preview URLs, exposed ports, and egress control.
---

Each sandbox gets its own IP on `pt-br0` (`10.42.0.0/16`, ~65k IPs). Outbound NAT via nftables masquerade. Per-sandbox egress policy is enforced as nftables rules in the IP `forward` chain.

> **Sandboxes on the same host can reach each other.** Same-subnet traffic between sandboxes stays on `pt-br0` at L2 and never enters the `forward` chain — so it is not dropped, and egress policy does not restrict it. Sandbox A can ping sandbox B on the same host even under a default-deny egress policy. Do not treat co-located sandboxes as network-isolated from each other.

## Expose a port

```bash
POST /v1/sandboxes/:id/expose
Content-Type: application/json

{
  "port":         8000,
  "public":       false,            // default — URL requires HMAC token
  "ttl_seconds":  3600              // optional, 1..31536000; omitted → 86400 (1 day)
}
```

```jsonc
{
  "url":          "https://8000-<sbxid>.sbx.platinum.dev/?t=<hmac>",
  "port":         8000,
  "sandbox_id":   "sbx_…",
  "token":        "<hmac>",         // the raw token; undefined when public:true
  "public":       false
}
```

- The sandbox must be `running`. Otherwise the call returns `409 {"error":"sandbox not running","code":"sandbox_not_running"}` — a freshly-created sandbox that is still provisioning, or a stopped one, hits this immediately.
- `ttl_seconds` must be a positive integer. `0` is not "no expiry" — it is rejected with `400` (`too_small`). The lower bound is 1.
- `public: true` → URL has no `?t=` query — anyone with the URL can reach the port. Use for static demos.
- `public: false` (default) → URL includes an HMAC-SHA-256 token valid for `ttl_seconds`. Re-call `/expose` to mint a fresh one with a new expiry.

The URL is a **CP-routed** address — it stays valid even if the sandbox migrates to another host.

### Revoke a token (private exposures)

```bash
POST /v1/sandboxes/:id/expose/revoke
Content-Type: application/json

{ "token": "<the t= value>" }
```

Revocation propagates to the edge three ways: an instant Postgres `NOTIFY` push on revoke, a 30-second poll of the revocation table (the primary path), and a 5-minute safety-net refresh. In practice a revoked token stops working immediately; the polls cover a missed NOTIFY.

### Stop exposing a port

```bash
DELETE /v1/sandboxes/:id/expose/:port
```

## Preview URL shape

```
https://<port>-<sbxid-short>.sbx.platinum.dev/<path>?t=<hmac>
```

- `<sbxid-short>` is the lowercase ULID tail of `sbx_<ULID>` (drop the `sbx_` prefix).
- `<port>` must be exposed via `/expose` first; otherwise the URL 404s.
- `?t=` is required for private exposures, omitted for public.
- WebSocket upgrades are proxied end-to-end: the CP routing layer resolves the upgrade, opens an upstream WebSocket to the host edge, and pumps frames both ways.

## Auto-resume on inbound HTTP

If a sandbox is `stopped` (or `archived`) and a request hits one of its exposed-port URLs, the edge-proxy fires `/resume` against the control plane, polls for `running`, then forwards the request. Bounded by `AUTO_RESUME_MS` (default 30 s).

## Egress firewall

```bash
POST /v1/sandboxes/:id/egress-policy
Content-Type: application/json

{
  "mode":  "allow",                 // "allow" — default-allow, deny listed CIDRs
                                    // "deny"  — default-deny, allow listed CIDRs
  "cidrs": ["10.0.0.0/8", "169.254.169.254/32"]
}
```

Installed as nftables rules in the `forward` chain, matched on the sandbox's source IP. Takes effect immediately (next packet). The sandbox must be `running` — otherwise `409 {"error":"sandbox not running","code":"sandbox_not_running"}`.

**Scope: routed traffic only.** The policy governs traffic that leaves the bridge — internet-bound and any other routed destination. It does **not** restrict same-host sandbox-to-sandbox traffic, which stays on `pt-br0` at L2 and never traverses the `forward` chain. A default-deny policy still leaves sibling sandboxes reachable.

Common patterns:

```jsonc
// block all RFC-1918 + cloud metadata
{ "mode": "allow", "cidrs": ["10.0.0.0/8","172.16.0.0/12","192.168.0.0/16","169.254.169.254/32","100.64.0.0/10"] }

// allow ONLY specific API endpoints + DNS
{ "mode": "deny",  "cidrs": ["104.18.0.0/16","160.79.104.0/23","1.1.1.1/32","8.8.8.8/32"] }
```

Filtering is CIDR + port granularity. Domain-aware SNI filtering is on the roadmap (see [LIMITATIONS](LIMITATIONS.md)).

## What's NOT reachable from a sandbox

Out of the box:
- The host's `:18047` (no in-VM TCP listener — vsock-only)
- The host's `:18048` vsock-rpc proxy (firewalled to control plane IP only)
- The host's `5432` Postgres (firewalled — Postgres is on the CP box, not the sandbox host)

## What IS reachable

- The internet (NAT'd via the host's external IF), subject to your egress policy
- Other ports on the **same** sandbox via `127.0.0.1` or its own internal IP
- Other sandboxes on the **same host** via their `10.42.x.x` IPs (L2 on `pt-br0`; not restricted by egress policy)
- Any service the operator deliberately routes onto `pt-br0`

## Sandbox-to-CP RPC

The control plane talks to in-VM agents through the host-agent's vsock-rpc proxy on `:18048` (TLS + mTLS + bearer token + per-sandbox path scope). See [DEPLOY.md](https://github.com/kortix-ai/platinum/blob/main/DEPLOY.md) "Defence-in-depth on the vsock-rpc proxy".

## See also

- **[Templates](templates.md)** — bake services into the rootfs that start on boot
- **[Persistence](persistence.md)** — exposed ports survive pause/resume; auto-resume on inbound HTTP wakes a stopped sandbox
