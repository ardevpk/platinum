---
icon: Lock
title: Secrets
description: Store a credential once and let a sandbox spend it against named hosts, without the sandbox ever holding it.
---

A secret is an organization credential a sandbox can spend but never holds. You store the value once. The host's egress proxy writes it into the request headers you name, on the way out to the hosts you allow. Nothing inside the guest holds the value: no environment variable, no file, no token to find.

## Store a secret

`allow` is the exact hostnames the value may be sent to. `headers` is the request headers it may be written into.

```ts
const secret = await client.secrets.create({
  name: "stripe-live",
  value: process.env.STRIPE_KEY!,
  allow: ["api.stripe.com"],
  headers: ["authorization"],
});
```

```python
secret = client.secrets.create(
    "stripe-live",
    os.environ["STRIPE_KEY"],
    allow=["api.stripe.com"],
    headers=["authorization"],
)
```

```bash
printf %s "$STRIPE_KEY" | pt secret create stripe-live \
  --allow api.stripe.com --header authorization
```

```curl
jq -n --arg v "$STRIPE_KEY" \
  '{name:"stripe-live",value:$v,allow:["api.stripe.com"],headers:["authorization"]}' |
curl -X POST $PT_API_URL/v1/secrets \
  -H "Authorization: Bearer $PT_TOKEN" -H 'Content-Type: application/json' -d @-
```

The CLI has no `--value` flag, and the examples above pipe the value rather than typing it. An argument is copied into your shell history, into `ps` for every user on the machine, and into your CI log.

> **The value is never returned.** No endpoint, SDK method, or CLI command gives it back, at any scope, including a platform admin's. Reads return metadata only. If you lose the value, [rotate](#rotate-a-value) it.

## Bind it to a sandbox

A binding is what lets one sandbox spend one secret. Nothing reaches the guest.

```ts
await client.secrets.bind({ sandbox_id: sbx.id, secret: "stripe-live", env_name: "STRIPE" });
```

```python
client.secrets.bind(sandbox_id=sbx.id, secret="stripe-live", env_name="STRIPE")
```

```bash
pt secret bind stripe-live --sandbox $SBX --env-name STRIPE
```

```curl
curl -X POST $PT_API_URL/v1/secrets/bindings \
  -H "Authorization: Bearer $PT_TOKEN" -H 'Content-Type: application/json' \
  -d '{"sandbox_id":"'$SBX'","secret":"stripe-live","env_name":"STRIPE"}'
```

Code in the sandbox then calls the host normally, and sends no credential of its own:

```ts
await sbx.sh("curl -sS https://api.stripe.com/v1/charges");   // the proxy adds Authorization
```

```python
sbx.sh("curl -sS https://api.stripe.com/v1/charges")          # the proxy adds Authorization
```

```bash
pt sandbox exec $SBX 'curl -sS https://api.stripe.com/v1/charges'
```

`env_name` names the binding for the API and the audit log. It is an identity, not an export: no variable of that name exists in the guest.

## Choose the allowed hosts

> **The allowlist is the security boundary.** A sandbox can use a secret against any host in `allow`, and cannot read it — but a host that the sandbox can both write to and read back is equivalent to publishing the credential. Code in the sandbox can send the credential to an allowlisted object store and retrieve it from outside. Allowlist only hosts that consume the credential.

Wildcards are refused. `*.s3.amazonaws.com`, `*.r2.dev` and `*.pages.dev` each name a space of hosts an attacker can register in or write to, so `allow` takes exact names only.

