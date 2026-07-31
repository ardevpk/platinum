---
icon: Lock
title: Secrets
description: Store a credential once and let a sandbox spend it against named hosts, without the sandbox ever holding it.
---

A secret is an organization credential a sandbox can spend but never holds. You store the value once. The host's egress proxy writes it into the request headers you name, on the way out to the hosts you allow. Nothing inside the guest holds the value: no environment variable, no file, no placeholder, nothing to find.

Attach one when you create the sandbox, and the egress it needs is applied before the VM boots:

```ts
const sbx = await client.sandboxes.create({ template: "pt-base", secrets: ["stripe-live"] });
```

```python
sbx = client.sandboxes.create(template="pt-base", secrets=["stripe-live"])
```

```bash
pt sandbox create -t pt-base --secret stripe-live
```

Code in that sandbox then calls `api.stripe.com` normally and sends no credential of its own.

## What a header transform can and cannot carry

The mechanism is exactly one thing: the proxy writes a stored string into a named request header, over HTTPS, on port 443, to an exact hostname. Read this before you design around it, because the boundary is sharp and it is not a roadmap item.

It carries a **static, pre-formatted credential presented in a header**:

| Works | Examples |
|---|---|
| `Authorization: Bearer <token>` | OpenAI, Anthropic, Stripe, Linear, GitHub personal access tokens, most REST APIs |
| `x-api-key: <key>` and other bare-value headers | Anthropic, SendGrid, Resend, Brave Search |
| `Authorization: Basic <base64>` | anything with a fixed user:password — [encode it before you store it](#use-basic-auth) |

It cannot carry a credential the client **computes over**, and no future version will:

| Does not work | Why not |
|---|---|
| AWS SigV4 (S3, Bedrock, DynamoDB, anything `aws-sdk`) | the client derives a per-request signature from the secret key, the canonical request, a payload hash and a timestamp. The key itself never appears in a header. A proxy that sets a header cannot produce a signature over a request it did not build. |
| HMAC body signing (Shopify, Slack, most outbound webhooks) | the signature covers the request body, which is built inside the guest. |
| S3 / GCS presigned URLs | the credential is computed into a query string, often minutes before the request is made, sometimes on a different machine. |
| GCP service-account JSON | the client signs a JWT with a private key and exchanges it for an access token. Two round trips and a signature, none of them a static header. |
| OAuth2 `client_secret` in a token request | it is a form-body parameter. There is no body or query substitution — headers only. |
| Database connections (Postgres, MySQL, Mongo, Redis) | not HTTP. The proxy never sees the protocol. |
| SSH, and git over SSH | not HTTP, and the credential is a private key used in a handshake. |
| mTLS client certificates | the private key is used in the TLS handshake the guest performs. |

The credential destination is HTTP/1.1 over TLS. Clients that require end-to-end
HTTP/2 or gRPC, certificate pinning, a custom client trust implementation,
WebSocket upgrade, or mTLS are not compatible with the transform path. Ordinary
traffic to other destinations is spliced through without TLS termination.

**If your credential is on the second table, do not force it.** The honest alternative is to give the sandbox a credential you are willing to lose: a short-lived STS session token with a tight policy, a deploy key scoped to one repository, a PAT scoped to one resource. Put that in `env` and treat the sandbox as holding it, because it does. Putting the long-lived root credential in an environment variable to work around this page is strictly worse than either design.

## Store a secret

`allow` is the exact hostnames the value may be sent to. `headers` is the request headers it may be written into.

**Store the finished header value.** The proxy writes `value` into the header verbatim: it does not add a scheme, a prefix or a space. A key stored bare and written into `authorization` produces `Authorization: sk_live_…`, which every API rejects. Store `Bearer sk_live_…` for `authorization`, and the bare key for `x-api-key`.

```ts
const secret = await client.secrets.create({
  name: "stripe-live",
  value: `Bearer ${process.env.STRIPE_KEY!}`,   // the FINISHED header value
  allow: ["api.stripe.com"],
  headers: ["authorization"],
});
```

```python
secret = client.secrets.create(
    "stripe-live",
    f"Bearer {os.environ['STRIPE_KEY']}",   # the FINISHED header value
    allow=["api.stripe.com"],
    headers=["authorization"],
)
```

```bash
printf 'Bearer %s' "$STRIPE_KEY" | pt secret create stripe-live \
  --allow api.stripe.com --header authorization
```

```curl
jq -n --arg v "Bearer $STRIPE_KEY" \
  '{name:"stripe-live",value:$v,allow:["api.stripe.com"],headers:["authorization"]}' |
curl -X POST $PT_API_URL/v1/secrets \
  -H "Authorization: Bearer $PT_TOKEN" -H 'Content-Type: application/json' -d @-
```

The CLI has no `--value` flag, and the examples above pipe the value rather than typing it. An argument is copied into your shell history, into `ps` for every user on the machine, and into your CI log.

> **The value is never returned.** No endpoint, SDK method, or CLI command gives it back, at any scope, including a platform admin's. Reads return metadata only. If you lose the value, [rotate](#rotate-a-value) it.

## Attach it at create

This is the primary flow. Each entry is a secret id or a secret name; up to 16 per sandbox.

```ts
const sbx = await client.sandboxes.create({
  template: "pt-base",
  secrets: ["stripe-live", { secret: "openai", header: "authorization" }],
});
```

```python
sbx = client.sandboxes.create(
    template="pt-base",
    secrets=["stripe-live", {"secret": "openai", "header": "authorization"}],
)
```

```bash
pt sandbox create -t pt-base --secret stripe-live --secret openai
```

```curl
curl -X POST $PT_API_URL/v1/sandboxes \
  -H "Authorization: Bearer $PT_TOKEN" -H 'Content-Type: application/json' \
  -d '{"template":"pt-base","secrets":["stripe-live",{"secret":"openai","header":"authorization"}]}'
```

Two things happen that attaching afterwards cannot do. The egress each secret needs — its allowed hostnames, and the header the value lands in — is derived and applied to the VM's interface **before first boot**, so the sandbox is never up with the destination reachable and the credential absent. The sandbox's public proxy certificate and trust settings are written into its root filesystem before the VM starts; the private signing key remains on the host. This preparation does not make a guest call and does not add a second readiness wait. And an entry that does not resolve fails the create: you never get a sandbox that exists but cannot spend what it was created with.

The template must contain one of the supported system CA bundle layouts. A
minimal custom image with no CA bundle fails the secret-attached create closed;
it does not boot with a half-armed credential path. Also, secret-attached
sandboxes reserve `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `SSL_CERT_FILE`
and `CURL_CA_BUNDLE` for the platform trust bundle. A create or new attachment
that also defines one of those environment variables is rejected with
`secret_tls_env_conflict`.

Trust reaches the guest through those variables, not by rewriting the system
trust store. A client that reads only the system store, and honours none of
them, will reject the proxy certificate. GNU `wget` is the common case:

```bash
wget https://api.example.com/v1/me
# ERROR: The certificate of 'api.example.com' is not trusted.

# works — point it at the bundle
wget --ca-certificate=$SSL_CERT_FILE https://api.example.com/v1/me
```

`curl`, Python (`requests` and `urllib`), Node and anything using OpenSSL's
`SSL_CERT_FILE` need no change. Prefer those inside a secret-attached sandbox.

The object form covers the two things that cannot be defaulted:

| Field | Meaning |
|---|---|
| `secret` | Secret id (`sec_…`) or name. A bare string entry is this field. |
| `alias` | The key this binding is addressed by. Defaults to the secret's own name. Use it to attach the same shape twice under different keys. |
| `header` | Which of that secret's own `headers[]` the value lands in. Must be one of them. Use it when two secrets compete for one header on one host. |

## Attach to a sandbox that already exists

`bind` adds one binding. `secrets.set` replaces the whole set declaratively, which is what you want on a redeploy: it diffs against what is attached, leaves unchanged entries alone, and re-sending the same set is a genuine no-op rather than a re-mint that disarms every credential on the box.

```ts
await client.secrets.bind({ sandbox_id: sbx.id, secret: "stripe-live", alias: "stripe" });
await sbx.secrets.set(["stripe-live", "openai"]);   // make the set be exactly this
```

```python
client.secrets.bind(sandbox_id=sbx.id, secret="stripe-live", alias="stripe")
sbx.secrets.set(["stripe-live", "openai"])          # make the set be exactly this
```

```bash
pt secret bind stripe-live --sandbox $SBX --alias stripe
```

```curl
curl -X PUT $PT_API_URL/v1/sandboxes/$SBX/secrets \
  -H "Authorization: Bearer $PT_TOKEN" -H 'Content-Type: application/json' \
  -d '{"secrets":["stripe-live","openai"]}'
```

`alias` is an identity for the API, the audit log and the detach call. It is **not** an export: no variable of that name exists in the guest. `env_name` is the same field under the name it shipped with, still accepted everywhere and still returned alongside `alias`; the two are always equal, and sending two that disagree is a `400`.

## Call the API from inside the sandbox

Nothing changes in your code except that you stop supplying the credential:

```ts
await sbx.sh("curl -sS https://api.stripe.com/v1/charges");   // the proxy adds Authorization
```

```python
sbx.sh("curl -sS https://api.stripe.com/v1/charges")          # the proxy adds Authorization
```

```bash
pt sandbox exec $SBX 'curl -sS https://api.stripe.com/v1/charges'
```

### Client libraries that refuse to start without a key

Most vendor SDKs raise at construction time if no API key is present, which looks like a wall: there is no key to give them, and there never will be one inside the guest.

Pass a dummy. **The proxy sets the header, it does not append one** — whatever the guest put there is overwritten on the way out.

```ts
const openai = new OpenAI({ apiKey: "unused" });   // overwritten by the proxy
```

```python
client = OpenAI(api_key="unused")   # overwritten by the proxy
```

```bash
# proof, from inside the box: a junk credential still gets a 200
pt sandbox exec $SBX 'curl -so /dev/null -w "%{http_code}\n" \
  -H "authorization: Bearer junk" https://api.openai.com/v1/models'
```

The same holds for any client that sets the header itself, including one that reads `OPENAI_API_KEY` from an env var you set to a placeholder. Use an obviously-fake value so nobody later mistakes it for a real one.

## See what a sandbox carries

Nothing appears inside the guest, so the control plane is the only place that can answer "is this credential live?". It returns descriptors only: hostnames, header names, and a state. No value, no placeholder, not even a redaction marker.

```ts
const s = await sbx.secrets.list();
if (s.state !== "armed") console.log(s.state, s.secrets.map((x) => `${x.alias}=${x.state}`));
```

```python
s = sbx.secrets.list()
if s["state"] != "armed":
    print(s["state"], [(x["alias"], x["state"]) for x in s["secrets"]])
```

```bash
pt sandbox secrets $SBX
```

```curl
curl $PT_API_URL/v1/sandboxes/$SBX/secrets -H "Authorization: Bearer $PT_TOKEN"
```

`state` is the field worth reading, per binding and rolled up for the sandbox. "It isn't working" is three different problems with three different fixes, and from inside the box all three look like an HTTP failure:

| State | What it means | What to do |
|---|---|---|
| `armed` | The host has the credential and the sandbox is up. The request **will** carry it. | Spend it. A `401` from the origin is the origin's answer, not a wiring problem. |
| `arming` | Attached and consistent, but the datapath has not caught up: still booting, applying trust, or recovering from a control-plane/host interruption. | Wait and retry. Do not reconfigure. |
| `unavailable` | Waiting will not help: the secret was deleted, its header is claimed by another binding, or this sandbox's egress policy cannot carry a credential at all. | Change something. `policy_blocked` names the missing rules when it is the policy. |

`implied_egress` in the same response lists the hostnames that are reachable **because** of these bindings. None of it is stored: it is recomputed from the bindings on every push, and it also appears as `managed` on `GET /v1/sandboxes/:id/network`, next to the `owned` half that is yours to POST back.

## Choose the allowed hosts

> **The allowlist is the security boundary.** A sandbox can use a secret against any host in `allow`, and is never given the value — but a host that the sandbox can both write to and read back is equivalent to publishing the credential. Code in the sandbox can send the credential to an allowlisted object store and retrieve it from outside. Allowlist only hosts that consume the credential.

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
await client.secrets.rotate(secret.id, `Bearer ${process.env.NEW_STRIPE_KEY!}`);
```

```python
client.secrets.rotate(secret["id"], f"Bearer {os.environ['NEW_STRIPE_KEY']}")
```

```bash
printf 'Bearer %s' "$NEW_STRIPE_KEY" | pt secret rotate $SEC
```

## Revoke and delete

Detaching removes one credential from one sandbox: by alias if you attached declaratively, by binding id if you used `bind`. Deleting the secret revokes every binding and erases the stored ciphertext.

```ts
await sbx.secrets.detach("stripe");      // by the key you gave it
await client.secrets.unbind(binding.id); // or by binding id
await client.secrets.delete(secret.id);
```

```python
sbx.secrets.detach("stripe")             # by the key you gave it
client.secrets.unbind(binding["id"])     # or by binding id
client.secrets.delete(secret["id"])
```

```bash
pt secret unbind $BINDING
pt secret rm $SEC
```

Both bump the sandbox's secret generation and wake the host's serialized lease reconciler immediately. A periodic reconcile remains as a lost-event and outage fallback; it is not the normal propagation path.

If the sandbox was created with `secrets` and no explicit network policy, Platinum temporarily authored the required default-deny policy for you. Removing the final binding restores ordinary default-open networking after the host confirms that policy was applied. A network policy you supplied explicitly is never removed by detach.

> **A detach or unbind can carry a `warning`.** The revoke always lands. Re-pushing the sandbox's egress policy afterwards is best effort, and when the host rejects it the dead transform rule stays in the applied policy: every request from that sandbox to the allowed hostname then fails closed. The clients surface it — `warning` on the result, printed as a warning by `pt secret unbind`. Re-apply the policy (`POST /v1/sandboxes/:id/network`, or restart the sandbox) to clear it.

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

Platinum never provisions the credential into the sandbox. No environment variable, no file, no placeholder — nothing in the guest holds it, and no endpoint returns it at any scope. A binding grants narrowly scoped authority to make approved requests; it does not grant access to the credential itself. That is the guarantee, and it is worth stating plainly.

It is not the stronger claim that the sandbox can never read the value. A host you allowlist that will echo the value back can still reveal it, and code in the sandbox can ask it to. That is why the allowlist is the security boundary and response scrubbing is only a tripwire. Everything below follows from that being the claim.

| Property | What actually happens |
|---|---|
| HTTPS only | The value is written on port 443 only. A transform rule carrying a secret is refused on port 80 with `426 Upgrade Required`: the request is not sent, and the value never crosses a plaintext connection. A [rule of your own static header values](networking.md#add-headers-to-outbound-requests), carrying no secret, still applies on either port. |
| Headers only | The value goes into the headers you name. There is no substitution in a request body, a query string, or a URL path. |
| Set, not appended | A header the guest already set is overwritten on the way out. That is what makes the dummy-key idiom work, and it means a guest cannot smuggle a second value into the same header. |
| Unlimited use | A bound sandbox can spend the credential as often as it likes against any allowed host. That is what binding means, and no quota changes it. |
| Response scrubbing | Responses on a bound sandbox are scanned for the value, in the status line, the headers and the body. `on_echo: block` (the default) refuses the response with `502` when the echo is in the **status line or a header** — nothing has reached the guest yet, so it can still be a clean refusal. An echo in the **body** cannot be a `502`: the headers are already on the wire. The proxy drops the buffered output and ends the stream with no chunked terminator, so the guest gets a truncated, unusable response and a closed connection. `redact` replaces the bytes with the literal token `[pt-secret-redacted]` — a constant length, so it does not publish the value's length. |
| Allowlist edits | Anyone who can edit `allow` or `headers` can read the value. Both need `secrets:use` as well as `secrets:write`. |
| Self-arming | A `sandbox:<id>` key — the credential handed to an agent inside the box — can READ what is attached and cannot change it. Attaching needs `secrets:use`, which that key never carries. |
| Audit | Create, update, rotate, bind, unbind, attach, detach and delete are all in the [audit log](audit.md). The value is not, anywhere. |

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
| `alias` | `^[A-Za-z_][A-Za-z0-9_-]{0,63}$`. Defaults to the secret's name. Unique per sandbox among live bindings. `env_name` is the same field. |
| Bindings | ≤16 per sandbox, and ≤16 entries in one `secrets:` array. |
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
| `bind({ sandbox_id, secret, alias })` | Let one sandbox spend it (`env_name` still accepted) |
| `unbind(bindingId)` | Revoke one binding |

| On a sandbox handle | |
|---|---|
| `sandboxes.create({ …, secrets: [...] })` | Attach at create; the egress is applied before first boot |
| `sbx.secrets.list()` | What this box carries, and whether it is armed |
| `sbx.secrets.set([...])` | Make the attached set be exactly this |
| `sbx.secrets.detach(alias)` | Drop one, by the key you gave it |

| Command | What it does |
|---|---|
| `pt secret create <name> --allow h1,h2 --header a,b [--description d] [--on-echo block\|redact]` | Store a secret. The value comes from a hidden prompt or stdin, never a flag. |
| `pt secret list [--limit n] [--cursor c]` | List secrets (metadata only). |
| `pt secret get <id>` | One secret and its live bindings. |
| `pt secret update <id> [--name n] [--description d] [--allow h1,h2] [--header a,b] [--on-echo block\|redact]` | Edit metadata or the routing decision. Takes no value — a new value is `rotate`. |
| `pt secret rotate <id>` | New value from a hidden prompt or stdin. |
| `pt secret rm <id>` | Delete: revokes every binding, erases the value. |
| `pt secret bind <secret> --sandbox <id> --alias <name>` | Bind a secret to a sandbox. |
| `pt secret unbind <bindingId>` | Revoke one binding. Prints a warning if the host refused the updated policy. |
| `pt sandbox create --secret <name>` | Attach at create. Repeatable. |
| `pt sandbox secrets <id>` | What that sandbox carries, and whether it is armed. |

The Python client mirrors this surface with snake_case names, and `platinum.aio` mirrors it again with `await`. See the [TypeScript SDK](sdk/typescript.md) and [Python SDK](sdk/python.md).
