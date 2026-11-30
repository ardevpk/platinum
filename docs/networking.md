---
icon: Globe
title: Networking & ports
description: Put a sandbox's app on a URL, and control what the sandbox can reach.
---

Expose a port to get a signed preview URL, or a public TCP address for anything that isn't HTTP. Outbound, you can block the internet, allow only some hosts, or add headers. The dashboard's **Network** tab does the same.

## Quickstart

```ts
await sbx.process.start({ cmd: ["python3", "-m", "http.server", "8000"] });
const { url } = await sbx.expose(8000);
console.log(url); // open it in a browser
```
```python
sbx.process.start(["python3", "-m", "http.server", "8000"])
print(sbx.expose(8000)["url"])  # open it in a browser
```
```bash
pt api POST /v1/sandboxes/$ID/processes -d '{"cmd":["python3","-m","http.server","8000"]}'
pt sandbox open $ID 8000
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/processes" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"cmd":["python3","-m","http.server","8000"]}'
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/expose" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"port": 8000}'
```

Run servers as a [managed process](processes.md), since `exec` kills what it started when it returns. The `url` already carries its token.

## Expose ports at create

```ts
const sbx = await client.sandboxes.create(
  { template: "pt-base", expose: [{ port: 8000 }, { port: 3000, public: true }] },
  { waitForRunning: true },
);
sbx.exposedUrl(8000);
```
```python
sbx = client.sandboxes.create(
    template="pt-base",
    expose=[{"port": 8000}, {"port": 3000, "public": True}],
    wait_for_running=True,
)
sbx.exposed_url(8000)
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template": "pt-base", "expose": [{"port": 8000}, {"port": 3000, "public": true}]}'
```

Up to 8 ports at create. The CLI has no create flag for this, so use `pt sandbox expose` afterwards.

## Expose a port after create

```ts
const { url, token } = await sbx.expose(8000, { ttlSeconds: 3600 });
```
```python
res = sbx.expose(8000, ttl_seconds=3600)
```
```bash
pt sandbox expose $ID 8000
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/expose" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"port": 8000, "ttl_seconds": 3600}'
```

The sandbox must be `running`. Calling it again on the same port gives you a fresh token.

