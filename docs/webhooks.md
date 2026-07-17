---
icon: Webhook
title: Webhooks
description: HMAC-signed lifecycle events pushed to your endpoints.
---

Outbound HTTP `POST`s on sandbox lifecycle events. Every delivery is **HMAC-SHA-256 signed** with your per-webhook secret (returned once on registration) so you can verify origin.

## Register

```ts
const wh = await dn.webhooks.create({
  url: "https://your.app/webhooks/platinum",
  events: ["sandbox.created", "sandbox.state_updated", "sandbox.deleted"],
});
console.log(wh.secret_returned_once); // shown once — store it
```

```python
wh = dn.webhooks.create(
    "https://your.app/webhooks/platinum",
    events=["sandbox.created", "sandbox.state_updated", "sandbox.deleted"],
)
print(wh["secret_returned_once"])  # shown once — store it
```

```bash
curl -X POST "$API/v1/webhooks" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"url": "https://your.app/webhooks/platinum",
       "events": ["sandbox.created", "sandbox.state_updated", "sandbox.deleted"]}'
```

The create response:

```jsonc
// 201
{
  "id": "wh_01K…",
  "url": "https://your.app/webhooks/platinum",
  "events": ["sandbox.created", "sandbox.state_updated", "sandbox.deleted"],
  "secret_returned_once": "58bd1232-c5bd-41c6-883c-b5abec3e4d21"
}
```

`secret_returned_once` is the full signing secret and this response is the only place it ever appears — store it. It is never echoed by any later endpoint, and it is encrypted at rest with AES-256-GCM.

Request fields:

