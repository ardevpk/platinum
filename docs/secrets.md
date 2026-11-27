---
icon: LockKeyhole
title: Secrets
description: "Let a sandbox use an org credential it never holds. The egress proxy adds it to HTTPS requests for the exact hosts you allow."
---

A secret is an org credential that a sandbox can use but never holds. The egress proxy adds it to outbound HTTPS requests for the exact hosts you allow.

- **Header mode** (the default). The proxy writes the value into a request header you name.
- **Placeholder mode**. An environment variable holds a placeholder, such as `OPENAI_API_KEY=pt_secret_…`, and the proxy swaps in the value. See [Use placeholder mode](#use-placeholder-mode).

## Know what a secret can carry

A secret carries one static header value, such as an API key or bearer token in `authorization` or `x-api-key`. It goes to exact hostnames over HTTP/1.1 and TLS on port 443.

It cannot carry:

- A value the client computes from the secret: AWS SigV4, HMAC body signing, S3 or GCS presigned URLs, GCP service-account JWTs. The proxy cannot sign a request it did not build.
- An OAuth2 `client_secret` in a form body, database connections, SSH, or mTLS.
- QUIC, HTTP/3, HTTP/2, gRPC, ECH, certificate pinning, or TLS on other ports.
- Plain HTTP on port 80. The proxy answers `426` and sends nothing.

## Create a secret

Keep the value out of command arguments. Shell history, `ps`, and CI logs record them.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const secret = await client.secrets.create({
  name: "search-api",
  value: `Bearer ${process.env.SEARCH_API_KEY!}`,
  allow: ["api.example.com"],
  headers: ["authorization"],
});
```

```python
import os
from platinum import Platinum

client = Platinum()
secret = client.secrets.create(
    "search-api",
    f"Bearer {os.environ['SEARCH_API_KEY']}",
    allow=["api.example.com"],
    headers=["authorization"],
)
```

```bash
# the value comes from stdin or a hidden prompt; there is no --value flag
printf 'Bearer %s' "$SEARCH_API_KEY" | pt secret create search-api --allow api.example.com --header authorization
```

```curl
# jq reads the key from the environment, so it never appears in an argument
jq -n '{name: "search-api", value: ("Bearer " + env.SEARCH_API_KEY),
        allow: ["api.example.com"], headers: ["authorization"]}' \
  | curl -X POST $PT_API_URL/v1/secrets \
      -H "Authorization: Bearer $PT_TOKEN" \
      -H "Content-Type: application/json" \
      --data-binary @-
```

In header mode, store the full header value, scheme included, such as `Bearer sk-…`. The proxy writes it verbatim and overwrites any value the sandbox set in that header.

The response is `201` with the secret's metadata, including its `id` (`sec_…`). No endpoint returns the value, at any scope.

Org owners and admins manage secrets. Other members can read metadata only.

## Attach a secret when you create a sandbox

Attach at create when you can. The route the secret needs is then in place before the sandbox boots.

```ts
const sbx = await client.sandboxes.create(
  { template: "pt-base", secrets: ["search-api"] },
  { waitForRunning: true },
);
// pt-base has Python but no curl. The proxy adds the header.
await sbx.sh(`python3 -c "import urllib.request as u; print(u.urlopen('https://api.example.com/v1/search?q=platinum').read())"`);
```

```python
sbx = client.sandboxes.create(template="pt-base", secrets=["search-api"], wait_for_running=True)
# pt-base has Python but no curl. The proxy adds the header.
sbx.sh("""python3 -c "import urllib.request as u; print(u.urlopen('https://api.example.com/v1/search?q=platinum').read())" """)
```

```bash
pt sandbox create -t pt-base --secret search-api
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"template": "pt-base", "secrets": ["search-api"]}'
```

A client library that refuses to start without a key accepts any stand-in, such as `new OpenAI({ apiKey: "unused" })`.

Each entry is a secret name, a `sec_…` id, or an object `{ "secret", "alias", "header" }`:

| Key | Meaning |
|---|---|
| `secret` | The secret's name or id. An unknown secret fails the create. |
| `alias` | The name this binding is addressed by. Defaults to the secret's name. |
| `header` | Which of the secret's `headers` to write. Defaults to the first one no other binding uses on that host. |

The platform sets `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `SSL_CERT_FILE`, and `CURL_CA_BUNDLE` so common TLS clients trust the proxy. A sandbox that sets any of these itself cannot carry a secret.

