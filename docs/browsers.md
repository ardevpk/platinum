---
icon: Globe
title: Browsers
description: Headless Chromium you drive with Playwright over a CDP URL, with saved profiles that keep logins between runs.
---

A browser is a headless Chromium in its own isolated [sandbox](sandboxes.md). You drive it with Playwright, or any Chrome DevTools Protocol (CDP) client, through a private URL. Its profile stays on disk, so it stays signed in between runs. Manage browsers with the API or in the **Browsers** tab of the [dashboard](https://www.platinum.dev/dashboard#browsers).

## Quickstart

Install the SDK and Playwright.

```ts
npm install @platinum-dev/sdk playwright
```
```python
pip install platinum-sdk playwright
```

Create a browser, connect, load a page, and clean up. `create` returns when the browser accepts connections.

```ts
import { Platinum } from "@platinum-dev/sdk";
import { chromium } from "playwright";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const browser = await client.browsers.create({ name: "quickstart" });

const pw = await chromium.connectOverCDP(browser.cdp_url);
const context = pw.contexts()[0] ?? (await pw.newContext());
const page = await context.newPage();
await page.goto("https://example.com");
console.log(await page.title());
await pw.close();

await client.browsers.delete(browser.id);
```
```python
import os
from platinum import Platinum
from playwright.sync_api import sync_playwright

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
browser = client.browsers.create(name="quickstart")

with sync_playwright() as p:
    pw = p.chromium.connect_over_cdp(browser["cdp_url"])
    context = pw.contexts[0] if pw.contexts else pw.new_context()
    page = context.new_page()
    page.goto("https://example.com")
    print(page.title())
    pw.close()

client.browsers.delete(browser["id"])
```

Reuse the first context to keep the profile's cookies and storage. A new context starts empty. `pw.close()` only disconnects: the browser keeps running, and billing, until you pause or delete it.

Deleting a browser (`pt browser rm`, `DELETE /v1/browsers/:id`) permanently deletes its disk and the profile on it. It never deletes a [saved profile](#saved-profiles).

## Create a browser

The response includes a ready `cdp_url` and its `cdp_url_expires_at`.

```ts
const browser = await client.browsers.create({
  name: "checkout-bot",
  idle_timeout_minutes: 15,
  idempotencyKey: "checkout-bot-2026-11-11",
});
```
```python
browser = client.browsers.create(
    name="checkout-bot",
    idle_timeout_minutes=15,
    idempotency_key="checkout-bot-2026-11-11",
)
```
```bash
# Prints only the CDP URL, so you can pipe it.
pt browser create --name checkout-bot --idle-timeout 15
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Idempotency-Key: checkout-bot-2026-11-11" \
  -H "Content-Type: application/json" \
  -d '{"name": "checkout-bot", "idle_timeout_minutes": 15}'
```

| Option | Meaning |
|---|---|
| `name` | Label, 1 to 64 characters. |
| `idle_timeout_minutes` | Pause after this many idle minutes, up to 43200. `0` (the default) never pauses. |
| `region` | The [region](regions.md) to run in. |
| `profile_id` | A [saved profile](#saved-profiles) to start from. |
| `Idempotency-Key` header | 8 to 255 characters. A retry returns the same browser with a fresh CDP URL. |

## Drive a browser from an AI agent

The [MCP server](agents.md#drive-a-browser) has browser tools. An agent can open pages, read them, click, type, and take screenshots without CDP code. The server never puts the CDP URL in a tool result.

## List and get browsers

Neither call returns a CDP URL. `get` checks that the browser answers right now, and `list` does not.

```ts
const { rows, total } = await client.browsers.list({ limit: 20 });
const one = await client.browsers.get(browser.id);
```
```python
result = client.browsers.list(limit=20)
one = client.browsers.get(browser["id"])
```
```bash
pt browser list
pt browser get brw_01...
```
```curl
curl "$PT_API_URL/v1/browsers?limit=20" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/browsers/$BROWSER_ID" -H "Authorization: Bearer $PT_TOKEN"
```

`status` is `starting`, `running`, `unresponsive`, `pausing`, `paused`, `resuming`, `failed`, or `deleted`. An `unresponsive` browser restarts on its own. A `failed` or `unresponsive` browser sets `last_error`. A `paused` browser bills only its disk.

### When a browser runs out of memory

Chromium restarts within a few seconds if it exits, and within about a minute if it stops answering. Open tabs are lost. The profile on disk is kept. Meanwhile `cdp-url` returns `503 browser_not_ready` with `Retry-After`. Reconnect when the status is `running`.

## Pause and resume

Pausing closes every CDP connection. `resume` returns a fresh `cdp_url` once the browser is ready. Connecting with a valid CDP URL also wakes a paused browser.

```ts
await client.browsers.pause(browser.id);
const resumed = await client.browsers.resume(browser.id);
```
```python
client.browsers.pause(browser["id"])
resumed = client.browsers.resume(browser["id"])
```
```bash
pt browser pause brw_01...
pt browser resume brw_01...
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/pause" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/resume" -H "Authorization: Bearer $PT_TOKEN"
```

A pause keeps the profile on disk. It can lose open tabs, session cookies not yet written to the profile, and live connections. Write code that reconnects and signs in again. To keep a login reliably, [save it to a profile](#saved-profiles).

> **Warning:** the idle timer counts new connections and HTTP requests, not traffic on an open CDP connection. A script that works over one long connection still gets paused.

## Get a fresh CDP URL

A CDP URL expires after `ttl_seconds`: 60 to 86400, default 3600. After that it opens no new connection, and open connections stay. `cdp-url` mints a new one, even while the browser is paused. `rotate` invalidates every earlier URL and closes their connections. It needs a `running` browser.

```ts
const { cdp_url, expires_at } = await client.browsers.cdpUrl(browser.id, { ttlSeconds: 600 });
const fresh = await client.browsers.cdpUrl(browser.id, { rotate: true });
```
```python
r = client.browsers.cdp_url(browser["id"], ttl_seconds=600)
fresh = client.browsers.cdp_url(browser["id"], rotate=True)
```
```bash
pt browser cdp-url brw_01... --ttl 600
pt browser cdp-url brw_01... --rotate
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/cdp-url" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"ttl_seconds": 600}'
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/cdp-url" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"rotate": true}'
```

## Saved profiles

A saved profile stores login state under a name, so later browsers start signed in. It holds cookies, including `httpOnly` and session cookies, and each site's `localStorage`. It does not hold partitioned cookies, `sessionStorage`, IndexedDB, service workers, cache, or history. The format is Playwright's [`storageState`](https://playwright.dev/docs/auth).

Create a profile, sign in through a running browser, then save the browser into the profile. Saving replaces what the profile held. Start a later browser with `profile_id`, and the first page you open is signed in.

```ts
const profile = await client.browsers.profiles.create("work");
// ... sign in through the browser's CDP URL ...
const saved = await client.browsers.saveProfile(browser.id, profile.id);
const signedIn = await client.browsers.create({ profile_id: profile.id });
```
```python
profile = client.browsers.profiles.create("work")
# ... sign in through the browser's CDP URL ...
saved = client.browsers.save_profile(browser["id"], profile["id"])
signed_in = client.browsers.create(profile_id=profile["id"])
```
```bash
pt browser profile create work
pt browser save-profile brw_01... bpf_01...
pt browser create --browser-profile bpf_01...
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/profiles" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "work"}'
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/save-profile" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"profile_id": "'$PROFILE_ID'"}'
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"profile_id": "'$PROFILE_ID'"}'
```

The state loads once, at start. A state that cannot load fails the create with `browser_profile_load_failed`. The browser is left `failed`, with nothing running.

Upload a state file Playwright wrote, or download one for `browser.newContext({ storageState })`. Downloading needs `browsers:write`.

```ts
import { readFile } from "node:fs/promises";

await client.browsers.profiles.upload(profile.id, JSON.parse(await readFile("state.json", "utf8")));
const state = await client.browsers.profiles.download(profile.id);
```
```python
import json

with open("state.json") as f:
    client.browsers.profiles.upload(profile["id"], json.load(f))
state = client.browsers.profiles.download(profile["id"])
```
```bash
pt browser profile upload bpf_01... state.json
pt browser profile download bpf_01... state.json
```
```curl
curl -X PUT "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/state" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" --data-binary @state.json
curl "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/state" -H "Authorization: Bearer $PT_TOKEN" -o state.json
```

List, get, and delete profiles with `profiles.list`, `profiles.get`, and `profiles.delete` (`pt browser profile list | get | rm`). Reads show cookie counts and origins, never values.

## Security

A CDP URL gives full control of the browser and its signed-in sessions. Treat it like a password.

Mint short-lived URLs, and rotate to cut off old ones. Revoking an [API key](api-keys.md) stops it minting new URLs, but URLs it already minted work until they expire or you rotate.

A saved profile is a credential too: its cookies can sign in without a password or a second factor. Profiles are stored encrypted, and every save, upload, and download is in the [audit log](audit.md).

## Errors

Errors use the standard `{ error, code }` shape. Quota and credit errors are the same as for [sandboxes](sandboxes.md).

| Code | Status | Meaning |
|---|---|---|
| `bad_request`, `idempotency_key_invalid` | 400 | A field is invalid, such as a bad `storageState` or `Idempotency-Key`. |
| `forbidden` | 403 | Downloading a profile's state needs `browsers:write`. |
| `not_found` | 404 | No such browser or profile in your organization. |
| `browser_not_running`, `browser_not_paused` | 409 | The call needs a `running` (or, for `resume`, a `paused`) browser. |
| `in_progress` | 409 | A create with this `Idempotency-Key` is still running. |
| `name_taken` | 409 | A profile with that name already exists. |
| `payload_too_large` | 413 | The profile state is over 4 MiB. |
| `browser_init_failed`, `browser_profile_load_failed` | 502 | The browser or its profile did not load. The browser is left `failed`, with nothing running. |
| `browser_profile_save_failed` | 502 | The state could not be read. The profile is unchanged. |
| `browser_not_ready`, `browser_template_unavailable` | 503 | Not ready yet. Retry after `Retry-After` seconds. |
| `browser_not_ready` | 504 | `resume` timed out. Call `get`, and connect when it is `running`. |

## Limits

| Limit | Value |
|---|---|
| Size of a browser | 2 vCPU, 2048 MB memory, 10 GB disk |
| Chromium per browser | One, with one profile |
| CDP URL lifetime | 60 to 86400 seconds, default 3600 |
| Idle timeout | 0 (never) to 43200 minutes |
| Saved profile size | 4 MiB of state JSON |
| `list` page size | 1 to 200, default 50 |

A browser bills as a sandbox of its size. See [Billing](billing.md).
