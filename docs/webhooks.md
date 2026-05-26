# Webhooks

Outbound HTTP `POST`s on sandbox lifecycle events. Every delivery is **HMAC-SHA-256 signed** with `EDGE_HMAC_SECRET` so you can verify origin.

## Register

```bash
POST /v1/webhooks
Content-Type: application/json

{
  "url":      "https://your.app/webhooks/platinum",
  "events":   ["sandbox.created", "sandbox.stopped", "sandbox.deleted"],
  "metadata": { "env": "prod" }
}
```

```jsonc
{ "id": "wh_01K…", "url": "…", "events": ["…"], "secret_prefix": "whsec_abcd…", "created_at": "2026-…" }
```

The full webhook secret is shown **once** on creation — store it. `secret_prefix` is for ID only.

Pass `events: ["*"]` to subscribe to everything. Otherwise list specific events:

| Event | When |
|---|---|
| `sandbox.created` | `POST /v1/sandboxes` succeeds |
| `sandbox.running` | sandbox transitions to `running` (cold spawn done) |
| `sandbox.stopped` | pause, auto-stop, or operator stop completes |
| `sandbox.archived` | archive upload to S3 done |
| `sandbox.deleted` | sandbox tombstoned |
| `sandbox.failed_start` | CH crashed or vsock never came up |
| `sandbox.backup_completed` | continuous-backup S3 upload done |
| `sandbox.restored` | `restore-from-backup` brought the sandbox back |
| `template.ready` | async template build finished |
| `template.failed` | async template build failed |

## Delivery shape

```http
POST /webhooks/platinum HTTP/1.1
Content-Type:      application/json
X-Dnah-Event:      sandbox.running
X-Dnah-Sandbox:    sbx_01K…
X-Dnah-Delivery:   del_01K…
X-Dnah-Signature:  sha256=<hex>
X-Dnah-Timestamp:  1715616400

{
  "event":   "sandbox.running",
  "id":      "sbx_01K…",
  "org_id":  "org_01K…",
  "host_id": "host_01K…",
  "template_id": "tpl_01K…",
  "state":   "running",
  "ts":      "2026-05-13T16:24:00Z",
  "metadata": { … }                 // sandbox.metadata at the time of the event
}
```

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

| Attempt | Delay |
|---|---|
| 1 | immediate |
| 2 | 10 s |
| 3 | 1 min |
| 4 | 5 min |
| 5 | 30 min |

After 5 failures the delivery is marked `dead`. You can query stuck deliveries via `GET /v1/webhooks/:id/deliveries?status=dead`.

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