## Use placeholder mode

Use placeholder mode for code that reads its key from an environment variable and that you do not want to change.

The typed `secrets.create` and `pt secret create` do not take `mode` yet, so send the create request directly. The binding's `alias` names the variable.

```ts
const secret = await client.request("POST", "/v1/secrets", {
  name: "openai",
  value: process.env.OPENAI_API_KEY!,        // the bare key, without "Bearer "
  allow: ["api.openai.com"],
  mode: "placeholder",
});
const sbx = await client.sandboxes.create(
  { template: "pt-base", secrets: [{ secret: "openai", alias: "OPENAI_API_KEY" }] },
  { waitForRunning: true },
);
// Any client that reads the variable works unchanged.
await sbx.sh(`python3 -c "import os, urllib.request as u; print(u.urlopen(u.Request('https://api.openai.com/v1/models', headers={'Authorization': 'Bearer ' + os.environ['OPENAI_API_KEY']})).status)"`);
```

```python
client.request("POST", "/v1/secrets", json={
    "name": "openai",
    "value": os.environ["OPENAI_API_KEY"],   # the bare key, without "Bearer "
    "allow": ["api.openai.com"],
    "mode": "placeholder",
})
sbx = client.sandboxes.create(template="pt-base", wait_for_running=True,
                              secrets=[{"secret": "openai", "alias": "OPENAI_API_KEY"}])
```

```bash
jq -n '{name: "openai", value: env.OPENAI_API_KEY, allow: ["api.openai.com"], mode: "placeholder"}' \
  | pt api POST /v1/secrets -d -
SBX=$(pt sandbox create -t pt-base -q)
pt secret bind openai --sandbox $SBX --env-name OPENAI_API_KEY
```

Inside the sandbox, `echo $OPENAI_API_KEY` prints `pt_secret_` and 26 characters. Store the bare credential. A value that starts with `Bearer `, `Basic `, `token `, or `Bot ` is refused with `400 value_has_scheme`.

- The proxy replaces the first copy of the placeholder in one of the secret's `headers`. The default is `authorization` and `x-api-key`. Add others at create, such as `headers: ["x-goog-api-key"]`.
- The placeholder can sit anywhere in a header value, including inside `Authorization: Basic`. So `git clone https://x-access-token:$GITHUB_TOKEN@github.com/org/repo.git` works.
- The proxy never replaces a placeholder in a URL, a query string, or a body.
- A placeholder resolves only for the sandbox it was issued to, so it is safe in logs and snapshots.
- The variable name defaults to the secret's name in upper snake case: `openai-key` becomes `OPENAI_KEY`. Set it with `alias` (REST also takes `env`).
- Attached later, the variable reaches only new processes and terminals.
- A fork does not inherit bindings. Attach the secret to the fork, then restart any process that holds the parent's placeholder.

The mode is fixed at create. To switch, create a new secret, attach it, then delete the old one.

## Check what a sandbox carries

```ts
const state = await sbx.secrets.list();
console.log(state.state);   // "armed" | "arming" | "unavailable"
```

```python
state = sbx.secrets.list()
print(state["state"])   # "armed" | "arming" | "unavailable"
```

```bash
pt sandbox secrets $SBX
```

```curl
curl -H "Authorization: Bearer $PT_TOKEN" $PT_API_URL/v1/sandboxes/$SBX/secrets
```

The answer lists each binding's `alias`, `hosts`, `header`, and `state`. The top-level `state` is the worst of them. It never contains a value or a placeholder.

