# Networking

Each sandbox gets its own IP on `dnah-br0` (`10.42.0.0/16`, ~65k IPs). Outbound NAT via nftables masquerade. Cross-sandbox L2 traffic is dropped at the bridge. Per-sandbox egress policy is enforced as nftables rules hooked at the top of `forward`.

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

- `public: true` → URL has no `?t=` query — anyone with the URL can reach the port. Use for static demos.
- `public: false` (default) → URL includes an HMAC-SHA-256 token valid for `ttl_seconds`. Re-call `/expose` to mint a fresh one with a new expiry.

The URL is a **CP-routed** address — it stays valid even if the sandbox migrates to another host.

### Revoke a token (private exposures)

```bash
POST /v1/sandboxes/:id/expose/revoke
Content-Type: application/json

{ "token": "<the t= value>" }
```

Edge-proxy reloads the revocation set every 5 s.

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
- WebSocket upgrades are supported by the underlying edge-proxy; the CP routing layer to it is HTTP/1.1 only today.

## Auto-resume on inbound HTTP

If a sandbox is `stopped` (or `archived`) and a request hits one of its exposed-port URLs, the edge-proxy fires `/resume` against the control plane, polls for `running`, then forwards the request. Bounded by `AUTO_RESUME_MS` (default 30 s). Same UX as E2B's "auto-resume on tunneled port".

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

Installed as nftables rules on the sandbox's TAP. Applies to outbound from the guest. Takes effect immediately (next packet).

Common patterns:

```jsonc
// block all RFC-1918 + cloud metadata
{ "mode": "allow", "cidrs": ["10.0.0.0/8","172.16.0.0/12","192.168.0.0/16","169.254.169.254/32","100.64.0.0/10"] }

// allow ONLY OpenAI + Anthropic + DNS
{ "mode": "deny",  "cidrs": ["104.18.0.0/16","160.79.104.0/23","1.1.1.1/32","8.8.8.8/32"] }
```

Daytona-equivalent — CIDR granularity. Domain-aware SNI filtering is on the roadmap (see [LIMITATIONS](LIMITATIONS.md)).

## What's NOT reachable from a sandbox

Out of the box:
- Other sandboxes' ports on `dnah-br0` (L2 drop)
- The host's `:18047` (no in-VM TCP listener — vsock-only)
- The host's `:18048` vsock-rpc proxy (firewalled to control plane IP only)
- The host's `5432` Postgres (firewalled — Postgres is on the CP box, not the sandbox host)

## What IS reachable

- The internet (NAT'd via the host's external IF), subject to your egress policy
- Other ports on the **same** sandbox via `127.0.0.1` or its own internal IP
- Any service the operator deliberately routes onto `dnah-br0`

## Sandbox-to-CP RPC

The control plane talks to in-VM agents through the host-agent's vsock-rpc proxy on `:18048`:

- TLS (server cert pinned in CP via `PT_VSOCK_PROXY_CA`)
- **mTLS** — host-agent verifies CP's client cert against `PT_VSOCK_RPC_CLIENT_CA`
- Bearer `ADMIN_TOKEN`
- Per-request `sbx_<ULID>` path scope (refuses paths that don't match)
- `:18048` listens to the CP box IP only (`nft saddr <CP_IP> accept; … drop`)

For details see [DEPLOY.md](../DEPLOY.md) "Defence-in-depth on the vsock-rpc proxy".

## See also

- **[Templates](templates.md)** — bake services into the rootfs that start on boot
- **[Persistence](persistence.md)** — exposed ports survive pause/resume; auto-resume on inbound HTTP wakes a stopped sandbox
