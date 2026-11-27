---
icon: Globe
title: Networking & ports
description: Expose sandbox ports as signed preview URLs or raw TCP, and control outbound traffic per sandbox by address or hostname.
---

Expose HTTP ports as signed preview URLs and other TCP services on a public port. Control each sandbox's outbound traffic by address or hostname.

## Expose ports at create

Pass up to 8 ports in `expose`. They open when the sandbox reaches `running`.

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

The sandbox must be `running`. The response has the preview `url`, plus the `token` for a private exposure.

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

| Rule | Behavior |
|---|---|
| Default token TTL | 1 day |
| `public: true` | No token. Anyone with the URL can reach the port. |
| Re-expose a port | Mints a fresh token with a new expiry. |

## Serve a preview from the default template

`pt-base` has Python, so `http.server` is enough to try a preview. Start it as a [managed process](processes.md), because `exec` ends the processes it started when the call returns.

```ts
await sbx.process.start({ cmd: ["python3", "-m", "http.server", "8000"] });
const { url } = await sbx.expose(8000);
console.log(url);
```

```python
sbx.process.start(["python3", "-m", "http.server", "8000"])
res = sbx.expose(8000)
print(res["url"])
```

```bash
pt api POST /v1/sandboxes/$ID/processes -d '{"cmd":["python3","-m","http.server","8000"]}'
pt sandbox expose $ID 8000
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/processes" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"cmd":["python3","-m","http.server","8000"]}'
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/expose" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"port": 8000}'
```

A private exposure's `url` already includes its token, so open it directly.

## Use preview URLs

```
https://<port>-<sbxid-short>.<region>.sbx.platinum.dev/<path>?t=<token>
```