| State | Meaning | What to do |
|---|---|---|
| `armed` | Requests carry the credential. | Send requests. |
| `arming` | The sandbox is starting, or the last change is still applying. | Retry. Do not reconfigure. |
| `unavailable` | The secret is gone, its header is taken, or the sandbox is stopped. | Change the configuration. |

## Change the secrets on a running sandbox

`set` makes the attached set exactly the list you send. An empty list detaches every secret.

```ts
await sbx.secrets.set(["search-api"]);
await sbx.secrets.detach("search-api");   // drop one, by alias
```

```python
sbx.secrets.set(["search-api"])
sbx.secrets.detach("search-api")   # drop one, by alias
```

```bash
# no dedicated command; pt api sends the raw request
pt api PUT /v1/sandboxes/$SBX/secrets -d '{"secrets": ["search-api"]}'
pt api DELETE /v1/sandboxes/$SBX/secrets/search-api
```

```curl
curl -X PUT $PT_API_URL/v1/sandboxes/$SBX/secrets \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"secrets": ["search-api"]}'
curl -X DELETE -H "Authorization: Bearer $PT_TOKEN" $PT_API_URL/v1/sandboxes/$SBX/secrets/search-api
```

To manage one binding by id, use `client.secrets.bind()` and `client.secrets.unbind()` (`pt secret bind`, `pt secret unbind`).

On a running sandbox, a binding applies before the call returns. If it cannot, the call returns `503 policy_apply_failed` and attaches nothing. A `warning` on a `detach` or `unbind` result means the binding is revoked but the new egress policy did not apply. Requests to that host fail until you re-apply the policy or restart the sandbox.

## Rotate, update, or delete a secret

```ts
await client.secrets.rotate(secret.id, `Bearer ${process.env.NEW_SEARCH_API_KEY!}`);
await client.secrets.update(secret.id, { allow: ["api.example.com", "eu.api.example.com"] });
await client.secrets.delete(secret.id);
```

```python
client.secrets.rotate(secret["id"], f"Bearer {os.environ['NEW_SEARCH_API_KEY']}")
client.secrets.update(secret["id"], allow=["api.example.com", "eu.api.example.com"])
client.secrets.delete(secret["id"])
```

```bash
printf 'Bearer %s' "$NEW_SEARCH_API_KEY" | pt secret rotate search-api
pt secret update search-api --allow api.example.com,eu.api.example.com
pt secret rm search-api
```

```curl
jq -n '{value: ("Bearer " + env.NEW_SEARCH_API_KEY)}' \
  | curl -X POST $PT_API_URL/v1/secrets/$SECRET_ID/versions \
      -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" --data-binary @-
curl -X PATCH $PT_API_URL/v1/secrets/$SECRET_ID -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"allow": ["api.example.com", "eu.api.example.com"]}'
curl -X DELETE -H "Authorization: Bearer $PT_TOKEN" $PT_API_URL/v1/secrets/$SECRET_ID
```

- **Rotate** stores a new value and keeps every binding. Bound sandboxes use it without a restart.
- **Update** of `allow`, `headers`, or `on_echo` changes where the value goes. Each list you send replaces the stored one. It needs `secrets:use` as well as `secrets:write`. If a bound sandbox cannot carry the new routing, the edit returns `409` and nothing changes.
- **Delete** revokes every binding, then erases the value. It cannot be undone.

Rotations and routing changes increment `current_gen`.

## Choose the allowed hosts

The allowlist is the security boundary. A bound sandbox can use the credential against every host on it, as often as it likes.

> **Warning:** an allowed host that echoes the value back discloses it. Anyone who can add a host they control to `allow` can read the value. That is why editing `allow` needs `secrets:use` as well as `secrets:write`.

- **List exact hostnames.** A wildcard such as `*.example.com` returns `400 wildcard_allow_forbidden`.
- **List only hosts that consume the credential.** An object store the sandbox can write to and read from is the clearest case of a host that echoes.
- **Treat `on_echo` as a tripwire.** It catches an origin that echoes the value by accident. Any encoding, such as base64 or hex, defeats it.

