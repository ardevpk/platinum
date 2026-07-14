---
icon: Globe
title: Networking
description: Expose ports with signed preview URLs, revoke access, and control egress per sandbox.
---

Every sandbox has its own IP behind NAT. You expose guest ports through signed preview URLs and restrict outbound traffic with a per-sandbox egress policy.

Self-hosting note: sandboxes sit on the host bridge `pt-br0` (`10.42.0.0/16`, NAT'd via nftables masquerade). Keep that range off your LAN and write host firewall rules against it if you need to fence bridge traffic.

> **Warning: sandboxes on the same host can reach each other.** Same-host traffic stays on the bridge at L2 and never enters the nftables `forward` chain, so egress policy does not restrict it. Sandbox A can reach sandbox B's `10.42.x.x` IP even under a default-deny policy. Do not treat co-located sandboxes as network-isolated.

## Expose a port

The sandbox must be `running` — a sandbox still provisioning or stopped returns `409` (`sandbox_not_running`).

```ts
const { url, token } = await sbx.expose(8000, { ttlSeconds: 3600 });
```

```python
res = sbx.expose(8000, ttl_seconds=3600)
print(res["url"])
```

```bash
curl -X POST "$API/v1/sandboxes/$ID/expose" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"port": 8000, "ttl_seconds": 3600}'
```

Response:

```jsonc
{
  "url":        "https://8000-<sbxid>.sbx.platinum.dev/?t=<hmac>",
  "port":       8000,
  "sandbox_id": "sbx_…",
  "token":      "<hmac>",   // omitted when public: true
  "public":     false
}
```

- `ttl_seconds` is 1..31536000, default 86400 (1 day). `0` is not "no expiry" — it is rejected with `400 {"error":"invalid request body","code":"bad_request"}` (`too_small` in `issues[]`).
- `public: true` drops the token: anyone with the URL can reach the port.
- Re-calling `/expose` on the same port mints a fresh token with a new expiry.
- Ports exposed at create time via the `expose` field ([Quickstart](quickstart.md)) are readable with `sbx.exposedUrl(port)` (Python: `sbx.exposed_url(port)`).

## Preview URLs and tokens

```
https://<port>-<sbxid-short>.sbx.platinum.dev/<path>?t=<hmac>
```

- `<sbxid-short>` is the lowercase ULID tail of `sbx_<ULID>` (drop the `sbx_` prefix).
- `?t=` is required for private exposures, absent for public ones. Unexposed ports 404.
- WebSocket upgrades are proxied end-to-end.
- URLs stay valid if the sandbox migrates to another host.

If a request hits an exposed-port URL of a `stopped` or `archived` sandbox, the edge proxy resumes it, waits for `running`, then forwards the request. The wait is bounded by `AUTO_RESUME_MS` (default 30 s).

## Revoke access

Kill one leaked token without tearing down the exposure. `reason` is optional, max 200 characters.

```ts
await sbx.revokeExposeToken(token, "leaked in a screenshot");
```

```python
sbx.revoke_expose_token(token, reason="leaked in a screenshot")
```

```bash
curl -X POST "$API/v1/sandboxes/$ID/expose/revoke" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"token": "<the t= value>", "reason": "leaked"}'
```

To stop exposing the port entirely:

```ts
await sbx.unexpose(8000);
```

```python
sbx.unexpose(8000)
```

```bash
curl -X DELETE "$API/v1/sandboxes/$ID/expose/8000" \
  -H "Authorization: Bearer $PT_TOKEN"
```

Unexposing bumps the port's token generation: every previously minted token stays dead even if you re-expose the same port later.

Revocations propagate to the edge two ways — an instant Postgres `NOTIFY` push and a 30-second poll. Usually a revoked token stops working immediately; if the push is lost (for example behind a transaction pooler), the worst-case staleness is about 30 s.

## Set an egress policy

Filtering is CIDR-only — there is no port granularity. The sandbox must be `running`.

```ts
await sbx.setEgressPolicy({ mode: "allow", cidrs: ["10.0.0.0/8", "169.254.169.254/32"] });
```

```python
sbx.set_egress_policy("allow", ["10.0.0.0/8", "169.254.169.254/32"])
```

```bash
curl -X POST "$API/v1/sandboxes/$ID/egress-policy" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"mode": "allow", "cidrs": ["10.0.0.0/8", "169.254.169.254/32"]}'
```

The mode names describe the list's role, not the default verdict:

- `allow` — listed CIDRs are dropped, everything else is accepted.
- `deny` — listed CIDRs are accepted, everything else is dropped.

To kill all egress, send `{"mode":"deny","cidrs":[]}` or `{"mode":"allow","cidrs":["0.0.0.0/0"]}`.

> **Warning: `{"mode":"deny","cidrs":["0.0.0.0/0"]}` does NOT kill egress.** In `deny` mode the listed CIDRs are *accepted* — `0.0.0.0/0` matches every packet, so this policy allows everything. Use one of the two kill-all forms above.

The apply is synchronous: the control plane waits up to 5 s for the host to install the nftables rules, then returns `504 apply timed out` or `500 apply failed` on error. The applied policy is persisted at `metadata.egress` and readable via `GET /v1/sandboxes/:id`.

> **Warning: egress policy is not a hard security boundary.** A process in the guest can spoof its source IP to slip past its own rules — there is no anti-spoof rule yet. It also never restricts same-host sandbox-to-sandbox traffic (see above).

## Reachability

From inside a sandbox you can reach the internet (NAT'd, subject to your egress policy), other ports on the same sandbox via `127.0.0.1`, and other sandboxes on the same host. You cannot reach the in-VM agent over TCP (it has no TCP listener — the control plane talks to it over an authenticated host-private channel) or the control plane's Postgres.

## See also

- **[Templates](templates.md)** — bake services into the rootfs that start on boot
- **[Persistence](persistence.md)** — exposed ports survive pause/resume; auto-resume wakes a stopped sandbox
