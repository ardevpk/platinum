---
icon: Webhook
title: Webhooks
description: Signed HTTP events for sandbox, template, and billing changes.
---

Webhooks send org events to your endpoint as signed HTTP `POST` requests. Use them to react to [sandbox](sandboxes.md) lifecycle, [template](templates.md) builds, and [billing](billing.md) alerts without polling. Manage webhooks in the [dashboard](https://www.platinum.dev/dashboard#webhooks) or with the API.

## Create a webhook

The create response is the only place the signing secret appears. Save `secret_returned_once` now.

```ts
const wh = await client.webhooks.create({
  url: "https://your.app/hooks/platinum",
  events: ["sandbox.created", "sandbox.deleted"],
});
const secret = wh.secret_returned_once;
```

```python
wh = client.webhooks.create(
    "https://your.app/hooks/platinum",
    events=["sandbox.created", "sandbox.deleted"],
)
secret = wh["secret_returned_once"]
```

```bash
pt webhook create --url https://your.app/hooks/platinum \
  --events sandbox.created,sandbox.deleted
```

```curl
# REST route: see the API reference (/docs/api)
```

| Field | Rules |
|---|---|
| `url` | Required. `http(s)`, and must resolve to a public address. |
| `events` | Optional. Defaults to `["*"]`, all events. |
| `secret` | Optional. Your own secret, at least 16 characters. Generated if omitted. |

An org can have at most 20 webhooks. A URL that resolves to a loopback, link-local, or private address returns `400`. To test a local server, expose it through a public tunnel URL.

## Choose events

Subscribe with exact event names or `["*"]`. A pattern such as `"sandbox.*"` returns `400`.

| Event | Fires when | `data` fields |
|---|---|---|
| `sandbox.created` | `POST /v1/sandboxes` succeeds | `sandbox_id, host_id, template, cpu, ram_mb, disk_gb, via` (`"restore"` \| `"cold-boot"`) |
| `sandbox.state_updated` | A sandbox changes lifecycle state | `sandbox_id, state, internal_ip`. A stop adds `memory_saved` (`true` \| `false` \| `null`, see [What a stop saved](sandboxes.md#what-a-stop-saved)) |
| `sandbox.deleted` | A sandbox is deleted | `sandbox_id, host_id` |
| `template.state_updated` | An async template build finishes | `template_id, state` (`ready` \| `failed`), `image`. A build the platform gives up on sends `failed` with `reason` instead of `image` |
| `snapshot.created` | A snapshot finishes, from `POST /v1/sandboxes/:id/snapshot` or a fork. Once per snapshot | `snapshot_id, sandbox_id, size_bytes, via` (`"api"` \| `"fork"`) |
| `snapshot.removed` | A snapshot is deleted, on its own or with its sandbox. Once per snapshot | `snapshot_id, sandbox_id, reason` (`"deleted"` \| `"sandbox_deleted"`) |
| `org.usage_alert` | Org spend crosses a configured alert threshold | `spend_micros, alert_micros` |
| `org.usage_limit_reached` | Org spend crosses 50 / 80 / 90 / 100 % of its hard limit, once per threshold per period | `pct, spend_micros, limit_micros, blocked` (`true` only at ≥100 %) |
| `sandbox.volume_mount_updated` | A mount marked `required: false` is held, fails, or attaches | `sandbox_id, mount` |
| `billing.credits_low` | The balance drops below the low-balance threshold. Sent again only after it recovers | `balance_micros, balance_usd, threshold_usd` |
| `billing.credits_exhausted` | The balance goes below zero. Running sandboxes stop after the grace period | `balance_micros, balance_usd, threshold_usd, negative_since, grace_minutes, grace_deadline, action` (`"sandboxes_stopped_after_grace"`) |
| `billing.auto_topup_paused` | Auto top-up stops charging the card: a decline, an authentication request, or the daily limit. Once per pause | `cause, reason, balance_micros, balance_usd, resumes_automatically`. A daily-limit pause adds `daily_cap_usd, resumes_at` |

The `ping` event comes only from the test endpoint.

## Receive a delivery

Each delivery is a signed `POST`:

```http
POST /hooks/platinum HTTP/1.1
Content-Type:             application/json
x-pt-event:               sandbox.state_updated
x-pt-delivery-webhook-id: wh_01K…
x-pt-delivery-id:         whd_01K…
x-pt-signature:           sha256=<hex>

{
  "event":       "sandbox.state_updated",
  "org_id":      "org_01K…",
  "ts":          "2026-07-17T16:24:00.000Z",
  "delivery_id": "whd_01K…",
  "data":        { "sandbox_id": "sbx_01K…", "state": "running", "internal_ip": "10.42.1.7" }
}
```

`data` holds the event's fields. `ts` is when this attempt was sent, and each retry gets a new one. `delivery_id` stays the same across retries, and matches `x-pt-delivery-id` and the `id` in the deliveries list. New fields may be added, so ignore fields you do not use.

## Verify the signature

`x-pt-signature` is `sha256=` + hex `HMAC-SHA-256(secret, raw_body)`. Compute it over the raw request bytes. Re-serialized JSON changes whitespace and breaks the signature.

```ts
import crypto from "node:crypto";

function verify(sig: string, rawBody: string, secret: string): boolean {
  const expect = "sha256=" +
    crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  return sig.length === expect.length &&
    crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect));
}
```

```python
import hmac, hashlib

def verify(sig: str, raw_body: bytes, secret: str) -> bool:
    expect = "sha256=" + hmac.new(secret.encode(), raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(sig, expect)
```

## Reject replays

A valid signature proves Platinum sent the body, not that the request is new. After the signature check, read `ts` and `delivery_id` from the body:

1. Reject a delivery whose `ts` is more than 5 minutes from your clock.
2. Reject a `delivery_id` you have already processed. Keep processed ids for at least 8 hours, which covers the retry schedule.

```ts
const seen = new Map<string, number>(); // delivery_id -> processed at (use a shared store in production)

function accept(sig: string, rawBody: string, secret: string): boolean {
  if (!verify(sig, rawBody, secret)) return false;
  const { ts, delivery_id } = JSON.parse(rawBody);
  if (Math.abs(Date.now() - Date.parse(ts)) > 5 * 60_000) return false;
  if (seen.has(delivery_id)) return false;
  seen.set(delivery_id, Date.now());
  return true;
}
```

```python
import json, time
from datetime import datetime

seen: dict[str, float] = {}  # delivery_id -> processed at (use a shared store in production)

def accept(sig: str, raw_body: bytes, secret: str) -> bool:
    if not verify(sig, raw_body, secret):
        return False
    env = json.loads(raw_body)
    sent = datetime.fromisoformat(env["ts"].replace("Z", "+00:00")).timestamp()
    if abs(time.time() - sent) > 300:
        return False
    if env["delivery_id"] in seen:
        return False
    seen[env["delivery_id"]] = time.time()
    return True
```

## Handle retries

Respond with a 2xx status within 5 seconds. Anything else is a failure, including a 3xx: Platinum does not follow redirects.

| Attempt | 1 | 2 | 3 | 4 | 5 | 6 |
|---|---|---|---|---|---|---|
| Delay | immediate | 30 s | 2 min | 10 min | 1 h | 6 h |

After the sixth failure, the delivery is marked `dead_letter`. Deliveries for a deleted or paused webhook dead-letter at their next retry.

### Inspect and retry deliveries

You can retry `failed` and `dead_letter` deliveries. A manual retry resets the attempt counter.

```ts
await client.webhooks.deliveries(wh.id, { status: "failed" });
await client.webhooks.retryDelivery(wh.id, "whd_01K…");
```

```python
client.webhooks.deliveries(wh["id"], status="failed")
client.webhooks.retry_delivery(wh["id"], "whd_01K…")
```

```bash
pt webhook deliveries wh_01K… --status failed
pt webhook retry wh_01K… whd_01K…
```

```curl
# REST routes: see the API reference (/docs/api)
```

`deliveries` lists each attempt with its `status`, `response_code`, and error.

## List, update, test, delete

`update` with `enabled: false` pauses delivery. `test` sends a `ping` event, signed and retried like any other. Check the deliveries for the result.

```ts
await client.webhooks.list();
await client.webhooks.update(wh.id, { enabled: false });
await client.webhooks.test(wh.id);
await client.webhooks.delete(wh.id);
```

```python
client.webhooks.list()
client.webhooks.update(wh["id"], enabled=False)
client.webhooks.test(wh["id"])
client.webhooks.delete(wh["id"])
```

```bash
pt webhook list
pt webhook update wh_01K… --disable
pt webhook test wh_01K…
pt webhook rm wh_01K…
```

```curl
# REST routes: see the API reference (/docs/api)
```

Full request and response shapes are in the [API reference](/docs/api).