| `on_echo` | A response that contains the value |
|---|---|
| `block` (default) | Fails. A header echo returns `502`. A body echo cuts off the response. |
| `redact` | Reaches the sandbox with the value replaced by `[pt-secret-redacted]`. |

## Combine secrets with network access

A secret adds routes to its exact hosts. It does not replace your network policy. On restricted access, the secret's hosts become reachable. On open access, nothing else changes. See [Networking](networking.md#combine-secrets-with-network-access).

## Scopes and roles

| Action | Scope | Role |
|---|---|---|
| List secrets, read one and its bindings | `secrets:read` | any member |
| Create, rename, rotate, delete | `secrets:write` | owner or admin |
| Edit `allow`, `headers`, or `on_echo` | `secrets:write` and `secrets:use` | owner or admin |
| Bind, unbind, attach at create, `set`, `detach` | `secrets:use`, plus `sandboxes:write` on `/v1/sandboxes` routes | owner or admin |
| Read what a sandbox carries | `sandboxes:read`, or a key scoped to that sandbox | any member |

A missing role returns `403 owner_admin_only`. A missing `secrets:use` returns `403 insufficient_scope`. Secrets scopes cannot be granted over OAuth. See [The secrets scopes](api-keys.md#the-secrets-scopes).

## Limits and errors

| Limit | Value |
|---|---|
| `name` | `^[a-z][a-z0-9_-]{0,63}$`, unique in the org |
| Binding `alias` | `^[A-Za-z_][A-Za-z0-9_-]{0,63}$` |
| `value` | At most 4096 bytes of printable ASCII, space, and tab |
| `value` in a Basic header | About 2800 bytes, with a user of at most 255 bytes |
| `allow` | 1–32 exact hostnames |
| `headers` | 1–16 names, stored lowercase. Framing and proxy headers such as `host`, `content-length`, and `proxy-authorization` are refused. |
| `description` | At most 500 characters |
| Bindings per sandbox | 16 |
| `list` page size | Default 50, maximum 200 |
| Spend | Not rate-limited or metered. A runaway loop is a runaway bill at the service. |

| Status | `code` | Cause |
|---|---|---|
| `400` | `wildcard_allow_forbidden`, `forbidden_header`, `value_too_large`, `value_not_header_safe`, `invalid_mode` | A field breaks a limit above. |
| `400` | `value_has_scheme` | A placeholder-mode value starts with a scheme. |
| `400` | `mode_immutable` | A `PATCH` tries to change `mode`. |
| `400` | `invalid_env_name` | The variable name is invalid or reserved, such as `PATH`, `HOME`, `PT_*`, or `LD_*`. |
| `400` | `header_not_applicable` | An attach names a `header` for a placeholder-mode secret. |
| `409` | `name_conflict` | The org already has a secret with that name. |
| `409` | `env_name_conflict` | The sandbox already has that alias, or already sets that variable. |
| `409` | `env_owned_by_secret` | `PATCH /v1/sandboxes/:id/env` touched a variable a binding owns. |
| `409` | `binding_limit`, `header_already_bound` | The sandbox holds 16 bindings, or every allowed header on a host is taken. |
| `409` | `secret_tls_env_conflict` | The sandbox sets one of the four TLS trust variables. |
| `409`, `503` | `secrets_unsupported_host` | The sandbox's host cannot carry the secret, or no host can take the sandbox. |
| `503` | `policy_apply_failed` | The binding's egress policy did not apply. Nothing was attached. |

## See also

- [API keys & auth](api-keys.md): the `secrets` scopes
- [CLI](cli.md#manage-secrets): every `pt secret` command
- [TypeScript SDK](sdk/typescript.md#spend-a-secret-without-holding-it) and [Python SDK](sdk/python.md#spend-a-secret-without-holding-it): the `client.secrets` methods
