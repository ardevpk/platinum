---
icon: Map
title: Regions
description: List the regions your organization can use and pick one when you create a sandbox.
---

A region is where a sandbox runs. Pick one to place a sandbox near your users or your data.

## List regions

`GET /v1/regions` lists the regions your organization can use that have capacity ready. A scoped [API key](api-keys.md) needs read on `sandboxes`, `templates`, or `browsers`.

```ts
const regions = await client.regions.list();
```

```python
regions = client.regions.list()
```

```bash
pt regions
```

```curl
curl -s "$PT_API_URL/v1/regions" \
  -H "Authorization: Bearer $PT_TOKEN"
```

| Field | Type | Meaning |
|---|---|---|
| `region` | string | Key to pass as `region` at create |
| `label` | string | Display name |

## Select a region at create

Pass `region` on [sandbox create](sandboxes.md). The region is fixed for the sandbox's life.

```ts
const sbx = await client.sandboxes.create({ template: "pt-base", region: "eu-west" });
```

```python
sbx = client.sandboxes.create(template="pt-base", region="eu-west")
```

```bash
pt sandbox create -t pt-base --region eu-west
```

```curl
curl -s -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"template":"pt-base","region":"eu-west"}'
```

| You pass | Placement |
|---|---|
| A region | Any datacenter in that region with capacity |
| Nothing | The template's region if set, else the serving region |

If the region has no capacity for the shape, create fails. Retry with another region or a smaller shape. The sandbox record carries its `region`.

## Use one client across regions

The same dashboard, API URL, and credentials work in every region.

- The sandbox list combines all your regions. The dashboard names any region that fails to respond.
- SDK sandbox handles use the returned `api_url` on their own. A raw WebSocket client must connect to that origin.
- A template must be available in the region you pick.
- For build-context uploads, pass the same `region` to `/v1/templates/from-build/presign` and `/v1/templates/from-build`.

Full schemas: [API reference](/docs/api).