- `<sbxid-short>` is the lowercase ULID of `sbx_<ULID>`, without the `sbx_` prefix. `<region>` is the sandbox's region, such as `eu-west`.
- A private exposure needs its token as `?t=` or the `x-pt-preview-token` header. The Daytona SDKs' `x-daytona-preview-token` works too.
- WebSocket upgrades pass through.
- Your app has 100 s to start a response, and a started response may go 100 s without a byte. Stream a long answer with a keepalive, such as an SSE comment, at least every 100 s.
- A request with a valid token to a stopped or archived sandbox starts it, then forwards the request. See [Auto-resume](sandboxes.md#auto-resume).

## Expose a raw TCP port

Use `protocol: "tcp"` for a service that does not speak HTTP, such as a game server, a database, or SSH. The response gives a `host` and a `public_port` to connect to.

```ts
const { host, public_port } = await sbx.expose(25565, { protocol: "tcp" });
// a Minecraft client joins host:public_port
```

```python
res = sbx.expose(25565, protocol="tcp")
print(f'{res["host"]}:{res["public_port"]}')
```

```bash
pt sandbox expose $ID 25565 --tcp
# 25565-01k0abc….eu-west.sbx.platinum.dev:20001
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/expose" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"port": 25565, "protocol": "tcp"}'
# {"port":25565,"protocol":"tcp","public":true,"host":"25565-01k0abc….eu-west.sbx.platinum.dev","public_port":20001,"url":"tcp://25565-01k0abc….eu-west.sbx.platinum.dev:20001",…}
```

`expose: [{ port: 25565, protocol: "tcp" }]` works at create too. Re-exposing a port keeps its `public_port`.

> **Warning:** a TCP port is public. Anyone who knows the address can connect, so the service must authenticate clients itself. `public: false` with `protocol: "tcp"` returns `400`.

- `proxy_protocol: true` (`--proxy-protocol`) sends a PROXY v1 line with the client's address first, for servers that expect it, such as Paper or Velocity. Without it the guest sees the host's address.
- `direct: true` (`--direct`) also opens `public_port` on the sandbox's host, as `direct_url`, for one hop less. That address changes if the sandbox moves hosts, so keep the region address as the fallback.
- A new connection to a stopped sandbox starts it, unless `auto_resume` is `false`. Unexpose closes the port and every open connection.

## Revoke one token

Revoke a leaked token and keep the exposure:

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

> **Warning:** unexpose kills every token ever minted for the port. They stay dead after a later re-expose.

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

## Block internet access

Set `allowInternetAccess: false` at create. The sandbox never has a route out. This is the same policy as `denyOut: ["0.0.0.0/0"]`.

```ts
const sbx = await client.sandboxes.create(
  { allowInternetAccess: false },
  { waitForRunning: true },
);
```

```python
sbx = client.sandboxes.create(allow_internet_access=False, wait_for_running=True)
```

```bash
pt sandbox network $ID --no-internet
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"template": "pt-base", "allow_internet_access": false}'
```

## Allow only some destinations

`allowOut` takes IPv4 addresses, CIDR blocks, hostnames, and `*.` wildcards. `denyOut` takes addresses only. A hostname allow-list needs `denyOut` with the literal `0.0.0.0/0` to block everything else. The API rejects it without one.

```ts
const sbx = await client.sandboxes.create({
  network: {
    allowOut: ["api.example.com", "*.github.com", "8.8.8.8"],
    denyOut: ({ allTraffic }) => [allTraffic],
  },
});
```

```python
sbx = client.sandboxes.create(network={
    "allow_out": ["api.example.com", "*.github.com", "8.8.8.8"],
    "deny_out": lambda ctx: [ctx.all_traffic],
})
```

```bash
pt sandbox network $ID --allow-out api.example.com,*.github.com,8.8.8.8 --deny-out all
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/network" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"allow_out": ["api.example.com", "*.github.com", "8.8.8.8"], "deny_out": ["0.0.0.0/0"]}'
```

- Address allows win, then address denies, then hostname rules.
- `*.github.com` matches subdomains of `github.com`, not `github.com` itself.
- Hostnames are read from the TLS server name on port 443 and the `Host` header on port 80. Other ports and requests by IP are filtered by address.
- DNS to `1.1.1.1` and `8.8.8.8` on port 53 stays open.
- A redirect to another host needs its own rule. `https://s3.amazonaws.com/`, for example, redirects to `aws.amazon.com`.
- A TLS connection is checked once, by its first server name, except for a host with a header rule.
- Platinum resolves an allowed name itself, so a sandbox cannot reach another address by claiming it. On ports 80 and 443, a name that resolves to an allowed address is allowed.

## Combine secrets with network access

A [secret](secrets.md) binding adds an exact credential route. It does not replace your network policy.

| Network access | After attaching a secret |
|---|---|
| Open | Every destination stays reachable. Only the secret's exact HTTPS hosts receive the credential. |
| Restricted | The secret's exact hosts become reachable. Everything else stays blocked. |
| Custom | Your rules stay active. Address denies still block matching secret hosts. |

Removing the last binding restores your own policy. Credential transforms work over HTTP/1.1 on port 443 only, not QUIC, HTTP/3, HTTP/2, gRPC, ECH, mTLS, or pinned certificates.

## Update the policy on a running sandbox

`updateNetwork` replaces the whole policy. It does not merge. An empty object clears every rule.

```ts
await sbx.updateNetwork({ denyOut: ["8.8.8.8"] });
await sbx.updateNetwork({});
```

```python
sbx.update_network({"deny_out": ["8.8.8.8"]})
sbx.update_network({})
```

```bash
pt sandbox network $ID --deny-out 8.8.8.8
pt sandbox network $ID --show
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/network" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"deny_out": ["8.8.8.8"]}'
```

The policy survives stop and start, and a clone or fork inherits it. Read it with `GET /v1/sandboxes/$ID/network`.

## Exit through a residential IP

A residential proxy sends the sandbox's web traffic (ports 80 and 443) out through a home-network IP. Use it when a site blocks datacenter traffic. Your org must have [bought credits](billing.md#add-credits): trial and promotional credit do not count, and the request gets `402 residential_proxy_requires_payment`.

```ts
const sbx = await client.sandboxes.create({ network: { residentialProxy: true } });
await sbx.updateNetwork({ residentialProxy: { country: "us" } });
```

```python
sbx = client.sandboxes.create(network={"residential_proxy": True})
sbx.update_network({"residential_proxy": {"country": "us"}})
```

```bash
pt sandbox create --residential-proxy on
pt sandbox network $ID --residential-proxy us
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"template": "pt-base", "network": {"residential_proxy": {"country": "us"}}}'
```

| Option | Meaning |
|---|---|
| `true` | On. The exit can be in any country. |
| `country` | ISO 3166-1 alpha-2 code of the exit country, such as `us` or `de`. |
| `bypass` | Hosts that connect directly, exact or `*.wildcard`. Common package registries, GitHub, and `*.platinum.dev` always do. |
| `false` | Off. |

- Each sandbox keeps its own exit IP while that home connection is online, then moves to another one, in the same country when set. A request during the switch can fail.
- Web traffic never falls back to the datacenter address. If your org runs out of credits, web connections stop within 5 minutes.
- UDP is dropped except DNS. Other TCP ports leave from the datacenter address.
- Billed per GiB in both directions, as **Residential proxy** on the [usage page](billing.md).

## Add headers to outbound requests

A rule in `network.rules` adds headers to requests to one host. A rule grants no access, so list the host in `allowOut` too when you block other traffic.

```ts
await sbx.updateNetwork({
  rules: { "api.example.com": [{ transform: { headers: { "X-Tenant": "acme" } } }] },
});
```

```python
sbx.update_network({
    "rules": {"api.example.com": [{"transform": {"headers": {"X-Tenant": "acme"}}}]},
})
```

```bash
pt sandbox network $ID --header 'api.example.com:X-Tenant:acme'
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/network" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"rules": {"api.example.com": [{"transform": {"headers": {"X-Tenant": "acme"}}}]}}'
```

- Platinum terminates TLS for a host with a rule, with a certificate authority trusted only inside that sandbox. It verifies the origin's certificate. Other hosts pass through untouched.
- Framing headers are rejected: `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Upgrade`, `Keep-Alive`, `TE`, `Trailer`, `Expect`, and `Proxy-*`.
- Rule values are readable from `GET /v1/sandboxes/$ID/network`. For a credential, use a [secret](secrets.md). Its value is never returned, and a rule carrying one is refused on port 80 with `426`.

## Understand a blocked connection

A blocked TCP connection can look open, because Platinum accepts it before it reads the hostname. A blocked HTTP request returns `403` with `X-Platinum-Egress: blocked`. A blocked HTTPS connection closes without a TLS handshake.

## Set an address policy (original API)

`setEgressPolicy` filters by CIDR only. It is not a hard security boundary: a process in the sandbox can spoof its source IP to evade it.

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

The mode names the default verdict, not the list's role:

| `mode` | Listed CIDRs | Everything else |
|---|---|---|
| `allow` | dropped | accepted |
| `deny` | accepted | dropped |

Block all egress with `{"mode":"deny","cidrs":[]}`. Link-local `169.254.0.0/16`, home of cloud metadata addresses, is blocked for every sandbox.

## Use the dashboard

The [sandbox view](https://www.platinum.dev/dashboard#sandboxes) has a **Ports** tab for preview URLs and a **network** panel for the policy and request headers. Changes apply at once.

## Limits

| Limit | Value |
|---|---|
| Ports in `expose` at create | 8 |
| Preview WebSocket messages | 8 MiB from the client, 128 MiB from your app. A larger message closes the connection. |
| Preview WebSockets | 1024 open per sandbox, 256 per client address across all previews. Past either, `503` with `retry-after`. |
| Preview response start | 100 s after the request ends, else `504` with `response-header-timeout`. |
| Preview response idle | 100 s without a byte closes it. |
| TCP exposures | 8 per sandbox, 32 per organization per region. |
| TCP connections | 256 open per port, 64 from one address. |
| TCP during platform deploys | An open connection can drop. Reconnect to the same address. |
| UDP | Not supported. |

## See also

- **[Templates](templates.md)**: bake services into the image that start on boot
- **[Snapshots](snapshots.md)**: exposed ports survive stop and resume
- **[AI agent security](/blog/ai-agent-security-sandbox)**: an egress allowlist with secrets, tested
- **[API reference](/docs/api)**: request and response schemas