Editing `allow`, `headers` or `on_echo` needs the `secrets:use` scope on top of `secrets:write`, because widening an allowlist to a host you control and then running one command in a bound sandbox reads the value out. See [API keys](api-keys.md#the-secrets-scopes).

```ts
await client.secrets.update(secret.id, { allow: ["api.stripe.com", "files.stripe.com"] });
```

```python
client.secrets.update(secret["id"], allow=["api.stripe.com", "files.stripe.com"])
```

```bash
pt secret update $SEC --allow api.stripe.com,files.stripe.com
```

## Rotate a value

Rotation stores a new value at the next generation. Bindings do not change, so every bound sandbox uses the new value on its next request. Nothing is recreated and nothing restarts.

```ts
await client.secrets.rotate(secret.id, process.env.NEW_STRIPE_KEY!);
```

```python
client.secrets.rotate(secret["id"], os.environ["NEW_STRIPE_KEY"])
```

```bash
printf %s "$NEW_STRIPE_KEY" | pt secret rotate $SEC
```

## Revoke and delete

Unbinding revokes one sandbox's use of a secret. Deleting the secret revokes every binding and erases the stored ciphertext.

```ts
await client.secrets.unbind(binding.id);
await client.secrets.delete(secret.id);
```

```python
client.secrets.unbind(binding["id"])
client.secrets.delete(secret["id"])
```

```bash
pt secret unbind $BINDING
pt secret rm $SEC
```

Both bump the sandbox's secret generation, and the host drops the credential on its next lease.

> **An unbind can carry a `warning`.** The revoke always lands. Re-pushing the sandbox's egress policy afterwards is best effort, and when the host rejects it the dead transform rule stays in the applied policy: every request from that sandbox to the allowed hostname then fails closed. The clients surface it — `warning` on the returned binding, printed as a warning by `pt secret unbind`. Re-apply the policy (`POST /v1/sandboxes/:id/network`, or restart the sandbox) to clear it.

## From the dashboard

The **Secrets** panel, under Developers, performs every operation on this page. It cannot show you a value, because no surface can.

One row describes one secret. It names the allowed hosts, the headers, the echo handling, the generation, and the last lease. A dash under **last used** means no lease is recorded. That is not the same as unused.

**New secret** takes the value once. The form refuses a wildcard hostname before it submits. Your browser drops the value on submit.

**bindings** lists the sandboxes that may spend the secret, and binds another one. A refused bind names every rule the sandbox's egress policy is missing. Add those rules to that sandbox, then bind again.

**Editing the allowed hosts or headers discloses the value.** Add a host you control, run one command in a bound sandbox, and you read the credential. The panel states this at the field. The edit also needs the `secrets:use` scope, so a `403` there is expected.

**rotate** stores a new value at the next generation. Every binding keeps its placeholder. No sandbox needs rebinding.

Reading the inventory is open to every member. Creating, editing, rotating, deleting and binding need owner or admin. The panel hides an action a member cannot take.

The panel reports a control plane that has no secrets keyring. Every route answers `503` until an operator configures one.

## Know what is and isn't protected

The guest cannot read the value. Everything below follows from that being the only claim.

| Property | What actually happens |
|---|---|
| HTTPS only | A transform on port 80 is refused with `426 Upgrade Required`. The request is never sent unarmed, and the value never crosses a plaintext connection. |
| Headers only | The value goes into the headers you name. There is no substitution in a request body, a query string, or a URL path. |
| Unlimited use | A bound sandbox can spend the credential as often as it likes against any allowed host. That is what binding means, and no quota changes it. |
| Response scrubbing | Responses on a bound sandbox are scanned for the value, in the status line, the headers and the body. `on_echo: block` (the default) refuses the response with `502` when the echo is in the **status line or a header** — nothing has reached the guest yet, so it can still be a clean refusal. An echo in the **body** cannot be a `502`: the headers are already on the wire. The proxy drops the buffered output and ends the stream with no chunked terminator, so the guest gets a truncated, unusable response and a closed connection. `redact` replaces the bytes with the literal token `[pt-secret-redacted]` — a constant length, so it does not publish the value's length. |
| Allowlist edits | Anyone who can edit `allow` or `headers` can read the value. Both need `secrets:use` as well as `secrets:write`. |
| Audit | Create, update, rotate, bind, unbind and delete are all in the [audit log](audit.md). The value is not, anywhere. |

> **Response scrubbing is a tripwire, not a defence.** It catches an origin that echoes the credential back by accident. It does not stop a hostile one: any encoding (base64, a hex dump, one byte per response) defeats a byte-for-byte scan. Treat an echo alarm as a signal that the host is not the one you meant to allow.

A sandbox with a binding also runs under stricter proxy rules, because a response the proxy cannot read is a response it cannot scrub:

| On a bound sandbox | Effect |
|---|---|
| `Range`, `If-None-Match`, `If-Match`, `If-Range` | Stripped from the request. A `206` or `304` that arrives anyway is refused. |
| `Accept-Encoding` | Forced to `identity`; compressed responses are not available. |
| `Upgrade`, `TE` | Dropped. No WebSocket or protocol switch to an allowed host. |
| `ETag`, `Content-MD5`, `Digest`, cloud checksum headers | Stripped from the response. Each is a hash of bytes taken before scrubbing. |
| `1xx` responses **from the origin** | Refused: an informational response on a connection carrying a credential is a hard failure, not something to relay. This is about the ORIGIN. The guest still gets a `100 Continue` when it sends `Expect: 100-continue` — the proxy strips the `Expect` (so no origin can be drawn into sending a `1xx`) and generates the `100` itself, so the guest never stalls waiting for one. |

## Use Basic Auth

Store the base64 of `user:pass` and name `Authorization` in `headers`. Encode it before you store it.

```ts
await client.secrets.create({
  name: "legacy-api",
  value: "Basic " + Buffer.from(`${user}:${pass}`).toString("base64"),
  allow: ["legacy.example.com"],
  headers: ["authorization"],
});
```

```python
client.secrets.create(
    "legacy-api",
    "Basic " + base64.b64encode(f"{user}:{pass}".encode()).decode(),
    allow=["legacy.example.com"],
    headers=["authorization"],
)
```

```bash
printf 'Basic %s' "$(printf '%s:%s' "$API_USER" "$API_PASS" | base64)" |
  pt secret create legacy-api --allow legacy.example.com --header authorization
```

A client-side helper that encodes at request time produces a header the proxy never matches, so the credential is not what goes out. Store the finished header value.

## Limits

| Field | Rule |
|---|---|
| `name` | Lowercase, starts with a letter, ≤64 chars. Unique per organization among live secrets, reusable after delete. |
| `value` | 1–4096 bytes. Printable ASCII, space, or tab only: a CR or LF in a header value is request smuggling. |
| `allow` | 1–32 exact hostnames. No wildcards. |
| `headers` | 1–16 names. Framing and proxy-hop headers are refused: `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Upgrade`, `Keep-Alive`, `TE`, `Trailer`, `Expect`, `Proxy-*`. |
| `on_echo` | `block` (default) or `redact`. |
| `description` | ≤500 chars. |
| `env_name` | Uppercase, starts with a letter or underscore, ≤64 chars. Unique per sandbox among live bindings. |
| Bindings | ≤16 per sandbox. |
| Listing | Cursor-paginated, 50 per page by default, 200 maximum. |

Managing secrets is owner and admin only. Members with `secrets:read` can list metadata. Every route answers `503` when the control plane has no secrets keyring configured.

## Command and method reference

| `client.secrets` | |
|---|---|
| `create({ name, value, allow, headers, description?, on_echo? })` | Store a credential; returns metadata |
| `list({ limit?, cursor? })` | `{ items, total, cursor }` |
| `get(id)` | Metadata plus this secret's live bindings |
| `update(id, { name?, description?, allow?, headers?, on_echo? })` | Rename, edit the description, or change the routing decision |
| `rotate(id, value)` | New value, same bindings |
| `delete(id)` | Revoke every binding and erase the value |
| `bind({ sandbox_id, secret, env_name })` | Let one sandbox spend it |
| `unbind(bindingId)` | Revoke one binding |

| Command | What it does |
|---|---|
| `pt secret create <name> --allow h1,h2 --header a,b [--description d] [--on-echo block\|redact]` | Store a secret. The value comes from a hidden prompt or stdin, never a flag. |
| `pt secret list [--limit n] [--cursor c]` | List secrets (metadata only). |
| `pt secret get <id>` | One secret and its live bindings. |
| `pt secret update <id> [--name n] [--description d] [--allow h1,h2] [--header a,b] [--on-echo block\|redact]` | Edit metadata or the routing decision. Takes no value — a new value is `rotate`. |
| `pt secret rotate <id>` | New value from a hidden prompt or stdin. |
| `pt secret rm <id>` | Delete: revokes every binding, erases the value. |
| `pt secret bind <secret> --sandbox <id> --env-name <NAME>` | Bind a secret to a sandbox. |
| `pt secret unbind <bindingId>` | Revoke one binding. Prints a warning if the host refused the updated policy. |

The Python client mirrors this surface with snake_case names, and `platinum.aio` mirrors it again with `await`. See the [TypeScript SDK](sdk/typescript.md) and [Python SDK](sdk/python.md).
