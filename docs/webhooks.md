# Webhooks

Outbound HTTP `POST`s on sandbox lifecycle events. Every delivery is **HMAC-SHA-256 signed** with your per-webhook secret (shown once on registration) so you can verify origin.

## Register

```bash
POST /v1/webhooks
Content-Type: application/json

{
  "url":      "https://your.app/webhooks/platinum",
  "events":   ["sandbox.created", "sandbox.state_updated", "sandbox.deleted"],
  "metadata": { "env": "prod" }
}
```

```jsonc
{ "id": "wh_01K…", "url": "…", "events": ["…"], "secret_prefix": "whsec_abcd…", "created_at": "2026-…" }
```

The full webhook secret is shown **once** on creation — store it. `secret_prefix` is for ID only.

Pass `events: ["*"]` to subscribe to everything. Otherwise list specific events:

| Event | When | `data` fields |
|---|---|---|
| `sandbox.created` | `POST /v1/sandboxes` succeeds (warm-claim or cold-boot) | `sandbox_id, host_id, template, cpu, ram_mb, disk_gb` + `warm` (warm-claim) or `via` (cold-boot) |
| `sandbox.state_updated` | sandbox changes lifecycle state — the specific state (`running`, `stopped`, `failed-start`, …) is in the `state` field | `sandbox_id, state, internal_ip` |
| `sandbox.deleted` | sandbox tombstoned | `sandbox_id, host_id` |
| `template.state_updated` | async template build finishes — `state` is `ready` or `failed` | `template_id, state, image` |

> `snapshot.created` / `snapshot.removed` are reserved in the event enum but **not currently emitted** by the control plane.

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
object from the table above.

## Verify signatures

The signature is `HMAC-SHA-256(secret, timestamp || "." || raw_body)`, hex-encoded.

### Node / TypeScript

```ts
import crypto from "node:crypto";

function verify(req, secret) {
  const sig    = req.headers["x-pt-signature"];               // "sha256=<hex>"
  const ts     = req.headers["x-pt-timestamp"];
  const raw    = req.rawBody.toString();                        // NOT JSON.parsed
  const expect = "sha256=" + crypto.createHmac("sha256", secret)
                                   .update(ts + "." + raw)
                                   .digest("hex");
  // Reject replays: timestamp within 5 minutes of now
  if (Math.abs(Date.now() / 1000 - parseInt(ts)) > 300) return false;
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect));
}
```

### Python

```python
import hmac, hashlib, time

def verify(headers, raw_body: bytes, secret: str) -> bool:
    sig = headers["x-pt-signature"]
    ts  = headers["x-pt-timestamp"]
    if abs(time.time() - int(ts)) > 300:
        return False
    expect = "sha256=" + hmac.new(
        secret.encode(),
        f"{ts}.".encode() + raw_body,
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(sig, expect)
```

**Always** verify using the raw request body, not a re-serialized version. JSON re-encoding changes whitespace and breaks the HMAC.

## Retries

Failed deliveries (non-2xx response or connection error) retry with exponential backoff:

| Attempt | Delay before it |
|---|---|
| 1 | immediate |
| 2 | 30 s |
| 3 | 2 min |
| 4 | 10 min |
| 5 | 1 h |
| 6 | 6 h |

The retry loop scans for due deliveries every 30 s, so delays are quantised to
that tick. After the 6th attempt fails the delivery is marked `dead_letter`
(also applied immediately if the webhook is deleted or disabled). Query past
deliveries via `GET /v1/webhooks/:id/deliveries`.

Respond with **2xx within 5 seconds** to be considered successful. Anything else triggers a retry.

## List / update / delete

```bash
GET    /v1/webhooks                # list yours
GET    /v1/webhooks/:id            # full row
PATCH  /v1/webhooks/:id            { "events": ["sandbox.*"], "url": "…" }
DELETE /v1/webhooks/:id            # disable + tombstone
```

## See also

- **[Sandboxes](sandboxes.md)** — every lifecycle transition emits an event
- **[SECURITY.md](../SECURITY.md)** — outbound HMAC is the same primitive as preview-URL tokens