| Field | Default | What it does |
|---|---|---|
| `port` | | The port your app listens on. |
| `public` | `false` | `true` drops the token. Anyone with the URL gets in. |
| `ttl_seconds` | `86400` (1 day) | How long the token lasts. Max 1 year. |
| `protocol` | `http` | `tcp` for a [raw TCP port](#expose-a-raw-tcp-port). |

## Use preview URLs

```
https://<port>-<sbxid-short>.sbx.platinum.dev/?t=<token>
```

- `<sbxid-short>` is the sandbox id without `sbx_`, lowercased.
- A private URL needs its token, as `?t=` or the `x-pt-preview-token` header.
- A request to a stopped or archived sandbox starts it, then goes through. The token is checked first. Turn this off with [`auto_resume: false`](sandboxes.md#auto-resume).
- WebSockets work. Messages can be up to 8 MiB from the client and 128 MiB from your app.
- Your app has 100 seconds to start a response, and 100 seconds between bytes after that. Stream long answers.

## Expose a raw TCP port

For a service that doesn't speak HTTP: a game server, a database, SSH.

```ts
const { host, public_port } = await sbx.expose(25565, { protocol: "tcp" });
```
```python
res = sbx.expose(25565, protocol="tcp")
print(f'{res["host"]}:{res["public_port"]}')
```
```bash
pt sandbox expose $ID 25565 --tcp
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/expose" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"port": 25565, "protocol": "tcp"}'
```

Connect to `host:public_port`. Re-exposing keeps the same address.

- A TCP port is always public, so your service must do its own auth. `public: false` is refused.
- `proxy_protocol: true` (`--proxy-protocol`) sends a PROXY v1 line first, so your server sees each client's real address. Leave it off unless your server expects it.
- `direct: true` (`--direct`) also opens the port on the sandbox's host, as `direct_url`, one hop shorter. It changes if the sandbox moves hosts, so keep `host` as the fallback.
- A new connection to a stopped sandbox starts it.
- UDP is not supported.

## Revoke a token

Kill one leaked token without taking the port down.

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
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/expose/revoke" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"token": "<the t= value>", "reason": "leaked"}'
```

## Unexpose a port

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
curl -X DELETE "$PT_API_URL/v1/sandboxes/$ID/expose/8000" -H "Authorization: Bearer $PT_TOKEN"
```

This kills every token ever issued for the port. They stay dead even if you expose it again.

## Block internet access

```ts
const sbx = await client.sandboxes.create({ template: "pt-base", allowInternetAccess: false });
```
```python
sbx = client.sandboxes.create(template="pt-base", allow_internet_access=False)
```
```bash
pt sandbox network $ID --no-internet
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"template": "pt-base", "allow_internet_access": false}'
```

At create, the block is in place before the sandbox boots. It is the same as `denyOut: ["0.0.0.0/0"]`.

## Allow only some destinations

```ts
const sbx = await client.sandboxes.create({
  template: "pt-base",
  network: {
    allowOut: ["api.example.com", "*.github.com", "8.8.8.8"],
    denyOut: ({ allTraffic }) => [allTraffic],
  },
});
```
```python
sbx = client.sandboxes.create(template="pt-base", network={
    "allow_out": ["api.example.com", "*.github.com", "8.8.8.8"],
    "deny_out": lambda ctx: [ctx.all_traffic],
})
```
```bash
pt sandbox network $ID --allow-out api.example.com,*.github.com,8.8.8.8 --deny-out all
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/network" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"allow_out": ["api.example.com", "*.github.com", "8.8.8.8"], "deny_out": ["0.0.0.0/0"]}'
```

- `allowOut` takes IPs, CIDRs, hostnames and `*.` wildcards. `denyOut` takes addresses only.
- A hostname list needs `0.0.0.0/0` in `denyOut`. Without it the API refuses the policy.
- Address allows beat denies. An address deny beats a hostname allow.
- `*.github.com` matches subdomains, not `github.com` itself.
- Hostnames are matched on ports 80 and 443 only. Other ports are filtered by address.
- A redirect to another host needs its own rule.

A blocked HTTP request gets `403` with `X-Platinum-Egress: blocked`. A blocked HTTPS connection closes before the TLS handshake.

## Change the policy on a running sandbox

```ts
await sbx.updateNetwork({ denyOut: ["8.8.8.8"] });
await sbx.updateNetwork({}); // clear every rule
```
```python
sbx.update_network({"deny_out": ["8.8.8.8"]})
sbx.update_network({})  # clear every rule
```
```bash
pt sandbox network $ID --deny-out 8.8.8.8
pt sandbox network $ID --show
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/network" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"deny_out": ["8.8.8.8"]}'
```

Each call replaces the whole policy, with no restart. The policy survives stop and start, and clones and forks inherit it. Read it back with `GET /v1/sandboxes/$ID/network`.

The older `setEgressPolicy({ mode, cidrs })` (`pt sandbox egress`) still works. `mode: "allow"` blocks the listed CIDRs, `mode: "deny"` allows only them.

## Add headers to outbound requests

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
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/network" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"rules": {"api.example.com": [{"transform": {"headers": {"X-Tenant": "acme"}}}]}}'
```

- A rule grants no access. If you block other traffic, list the host in `allowOut` too.
- Framing headers (`Host`, `Content-Length`, `Transfer-Encoding`, `Connection` and the like) and `Proxy-` headers are refused.
- Rule values are readable back from the policy. For credentials, use a [secret](secrets.md).

For HTTPS, Platinum terminates TLS for that host only, with a certificate authority trusted inside this sandbox alone.

## Combine secrets with network access

A [secret](secrets.md) adds routes to its own hosts and never replaces your policy. On a restricted sandbox, its hosts become reachable and the rest stays blocked.

## Exit through a residential IP

Send web traffic (ports 80 and 443) out through a home-network IP, for sites that block datacenter addresses.

```ts
const sbx = await client.sandboxes.create({ template: "pt-base", network: { residentialProxy: true } });
await sbx.updateNetwork({ residentialProxy: { country: "us" } });
```
```python
sbx = client.sandboxes.create(template="pt-base", network={"residential_proxy": True})
sbx.update_network({"residential_proxy": {"country": "us"}})
```
```bash
pt sandbox create -t pt-base --residential-proxy on
pt sandbox network $ID --residential-proxy us
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"template": "pt-base", "network": {"residential_proxy": {"country": "us"}}}'
```

| Option | What it does |
|---|---|
| `true` | On, any country. |
| `country` | Two-letter exit country, like `us` or `de`. |
| `bypass` | Hosts that connect directly. Package registries, GitHub and `*.platinum.dev` always do. |

- Your org needs [bought credits](billing.md#add-credits). Trial and promo credit don't count. Otherwise you get `402 residential_proxy_requires_payment`.
- UDP other than DNS is dropped while it's on.
- Billed per GiB in both directions, as **Residential proxy** on the [usage page](billing.md).
- If the proxy drops, or your credits run out, traffic fails. It never falls back to the datacenter address.

## Limits

| Limit | Value |
|---|---|
| Ports at create | 8 |
| Exposed ports per sandbox | 64 |
| TCP ports per sandbox | 8 |
| TCP ports per organization, per region | 32 |
| Open connections per TCP port | 256, 64 from one address |
| Preview WebSockets per sandbox | 1024, 256 from one address |
| Live token revocations per organization | 1000 |

## Errors

| Status | `code` | Meaning |
|---|---|---|
| `409` | `exposure_limit` | The sandbox already has 64 exposed ports. |
| `409` | `tcp_exposure_limit` | Too many TCP ports on the sandbox or the org. |
| `409` | `revocation_limit` | Too many live revocations. Unexpose the port instead. |
| `503` | `tcp_ports_exhausted` | No free public TCP port in the region. |
| `402` | `residential_proxy_requires_payment` | Buy credits to use the residential proxy. |

## See also

- **[Processes](processes.md)**: run the server behind a preview URL.
- **[Secrets](secrets.md)**: send credentials without putting them in the sandbox.
- **[API reference](/docs/api)**: full request and response schemas.
