---
icon: Globe
title: Networking & ports
description: Expose sandbox ports with signed preview URLs, revoke access, and filter outbound traffic per sandbox.
---

Networking controls traffic in and out of a sandbox. Expose ports through signed preview URLs. Filter outbound traffic with a per-sandbox egress policy.

## Expose ports at create

`expose` accepts up to 8 ports. Ports open when the sandbox reaches `running`.

```ts
const sbx = await client.sandboxes.create(
  { expose: [{ port: 8000 }, { port: 3000, public: true }] },
  { waitForRunning: true },
);
sbx.exposedUrl(8000);
```

```python
sbx = client.sandboxes.create(
    expose=[{"port": 8000}, {"port": 3000, "public": True}],
    wait_for_running=True,
)
sbx.exposed_url(8000)
```

```bash
# no create flag in the CLI — expose after create: pt sandbox expose <id> <port>
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"template": "pt-base", "expose": [{"port": 8000}, {"port": 3000, "public": true}]}'
```

## Expose a port after create

The sandbox must be `running`.

```ts
const { url, token } = await sbx.expose(8000, { ttlSeconds: 3600 });
```

```python
res = sbx.expose(8000, ttl_seconds=3600)
print(res["url"])
```

```bash
pt sandbox expose $ID 8000
# open the preview URL in your browser:
pt sandbox open $ID 8000
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/expose" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"port": 8000, "ttl_seconds": 3600}'
```

The response carries the preview `url`. For private exposures, it also carries the `token`.

| Rule | Behavior |
|---|---|
| Default token TTL | 1 day |
| `public: true` | Drops the token; anyone with the URL can reach the port |
| Re-expose a port | Mints a fresh token with a new expiry |

## Use preview URLs

```
https://<port>-<sbxid-short>.sbx.platinum.dev/<path>?t=<hmac>
```

- `<sbxid-short>` is the lowercase ULID tail of `sbx_<ULID>`. Drop the `sbx_` prefix.
- Private exposures need the token, as `?t=` or the `x-pt-preview-token` header. Public exposures need none.
- The proxy passes WebSocket upgrades end-to-end.
- A request to a `stopped` or `archived` sandbox auto-resumes it, then forwards the request.

## Revoke one token

Revoke a leaked token without removing the exposure.

```ts
await sbx.revokeExposeToken(token, "leaked in a screenshot");
```

```python
sbx.revoke_expose_token(token, reason="leaked in a screenshot")
```

```bash
pt sandbox revoke $ID "<the t= value>" --reason "leaked in a screenshot"
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/expose/revoke" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"token": "<the t= value>", "reason": "leaked"}'
```

## Unexpose a port

Warning: unexpose kills every token ever minted for the port. Tokens stay dead after a later re-expose.

```ts
await sbx.unexpose(8000);
```

```python
sbx.unexpose(8000)
```

```bash
pt sandbox unexpose $ID 8000
```

```curl
curl -X DELETE "$PT_API_URL/v1/sandboxes/$ID/expose/8000" \
  -H "Authorization: Bearer $PT_TOKEN"
```

## Set an egress policy

The policy filters outbound traffic by CIDR. There is no port granularity. The sandbox must be `running`.

Caveat: the egress policy is not a hard security boundary. A malicious process in the sandbox can spoof its source IP to evade the rules.

`169.254.0.0/16` (and its IPv6 equivalents) is handled host-wide on the forward path, before any per-sandbox policy is evaluated. Unlike the per-sandbox rules, that guard matches on destination only, so it cannot be evaded by spoofing the source address. Keeping `169.254.169.254/32` in your own policy is harmless and still recommended as defense in depth. Operators can extend the host-wide list with `PT_EGRESS_BLOCK_CIDRS` in `/etc/platinum/host.env` (comma-separated CIDRs): worth adding `168.63.129.16/32` on Azure and `100.100.100.200/32` on Alibaba, since those are ordinary routable addresses the link-local range does not cover.

```ts
await sbx.setEgressPolicy({ mode: "allow", cidrs: ["10.0.0.0/8", "169.254.169.254/32"] });
```

```python
sbx.set_egress_policy("allow", ["10.0.0.0/8", "169.254.169.254/32"])
```

```bash
pt sandbox egress $ID --mode allow --cidrs 10.0.0.0/8,169.254.169.254/32
# clear it (allow all outbound again):
pt sandbox egress-clear $ID
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/egress-policy" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"mode": "allow", "cidrs": ["10.0.0.0/8", "169.254.169.254/32"]}'
```

The mode names the list's role, not the default verdict.

| `mode` | Listed CIDRs | Everything else |
|---|---|---|
| `allow` | dropped | accepted |
| `deny` | accepted | dropped |

Block all egress with `{"mode":"deny","cidrs":[]}` or `{"mode":"allow","cidrs":["0.0.0.0/0"]}`.

## Know what is reachable

From inside a sandbox:

| Destination | Reachable? |
|---|---|
| Internet | Yes, subject to the egress policy |
| Own ports, via `127.0.0.1` | Yes |

## Use the dashboard

The [sandbox detail view](https://platinum.dev/dashboard#sandboxes) has a **Ports** tab. Expose, unexpose, and copy preview URLs there.

## See also

- **[Templates](templates.md)** — bake services into the rootfs that start on boot
- **[Snapshots](snapshots.md)** — exposed ports survive stop and resume
- **[API reference](/docs/api)** — full request and response schemas
