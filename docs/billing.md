---
icon: CreditCard
title: Billing
description: Prepaid credits, per-second rates, auto top-up, sandbox tiers, and spend limits for orgs and members.
---

Platinum billing is prepaid. You buy credits, and usage draws down the org balance. Manage billing in the [dashboard](https://www.platinum.dev/dashboard#billing) or with the [`/v1/billing/*` endpoints](/docs/api).

## What is billed

A month is 730 hours.

| Meter | Price | What Platinum measures |
|---|---|---|
| vCPU | $0.0324 per vCPU-hour | The vCPUs of a `running` sandbox, per second |
| RAM | $0.0108 per GiB-hour | The RAM of a `running` sandbox, per second |
| Disk | $0.000072 per GB-hour ($0.0526 per GB-month) | The `disk_gb` of a `running` or `stopped` sandbox |
| Archived disk | $0.000036 per GB-hour ($0.0263 per GB-month) | The `disk_gb` of an `archived` sandbox |
| Snapshots | $0.000072 per GiB-hour ($0.0526 per GiB-month) | The data each snapshot you take holds on disk |
| Volumes | $0.000082 per GiB-hour ($0.0599 per GiB-month) | The compressed unique data each volume stores |
| Legacy volume snapshots | $0.000055 per GiB-hour ($0.0402 per GiB-month) | Snapshots of retired volume engines. None bill. |
| Egress | $0.04 per GiB | The data a sandbox sends to the internet |
| Residential proxy | $8 per GiB | Residential proxy traffic, in both directions |
| Template builds | $0.0018 per build-minute | The run time of each template build, per second |
| Inference | per model | The tokens of each request. See [Inference](inference.md). |

### Sandboxes

A `running` sandbox bills CPU, RAM, and disk. A `stopped` sandbox bills only its disk and its snapshots. Disk bills the `disk_gb` you set, not the bytes in use. Archive a stopped sandbox to halve its disk rate. Set `auto_stop_minutes` ([Sandboxes](sandboxes.md)) to control idle cost.

### Snapshots and volumes

Only the snapshots you take with `POST /v1/sandboxes/:id/snapshot` bill. A snapshot bills the blocks it holds on disk, until you delete it or its sandbox.

A volume bills the compressed size of the unique data in its history, measured once a day. A folder mount keeps the commit it boots from for 7 days after its last use, even past the volume's retention.

### Network

Egress is the data a sandbox sends to public internet addresses. Inbound data, preview URL traffic, sandbox-to-sandbox traffic, and volume traffic do not count. [Residential proxy](networking.md#exit-through-a-residential-ip) traffic bills in both directions, on top of egress.

### Template builds

A build bills the run time of its final attempt, not its queue time. It bills when it ends `ready`, fails in your own step, or you cancel it. A platform fault does not bill.

## Zero balance

The balance can go below $0. At a balance of $0 or less:

| Surface | What happens |
|---|---|
| New compute: create, start, resume, restore, restore-from-backup, clone, fork | `402 insufficient_credits` |
| New data: volume create, fork, write, upload, copy, memory snapshots, backups | `402 insufficient_credits`. Reads and deletes still work. |
| Running sandboxes | Stopped, never deleted, after a 60-minute grace period |
| Stopped sandboxes | Keep their disk. Call `/start` or `/resume` once the balance is positive. |
| Preview URLs | Traffic does not restart a stopped sandbox |

Platinum emails the org once when the balance reaches $0. It never deletes data because a balance ran out. A stopped sandbox is archived after 7 days, unless you set `auto_archive_days`. Disks, snapshots, and volumes keep billing, so the balance can stay below $0. An `auto_delete_days` timer you set still applies. See [Sandboxes](sandboxes.md).

### Promo credit

Promo credit lasts as long as its campaign says, counted from the claim. Usage spends it first. When it ends, Platinum removes what is left within 20 minutes. Credit you paid for is never removed.

## Add credits

A new org starts at $0. Add credits before you create a sandbox. A promo code adds credit too.

Only owners and admins can buy credits. Any member can read the balance, ledger, limits, and usage.

1. Open [dashboard → Billing](https://www.platinum.dev/dashboard#billing).
2. Pick a credit pack of $10, $50, or $200, or enter a custom amount from $5 to $1,000.
3. Complete the Stripe checkout.

The balance updates seconds after the payment clears. The CLI cannot buy credits. `pt billing` shows the account, usage, ledger, and limits.

### Turn on auto top-up

Auto top-up charges your saved card when the balance drops below your threshold, and brings it back up to your target. Only owners and admins can turn it on. Add a card under **Payment methods** first, or the call returns `409`.

```ts
await client.request("POST", "/v1/billing/auto-topup", {
  enabled: true,
  threshold_usd: 10,
  target_usd: 50,
});
```

```python
client.request("POST", "/v1/billing/auto-topup", json={"enabled": True, "threshold_usd": 10, "target_usd": 50})
```

```bash
pt api POST /v1/billing/auto-topup -d '{"enabled":true,"threshold_usd":10,"target_usd":50}'
```

```curl
curl -X POST "$PT_API_URL/v1/billing/auto-topup" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"enabled":true,"threshold_usd":10,"target_usd":50}'
```

| Rule | Value |
|---|---|
| Threshold | More than $0 |
| Target | At least $10 above the threshold |
| One charge | $5 to $2,000 |
| Any 24 hours | At most 6 attempts and $2,000 charged |
| Between attempts | At least 15 minutes |

Send `{"enabled": false}` to turn it off.

## Sandbox limits

Limits cap the size of one sandbox and the total an org runs at once. They rise as the org verifies and pays. For larger shapes, [contact us](https://www.platinum.dev/contact).

| Tier | Reached by | Per sandbox | Org total, running at once | Templates |
|---|---|---|---|---|
| free | a new org | 2 vCPU, 2 GiB RAM, 10 GB disk | 4 vCPU, 8 GiB, 40 GB | 10 |
| t1 | a verified email and $5 paid | 4 vCPU, 4 GiB, 20 GB | 10 vCPU, 10 GiB, 100 GB | 20 |
| t2 | a verified email, a saved card and $25 paid | 8 vCPU, 16 GiB, 50 GB | 128 vCPU, 256 GiB, 2,000 GB | 50 |
| t3 | $500 paid in total | 16 vCPU, 32 GiB, 100 GB | 256 vCPU, 512 GiB, 4,000 GB | 200 |
| t4 | $2,000 paid in the last 30 days | 16 vCPU, 32 GiB, 100 GB | 512 vCPU, 1,024 GiB, 8,000 GB | 500 |

Only running sandboxes count toward the org total. A create past a limit is refused with the limit it hit. A refund that drops the org below a tier takes the tier back. Templates counts ready and building templates. A build past it returns `429 org_template_quota_exceeded`.

`GET /v1/auth/orgs/quota` (`pt api GET /v1/auth/orgs/quota`) returns the org's tier, its caps, and what it uses now. Owners and admins can see the next tier and what it still needs with `GET /v1/billing/tier`.

## Set spend limits

Only owners and admins can set limits. Limits reset on the first day of each calendar month (UTC), and block spend even when credits remain.

An **alert** only warns. A **limit** blocks: spend-increasing calls (`POST`/`PUT`/`PATCH`) return `402`. Reads, deletes, `/v1/billing/*`, and stop, pause, and archive still work. A limit does not stop sandboxes that are already running. A member's spend includes the volumes that member created.

| Setting | Applies to | Notifies at | Blocks at |
|---|---|---|---|
| `usage_alert_usd` | whole org | the amount you set: email + `org.usage_alert` webhook | never |
| `usage_limit_usd` | whole org | 50 / 80 / 90 / 100%: email + `org.usage_limit_reached` webhook | 100% → `402 usage_limit_exceeded` |
| `limit_usd` | one member | 50 / 80 / 90 / 100%: email to that member | 100% → `402 user_usage_limit_exceeded` |

Webhook payloads are in [Webhooks](webhooks.md). The SDKs have no typed billing helpers, so use `client.request()`.

```ts
const limits = await client.request("GET", "/v1/billing/limits");
const userLimits = await client.request("GET", "/v1/billing/user-limits");
await client.request("PUT", "/v1/billing/limits", { usage_limit_usd: 200, usage_alert_usd: 150 });
await client.request("PUT", `/v1/billing/user-limits/${userId}`, { limit_usd: 50 });
```

```python
limits = client.request("GET", "/v1/billing/limits")
user_limits = client.request("GET", "/v1/billing/user-limits")
client.request("PUT", "/v1/billing/limits", json={"usage_limit_usd": 200, "usage_alert_usd": 150})
client.request("PUT", f"/v1/billing/user-limits/{user_id}", json={"limit_usd": 50})
```

```bash
pt api /v1/billing/limits
pt api /v1/billing/user-limits
pt api PUT /v1/billing/limits -d '{"usage_limit_usd":200,"usage_alert_usd":150}'
pt api PUT /v1/billing/user-limits/$USER_ID -d '{"limit_usd":50}'
```

```curl
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/billing/limits"
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/billing/user-limits"
curl -X PUT "$PT_API_URL/v1/billing/limits" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"usage_limit_usd":200,"usage_alert_usd":150}'
curl -X PUT "$PT_API_URL/v1/billing/user-limits/$USER_ID" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"limit_usd":50}'
```

- Any member can read `/v1/billing/limits`: the org caps, plus the caller's own cap and spend.
- Owners and admins can read `/v1/billing/user-limits`: each member's cap and spend.
- The org limit cannot drop below the total already allocated to members.
- You cannot cap an owner. Member caps cannot add up to more than the org limit (`400`). `limit_usd: null` clears a cap, and `0` is rejected.

## Query usage

`GET /v1/billing/usage` rolls up the org's usage, over the last 30 days by default. For one sandbox, use `GET /v1/sandboxes/:id/usage` (SDK: `sbx.usage()`).

```ts
const usage = await client.request("GET", "/v1/billing/usage?group=sandbox");
const one = await sbx.usage(); // one sandbox
```

```python
usage = client.request("GET", "/v1/billing/usage?group=sandbox")
one = sbx.usage()  # one sandbox
```

```bash
pt api /v1/billing/usage --query "group=sandbox"
pt api /v1/sandboxes/$SBX/usage
```

```curl
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/billing/usage?group=sandbox"
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/sandboxes/$SBX/usage"
```

`since_ms` sets the window start (epoch ms). `group=sandbox` breaks usage down per sandbox, highest spend first. `series=hour` or `series=day` returns time buckets, and `hour` defaults to the last 24 h.

### Stored resources

`GET /v1/billing/volume-usage` reports volume storage from its daily receipts. It takes `since_ms`, `until_ms` (default: the last 30 days), and `limit` (1 to 1000, default 200). Each `resources` row is one volume.

## Read every charge

`GET /v1/billing/events` lists the org's charges oldest first, one per settlement. Use it to re-bill your own customers. Pass the `cursor` of the last event you processed as `?cursor=` on the next call. `next_cursor` is `null` when you have read everything. Filter with `?event_type=`. Page with `?limit=` (1 to 500, default 100).

```bash
curl "$PT_API_URL/v1/billing/events?event_type=sandbox.residential_proxy&limit=500" \
  -H "Authorization: Bearer $PT_TOKEN"
# {"events":[{"id":"bill_…","cursor":"…","sandbox_id":"sbx_…","event_type":"sandbox.residential_proxy",
#   "size_class":"residential_bytes","quantity":52428800,"unit_price_micros":8000000,"amount_micros":390625,"ts":"…"}],
#  "next_cursor":null}
```

Each `id` is stable, so use it as your idempotency key. A charge appears 2 minutes after it settles.

Volume storage appears as `volume.storage` events, one per volume per UTC day, split when the size or rate changes. `quantity` is GiB-hours, `unit_price_micros` is µ$ per GiB-hour, and `resource` names the volume.