- `url` (required) — http(s) endpoint. Must resolve to a public address (see [Local testing](#local-testing-and-the-ssrf-guard)).
- `events` (optional) — exact event names from the table below, or `["*"]` for everything. Defaults to `["*"]`. Patterns like `"sandbox.*"` are rejected with 400. `snapshot.created` / `snapshot.removed` also validate but are reserved — the control plane never emits them.
- `secret` (optional) — bring your own signing secret, minimum 16 characters. Omitted → the server generates a random UUID.

There is a cap of **20 webhooks per org**; the 21st create returns `409 { "error": "webhook limit reached (20 per org); delete one first", "limit": 20 }`.

The CLI manages webhooks too: `pt webhook list|create|test|rm`.

## Events

| Event | When | `data` fields |
|---|---|---|
| `sandbox.created` | `POST /v1/sandboxes` succeeds | `sandbox_id, host_id, template, cpu, ram_mb, disk_gb, via` — `via` is `"restore"` or `"cold-boot"` |
| `sandbox.state_updated` | sandbox changes lifecycle state — the specific state (`running`, `stopped`, `failed-start`, …) is in the `state` field | `sandbox_id, state, internal_ip` |
| `sandbox.deleted` | sandbox deleted | `sandbox_id, host_id` |
| `template.state_updated` | async template build finishes — `state` is `ready` or `failed` | `template_id, state, image` |
| `org.usage_alert` | org spend crosses a configured alert threshold | `spend_micros, alert_micros` |
| `org.usage_limit_reached` | org spend hits its hard limit | `pct, spend_micros, limit_micros, blocked` |

## Delivery shape

```http
POST /webhooks/platinum HTTP/1.1
Content-Type:               application/json
x-pt-event:                 sandbox.state_updated
x-pt-delivery-webhook-id:   wh_01K…
x-pt-signature:             sha256=<hex>

{
  "event":   "sandbox.state_updated",
  "org_id":  "org_01K…",
  "ts":      "2026-05-13T16:24:00.000Z",
  "data": {
    "sandbox_id":  "sbx_01K…",
    "state":       "running",
    "internal_ip": "10.42.1.7"
  }
}
```

The event name is carried in the `x-pt-event` header. The JSON body is an
envelope: `event`, `org_id`, `ts` (ISO-8601), and the event-specific `data`
object from the table above. Those are the PT-specific headers — there is no
timestamp header.

## Verify signatures

The signature is `sha256=` + hex-encoded `HMAC-SHA-256(secret, raw_body)`. The MAC covers the raw JSON body only.

```ts
import crypto from "node:crypto";

function verify(req, secret) {
  const sig    = req.headers["x-pt-signature"];      // "sha256=<hex>"
  const raw    = req.rawBody;                        // NOT JSON.parsed
  const expect = "sha256=" + crypto.createHmac("sha256", secret)
                                   .update(raw)
                                   .digest("hex");
  return sig.length === expect.length
    && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect));
}
```

```python
import hmac, hashlib

def verify(headers, raw_body: bytes, secret: str) -> bool:
    sig = headers["x-pt-signature"]
    expect = "sha256=" + hmac.new(
        secret.encode(), raw_body, hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(sig, expect)
```

**Always** verify using the raw request body, not a re-serialized version. JSON re-encoding changes whitespace and breaks the HMAC.

There is no built-in replay protection: no timestamp is included in the MAC. If you need replay defense, check the `ts` field inside the signed body against your own clock — it is covered by the signature.

## Test a webhook

```bash
POST /v1/webhooks/:id/test
```

```jsonc
// 202
{ "delivery_id": "whd_01K…", "status": "sent — poll deliveries for the result" }
```

Sends a synthetic event through the real delivery path — same HMAC, same retries. It fires synchronously with the request and arrives with `x-pt-event: ping`. The payload is `{ "test": true, "webhook_id": "wh_…", "message": "Platinum webhook test event" }`. Poll `GET /v1/webhooks/:id/deliveries` for the outcome.

## Retries

Respond with **2xx within 5 seconds** to be considered successful. Anything else — non-2xx, connection error, timeout — triggers a retry. Redirects are never followed: a 301/302 from your endpoint counts as a failed delivery.

Failed deliveries retry with exponential backoff:

| Attempt | Delay before it |
|---|---|
| 1 | immediate |
| 2 | 30 s |
| 3 | 2 min |
| 4 | 10 min |
| 5 | 1 h |
| 6 | 6 h |

The retry loop scans for due deliveries every 30 s, so delays are quantised to
that tick. After the 6th attempt fails the delivery is marked `dead_letter`.
Deliveries whose webhook has since been deleted or disabled are dead-lettered
when the retry loop next picks them up at their scheduled retry time — not
immediately. A delivery stuck `pending` for more than 2 minutes — a dispatch
that crashed mid-flight — is re-armed as `failed` and rejoins the retry
schedule.

### Inspect deliveries

```bash
GET /v1/webhooks/:id/deliveries?status=failed&limit=50&offset=0
```

Returns `{ "rows": […], "total", "offset", "limit", "has_more" }`. Each row has `id`, `event`, `payload`, `status`, `attempt`, `response_code`, `response_body_sample`, `error_message`, `next_retry_at`, `created_at`, `finished_at`. `response_body_sample` is the first 500 characters of the receiver's response; `error_message` is capped at 256. Filters: `?status=pending|success|failed|dead_letter`, `?limit` (max 200), `?offset`.

### Manual retry

```bash
POST /v1/webhooks/:id/deliveries/:dlvId/retry
```

Skips the remaining backoff: the delivery is re-armed for immediate pickup and the retry loop sends it within 30 s. Resets `attempt` to 0 so a fixed endpoint gets the full retry budget again, and revives `dead_letter` rows. Only `failed` and `dead_letter` deliveries are retryable; anything else returns 404.

## List / update / delete

```bash
GET    /v1/webhooks                       # list yours (?paginated=true&limit&offset)
PATCH  /v1/webhooks/:id                   { "enabled": false }        # pause
PATCH  /v1/webhooks/:id                   { "url": "…", "events": ["sandbox.created", "*"] }
DELETE /v1/webhooks/:id                   # hard delete → { "ok": true }
```

- There is no `GET /v1/webhooks/:id`; use the list.
- `PATCH` accepts `enabled`, `url`, `events` — all optional, at least one required. `enabled: false` pauses delivery without losing the subscription; it is the only way to disable a webhook short of deleting it.
- `events` in PATCH follows the same rule as create: exact names or `"*"` only.
- `DELETE` removes the row permanently. It cannot be undone and the secret is gone with it.

Both SDKs mirror this surface: `dn.webhooks.list()`, `update()`, `delete()`, `test()`, `deliveries()`, `retryDelivery()`.

## Local testing and the SSRF guard

Webhook URLs that resolve to loopback, link-local, private (10/8, 172.16/12, 192.168/16), or CGNAT (100.64/10 — includes Tailscale) addresses are rejected with 400 at create time:

```jsonc
// POST /v1/webhooks { "url": "http://127.0.0.1:9977" }
{ "error": "webhook target resolves to a blocked internal address (127.0.0.1)" }
```

The guard also blocks `0.0.0.0`, IPv6 loopback, link-local, and ULA ranges, and IPv6 forms embedding an IPv4 address; it fails closed when a hostname doesn't resolve. The check is repeated on **every delivery attempt** and the resolved IP is pinned for the request, so a hostname that later points at an internal address — or rebinds mid-delivery — also fails. To test locally, expose your receiver on a public URL (a tunnel works). Self-hosters can set `PT_WEBHOOK_ALLOW_PRIVATE=1` on the control plane to allow private targets — never in multi-tenant deployments.

## See also

- **[Sandboxes](/docs/sandboxes)** — the lifecycle states behind `sandbox.state_updated`
